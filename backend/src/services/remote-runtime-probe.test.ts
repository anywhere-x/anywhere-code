/**
 * The product's own start/upgrade confirmation, against two peers.
 *
 * WHAT IS REAL. `probeRuntime` in `remote-runtime-probe.ts`, in full: the TLS connection, the CA check,
 * the leaf comparison before the first byte, both requests, and every refusal. The protocol client is
 * the SDK's.
 *
 * TWO PEERS, FOR TWO DIFFERENT QUESTIONS.
 *   · the real Device binary (`startRustHttpsDevice`): does the probe work against the thing it will
 *     actually meet — its one-request-per-connection listener, its real identity and capability replies,
 *     its real credential check;
 *   · a scripted TLS server: what EXACTLY crossed each connection. Only a peer the test writes can show
 *     that the token was on the second connection and not the first, or answer the two connections with
 *     two different instances.
 *
 * Every negative control asserts the REASON it was refused, not merely that it was: a check is proved by
 * its own failure, never by some other check happening to refuse first.
 */
import { execFileSync } from "node:child_process";
import { createHash, X509Certificate } from "node:crypto";
import fs from "node:fs";
import { createServer, type Server as HttpsServer, type IncomingMessage, type ServerResponse } from "node:https";
import path from "node:path";
import { DEVICE_PROTOCOL_VERSION, requestFingerprint } from "@anywhere-x/device-protocol";
import { describe, expect, it } from "vitest";
import { startRustHttpsDevice } from "../../test-fixtures/rust-backend";
import { leafSha256Of, probeRuntime, RuntimeProbeError, type RuntimeProbeCredential, type RuntimeProbeFailure,
  type RuntimeProbeTarget } from "./remote-runtime-probe";

const token = "dc1_" + "s".repeat(43);

/** A one-day CA and a leaf it signed for 127.0.0.1, the shape the installer produces. */
function certificateAuthority(directory: string, label: string): { caPem: string; leaf: { cert: string; key: string } } {
  const config = `${label}.cnf`;
  fs.writeFileSync(path.join(directory, config), `[req]
distinguished_name=dn
[dn]
[ca]
basicConstraints=critical,CA:TRUE
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash
[leaf]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid:always
subjectAltName=IP:127.0.0.1
`);
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: directory, stdio: "pipe" });
  const key = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-pkeyopt", "ec_param_enc:named_curve", "-nodes"];
  openssl("req", "-new", "-x509", ...key, "-days", "1", "-sha256", "-config", config, "-extensions", "ca",
    "-subj", `/CN=${label} CA`, "-keyout", `${label}.ca.key`, "-out", `${label}.ca.pem`);
  openssl("req", "-new", ...key, "-config", config, "-subj", `/CN=${label} leaf`, "-keyout", `${label}.leaf.key`, "-out", `${label}.leaf.csr`);
  openssl("x509", "-req", "-in", `${label}.leaf.csr`, "-CA", `${label}.ca.pem`, "-CAkey", `${label}.ca.key`, "-CAcreateserial",
    "-days", "1", "-sha256", "-extfile", config, "-extensions", "leaf", "-out", `${label}.leaf.pem`);
  const read = (name: string) => fs.readFileSync(path.join(directory, name), "utf8");
  return { caPem: read(`${label}.ca.pem`), leaf: { cert: read(`${label}.leaf.pem`), key: read(`${label}.leaf.key`) } };
}

/** How a probe ended: the reason it was refused, or "confirmed". */
async function outcome(target: RuntimeProbeTarget, credential: RuntimeProbeCredential): Promise<RuntimeProbeFailure | "confirmed"> {
  return probeRuntime(target, credential).then(() => "confirmed", (error: RuntimeProbeError) => {
    expect(error).toBeInstanceOf(RuntimeProbeError);
    return error.reason;
  });
}

describe("the probe against the real Device binary", () => {
  it("confirms a started Runtime by its identity, its credential and the leaf it presents", async () => {
    const directory = fs.mkdtempSync("/tmp/aw-probe-real-");
    const authority = certificateAuthority(directory, "probe"), stranger = certificateAuthority(directory, "other");
    const workspace = path.join(directory, "workspace"); fs.mkdirSync(workspace);
    const runtime = await startRustHttpsDevice(directory, "probe.device.1", token, authority.leaf, 0, workspace);
    try {
      const target: RuntimeProbeTarget = { endpointHost: "127.0.0.1", port: Number(runtime.address.port),
        leafSha256: leafSha256Of(authority.leaf.cert), deviceId: "probe.device.1" };
      const confirmed = await probeRuntime(target, { token, caPem: authority.caPem });
      expect(confirmed).toEqual({ deviceId: "probe.device.1", runtimeInstanceId: expect.any(String),
        protocolVersion: DEVICE_PROTOCOL_VERSION, leafSha256: target.leafSha256 });
      // The instance the anonymous identity published is the one the authenticated read was bound to.
      expect(confirmed.runtimeInstanceId).not.toBe("");
      const good = { token, caPem: authority.caPem };
      const controls: Array<[string, RuntimeProbeTarget, RuntimeProbeCredential, RuntimeProbeFailure]> = [
        ["a leaf that is not the installed one", { ...target, leafSha256: "0".repeat(64) }, good, "leaf"],
        ["a leaf fingerprint that is not a digest", { ...target, leafSha256: "not-a-digest" }, good, "leaf"],
        ["another Device at the address", { ...target, deviceId: "probe.device.2" }, good, "identity"],
        ["a token the Device was not given", target, { ...good, token: "dc1_" + "x".repeat(43) }, "credential"],
        ["no token at all", target, { ...good, token: "" }, "credential"],
        ["a CA that did not issue the leaf", target, { ...good, caPem: stranger.caPem }, "tls"],
        ["nothing listening", { ...target, port: 1 }, good, "unreachable"],
      ];
      for (const [name, probeTarget, credential, reason] of controls) {
        expect(await outcome(probeTarget, credential), name).toBe(reason);
      }
    } finally { await runtime.stop(); fs.rmSync(directory, { recursive: true, force: true }); }
  }, 30_000);
});

/** What one TLS connection carried, in order, as a scripted peer saw it. */
interface Seen { method?: string; path?: string; authorization?: string; body: string }

/**
 * A TLS server the test scripts: one request per connection, like the Device, and every connection
 * answered by `reply(nth, request)`.
 */
async function scriptedPeer(leaf: { cert: string; key: string }, reply: (nth: number, request: IncomingMessage, body: string) => unknown) {
  const seen: Seen[] = [];
  const server: HttpsServer = createServer({ key: leaf.key, cert: leaf.cert }, (request, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => { body += chunk; });
    request.on("end", () => {
      const nth = seen.push({ method: request.method, path: request.url, authorization: request.headers.authorization, body }) - 1;
      const value = reply(nth, request, body);
      // `{ raw }` sends the text as it stands, so a test can answer with something that is not JSON.
      const raw = typeof value === "object" && value !== null && "raw" in value ? String((value as { raw: string }).raw) : undefined;
      response.writeHead(value === undefined ? 404 : 200, { "content-type": "application/json", connection: "close" });
      response.end(value === undefined ? "" : raw ?? JSON.stringify(value));
    });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); }); });
  return { port: (server.address() as { port: number }).port, seen,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections?.(); server.close(() => resolve()); }) };
}

/**
 * A well-formed Device capability reply for `request`, naming `instance`. It is what the protocol
 * client insists on: the request's own id, its fingerprint, and a clock sample owned by that request
 * and that instance. A scripted peer that answered any other way would be refused for the shape of its
 * answer rather than for the fact under test.
 */
function capabilitiesReply(request: Record<string, unknown>, instance: string) {
  const { request_id } = request as { request_id: string };
  const facts = {
    protocol_version: DEVICE_PROTOCOL_VERSION, device_id: "scripted.device.1", runtime_instance_id: instance,
    runtime_version: "scripted", os: "linux", arch: "x86_64", shell: "/bin/sh",
    directories: { home: "/tmp" },
    directory_status: { home: "available", tmp: "missing", desktop: "unsupported", downloads: "unsupported",
      documents: "missing", pictures: "unknown", music: "error", movies: "unsupported" },
    sandbox: "none", sandbox_reason: "scripted peer",
    scan_no_follow_symlinks: true, request_dedupe: false,
    admission_clock: { domain: "device_runtime_monotonic", clock_id: "clock-" + instance, sample_id: "sample-" + request_id,
      runtime_instance_id: instance, probe_request_id: request_id, device_sent_at: new Date().toISOString(),
      sample_expires_at: new Date(Date.now() + 330_000).toISOString(), precision_ms: 1, max_rate_error_ppm: 1000,
      default_admission_horizon_ms: 30000, max_admission_horizon_ms: 300000 },
  };
  return { device_id: "scripted.device.1", runtime_instance_id: instance, request_id, operation: "capabilities",
    request_fingerprint: requestFingerprint(request), state: "completed", result: facts };
}

describe("what the probe puts on the wire, as a scripted peer sees it", () => {
  it("sends the token on the second connection only, after that connection's peer proved the installed leaf", async () => {
    const directory = fs.mkdtempSync("/tmp/aw-probe-scripted-");
    const authority = certificateAuthority(directory, "wire");
    const peer = await scriptedPeer(authority.leaf, (nth, _request, body) => nth === 0
      ? { protocol_version: DEVICE_PROTOCOL_VERSION, device_id: "scripted.device.1", runtime_instance_id: "instance-1" }
      : capabilitiesReply(JSON.parse(body), "instance-1"));
    try {
      const target: RuntimeProbeTarget = { endpointHost: "127.0.0.1", port: peer.port, leafSha256: leafSha256Of(authority.leaf.cert),
        deviceId: "scripted.device.1" };
      expect(await probeRuntime(target, { token, caPem: authority.caPem })).toMatchObject({ runtimeInstanceId: "instance-1" });
      // Two connections, as the Device requires: the anonymous identity, then the authenticated read.
      expect(peer.seen.map(({ method, path }) => `${method} ${path}`)).toEqual(["GET /v1/device/identity", "POST /v1/device"]);
      // The token is nowhere on the first connection — not in a header, not in a body.
      expect(peer.seen[0]).toMatchObject({ method: "GET", body: "" });
      expect(JSON.stringify(peer.seen[0])).not.toContain(token);
      // It is in the second request's own authorization envelope, as the contract defines, and nowhere else.
      expect(peer.seen[1]).toMatchObject({ method: "POST" });
      expect(peer.seen[1]?.authorization).toBeUndefined();
      const second = JSON.parse(peer.seen[1]?.body ?? "null") as { operation?: string; authorization?: { device_auth?: { credential?: string } };
        params?: unknown };
      expect(second.operation).toBe("capabilities");
      expect(second.authorization?.device_auth?.credential).toBe(token);
      expect(JSON.stringify(second.params)).not.toContain(token);
    } finally { await peer.close(); fs.rmSync(directory, { recursive: true, force: true }); }
  }, 30_000);

  it("refuses a Runtime that changed instance between the identity read and the authenticated read", async () => {
    const directory = fs.mkdtempSync("/tmp/aw-probe-scripted-");
    const authority = certificateAuthority(directory, "swap");
    // The identity says instance-1; the authenticated answer, on the next connection, says instance-2 —
    // what a restart between the two connections looks like from the product's side.
    const peer = await scriptedPeer(authority.leaf, (nth, _request, body) => nth === 0
      ? { protocol_version: DEVICE_PROTOCOL_VERSION, device_id: "scripted.device.1", runtime_instance_id: "instance-1" }
      : capabilitiesReply(JSON.parse(body), "instance-2"));
    try {
      const target: RuntimeProbeTarget = { endpointHost: "127.0.0.1", port: peer.port, leafSha256: leafSha256Of(authority.leaf.cert),
        deviceId: "scripted.device.1" };
      expect(await outcome(target, { token, caPem: authority.caPem })).toBe("instance");
      // The token did reach the peer on the second connection — the refusal is about the instance, not
      // about the credential, and it must not be mistaken for one.
      expect(peer.seen).toHaveLength(2);
    } finally { await peer.close(); fs.rmSync(directory, { recursive: true, force: true }); }
  }, 30_000);

  it("never sends the token when the leaf is wrong, even though everything else would have passed", async () => {
    const directory = fs.mkdtempSync("/tmp/aw-probe-scripted-");
    const authority = certificateAuthority(directory, "guard");
    const peer = await scriptedPeer(authority.leaf, () => ({ protocol_version: DEVICE_PROTOCOL_VERSION, device_id: "scripted.device.1",
      runtime_instance_id: "instance-1" }));
    try {
      const target: RuntimeProbeTarget = { endpointHost: "127.0.0.1", port: peer.port, leafSha256: createHash("sha256").update("another leaf").digest("hex"),
        deviceId: "scripted.device.1" };
      expect(await outcome(target, { token, caPem: authority.caPem })).toBe("leaf");
      // The refusal happened in the handshake: the peer was never asked anything.
      expect(peer.seen).toEqual([]);
    } finally { await peer.close(); fs.rmSync(directory, { recursive: true, force: true }); }
  }, 30_000);

  it("names a Device that will not publish a usable identity, or speaks another protocol", async () => {
    const directory = fs.mkdtempSync("/tmp/aw-probe-scripted-");
    const authority = certificateAuthority(directory, "shape");
    const targetFor = (port: number): RuntimeProbeTarget => ({ endpointHost: "127.0.0.1", port, leafSha256: leafSha256Of(authority.leaf.cert),
      deviceId: "scripted.device.1" });
    const identity = { protocol_version: DEVICE_PROTOCOL_VERSION, device_id: "scripted.device.1", runtime_instance_id: "instance-1" };
    const cases: Array<[string, unknown, RuntimeProbeFailure]> = [
      ["an identity without an instance", { ...identity, runtime_instance_id: "" }, "identity"],
      ["an identity that is not JSON", { raw: "<html>not json</html>" }, "response"],
      ["a newer protocol", { ...identity, protocol_version: DEVICE_PROTOCOL_VERSION + 1 }, "protocol"],
    ];
    for (const [name, value, reason] of cases) {
      const peer = await scriptedPeer(authority.leaf, (_nth, request) => request.method === "GET" ? value
        : capabilitiesReply(JSON.parse("{"), "instance-1"));
      try {
        expect(await outcome(targetFor(peer.port), { token, caPem: authority.caPem }), name).toBe(reason);
        // No identity worth trusting means the authenticated read is never begun: the token never leaves.
        expect(peer.seen, name).toHaveLength(1);
      } finally { await peer.close(); }
    }
    fs.rmSync(directory, { recursive: true, force: true });
  }, 30_000);
});
