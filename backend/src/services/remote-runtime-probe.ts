import { createHash, X509Certificate } from "node:crypto";
import { request as httpsRequest } from "node:https";
import { connect as tlsConnect, type TLSSocket } from "node:tls";
import { assertDeviceIdentity, canonicalJson, DEVICE_HTTP_BINDING, DEVICE_PROTOCOL_VERSION,
  DeviceContractError } from "@anywhere-x/device-protocol";
import { DeviceRequestClient, newRequestId, type DeviceFacts } from "@anywhere-x/engine-sdk";

/**
 * The product's own confirmation that a Runtime it just started is the Runtime it meant to start.
 *
 * WHY THE PRODUCT DOES THIS. The old Device binary issued a "proof" after a start. By the project's
 * ruling the Device protocol has no notion of starting or stopping; those are the product's business.
 * So the evidence now comes from the Device itself, over HTTPS, from the product to the address the
 * product will actually use. The remote script answers a different question — "on this host, the
 * process I started is alive and says the right thing" — and cannot stand in for this one.
 *
 * TWO REQUESTS, IN THIS ORDER, FOR A REASON.
 *   1. `GET /v1/device/identity` is anonymous. It proves a Device is there and what it claims to be.
 *      It proves nothing about the saved token, so it is never enough on its own.
 *   2. `POST /v1/device` (`capabilities`) carries the saved token. Its acceptance is the only thing that
 *      proves the credential is the one this installation was given.
 *
 * TWO CONNECTIONS, EACH CHECKED BEFORE ANY BYTE LEAVES. The Device serves one request per connection
 * and no keep-alive (`transport.rs`: `keep_alive(false)`), so the two requests cannot share a
 * connection. Each one therefore opens its own, and each is verified the same way before it is used:
 * the saved CA is its only trust root, so a peer that cannot show a certificate that CA issued never
 * completes the handshake; and still before the first HTTP byte, the leaf the peer actually presented
 * is compared with the fingerprint the remote script read off the disk. The token travels only on the
 * second connection, whose peer has by then proved it holds the certificate this installation installed.
 *
 * BETWEEN THE TWO. The capability read is bound to the instance the identity read named, so a Device
 * that restarted between the two connections is refused rather than mistaken for the one just started.
 */

/** What the product needs in memory to confirm a start or an upgrade. Never stored, never logged. */
export interface RuntimeProbeCredential {
  /** The access token in clear, taken from the product's sealed store for this one call. */
  readonly token: string;
  /** The saved CA, the probe's only trust root. */
  readonly caPem: string;
}

export interface RuntimeProbeTarget {
  readonly endpointHost: string;
  readonly port: number;
  /** The leaf the remote script found on the disk, lower-case hex. */
  readonly leafSha256: string;
  /** The Device the installation record names. */
  readonly deviceId: string;
}

/** What the probe established, all public facts. */
export interface RuntimeProbeResult {
  readonly deviceId: string;
  readonly runtimeInstanceId: string;
  readonly protocolVersion: number;
  /** The leaf the peer presented, equal to the target's by construction. */
  readonly leafSha256: string;
}

/** Why a probe did not confirm the Runtime. One word, shown to the user, never branched on. */
export type RuntimeProbeFailure =
  | "unreachable"
  | "tls"
  | "leaf"
  | "identity"
  | "protocol"
  | "credential"
  | "capabilities"
  | "instance"
  | "response";

export class RuntimeProbeError extends Error {
  constructor(readonly reason: RuntimeProbeFailure, detail: string) {
    super(detail);
    this.name = "RuntimeProbeError";
  }
}

const probeTimeoutMs = 10_000;
const maxResponseBytes = 1 << 20;
const isDigest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

/**
 * The errors of a peer that showed a certificate this product will not trust. They are all "a
 * certificate arrived and was refused": not issued by the saved CA, not valid for this host, not
 * valid now. Everything else that fails a handshake is reachability — nothing at the address answered
 * TLS, so there is no certificate to judge, and the user's next step is the address or the Runtime.
 *
 * The list is by SHAPE, with the two verifications Node reports under other names named outright:
 * `UNABLE_TO_VERIFY_LEAF_SIGNATURE` is what a peer the saved CA did not issue produces, and matching
 * only `ERR_TLS*`/`CERT_*` sent it to "could not be reached", which was simply false.
 */
const certificateErrors = new Set([
  "UNABLE_TO_VERIFY_LEAF_SIGNATURE", "UNABLE_TO_GET_ISSUER_CERT", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
  "DEPTH_ZERO_SELF_SIGNED_CERT", "SELF_SIGNED_CERT_IN_CHAIN", "CERT_HAS_EXPIRED", "CERT_NOT_YET_VALID",
  "CERT_UNTRUSTED", "INVALID_CA", "INVALID_PURPOSE", "PATH_LENGTH_EXCEEDED",
]);
const isCertificateError = (code: string): boolean => certificateErrors.has(code) || /^(ERR_TLS|ERR_SSL|CERT_)/.test(code);

/** The trust anchors, as Node wants them: the saved CA and nothing else. */
function trustRoots(caPem: string): Buffer[] {
  // The same admission the SDK applies to a CA bundle: the whole input must be PEM certificates that are CAs.
  const pattern = /-----BEGIN CERTIFICATE-----\r?\n[A-Za-z0-9+/=\r\n]+-----END CERTIFICATE-----/g;
  const certificates = caPem.match(pattern);
  if (!certificates || caPem.replace(pattern, "").trim() || !certificates.every(cert => new X509Certificate(cert).ca)) {
    throw new RuntimeProbeError("tls", "The saved Device CA is not usable as a trust root");
  }
  return certificates.map(cert => Buffer.from(cert, "utf8"));
}

/**
 * Open one connection and verify it. Resolves only with a socket whose peer passed the CA check AND
 * presented exactly the expected leaf. Rejects with a `RuntimeProbeError` otherwise, having destroyed
 * the socket without an HTTP byte sent. The caller owns the socket and must destroy it when done.
 */
function verifiedConnection(target: RuntimeProbeTarget, credential: RuntimeProbeCredential): Promise<TLSSocket> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let socket: TLSSocket;
    const fail = (reason: RuntimeProbeFailure, detail: string): void => {
      if (settled) return;
      settled = true;
      socket?.destroy();
      reject(new RuntimeProbeError(reason, detail));
    };
    if (!isDigest(target.leafSha256)) return fail("leaf", "The remote script reported no usable leaf fingerprint");
    try {
      socket = tlsConnect({
        host: target.endpointHost, port: target.port,
        // An IP literal has no SNI name; a name gets one so its certificate is checked against it.
        servername: target.endpointHost.includes(":") || /^[0-9.]+$/.test(target.endpointHost) ? "" : target.endpointHost,
        ca: trustRoots(credential.caPem),
        rejectUnauthorized: true,
      }, () => {
        if (settled) { socket.destroy(); return; }
        try {
          if (!socket.authorized) return fail("tls", "The Runtime's certificate was not issued by the saved CA");
          const leaf = socket.getPeerCertificate();
          // Node returns an object with no `raw` when the peer showed no certificate.
          if (!leaf?.raw?.length) return fail("leaf", "The Runtime presented no leaf certificate");
          const presented = leaf.fingerprint256.replaceAll(":", "").toLowerCase();
          if (presented !== target.leafSha256) return fail("leaf", "The Runtime presented a different certificate than the one installed");
          settled = true;
          resolve(socket);
        } catch (error) {
          fail("tls", error instanceof Error ? error.message : "The Runtime's TLS identity could not be read");
        }
      });
    } catch (error) {
      if (error instanceof RuntimeProbeError) return fail(error.reason, error.message);
      return fail("tls", "The Runtime's TLS identity could not be verified");
    }
    socket.setTimeout(probeTimeoutMs, () => fail("unreachable", "The Runtime did not answer in time"));
    socket.once("error", (error: NodeJS.ErrnoException & { code?: string }) => {
      // By error code, because socket state cannot tell these apart: measured, a refused connection, a
      // peer that hangs up mid-handshake and an untrusted certificate all leave the same `connecting`
      // and `authorized` behind. Only the code says whether a certificate was ever there to refuse.
      if (isCertificateError(error.code ?? "")) {
        return fail("tls", "The Runtime's certificate could not be verified against the saved CA");
      }
      return fail("unreachable", "The Runtime could not be reached");
    });
    socket.once("close", () => fail("unreachable", "The Runtime closed the connection"));
  });
}

/**
 * One HTTP request on a verified socket. The caller opened it, the caller closes it.
 *
 * `createConnection` with NO `agent` is the one combination in which Node uses the socket it is handed
 * and nothing else. `agent: false` makes Node build a fresh agent and dial again, which would send the
 * token down a connection that was never checked. `ClientRequest`'s own comment says so: "agent will not
 * be used when createConnection is provided". No agent owns the socket, so it is never pooled or reused.
 */
function exchange(socket: TLSSocket, method: "GET" | "POST", path: string, body?: string): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    let done = false;
    const fail = (reason: RuntimeProbeFailure, detail: string) => {
      if (done) return;
      done = true;
      reject(new RuntimeProbeError(reason, detail));
    };
    let req: ReturnType<typeof httpsRequest>;
    try {
      req = httpsRequest({ createConnection: () => socket, method, path,
        headers: { Accept: DEVICE_HTTP_BINDING.response_media_type, ...(body === undefined ? {}
          : { "Content-Type": DEVICE_HTTP_BINDING.request_media_type, "Content-Length": Buffer.byteLength(body) }) } }, res => {
        const status = res.statusCode ?? 0;
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          if (done) return;
          size += chunk.length;
          if (size > maxResponseBytes) { res.destroy(); fail("response", "The Runtime's answer was too large"); return; }
          chunks.push(chunk);
        });
        res.once("error", () => fail("response", "The Runtime's answer could not be read"));
        res.once("aborted", () => fail("response", "The Runtime's answer was cut short"));
        res.once("end", () => {
          if (done) return;
          done = true;
          resolve({ status, text: Buffer.concat(chunks).toString("utf8") });
        });
      });
    } catch { return fail("response", "The request could not be formed"); }
    req.once("error", () => fail("unreachable", "The Runtime connection failed"));
    if (body === undefined) req.end(); else req.end(body);
  });
}

/** One request on one freshly verified connection; the connection is closed whatever the outcome. */
async function onVerifiedConnection<T>(target: RuntimeProbeTarget, credential: RuntimeProbeCredential,
  send: (socket: TLSSocket) => Promise<T>): Promise<T> {
  const socket = await verifiedConnection(target, credential);
  try { return await send(socket); }
  finally { socket.destroy(); }
}

function parseJson(text: string): unknown {
  try { return JSON.parse(text); } catch { throw new RuntimeProbeError("response", "The Runtime returned no JSON"); }
}

/**
 * The anonymous identity a Device publishes, held to its three facts and to the protocol version expected.
 *
 * The version is read BEFORE the identity is validated as a whole, because the identity contract fixes
 * `protocol_version` to this build's own: a Device announcing another version fails that check, and
 * reporting it as a malformed identity would hide the one fact that matters — it is a Runtime this
 * product cannot talk to, which is an upgrade's job, not a broken installation.
 */
function readIdentity(status: number, text: string, expectedProtocol: number): { deviceId: string; runtimeInstanceId: string; protocolVersion: number } {
  if (status !== DEVICE_HTTP_BINDING.device_response_http_status) {
    throw new RuntimeProbeError("identity", "The Runtime did not publish its identity");
  }
  const announced = parseJson(text);
  const version = (announced as { protocol_version?: unknown } | null)?.protocol_version;
  if (Number.isInteger(version) && version !== expectedProtocol) {
    throw new RuntimeProbeError("protocol", "The Runtime speaks another protocol version");
  }
  try { assertDeviceIdentity(announced); } catch { throw new RuntimeProbeError("identity", "The Runtime's identity was malformed"); }
  const { device_id, runtime_instance_id } = announced;
  return { deviceId: device_id, runtimeInstanceId: runtime_instance_id, protocolVersion: expectedProtocol };
}

/**
 * `POST /v1/device` for `capabilities`, built and checked by the protocol client: a valid Device request,
 * and a reply bound to it by request id, request fingerprint and instance. The transport is a connection
 * that was verified before this function was entered, so the token only ever leaves on that connection.
 *
 * A Device that refuses the credential answers a well-formed rejection rather than failing the exchange,
 * so the refusal is read off the reply and reported as the credential failure it is.
 */
async function authenticatedCapabilities(socket: TLSSocket, target: RuntimeProbeTarget, credential: RuntimeProbeCredential,
  runtimeInstanceId: string): Promise<DeviceFacts> {
  const dispatch = async (request: unknown): Promise<unknown> => {
    const reply = await exchange(socket, "POST", DEVICE_HTTP_BINDING.request_path, canonicalJson(request));
    if (reply.status !== DEVICE_HTTP_BINDING.device_response_http_status) {
      throw new RuntimeProbeError("capabilities", "The Runtime did not accept the capability request");
    }
    const value = parseJson(reply.text);
    // The credential verdict is the one fact worth naming: every other refusal is reported by its code.
    if (value && typeof value === "object" && (value as { state?: unknown }).state === "rejected"
      && (value as { error?: { code?: unknown } }).error?.code === "CREDENTIAL_INVALID") {
      throw new RuntimeProbeError("credential", "The Runtime did not accept the saved credential");
    }
    return value;
  };
  const client = new DeviceRequestClient({ stableDeviceId: target.deviceId, credential: credential.token,
    authorizationContext: { kind: "direct_device", authorization_context_id: newRequestId() }, dispatch,
    // Ties the reply to the instance the identity read named: a restart between the two is refused.
    expectedRuntimeInstanceId: runtimeInstanceId });
  let facts: DeviceFacts;
  try {
    facts = await client.capabilities();
  } catch (error) {
    if (error instanceof RuntimeProbeError) throw error;
    // The client rejects a reply that names another request, another Device or another instance, and one
    // the Device refused for any reason other than the credential.
    const code = error instanceof DeviceContractError ? error.code : "";
    throw new RuntimeProbeError(code === "RUNTIME_INSTANCE_MISMATCH" ? "instance" : "capabilities",
      "The Runtime's authenticated answer did not confirm the started instance");
  }
  if (facts.device_id !== target.deviceId || facts.runtime_instance_id !== runtimeInstanceId
    || facts.protocol_version !== DEVICE_PROTOCOL_VERSION) {
    throw new RuntimeProbeError("instance", "The Runtime's authenticated facts describe another instance");
  }
  if (typeof facts.shell !== "string" || !facts.shell.trim()) {
    throw new RuntimeProbeError("capabilities", "The Runtime offers no shell");
  }
  return facts;
}

/**
 * Confirm the Runtime at `target`: the anonymous identity, then the authenticated capability read. Each
 * on its own connection, each connection verified against the saved CA and the installed leaf first.
 */
export async function probeRuntime(target: RuntimeProbeTarget, credential: RuntimeProbeCredential): Promise<RuntimeProbeResult> {
  if (!isDigest(target.leafSha256)) throw new RuntimeProbeError("leaf", "The remote script reported no usable leaf fingerprint");
  if (typeof credential?.token !== "string" || !credential.token) throw new RuntimeProbeError("credential", "The saved credential is unavailable");
  const identity = await onVerifiedConnection(target, credential, socket => exchange(socket, "GET", DEVICE_HTTP_BINDING.identity_path));
  const facts = readIdentity(identity.status, identity.text, DEVICE_PROTOCOL_VERSION);
  if (facts.deviceId !== target.deviceId) throw new RuntimeProbeError("identity", "The Runtime at this address is another Device");
  await onVerifiedConnection(target, credential, socket => authenticatedCapabilities(socket, target, credential, facts.runtimeInstanceId));
  return { deviceId: facts.deviceId, runtimeInstanceId: facts.runtimeInstanceId,
    protocolVersion: facts.protocolVersion, leafSha256: target.leafSha256 };
}

/** Lower-case hex, no colons: how a leaf fingerprint is written everywhere in this product. */
export function leafSha256Of(pem: string): string {
  return createHash("sha256").update(new X509Certificate(pem).raw).digest("hex");
}
