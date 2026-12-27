/**
 * The five remote-management functions of `ssh-device-transport.ts` over a REAL SSH transport, against a
 * host that stands in for the remote scripts.
 *
 * WHAT RUNS FOR REAL. `connectSsh`: the ssh2 client, the host-key pin, the password authentication. And on
 * the product side of every management call: the `exec` request the product composes — the whole script
 * text, the script's name as `$0`, its arguments, the fixed environment — the JSON on stdin, the bounded
 * stdout, the stderr kept as a diagnosis, the exit-status mapping, and the product's own HTTPS
 * confirmation of a start or an upgrade. Nothing on the product side is replaced and the product source
 * gets no test-only hook: a Client is pinned by completing `connectSsh`, or not at all.
 *
 * WHAT STANDS IN. The remote scripts. The server never runs a shell: it reads which script the product
 * asked for, records the arguments and the stdin it was handed, and answers as the test instructs. The
 * scripts' own correctness is the script suite's to prove; what is proved here is that the product sends
 * the right script with the right input and reads the answer honestly — including when the answer is a
 * refusal, a malformed reply, or no reply at all.
 *
 * WHY THE SCRIPT TEXT IS A STAND-IN TOO. The registry is mocked with one unmistakable placeholder per
 * script name. This suite is about what the product does with whatever text the registry hands it — it
 * sends that text, under that name, with those arguments — and not about what the scripts say, which is
 * the script suite's to prove. A placeholder keeps that boundary exact: a change to a script cannot make
 * one of these cases pass or fail, and a placeholder on the wire is proof that the product added nothing
 * of its own. That the registry holds the real scripts, and that they parse, is checked where the
 * scripts are.
 *
 * THE HTTPS CONFIRMATION. A start and an upgrade are only successful once the product has asked the
 * Runtime, at the address the product will use, who it is and whether it honours the saved token. That
 * peer is a small scripted HTTPS server here, with a certificate the test's own CA issued, so the
 * confirmation's success path and each of its refusals are exercised for real. The protocol details of
 * the probe itself are covered against the real Device binary in `remote-runtime-probe.test.ts`.
 */
import { execFile, execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, X509Certificate } from "node:crypto";
import fs from "node:fs";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEVICE_PROTOCOL_VERSION, requestFingerprint } from "@anywhere-x/device-protocol";
import { Client, Server, utils, type Connection } from "ssh2";
import { promisify } from "node:util";

import { afterEach, describe, expect, it, vi } from "vitest";
import { parseRemoteScriptRequest } from "../test-utils/remote-script-request";
import { connectSsh, installRustManualHttpsRuntime, startRustManualHttpsRuntime, stopRustManualHttpsRuntime,
  uninstallRustManualHttpsRuntime, upgradeRustManualHttpsRuntime, type RustDeviceArtifact } from "./ssh-device-transport";

/** One unmistakable stand-in per script, so a test can tell which text reached the host. */
const placeholder = (name: string) => `: anywhere-device-${name} STAND-IN; not the real script\nexit 0\n`;
vi.mock("./remote-device-scripts-registry", async original => {
  const real = await original<typeof import("./remote-device-scripts-registry")>();
  return { ...real, remoteScript: (name: real.RemoteScriptName) => placeholder(name) };
});

const run = promisify(execFile);
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const token = "dc1_" + "a".repeat(43);
const tokenSha256 = sha(token);
const caSha256 = "c".repeat(64);
const leafSha256 = "d".repeat(64);
const requestArtifact: RustDeviceArtifact = {
  archive: "", digest: "a".repeat(64), minimumGlibc: "2.28",
  devicePath: "bin/anywhere-device", deviceSha256: "b".repeat(64),
};
const previousArtifact = { artifactDigest: "e".repeat(64), deviceSha256: "f".repeat(64), protocolVersion: DEVICE_PROTOCOL_VERSION };

const scratches = new Set<string>();
const servers: Array<{ server: Server; sockets: Set<Connection> }> = [];
const httpsServers: HttpsServer[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const { server, sockets } of servers) {
    for (const socket of sockets) socket.end();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  servers.length = 0;
  for (const server of httpsServers) { server.closeAllConnections?.(); await new Promise<void>((resolve) => server.close(() => resolve())); }
  httpsServers.length = 0;
  for (const dir of scratches) await rm(dir, { recursive: true, force: true });
  scratches.clear();
});

/** What one exec asked for, as the stand-in host read it. */
interface Seen { script: string; args: string[]; stdin: string; rootRisk: boolean; text: string }

/** How the stand-in host answers one script. */
interface Answer { exit: number; stdout: string; stderr?: string; /** Drop the connection instead of answering. */ drop?: boolean }

/**
 * A stand-in for the remote host: a real ssh2 server whose every exec is read, not run.
 *
 * Each exec is parsed for the script the product named, its arguments and its environment, its stdin is
 * collected to EOF, and then the answer the test set for that script is written back. A script with no
 * answer is refused, so a request the test did not plan is never quietly answered.
 */
async function scriptHost(password: string) {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "pkcs1", format: "pem" } });
  const key = utils.parseKey(privateKey);
  if (key instanceof Error || Array.isArray(key)) throw new Error("Could not construct the fixture host key");
  const hostKeyFingerprint = "SHA256:" + createHash("sha256").update(key.getPublicSSH()).digest("base64").replace(/=+$/, "");
  const sockets = new Set<Connection>();
  const seen: Seen[] = [];
  const plans = new Map<string, Answer | Answer[]>();
  /** The exec's command text, in arrival order, for the tests that assert on the request itself. */
  const commands: string[] = [];
  /** Readiness, one per exec, for the tests that must act while a script is still "running". */
  const arrived: Array<Promise<void>> = [];
  let onExec: ((index: number) => void) | undefined;
  const server = new Server({ hostKeys: [privateKey] }, (client) => {
    sockets.add(client);
    client.on("error", () => undefined);
    client.once("close", () => sockets.delete(client));
    client.on("authentication", (ctx) => {
      if (ctx.method !== "password") { ctx.reject(["password"]); return; }
      if (ctx.username === "fixture" && ctx.password === password) ctx.accept();
      else ctx.reject(["password"]);
    });
    client.on("session", (accept) => accept().on("exec", (open, reject, info) => {
      commands.push(info.command);
      const index = commands.length - 1;
      // The exec is `/usr/bin/env -i "HOME=$HOME" ["ANYWHERE_ACCEPT_ROOT_RISK=1"] /bin/sh -c '<text>' <name> <args…>`.
      // It is parsed, never evaluated: the host reads what the product said, it does not run it.
      // The port lookup is the product's own read-only query, not a script. It is answered as a free port
      // and recorded, so a test can still insist that an install asked before it wrote anything.
      const probe = /^set -u\nport=(\d+)\n/.exec(info.command);
      if (probe) {
        const channel = open();
        channel.once("end", () => { seen.push({ script: "port-probe", args: [probe[1]!], stdin: "", rootRisk: false, text: "" }); channel.exit(0); channel.end(); });
        channel.resume(); return;
      }
      const parsed = parseRemoteScriptRequest(info.command);
      const plan = plans.get(parsed?.script ?? "");
      const answer = Array.isArray(plan) ? (plan.length > 1 ? plan.shift()! : plan[0]!) : plan;
      if (!parsed || !answer) { reject(); return; }
      const channel = open();
      const received: Buffer[] = [];
      const record = () => seen.push({ ...parsed, stdin: Buffer.concat(received).toString("utf8") });
      if (answer.drop) {
        // The connection goes with the script "running": no status will ever arrive.
        channel.on("data", (chunk: Buffer) => received.push(chunk));
        if (answer.stdout) channel.stdout.write(answer.stdout);
        for (const socket of sockets) ((socket as unknown as { _sock?: { destroy(): void } })._sock ?? (socket as unknown as { destroy(): void })).destroy();
        record(); onExec?.(index); return;
      }
      channel.on("data", (chunk: Buffer) => received.push(chunk));
      channel.once("end", () => {
        record(); onExec?.(index);
        if (answer.stderr) channel.stderr.write(answer.stderr);
        if (answer.stdout) channel.stdout.write(answer.stdout);
        channel.exit(answer.exit); channel.end();
      });
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push({ server, sockets });
  return {
    seen, commands,
    config: { host: "127.0.0.1", port: (server.address() as { port: number }).port, username: "fixture" },
    hostKeyFingerprint,
    /** Set how `script` answers; an array answers successive calls in order, then keeps repeating the last. */
    answer: (script: string, ...answers: Array<Answer>) => { plans.set(script, answers.length === 1 ? answers[0]! : answers); },
    /** Observe each exec as it arrives, by its index in `commands`. */
    onExec: (handler: (index: number) => void) => { onExec = handler; },
  };
}
type Host = Awaited<ReturnType<typeof scriptHost>>;

/** Complete the real `connectSsh` handshake against the server: a pinned, authenticated Client. */
function connect(server: Host, password: string) {
  return connectSsh({ ...server.config, host_key_fingerprint: server.hostKeyFingerprint }, password, new AbortController().signal);
}
const code = (error: unknown) => (error as { code?: string }).code;

/** Poll a cheap in-process fact until it holds or the deadline passes; never a fixed sleep. */
async function until(fact: () => boolean, what: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!fact()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for " + what);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

// ---- the scripted Runtime the product's confirmation talks to ----

/** A one-day CA and a leaf it signed for 127.0.0.1. */
function authority(directory: string) {
  const config = "cnf";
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
    "-subj", "/CN=fixture CA", "-keyout", "ca.key", "-out", "ca.pem");
  openssl("req", "-new", ...key, "-config", config, "-subj", "/CN=fixture leaf", "-keyout", "leaf.key", "-out", "leaf.csr");
  openssl("x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-days", "1", "-sha256",
    "-extfile", config, "-extensions", "leaf", "-out", "leaf.pem");
  const read = (name: string) => fs.readFileSync(path.join(directory, name), "utf8");
  const cert = read("leaf.pem");
  return { caPem: read("ca.pem"), leaf: { cert, key: read("leaf.key") }, leafSha256: createHash("sha256").update(new X509Certificate(cert).raw).digest("hex") };
}

/** What the scripted Runtime is told to do: who it says it is, and whose token it honours. */
interface RuntimeBehaviour { deviceId?: string; instance?: string; protocolVersion?: number; acceptToken?: string }

/**
 * A Runtime the product's confirmation can talk to: one request per connection, as the real Device
 * serves them, an anonymous identity and an authenticated capability read.
 */
async function runtime(_directory: string, ca: ReturnType<typeof authority>, behaviour: RuntimeBehaviour = {}) {
  const b = { deviceId: "fixture.1", instance: "inst-1", protocolVersion: DEVICE_PROTOCOL_VERSION, acceptToken: token, ...behaviour };
  const identity = { protocol_version: b.protocolVersion, device_id: b.deviceId, runtime_instance_id: b.instance };
  const server: HttpsServer = createHttpsServer({ key: ca.leaf.key, cert: ca.leaf.cert }, (request: IncomingMessage, response) => {
    let body = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => { body += chunk; });
    request.on("end", () => {
      if (request.method === "GET" && request.url === "/v1/device/identity") { reply(response, identity); return; }
      if (request.method === "POST" && request.url === "/v1/device") {
        const sent = JSON.parse(body) as Record<string, unknown>;
        if ((sent.authorization as { device_auth?: { credential?: string } })?.device_auth?.credential !== b.acceptToken) {
          reply(response, { device_id: b.deviceId, runtime_instance_id: b.instance, request_id: sent.request_id, operation: "capabilities",
            request_fingerprint: requestFingerprint(sent), state: "rejected",
            error: { code: "CREDENTIAL_INVALID", detail: "the bearer is not this Device credential" }, result_certainty: "not_executed" });
          return;
        }
        const facts = { protocol_version: DEVICE_PROTOCOL_VERSION, device_id: b.deviceId, runtime_instance_id: b.instance,
          runtime_version: "fixture", os: "linux", arch: "x86_64", shell: "/bin/sh", directories: { home: "/home/fixture" },
          directory_status: { home: "available", tmp: "missing", desktop: "unsupported", downloads: "unsupported", documents: "missing",
            pictures: "unknown", music: "error", movies: "unsupported" },
          sandbox: "none", sandbox_reason: "fixture", scan_no_follow_symlinks: true, request_dedupe: false,
          admission_clock: { domain: "device_runtime_monotonic", clock_id: "clock", sample_id: "sample-" + String(sent.request_id),
            runtime_instance_id: b.instance, probe_request_id: sent.request_id, device_sent_at: new Date().toISOString(),
            sample_expires_at: new Date(Date.now() + 330_000).toISOString(), precision_ms: 1, max_rate_error_ppm: 1000,
            default_admission_horizon_ms: 30000, max_admission_horizon_ms: 300000 } };
        reply(response, { device_id: b.deviceId, runtime_instance_id: b.instance, request_id: sent.request_id, operation: "capabilities",
          request_fingerprint: requestFingerprint(sent), state: "completed", result: facts });
        return;
      }
      response.writeHead(404); response.end();
    });
  });
  await new Promise<void>((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); }); });
  httpsServers.push(server);
  return { port: (server.address() as { port: number }).port };
}
function reply(response: ServerResponse, value: unknown): void {
  response.writeHead(200, { "content-type": "application/json", connection: "close" });
  response.end(JSON.stringify(value));
}

/** A real CA and a Runtime behind it, so a start or an upgrade can be confirmed for real. */
async function liveRuntime(behaviour: RuntimeBehaviour = {}) {
  const directory = await realpath(await mkdtemp(path.join(tmpdir(), "ssh-rust-manual-ca-")));
  scratches.add(directory);
  const ca = authority(directory);
  const peer = await runtime(directory, ca, behaviour);
  return { ca, caPem: ca.caPem, leafSha256: ca.leafSha256, ...peer };
}

// ---- the answers the scripts give, in the shapes the product reads ----

/** The `start` script's answer. `leaf` is the fingerprint the scripted Runtime really presents, so that a
 *  confirmation which is meant to succeed can: the script's leaf and the peer's are one fact, not two. */
const startedLine = (patch: Record<string, unknown> = {}, leaf: string = leafSha256) => JSON.stringify({ started: true, alreadyRunning: false, pid: 2935194,
  exe: "/home/fixture/.local/share/anywhere-device-runtime/" + requestArtifact.digest + "/bin/anywhere-device", startTime: 52937842, leafSha256: leaf, ...patch }) + "\n";
const receiptFor = (root: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ deviceId: "fixture.1", root, caPem: "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n", autostart: false, ...extra }) + "\n";

/** A certificate's end as openssl prints it for `notAfter`, the way the scripts report it: `Mar  7 12:00:00 2027 GMT`. */
const opensslNotAfter = (daysFromNow: number): string => {
  const d = new Date(Date.now() + daysFromNow * 24 * 60 * 60 * 1000);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()]} ${String(d.getUTCDate()).padStart(2, " ")} `
    + `${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}:${pad(d.getUTCSeconds())} ${d.getUTCFullYear()} GMT`;
};
/**
 * The `status` script's answer, in the shape `status.sh.ts` writes it. A start reads it first, for the leaf's
 * end and for an unfinished renewal; unless a case says otherwise there is no residue and the leaf is nowhere
 * near its end (80 of its 90 days left), so that the start is the one under test and not a renewal.
 */
const statusLine = (patch: Record<string, unknown> = {}, leaf: string = leafSha256) => JSON.stringify({ installed: true, artifactDigest: requestArtifact.digest,
  running: false, process: null, residue: false, residueStage: null, leafSha256: leaf, leafNotAfter: opensslNotAfter(80),
  caNotAfter: opensslNotAfter(3600), ...patch }) + "\n";

const input = { deviceId: "fixture.1", endpointHost: "127.0.0.1", port: 8443, root: "~/.anywhere-code", token };
/** Any well-formed CA: enough for the product to begin a start it will not get to confirm. */
const anyCa = "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n";
const root = "/home/fixture/.anywhere-code";
const target = { deviceId: "fixture.1", root, endpointHost: "127.0.0.1", port: 8443, caSha256, tokenSha256 };
const management = { deviceId: "fixture.1", endpointHost: "127.0.0.1", port: 8443, caSha256, tokenSha256 };

describe("each management call is one whole script: its text, its name, its arguments, and its input on stdin", () => {
  it("install sends `storage` to open the root and then `install`, with the token on stdin and nowhere else", async () => {
    const h = await scriptHost("pw");
    const ssh = await connect(h, "pw");
    h.answer("storage", { exit: 0, stdout: root + "\n" });
    h.answer("install", { exit: 0, stdout: receiptFor(root) });
    const installed = await installRustManualHttpsRuntime(ssh, requestArtifact, input);
    expect(installed).toEqual({ deviceId: "fixture.1", root, caPem: expect.stringContaining("BEGIN CERTIFICATE"), autostart: false,
      artifactDigest: requestArtifact.digest });
    expect(Object.hasOwn(installed, "token")).toBe(false);
    expect(JSON.stringify(installed)).not.toContain(token);
    // The port is asked about first — before anything is written — then the private storage is opened
    // before anything is minted inside it.
    expect(h.seen.map(call => call.script)).toEqual(["port-probe", "storage", "install"]);
    expect(h.seen[0]!.args).toEqual(["8443"]);
    expect(h.commands[0]).not.toContain(token);
    // The user's spelling goes to the host as data, base64-encoded, never spliced into the script.
    const b64 = (text: string) => Buffer.from(text).toString("base64");
    expect(h.seen[1]).toMatchObject({ args: [b64("~/.anywhere-code"), "yes"], stdin: "", rootRisk: false });
    expect(h.seen[2]).toMatchObject({ args: [b64("~/.anywhere-code"), requestArtifact.digest, requestArtifact.deviceSha256], rootRisk: false });
    expect(JSON.parse(h.seen[2]!.stdin)).toEqual({ deviceId: "fixture.1", endpointHost: "127.0.0.1", port: 8443,
      artifactDigest: requestArtifact.digest, token });
    // The exec is the script's own text under the fixed environment, with the script's name as `$0`.
    for (const [index, name] of ["storage", "install"].entries()) {
      expect(h.seen[index + 1]!.text).toBe(placeholder(name));
      expect(h.commands[index + 1]).toBe(`/usr/bin/env -i "HOME=\$HOME" /bin/sh -c '${placeholder(name)}' anywhere-device-${name} `
        + h.seen[index + 1]!.args.map(arg => `'${arg}'`).join(" "));
    }
    // Neither the token nor the user's root, in clear, is anywhere in either request's text.
    for (const command of h.commands) { expect(command).not.toContain(token); expect(command).not.toContain(".anywhere-code"); }
    ssh.destroy();
  }, 30_000);

  it("the root-risk acknowledgement travels as the exact environment variable the scripts check, on every script", async () => {
    const h = await scriptHost("pw");
    const ssh = await connect(h, "pw");
    h.answer("storage", { exit: 0, stdout: root + "\n" });
    h.answer("install", { exit: 0, stdout: receiptFor(root) });
    await installRustManualHttpsRuntime(ssh, requestArtifact, { ...input, acceptRootRisk: true });
    // Every script — the port lookup is not one — carries it.
    expect(h.seen.map(call => [call.script, call.rootRisk])).toEqual([["port-probe", false], ["storage", true], ["install", true]]);
    // And it is the one literal it must be, on each script's own request: `=1`, not merely set.
    const acknowledged = h.commands.filter(command => command.includes("anywhere-device-"));
    expect(acknowledged).toHaveLength(2);
    for (const command of acknowledged) expect(command).toContain('"ANYWHERE_ACCEPT_ROOT_RISK=1" /bin/sh -c');
    // Without the acknowledgement nothing carries it: the variable is never set on the product's own.
    h.seen.length = 0; h.commands.length = 0;
    await installRustManualHttpsRuntime(ssh, requestArtifact, input);
    expect(h.seen.map(call => [call.script, call.rootRisk])).toEqual([["port-probe", false], ["storage", false], ["install", false]]);
    for (const command of h.commands) expect(command).not.toContain("ANYWHERE_ACCEPT_ROOT_RISK");
    ssh.destroy();
  }, 30_000);

  it("a start sends `start`, then confirms the Runtime from here before returning its identity", async () => {
    const live = await liveRuntime();
    const h = await scriptHost("pw");
    const ssh = await connect(h, "pw");
    h.answer("status", { exit: 0, stdout: statusLine({}, live.leafSha256) });
    h.answer("start", { exit: 0, stdout: startedLine({}, live.leafSha256) });
    const proof = await startRustManualHttpsRuntime(ssh, requestArtifact, { ...target, port: live.port }, { token, caPem: live.caPem });
    // Contract §3: no `kind`, no `requestId`, no `requestFingerprint` — the evidence is the Runtime's own answer.
    expect(proof).toEqual({ leafSha256: live.leafSha256, deviceId: "fixture.1", runtimeInstanceId: "inst-1", protocolVersion: DEVICE_PROTOCOL_VERSION });
    for (const gone of ["kind", "requestId", "requestFingerprint", "contractDigest"]) expect(Object.hasOwn(proof, gone)).toBe(false);
    // The leaf's end is read first — that is where a renewal would be decided — and this leaf needs none, so
    // the start is sent exactly as before and nothing else is.
    expect(h.seen.map(call => call.script)).toEqual(["status", "start"]);
    expect(JSON.parse(h.seen[1]!.stdin)).toEqual({ ...management, port: live.port });
    // The status read names the installation the same way, digests and nothing else.
    expect(JSON.parse(h.seen[0]!.stdin)).toEqual({ ...management, port: live.port });
    // Only the digests go to the host; the token is the product's to present over HTTPS, never to send over SSH.
    for (const call of h.seen) expect(call.stdin).not.toContain(token);
    for (const command of h.commands) expect(command).not.toContain(tokenSha256);
    ssh.destroy();
  }, 30_000);

  it("stop is silent: no proof is required and none is looked for", async () => {
    const h = await scriptHost("pw");
    const ssh = await connect(h, "pw");
    h.answer("stop", { exit: 0, stdout: "" });
    await expect(stopRustManualHttpsRuntime(ssh, requestArtifact, target)).resolves.toBeUndefined();
    expect(h.seen.map(call => call.script)).toEqual(["stop"]);
    // A stop that talks has not said the one thing a stop must: that it stopped.
    h.answer("stop", { exit: 0, stdout: startedLine() });
    await expect(stopRustManualHttpsRuntime(ssh, requestArtifact, target))
      .rejects.toMatchObject({ code: "SSH_DEVICE_RUNTIME_STOP_FAILED" });
    ssh.destroy();
  }, 30_000);

  it("uninstall sends `uninstall` and reports what it removed, with no systemd facts", async () => {
    const h = await scriptHost("pw");
    const ssh = await connect(h, "pw");
    h.answer("uninstall", { exit: 0, stdout: "packages=3 private=1\n" });
    const outcome = await uninstallRustManualHttpsRuntime(ssh, requestArtifact, target);
    // Contract §4: packages and the private directory, and nothing about a service or a unit.
    expect(outcome).toEqual({ packages: 3, privateDirectory: true });
    expect(h.seen.map(call => call.script)).toEqual(["uninstall"]);
    const b64 = (text: string) => Buffer.from(text).toString("base64");
    expect(h.seen[0]!.args).toEqual([b64(root), requestArtifact.digest, requestArtifact.deviceSha256]);
    expect(JSON.parse(h.seen[0]!.stdin)).toEqual(management);
    // `packages=<n> private=<0|1>` is read as it stands: a private directory that was not there is not one removed.
    h.answer("uninstall", { exit: 0, stdout: "packages=0 private=0\n" });
    expect(await uninstallRustManualHttpsRuntime(ssh, requestArtifact, target)).toEqual({ packages: 0, privateDirectory: false });
    // A line that is not that shape is not a report of what was removed.
    h.answer("uninstall", { exit: 0, stdout: "unit=1\npkg=1\nprivate=1\n" });
    await expect(uninstallRustManualHttpsRuntime(ssh, requestArtifact, target))
      .rejects.toMatchObject({ code: "SSH_DEVICE_RUNTIME_UNINSTALL_FAILED" });
    ssh.destroy();
  }, 30_000);
});

describe("the receipt and the answers are the product's to verify, never to trust", () => {
  /** One install against a fresh host whose `install` script answers `receipt` (or `receipt(verifiedRoot)`). */
  async function installAnswered(receipt: string | ((verified: string) => string), extra: Record<string, unknown> = {}) {
    const h = await scriptHost("pw");
    const ssh = await connect(h, "pw");
    h.answer("storage", { exit: 0, stdout: root + "\n" });
    h.answer("install", { exit: 0, stdout: typeof receipt === "function" ? receipt(root) : receipt });
    const outcome = await installRustManualHttpsRuntime(ssh, requestArtifact, { ...input, ...extra } as never)
      .then(() => "resolved", (error: { code?: string }) => error.code);
    ssh.destroy();
    return outcome;
  }

  it("compares the receipt's root against the root the host verified, never against the user's spelling", async () => {
    expect(await installAnswered(receiptFor("~/.anywhere-code"))).toBe("SSH_DEVICE_INSTALL_CONFLICT");
    expect(await installAnswered(receiptFor("/elsewhere"))).toBe("SSH_DEVICE_INSTALL_CONFLICT");
    // The directory the user named, spelled the way the HOST verified it, is accepted.
    expect(await installAnswered(receiptFor(root))).toBe("resolved");
    // Another directory on the same account is still a conflict.
    expect(await installAnswered(receiptFor(path.join(root, "..", "other")))).toBe("SSH_DEVICE_INSTALL_CONFLICT");
  }, 60_000);

  it("refuses a receipt that is not exactly the four public facts with autostart false — including one carrying a token", async () => {
    const bad: string[] = [
      receiptFor(root, { token: "dc1_" + "z".repeat(43) }), receiptFor(root, { autostart: true }), receiptFor(root, { deviceId: "other" }),
      receiptFor("/relative", {}), JSON.stringify({ ...JSON.parse(receiptFor(root)), autostart: undefined }) + "\n",
      JSON.stringify([JSON.parse(receiptFor(root))]) + "\n", "", "not json\n",
      JSON.stringify({ deviceId: "fixture.1", root, autostart: false }) + "\n",
      JSON.stringify({ deviceId: "fixture.1", root, caPem: "not a pem", autostart: false }) + "\n",
    ];
    for (const receipt of bad) expect(await installAnswered(receipt), receipt).toBe("SSH_DEVICE_INSTALL_CONFLICT");
  }, 90_000);

  /** A `storage` answer that is not one usable physical path is not a root to install under. */
  it("refuses a verified root that is not a canonical absolute path", async () => {
    for (const storage of ["", "/home/fixture/../etc\n", "/home/fixture/\n", "//home/fixture\n", "relative\n", "/a\n/b\n", "/home/fixture\0\n"]) {
      const h = await scriptHost("pw");
      const ssh = await connect(h, "pw");
      h.answer("storage", { exit: 0, stdout: storage });
      h.answer("install", { exit: 0, stdout: receiptFor(root) });
      const outcome = await installRustManualHttpsRuntime(ssh, requestArtifact, input).then(() => "resolved", (error: { code?: string }) => error.code);
      expect(outcome, JSON.stringify(storage)).toBe("SSH_DEVICE_INSTALL_CONFLICT");
      // The install is never begun on a root the host could not vouch for.
      expect(h.seen.map(call => call.script)).toEqual(["port-probe", "storage"]);
      ssh.destroy();
    }
  }, 60_000);

  /** A start whose script answers `stdout`, which is not a report of a listener the product can act on. */
  async function refusedStartReport(stdout: string) {
    const h = await scriptHost("pw");
    const ssh = await connect(h, "pw");
    h.answer("status", { exit: 0, stdout: statusLine() });
    h.answer("start", { exit: 0, stdout });
    h.answer("stop", { exit: 0, stdout: "" });
    const outcome = await startRustManualHttpsRuntime(ssh, requestArtifact, target, { token, caPem: "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n" })
      .then(() => "resolved", (error: { code?: string; status?: number; retryable?: boolean }) => error.code);
    ssh.destroy();
    return { outcome, scripts: h.seen.map(call => call.script) };
  }

  it("refuses a start report that does not name a listener: a malformed leaf, no pid, a non-numeric field, an extra key", async () => {
    for (const patch of [{ leafSha256: "D".repeat(64) }, { leafSha256: "d".repeat(63) }, { extra: 1 }, { pid: 0 },
      { pid: "2935194" }, { startTime: "52937842" }, { exe: "relative/path" }, { alreadyRunning: true }, { started: "yes" }]) {
      const { outcome, scripts } = await refusedStartReport(startedLine(patch));
      expect(outcome, JSON.stringify(patch)).toBe("SSH_DEVICE_RUNTIME_START_UNCONFIRMED");
      // The host said the listener is up but the product cannot read which one. Rather than leave an
      // unconfirmed listener running, it asks the host to stop — safe, because `stop` checks the process's
      // identity itself and refuses what it cannot vouch for.
      expect(scripts, JSON.stringify(patch)).toEqual(["status", "start", "stop"]);
    }
    for (const stdout of ["", "not json\n", "[1]\n", "null\n"]) {
      const { outcome, scripts } = await refusedStartReport(stdout);
      expect(outcome, stdout).toBe("SSH_DEVICE_RUNTIME_START_UNCONFIRMED");
      expect(scripts, stdout).toEqual(["status", "start", "stop"]);
    }
  }, 90_000);
});

describe("the product refuses before the request, or maps the host's own refusal, without inventing a fallback", () => {
  it("a Client that did not complete the pinned password handshake is refused with HOST_TRUST_REQUIRED and no exec", async () => {
    const h = await scriptHost("pw");
    // A wrong pin: the host key does not match, so connectSsh refuses and never returns a Client.
    await expect(connectSsh({ ...h.config, host_key_fingerprint: "SHA256:" + Buffer.alloc(32, 1).toString("base64") }, "pw", new AbortController().signal))
      .rejects.toMatchObject({ code: "SSH_DEVICE_HOST_KEY_MISMATCH" });
    // A wrong password: no Client either.
    await expect(connect(h, "wrong")).rejects.toMatchObject({ code: "SSH_DEVICE_AUTH_REQUIRED" });
    expect(h.commands).toHaveLength(0);
    // A plain ssh2 Client that completed the handshake on its own is NOT pinned by the product's rule.
    const stranger = new Client();
    await new Promise<void>((resolve, reject) => {
      stranger.once("ready", resolve).once("error", reject).once("close", () => reject(new Error("closed")));
      stranger.connect({ ...h.config, hostVerifier: () => true, password: "pw", username: "fixture", readyTimeout: 10_000 } as never);
    });
    for (const call of [() => installRustManualHttpsRuntime(stranger, requestArtifact, input),
      () => startRustManualHttpsRuntime(stranger, requestArtifact, target, { token, caPem: "" }),
      () => stopRustManualHttpsRuntime(stranger, requestArtifact, target),
      () => uninstallRustManualHttpsRuntime(stranger, requestArtifact, target),
      () => upgradeRustManualHttpsRuntime(stranger, requestArtifact, target, previousArtifact, { token, caPem: "" })]) {
      await expect(call()).rejects.toMatchObject({ code: "SSH_DEVICE_HOST_TRUST_REQUIRED", status: 403 });
    }
    expect(h.commands).toHaveLength(0);
    stranger.destroy();
  }, 30_000);

  it("a malformed input is refused before the request", async () => {
    const h = await scriptHost("pw");
    const ssh = await connect(h, "pw");
    for (const patch of [{ token: "" }, { token: "nope" }, { token: "dc1_" + "a".repeat(42) }, { token: token + "\n" }, { deviceId: "bad id" },
      { port: 0 }, { port: 70000 }, { port: 8443.5 }, { endpointHost: "bad host" }, { root: "relative" }, { root: "~/../escape" }]) {
      await expect(installRustManualHttpsRuntime(ssh, requestArtifact, { ...input, ...patch } as never), JSON.stringify(patch))
        .rejects.toMatchObject({ code: "INVALID_ARGUMENT", status: 400 });
    }
    for (const patch of [{ caSha256: caSha256.toUpperCase() }, { caSha256: "c".repeat(63) }, { tokenSha256: "z".repeat(64) }, { root: "~/x" },
      { root: "/a/../b" }, { root: "/r\\" }, { deviceId: "" }, { endpointHost: "bad host" }, { port: 0 }, { root: root + "/" }, { root: "//" + root.slice(1) }]) {
      await expect(stopRustManualHttpsRuntime(ssh, requestArtifact, { ...target, ...patch } as never), JSON.stringify(patch))
        .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      await expect(startRustManualHttpsRuntime(ssh, requestArtifact, { ...target, ...patch } as never, { token, caPem: "" }), JSON.stringify(patch))
        .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
    // A confirmation without the credential is refused by name, not downgraded to an anonymous look.
    for (const credential of [undefined, { token: "", caPem: "x" }, { token: "nope", caPem: "x" }, { token, caPem: "" }]) {
      await expect(startRustManualHttpsRuntime(ssh, requestArtifact, target, credential as never), JSON.stringify(credential))
        .rejects.toMatchObject({ code: "SSH_DEVICE_RUNTIME_START_UNCONFIRMED", status: 409, retryable: false });
      await expect(upgradeRustManualHttpsRuntime(ssh, requestArtifact, target, previousArtifact, credential as never), JSON.stringify(credential))
        .rejects.toMatchObject({ code: "SSH_DEVICE_RUNTIME_START_UNCONFIRMED" });
    }
    expect(h.commands).toHaveLength(0);
    ssh.destroy();
  }, 30_000);

  it("maps the scripts' exit statuses to the product's vocabulary", async () => {
    // One table for the setup every script shares, since the scripts share one vocabulary of exit codes.
    const cases = [[2, "INVALID_ARGUMENT", 400], [41, "SSH_DEVICE_NOT_INSTALLED", 409], [42, "SSH_DEVICE_TARGET_UNSUPPORTED", 422],
      [46, "SSH_DEVICE_INSTALL_CONFLICT", 409], [47, "SSH_DEVICE_RUNTIME_PORT_IN_USE", 409], [48, "SSH_DEVICE_INSTALL_IN_PROGRESS", 409, true],
      [50, "SSH_DEVICE_RUNTIME_EXISTING_UNVERIFIED", 409], [52, "SSH_DEVICE_INSTALL_PATH_UNSAFE", 422], [53, "SSH_DEVICE_RUST_ARTIFACT_REJECTED", 409],
      [58, "SSH_DEVICE_RUST_ARTIFACT_UNAVAILABLE", 409], [61, "SSH_DEVICE_RUNTIME_UPGRADE_TARGET_MISMATCH", 409],
      [62, "SSH_DEVICE_RUNTIME_UPGRADE_TOKEN_MISMATCH", 409], [65, "SSH_DEVICE_RUNTIME_STORAGE_UNSAFE", 422],
      [68, "SSH_DEVICE_RUNTIME_PREREQUISITES_UNAVAILABLE", 422], [69, "SSH_DEVICE_ACCOUNT_ROOT", 422], [7, "SSH_DEVICE_INSTALL_FAILED", 502, true]] as const;
    for (const [status, expected, http, retryable] of cases) {
      const h = await scriptHost("pw");
      const ssh = await connect(h, "pw");
      h.answer("storage", { exit: status, stdout: "", stderr: "anywhere-device: refused\n" });
      const error = await installRustManualHttpsRuntime(ssh, requestArtifact, input).then(() => undefined, (reason: unknown) => reason);
      expect(error, String(status)).toMatchObject({ code: expected, status: http, ...(retryable ? { retryable } : {}) });
      ssh.destroy();
    }
  }, 90_000);

  it("a refusal carries what the remote said, so the cause can be shown", async () => {
    const h = await scriptHost("pw");
    const ssh = await connect(h, "pw");
    h.answer("stop", { exit: 48, stdout: "", stderr: "anywhere-device: lock\n" });
    await expect(stopRustManualHttpsRuntime(ssh, requestArtifact, target)).rejects.toMatchObject({
      code: "SSH_DEVICE_INSTALL_IN_PROGRESS", detail: "anywhere-device: lock",
    });
    ssh.destroy();
  }, 30_000);

  it("a connection that drops while the script is running: start is UNCONFIRMED (409, not retryable); stop and install are failed", async () => {
    for (const [action, code, status, retryable] of [["start", "SSH_DEVICE_RUNTIME_START_UNCONFIRMED", 409, false],
      ["stop", "SSH_DEVICE_RUNTIME_STOP_FAILED", 502, true], ["install", "SSH_DEVICE_INSTALL_FAILED", 502, true]] as const) {
      const h = await scriptHost("pw");
      const ssh = await connect(h, "pw");
      // The script has started answering; the transport dies before any exit status. A start reads the
      // leaf's end first; that read answers, so it is the start's own script whose connection dies here.
      h.answer("status", { exit: 0, stdout: statusLine() });
      h.answer("start", { exit: 0, stdout: startedLine(), drop: true });
      h.answer("stop", { exit: 0, stdout: "", drop: true });
      h.answer("storage", { exit: 0, stdout: root + "\n", drop: true });
      // A credential the product accepts, so that the start gets as far as sending its script: what is
      // under test is the connection dying, not an input being refused.
      const call = action === "start" ? startRustManualHttpsRuntime(ssh, requestArtifact, target, { token, caPem: anyCa })
        : action === "stop" ? stopRustManualHttpsRuntime(ssh, requestArtifact, target) : installRustManualHttpsRuntime(ssh, requestArtifact, input);
      const error = await call.then(() => undefined, (reason: { code?: string; status?: number; retryable?: boolean }) => reason);
      expect(error, action).toMatchObject({ code, status, retryable });
      // The request did reach the host, and its script began to answer; whether the script finished is
      // exactly what the product cannot know. An install first asks about the port, which is not dropped.
      expect(h.seen.map(call => call.script), action)
        .toEqual(action === "install" ? ["port-probe", "storage"] : action === "start" ? ["status", "start"] : [action]);
    }
  }, 60_000);

  it("a connection that is already gone when the request is made never reaches the host: HOST_TRUST_REQUIRED, nothing ran", async () => {
    const h = await scriptHost("pw");
    const ssh = await connect(h, "pw");
    for (const socket of (h as unknown as { sockets: Set<Connection> }).sockets ?? []) socket.end();
    ssh.destroy();
    await new Promise<void>((resolve) => ssh.once("close", resolve));
    await expect(installRustManualHttpsRuntime(ssh, requestArtifact, input)).rejects.toMatchObject({ code: "SSH_DEVICE_HOST_TRUST_REQUIRED" });
    expect(h.commands).toHaveLength(0);
  }, 30_000);
});

describe("a check the scripts now own is reported by the script's own refusal: never retried, repaired or substituted", () => {
  /**
   * WHAT THESE WERE. The product used to run a shell prelude before every management request, and five
   * cases here proved what that prelude refused: a tampered executable (53), a marker with the wrong
   * bytes (53), a missing package (53), a reserved data root (65), and a HOME that is not the passwd
   * home (68).
   *
   * WHERE THAT WORK WENT. Into the scripts, whole (design B.1, B.2, B.4): the account, tool and root
   * checks, the data-root walk and the package check are theirs now, written once instead of re-sent
   * before each command. Whether a script refuses those five things is the script suite's to prove.
   *
   * WHAT IS STILL THE PRODUCT'S, AND PROVED HERE. That when a script refuses for one of those reasons the
   * product says so in its own vocabulary, sends nothing further, and does not try to fix the host — the
   * behaviour the old cases were really protecting.
   */
  const refusals: Array<[string, "install" | "stop" | "storage", string, number, string, number]> = [
    ["a tampered executable or a marker with the wrong bytes", "install", "install", 53, "SSH_DEVICE_RUST_ARTIFACT_REJECTED", 409],
    ["a missing package", "stop", "stop", 53, "SSH_DEVICE_RUST_ARTIFACT_REJECTED", 409],
    ["a reserved data root (the account's own package store)", "install", "storage", 65, "SSH_DEVICE_RUNTIME_STORAGE_UNSAFE", 422],
    ["a root whose HOME is not the passwd home", "install", "storage", 68, "SSH_DEVICE_RUNTIME_PREREQUISITES_UNAVAILABLE", 422],
  ];

  for (const [what, operation, script, exit, expected, http] of refusals) {
    it(`${what}: ${exit} from ${script}, in the product's own words`, async () => {
      const h = await scriptHost("pw");
      const ssh = await connect(h, "pw");
      // Every script the operation may reach answers as if the host were fine: only the refusal under test
      // stands in the way.
      h.answer("storage", { exit: 0, stdout: root + "\n" });
      h.answer("install", { exit: 0, stdout: receiptFor(root) });
      h.answer("stop", { exit: 0, stdout: "" });
      h.answer(script, { exit, stdout: "", stderr: "anywhere-device: refused\n" });
      const error = await (operation === "install" ? installRustManualHttpsRuntime(ssh, requestArtifact, input)
        : stopRustManualHttpsRuntime(ssh, requestArtifact, target)).then(() => undefined, (reason: unknown) => reason);
      expect(error).toMatchObject({ code: expected, status: http, retryable: false });
      // The refusing script was sent exactly once, and nothing was sent after it.
      expect(h.seen.filter(call => call.script === script)).toHaveLength(1);
      expect(h.seen.at(-1)!.script).toBe(script);
      ssh.destroy();
    }, 30_000);
  }
});

describe("the CA fingerprint the product hands the scripts is the certificate's own", () => {
  it("is X509Certificate.fingerprint256 with every colon removed, lower-cased; the colon form is refused", async () => {
    const directory = await realpath(await mkdtemp(path.join(tmpdir(), "ssh-rust-manual-ca-")));
    scratches.add(directory);
    await run("/usr/bin/openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", path.join(directory, "k.pem"),
      "-subj", "/CN=fixture", "-days", "1", "-sha256", "-out", path.join(directory, "c.pem")]);
    const ca = new X509Certificate(fs.readFileSync(path.join(directory, "c.pem")));
    const hex = ca.fingerprint256.replaceAll(":", "").toLowerCase();
    expect(hex).toMatch(/^[a-f0-9]{64}$/);
    expect(hex).not.toBe(ca.fingerprint256);
    const h = await scriptHost("pw");
    const ssh = await connect(h, "pw");
    h.answer("stop", { exit: 0, stdout: "" });
    await expect(stopRustManualHttpsRuntime(ssh, requestArtifact, { ...target, caSha256: ca.fingerprint256 }))
      .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(h.commands).toHaveLength(0);
    await expect(stopRustManualHttpsRuntime(ssh, requestArtifact, { ...target, caSha256: hex })).resolves.toBeUndefined();
    // The fingerprint crosses to the host as it is, inside the stdin JSON.
    expect(JSON.parse(h.seen[0]!.stdin).caSha256).toBe(hex);
    ssh.destroy();
  }, 30_000);
});

describe("the start is only a success once the product has confirmed the Runtime from here", () => {
  /**
   * One start against a Runtime behaving as told. The script reports the leaf that Runtime really
   * presents unless `reportedLeaf` says otherwise, so a confirmation meant to fail fails for the reason
   * under test and not because the fixture disagreed with itself.
   */
  async function started(behaviour: RuntimeBehaviour = {}, options: { reportedLeaf?: string; report?: Record<string, unknown> } = {}) {
    const live = await liveRuntime(behaviour);
    const h = await scriptHost("pw");
    const ssh = await connect(h, "pw");
    h.answer("status", { exit: 0, stdout: statusLine({}, options.reportedLeaf ?? live.leafSha256) });
    h.answer("start", { exit: 0, stdout: startedLine(options.report ?? {}, options.reportedLeaf ?? live.leafSha256) });
    h.answer("stop", { exit: 0, stdout: "" });
    const outcome = await startRustManualHttpsRuntime(ssh, requestArtifact, { ...target, port: live.port }, { token, caPem: live.ca.caPem })
      .then((proof) => ({ proof }), (error: { code?: string; status?: number; retryable?: boolean }) => ({ error }));
    ssh.destroy();
    return { outcome, scripts: h.seen.map(call => call.script), live };
  }

  it("confirms a Runtime that is the one installed: identity, token and leaf all agree", async () => {
    const { outcome, scripts, live } = await started();
    expect(outcome.proof).toEqual({ leafSha256: live.leafSha256, deviceId: "fixture.1", runtimeInstanceId: "inst-1", protocolVersion: DEVICE_PROTOCOL_VERSION });
    // Nothing had to be undone, so nothing was stopped.
    expect(scripts).toEqual(["status", "start"]);
  }, 30_000);

  it("a Runtime naming another Device is not a start: it is stopped, and the start is UNCONFIRMED", async () => {
    const { outcome, scripts } = await started({ deviceId: "other.device" });
    expect(outcome.error).toMatchObject({ code: "SSH_DEVICE_RUNTIME_START_UNCONFIRMED", status: 409, retryable: false });
    expect(scripts).toEqual(["status", "start", "stop"]);
  }, 30_000);

  it("a Runtime that refuses the saved token is not a start: it is stopped, and the start is UNCONFIRMED", async () => {
    const { outcome, scripts } = await started({ acceptToken: "dc1_" + "x".repeat(43) });
    expect(outcome.error).toMatchObject({ code: "SSH_DEVICE_RUNTIME_START_UNCONFIRMED" });
    expect(scripts).toEqual(["status", "start", "stop"]);
  }, 30_000);

  it("a Runtime presenting a leaf other than the one the script read off the disk is not a start", async () => {
    // The disk says one certificate; the peer shows another. The token never leaves for that peer.
    const { outcome, scripts } = await started({}, { reportedLeaf: "0".repeat(64) });
    expect(outcome.error).toMatchObject({ code: "SSH_DEVICE_RUNTIME_START_UNCONFIRMED", status: 409, retryable: false });
    expect(scripts).toEqual(["status", "start", "stop"]);
  }, 30_000);

  it("a listener that was already running is confirmed and left alone, whether or not it confirms", async () => {
    const already = { started: false, alreadyRunning: true };
    // Not this request's listener: it is neither restarted nor stopped on this request's behalf.
    const confirmed = await started({}, { report: already });
    expect(confirmed.outcome.proof).toMatchObject({ runtimeInstanceId: "inst-1" });
    expect(confirmed.scripts).toEqual(["status", "start"]);
    const refused = await started({ acceptToken: "dc1_" + "x".repeat(43) }, { report: already });
    expect(refused.outcome.error).toMatchObject({ code: "SSH_DEVICE_RUNTIME_START_UNCONFIRMED" });
    expect(refused.scripts).toEqual(["status", "start"]);
  }, 60_000);

  it("when the Runtime cannot be stopped after failing to confirm, the start is still UNCONFIRMED and the diagnosis says so", async () => {
    const live = await liveRuntime({ deviceId: "other.device" });
    const h = await scriptHost("pw");
    const ssh = await connect(h, "pw");
    h.answer("status", { exit: 0, stdout: statusLine({}, live.leafSha256) });
    h.answer("start", { exit: 0, stdout: startedLine({}, live.leafSha256) });
    h.answer("stop", { exit: 44, stdout: "", stderr: "anywhere-device: would not stop\n" });
    const error = await startRustManualHttpsRuntime(ssh, requestArtifact, { ...target, port: live.port }, { token, caPem: live.ca.caPem })
      .then(() => undefined, (reason: { code?: string; status?: number; detail?: string }) => reason);
    // The refusal is the same by contract; that a listener was left running is said, not dropped.
    expect(error).toMatchObject({ code: "SSH_DEVICE_RUNTIME_START_UNCONFIRMED", status: 409 });
    expect(error?.detail).toContain("could not be stopped");
    ssh.destroy();
  }, 30_000);
});

describe("an upgrade is switch, confirm, then commit or roll back", () => {
  const next = { ...requestArtifact, digest: "9".repeat(64), deviceSha256: "8".repeat(64) };
  const switchedLine = (leaf: string, patch: Record<string, unknown> = {}) => JSON.stringify({ artifactDigest: next.digest, running: true,
    started: { started: true, alreadyRunning: false, pid: 4242, exe: "/home/fixture/.local/share/anywhere-device-runtime/" + next.digest + "/bin/anywhere-device",
      startTime: 77, leafSha256: leaf }, ...patch }) + "\n";
  const previous = previousArtifact;

  /** An upgrade against a Runtime behaving as told; what the product sent, in order. */
  async function upgradeRun(step: { script: string; answers: Array<[number, string]> }, behaviour: RuntimeBehaviour = {}, leaf?: string) {
    const live = await liveRuntime(behaviour);
    const h = await scriptHost("pw");
    const ssh = await connect(h, "pw");
    // No leftover unless a case says otherwise.
    h.answer("status", { exit: 41, stdout: "" });
    // Every step answers well unless it is the one under test.
    h.answer("upgrade", { exit: 0, stdout: switchedLine(leaf ?? live.leafSha256) });
    h.answer("upgrade-commit", { exit: 0, stdout: "" });
    // The rollback answers with the installation back on the previous package, and nothing running: the
    // switch stopped the old Runtime and, having failed to confirm the new one, started neither again.
    h.answer("upgrade-rollback", { exit: 0, stdout: JSON.stringify({ artifactDigest: previous.artifactDigest, running: false }) + "\n" });
    h.answer(step.script, ...step.answers.map(([exit, stdout]) => ({ exit, stdout })));
    const outcome = await upgradeRustManualHttpsRuntime(ssh, next, { ...target, port: live.port }, previous, { token, caPem: live.ca.caPem })
      .then((receipt) => ({ receipt }), (error: { code?: string; status?: number }) => ({ error }));
    ssh.destroy();
    return { outcome, scripts: h.seen.map(call => call.script) };
  }
  /** A step answered as it is when all goes well, so that a case may name only the step it is about. */
  const well = (script: string): { script: string; answers: Array<[number, string]> } => ({ script, answers: [[0, script === "upgrade-rollback"
    ? JSON.stringify({ artifactDigest: previous.artifactDigest, running: false }) + "\n" : ""]] });
  const proof = (leaf: string) => ({ running: true, proof: { leafSha256: leaf, deviceId: "fixture.1", runtimeInstanceId: "inst-1", protocolVersion: DEVICE_PROTOCOL_VERSION } });

  it("switches, confirms the new Runtime from here, and commits — the proof is the confirmed new instance", async () => {
    const live = await liveRuntime();
    const h = await scriptHost("pw");
    const ssh = await connect(h, "pw");
    h.answer("status", { exit: 41, stdout: "" });
    h.answer("upgrade", { exit: 0, stdout: switchedLine(live.leafSha256) });
    h.answer("upgrade-commit", { exit: 0, stdout: "" });
    const receipt = await upgradeRustManualHttpsRuntime(ssh, next, { ...target, port: live.port }, previous, { token, caPem: live.ca.caPem });
    // The proof carries the leaf the new Runtime actually presented, and the instance it answered with.
    expect(receipt).toEqual(proof(live.leafSha256));
    // The upgrade's own arguments name both packages: the one being left and the one being taken up.
    expect(h.seen.map(call => call.script)).toEqual(["status", "upgrade", "upgrade-commit"]);
    const b64 = (text: string) => Buffer.from(text).toString("base64");
    // Every upgrade script names both packages, the one being left and the one being taken up, and the
    // same input: each insists on the host that the residue it finishes belongs to exactly those.
    const packages = [previous.artifactDigest, previous.deviceSha256, next.digest, next.deviceSha256];
    for (const index of [1, 2]) {
      expect(h.seen[index]!.args).toEqual([b64(root), ...packages]);
      expect(JSON.parse(h.seen[index]!.stdin)).toEqual({ ...management, port: live.port });
    }
    ssh.destroy();
  }, 30_000);

  it("a Runtime that was stopped stays stopped: the switch is committed without confirming anything", async () => {
    const live = await liveRuntime();
    const h = await scriptHost("pw");
    const ssh = await connect(h, "pw");
    h.answer("status", { exit: 41, stdout: "" });
    h.answer("upgrade", { exit: 0, stdout: JSON.stringify({ artifactDigest: next.digest, running: false }) + "\n" });
    h.answer("upgrade-commit", { exit: 0, stdout: "" });
    const receipt = await upgradeRustManualHttpsRuntime(ssh, next, { ...target, port: live.port }, previous, { token, caPem: live.ca.caPem });
    expect(receipt).toEqual({ running: false });
    // Nothing is running, so no confirmation is attempted: no second connection, no token presented.
    expect(h.seen.map(call => call.script)).toEqual(["status", "upgrade", "upgrade-commit"]);
    ssh.destroy();
  }, 30_000);

  it("a new Runtime that does not confirm is rolled back, and the upgrade is reported as the credential failure it is", async () => {
    const { outcome, scripts } = await upgradeRun(well("upgrade-rollback"), { deviceId: "other.device" });
    expect(outcome.error).toMatchObject({ code: "SSH_DEVICE_RUNTIME_UPGRADE_AUTH_FAILED", status: 409 });
    // The switch was undone: the previous package is back, and the backup is consumed by the rollback.
    expect(scripts).toEqual(["status", "upgrade", "upgrade-rollback"]);
  }, 30_000);

  it("a rollback that puts a running previous Runtime back confirms that Runtime again before the failure is reported", async () => {
    // The switch reports a new Runtime whose leaf is not the one the peer presents, so the new version
    // does not confirm — as a new package that came up wrong would not.
    // The rollback restarted the previous package. The upgrade never changed the certificate, so the
    // previous Runtime presents the same leaf the installation always had.
    const restarted = (leaf: string) => JSON.stringify({ artifactDigest: previous.artifactDigest, running: true,
      started: { pid: 7, startTime: 8, uid: 1000, exe: "/x/bin/anywhere-device", leafSha256: leaf } }) + "\n";
    const run = async (behaviour: RuntimeBehaviour) => {
      const live = await liveRuntime(behaviour);
      const h = await scriptHost("pw");
      const ssh = await connect(h, "pw");
      h.answer("status", { exit: 41, stdout: "" });
      h.answer("upgrade", { exit: 0, stdout: switchedLine("0".repeat(64)) });
      h.answer("upgrade-rollback", { exit: 0, stdout: restarted(live.leafSha256) });
      const error = await upgradeRustManualHttpsRuntime(ssh, next, { ...target, port: live.port }, previous, { token, caPem: live.caPem })
        .then(() => undefined, (reason: { code?: string }) => reason);
      const scripts = h.seen.map(call => call.script);
      ssh.destroy();
      return { error, scripts };
    };
    // The previous Runtime confirmed, so the original refusal is what is reported — never a success.
    const settled = await run({});
    expect(settled.error).toMatchObject({ code: "SSH_DEVICE_RUNTIME_UPGRADE_AUTH_FAILED", status: 409 });
    expect(settled.scripts).toEqual(["status", "upgrade", "upgrade-rollback"]);
    // When that previous Runtime does not confirm either, the state is not settled: recovery is required,
    // and no success is claimed on either version's behalf.
    const unsettled = await run({ deviceId: "someone.else" });
    expect(unsettled.error).toMatchObject({ code: "SSH_DEVICE_RUNTIME_UPGRADE_RECOVERY_REQUIRED" });
    expect(unsettled.scripts).toEqual(["status", "upgrade", "upgrade-rollback"]);
  }, 60_000);

  it("a rollback that cannot finish is recovery required: only then is the user asked to do anything", async () => {
    const { outcome, scripts } = await upgradeRun({ script: "upgrade-rollback", answers: [[54, ""]] }, { deviceId: "other.device" });
    expect(outcome.error).toMatchObject({ code: "SSH_DEVICE_RUNTIME_UPGRADE_RECOVERY_REQUIRED", status: 409, retryable: false });
    expect(scripts).toEqual(["status", "upgrade", "upgrade-rollback"]);
  }, 30_000);

  it("a switch the host refuses is passed on by its own code, and nothing else is sent", async () => {
    for (const [exit, code, status] of [[53, "SSH_DEVICE_RUST_ARTIFACT_REJECTED", 409], [54, "SSH_DEVICE_RUNTIME_UPGRADE_RECOVERY_REQUIRED", 409],
      [46, "SSH_DEVICE_INSTALL_CONFLICT", 409], [47, "SSH_DEVICE_RUNTIME_PORT_IN_USE", 409], [41, "SSH_DEVICE_NOT_INSTALLED", 409]] as const) {
      const { outcome, scripts } = await upgradeRun({ script: "upgrade", answers: [[exit, ""]] });
      expect(outcome.error, String(exit)).toMatchObject({ code, status });
      expect(scripts, String(exit)).toEqual(["status", "upgrade"]);
    }
  }, 60_000);

  it("a switch whose answer is not the new package's own is refused, never committed", async () => {
    const live = await liveRuntime();
    const bad = [switchedLine(live.leafSha256, { artifactDigest: previous.artifactDigest }),
      JSON.stringify({ artifactDigest: next.digest, running: "yes" }) + "\n", JSON.stringify({ artifactDigest: next.digest, running: true }) + "\n", "", "not json\n"];
    for (const stdout of bad) {
      const { outcome, scripts } = await upgradeRun({ script: "upgrade", answers: [[0, stdout]] });
      expect(outcome.error, JSON.stringify(stdout)).toMatchObject({ code: "SSH_DEVICE_RUNTIME_UPGRADE_AUTH_FAILED" });
      expect(scripts, JSON.stringify(stdout)).not.toContain("upgrade-commit");
    }
  }, 60_000);

  it("a commit the host does not confirm is not a success: the backup is still there and it is said", async () => {
    const { outcome, scripts } = await upgradeRun({ script: "upgrade-commit", answers: [[54, ""]] });
    expect(outcome.error).toMatchObject({ code: "SSH_DEVICE_RUNTIME_UPGRADE_RECOVERY_REQUIRED" });
    expect(scripts).toEqual(["status", "upgrade", "upgrade-commit"]);
  }, 30_000);

  it("a switch the switch script never reports: the session ended, and the outcome is unknown rather than failed", async () => {
    const live = await liveRuntime();
    const h = await scriptHost("pw");
    const ssh = await connect(h, "pw");
    h.answer("status", { exit: 41, stdout: "" });
    h.answer("upgrade", { exit: 0, stdout: switchedLine(live.leafSha256), drop: true });
    const error = await upgradeRustManualHttpsRuntime(ssh, next, { ...target, port: live.port }, previous, { token, caPem: live.ca.caPem })
      .then(() => undefined, (reason: { code?: string; status?: number; retryable?: boolean }) => reason);
    expect(error).toMatchObject({ code: "SSH_DEVICE_RUNTIME_UPGRADE_UNREPORTED", status: 502, retryable: true });
    ssh.destroy();
  }, 30_000);
});

describe("an upgrade interrupted earlier is settled by the next operation, without the user", () => {
  const next = { ...requestArtifact, digest: "9".repeat(64), deviceSha256: "8".repeat(64) };
  const previous = previousArtifact;
  /** `status`'s answer when an upgrade was interrupted after its switch: a backup is still on the disk. */
  const statusLine = (leaf: string, patch: Record<string, unknown> = {}) => JSON.stringify({ installed: true, artifactDigest: next.digest,
    running: true, process: { pid: 4242, exe: "/x/bin/anywhere-device", startTime: 77 }, residue: true, residueStage: "switched", leafSha256: leaf,
    ...patch }) + "\n";

  /**
   * An upgrade whose status lookup reports `leftover`. Every step the settling may take answers well, so
   * that which step it took is the whole finding.
   */
  async function settled(leftover: (leaf: string) => { exit: number; stdout: string }, behaviour: RuntimeBehaviour = {}) {
    const live = await liveRuntime(behaviour);
    const h = await scriptHost("pw");
    const ssh = await connect(h, "pw");
    h.answer("status", leftover(live.leafSha256));
    h.answer("upgrade-commit", { exit: 0, stdout: "" });
    h.answer("upgrade-rollback", { exit: 0, stdout: JSON.stringify({ artifactDigest: previous.artifactDigest, running: false }) + "\n" });
    // Whatever the fresh upgrade itself does is not what these cases are about.
    h.answer("upgrade", { exit: 0, stdout: JSON.stringify({ artifactDigest: next.digest, running: false }) + "\n" });
    const outcome = await upgradeRustManualHttpsRuntime(ssh, next, { ...target, port: live.port }, previous, { token, caPem: live.caPem })
      .then((receipt) => ({ receipt }), (error: { code?: string }) => ({ error }));
    ssh.destroy();
    return { outcome, scripts: h.seen.map(call => call.script) };
  }
  const leftover = (patch: Record<string, unknown> = {}) => (leaf: string): { exit: number; stdout: string } => ({ exit: 0, stdout: statusLine(leaf, patch) });

  it("a leftover whose new Runtime confirms is committed, and the request goes on to its own upgrade", async () => {
    const { outcome, scripts } = await settled(leftover());
    expect(scripts.slice(0, 2)).toEqual(["status", "upgrade-commit"]);
    expect(outcome.receipt).toBeDefined();
    expect(scripts.slice(2)).toEqual(["upgrade", "upgrade-commit"]);
  }, 30_000);

  it("a leftover whose new Runtime does not confirm is rolled back, and the request goes on", async () => {
    const { outcome, scripts } = await settled(leftover(), { deviceId: "other.device" });
    expect(scripts.slice(0, 2)).toEqual(["status", "upgrade-rollback"]);
    expect(outcome.receipt).toBeDefined();
    expect(scripts.slice(2)).toEqual(["upgrade", "upgrade-commit"]);
  }, 30_000);

  it("a leftover stopped before its record changed has nothing to confirm: it is rolled back", async () => {
    const { outcome, scripts } = await settled(leftover({ residueStage: "stopped", running: false }));
    expect(scripts.slice(0, 2)).toEqual(["status", "upgrade-rollback"]);
    expect(outcome.receipt).toBeDefined();
  }, 30_000);

  it("a leftover that cannot be rolled back is recovery required, and the fresh upgrade is never begun", async () => {
    const live = await liveRuntime();
    const h = await scriptHost("pw");
    const ssh = await connect(h, "pw");
    h.answer("status", { exit: 0, stdout: statusLine(live.leafSha256, { residueStage: "stopped", running: false }) });
    h.answer("upgrade-rollback", { exit: 54, stdout: "" });
    const outcome = await upgradeRustManualHttpsRuntime(ssh, next, { ...target, port: live.port }, previous, { token, caPem: live.caPem })
      .then(() => "resolved", (error: { code?: string }) => error.code);
    expect(outcome).toBe("SSH_DEVICE_RUNTIME_UPGRADE_RECOVERY_REQUIRED");
    expect(h.seen.map(call => call.script)).toEqual(["status", "upgrade-rollback"]);
    ssh.destroy();
  }, 30_000);

  it("no leftover: the status lookup is read and the upgrade begins at once", async () => {
    const live = await liveRuntime();
    const h = await scriptHost("pw");
    const ssh = await connect(h, "pw");
    h.answer("status", { exit: 0, stdout: JSON.stringify({ installed: true, artifactDigest: previous.artifactDigest, running: false, residue: false }) + "\n" });
    h.answer("upgrade", { exit: 0, stdout: JSON.stringify({ artifactDigest: next.digest, running: false }) + "\n" });
    h.answer("upgrade-commit", { exit: 0, stdout: "" });
    const receipt = await upgradeRustManualHttpsRuntime(ssh, next, { ...target, port: live.port }, previous, { token, caPem: live.caPem });
    expect(receipt).toEqual({ running: false });
    expect(h.seen.map(call => call.script)).toEqual(["status", "upgrade", "upgrade-commit"]);
    ssh.destroy();
  }, 30_000);
});

describe("a start renews a leaf that is near its end, and only then", () => {
  /** The `renew` script's answer while the listener is running, in the shape `renew.sh.ts` writes it. */
  const renewedLine = (leaf: string, patch: Record<string, unknown> = {}) => JSON.stringify({ renewed: true, running: true,
    started: { pid: 5150, startTime: 9100, uid: 1000, exe: "/home/fixture/.local/share/anywhere-device-runtime/" + requestArtifact.digest + "/bin/anywhere-device",
      listenAddress: "0.0.0.0", runtimeInstanceId: "inst-1" }, leafSha256: leaf, notAfter: opensslNotAfter(90), ...patch }) + "\n";
  /**
   * The `renew-rollback` script's answer: the previous leaf back, nothing running. What that leaf is worth is
   * the case's to say — a restoration after a failed renewal puts back a leaf near its end, a leftover rolled
   * back may put back one with most of its life left — so it is never assumed here.
   */
  const rolledBackLine = (daysLeft: number, leaf: string = leafSha256) =>
    JSON.stringify({ renewed: false, running: false, leafSha256: leaf, notAfter: opensslNotAfter(daysLeft) }) + "\n";
  const scriptsOf = (h: Host) => h.seen.map(call => call.script);

  /** A start whose status answers `status`; every step a renewal may take answers well unless a case says otherwise. */
  async function startRun(status: string | ((leaf: string) => string), answers: Record<string, Answer> = {}, behaviour: RuntimeBehaviour = {},
    restoredDaysLeft = 20) {
    const live = await liveRuntime(behaviour);
    const h = await scriptHost("pw");
    const ssh = await connect(h, "pw");
    h.answer("status", { exit: 0, stdout: typeof status === "function" ? status(live.leafSha256) : status });
    h.answer("start", { exit: 0, stdout: startedLine({}, live.leafSha256) });
    h.answer("stop", { exit: 0, stdout: "" });
    h.answer("renew", { exit: 0, stdout: renewedLine(live.leafSha256) });
    h.answer("renew-commit", { exit: 0, stdout: "" });
    h.answer("renew-rollback", { exit: 0, stdout: rolledBackLine(restoredDaysLeft) });
    for (const [script, answer] of Object.entries(answers)) h.answer(script, answer);
    const outcome = await startRustManualHttpsRuntime(ssh, requestArtifact, { ...target, port: live.port }, { token, caPem: live.ca.caPem })
      .then((proof) => ({ proof }), (error: { code?: string; status?: number; retryable?: boolean; detail?: string }) => ({ error }));
    ssh.destroy();
    return { outcome, scripts: scriptsOf(h), seen: h.seen, live };
  }
  const nearItsEnd = opensslNotAfter(20);

  it("a leaf with 80 of its 90 days left is not renewed: the start is sent at once", async () => {
    const { outcome, scripts } = await startRun(statusLine());
    expect(outcome.proof).toMatchObject({ deviceId: "fixture.1", runtimeInstanceId: "inst-1" });
    expect(scripts).toEqual(["status", "start"]);
  }, 30_000);

  // The renewal window is 30 days, a third of a leaf's life, and its two sides are each one test. The
  // product renews when less than that is left, so a leaf with exactly the window left is left alone.
  // openssl prints a certificate's end in whole seconds, so "exactly 30 days" cannot be written down at
  // all: the two instants below are that moment plus and minus a fixed margin, each aligned to a whole
  // second so the text encodes it without losing anything. What the margin is to within half a second
  // depends on the sub-second part of the clock, which is why it is counted in seconds and not in ms.
  //
  // The margin is 60 seconds because the instant is fixed when the fixture is built and read later, when
  // the product decides: in between stand a real CA, a listener and a real script execution, which under a
  // full parallel run take an amount of time nobody controls. The first version left whatever the
  // sub-second part of the clock happened to be, as little as 1ms, and a leaf with the window left was
  // renewed at random. The margin is far above that spread, and a four-thousandth of the window (60
  // seconds in 30 days), so each side still speaks about the boundary itself and not about some other
  // distance from it.
  const renewWindowMs = 30 * 24 * 60 * 60 * 1000, boundaryMarginMs = 60_000;
  /** A whole-second instant `offsetMs` from the window's end, as openssl prints `notAfter`. */
  const notAfterAt = (offsetMs: number): string => {
    const d = new Date(Math.round((Date.now() + renewWindowMs + offsetMs) / 1000) * 1000);
    return `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][d.getUTCMonth()]} `
      + `${String(d.getUTCDate()).padStart(2, " ")} ${String(d.getUTCHours()).padStart(2, "0")}:${String(d.getUTCMinutes()).padStart(2, "0")}:${String(d.getUTCSeconds()).padStart(2, "0")} ${d.getUTCFullYear()} GMT`;
  };

  it("a leaf with the full 30-day window left is not renewed: the start is sent at once", async () => {
    const { outcome, scripts } = await startRun(statusLine({ leafNotAfter: notAfterAt(+boundaryMarginMs) }));
    expect(outcome.proof).toMatchObject({ deviceId: "fixture.1", runtimeInstanceId: "inst-1" });
    expect(scripts).toEqual(["status", "start"]);
  }, 30_000);

  it("a leaf just inside the 30-day window is renewed, and one that does not confirm is put back", async () => {
    const { outcome, scripts } = await startRun(statusLine({ leafNotAfter: notAfterAt(-boundaryMarginMs) }), {}, { deviceId: "other.device" });
    // The renewal was begun (the leaf is inside the window) and its Runtime did not confirm, so it was put back.
    expect(outcome.error).toMatchObject({ code: "SSH_DEVICE_RUNTIME_START_UNCONFIRMED", status: 409 });
    expect(scripts).toEqual(["status", "renew", "renew-rollback"]);
  }, 30_000);

  it("a leaf with 20 days left is renewed, the new leaf is confirmed from here, and no start follows it", async () => {
    const { outcome, scripts, seen, live } = await startRun(statusLine({ leafNotAfter: nearItsEnd }));
    // The proof is the renewed Runtime's own: the leaf the handshake saw is the one `renew` reported.
    expect(outcome.proof).toEqual({ leafSha256: live.leafSha256, deviceId: "fixture.1", runtimeInstanceId: "inst-1", protocolVersion: DEVICE_PROTOCOL_VERSION });
    expect(scripts).toEqual(["status", "renew", "renew-commit"]);
    // The renewal's scripts name the installation as every script does: the digests, and never the token.
    const b64 = (text: string) => Buffer.from(text).toString("base64");
    for (const call of seen.slice(1)) {
      expect(call.args).toEqual([b64(root), requestArtifact.digest, requestArtifact.deviceSha256]);
      expect(JSON.parse(call.stdin)).toEqual({ ...management, port: live.port });
      expect(call.stdin).not.toContain(token);
    }
  }, 30_000);

  it("a renewal while nothing is running has nothing to confirm: it is committed, and the start goes ahead", async () => {
    const stopped = JSON.stringify({ renewed: true, running: false, leafSha256: leafSha256, notAfter: opensslNotAfter(90) }) + "\n";
    const { outcome, scripts } = await startRun(statusLine({ leafNotAfter: nearItsEnd }), { renew: { exit: 0, stdout: stopped } });
    expect(scripts).toEqual(["status", "renew", "renew-commit", "start"]);
    expect(outcome.proof).toMatchObject({ runtimeInstanceId: "inst-1" });
  }, 30_000);

  it("a renewed leaf the product does not see in its handshake is put back, and the start is reported as failed", async () => {
    // `renew` reports a leaf the peer does not present, so the confirmation fails for the reason under test.
    const { outcome, scripts } = await startRun(statusLine({ leafNotAfter: nearItsEnd }), { renew: { exit: 0, stdout: renewedLine("0".repeat(64)) } });
    expect(outcome.error).toMatchObject({ code: "SSH_DEVICE_RUNTIME_START_UNCONFIRMED", status: 409, retryable: false });
    // Rolled back, never committed, and no start was sent on a leaf that is still near its end.
    expect(scripts).toEqual(["status", "renew", "renew-rollback"]);
  }, 30_000);

  it("a renewal whose Runtime will not confirm is put back, and the start is reported as failed", async () => {
    const { outcome, scripts } = await startRun(statusLine({ leafNotAfter: nearItsEnd }), {}, { deviceId: "other.device" });
    expect(outcome.error).toMatchObject({ code: "SSH_DEVICE_RUNTIME_START_UNCONFIRMED", status: 409 });
    expect(scripts).toEqual(["status", "renew", "renew-rollback"]);
  }, 30_000);

  it("a rollback that cannot finish is recovery required: the start is never sent into the middle", async () => {
    const bad = [{ exit: 54, stdout: "" }, { exit: 0, stdout: "not json\n" }, { exit: 0, stdout: "" },
      { exit: 0, stdout: JSON.stringify({ renewed: true, running: false, leafSha256: leafSha256, notAfter: opensslNotAfter(20) }) + "\n" }];
    for (const answer of bad) {
      const { outcome, scripts } = await startRun(statusLine({ leafNotAfter: nearItsEnd }), { "renew-rollback": answer }, { deviceId: "other.device" });
      // 54 is the host's own word for it; a report that is not a restoration's says the same thing: the
      // product cannot vouch that the previous leaf is back, so the backup is named and nothing else is risked.
      expect(outcome.error, JSON.stringify(answer)).toMatchObject({ code: "SSH_DEVICE_RUNTIME_UPGRADE_RECOVERY_REQUIRED", status: 409, retryable: false });
      expect(scripts, JSON.stringify(answer)).toEqual(["status", "renew", "renew-rollback"]);
    }
  }, 90_000);

  it("a commit the host does not confirm is not a success: the backup is still there and it is said", async () => {
    const { outcome, scripts } = await startRun(statusLine({ leafNotAfter: nearItsEnd }), { "renew-commit": { exit: 54, stdout: "" } });
    expect(outcome.error).toMatchObject({ code: "SSH_DEVICE_RUNTIME_UPGRADE_RECOVERY_REQUIRED", status: 409, retryable: false });
    expect(scripts).toEqual(["status", "renew", "renew-commit"]);
  }, 30_000);

  it("a renewal the host refuses is passed on by its own code, and nothing else is sent", async () => {
    for (const [exit, code, http] of [[53, "SSH_DEVICE_RUST_ARTIFACT_REJECTED", 409], [54, "SSH_DEVICE_RUNTIME_UPGRADE_RECOVERY_REQUIRED", 409],
      [46, "SSH_DEVICE_INSTALL_CONFLICT", 409], [41, "SSH_DEVICE_NOT_INSTALLED", 409], [42, "SSH_DEVICE_TARGET_UNSUPPORTED", 422]] as const) {
      const { outcome, scripts } = await startRun(statusLine({ leafNotAfter: nearItsEnd }), { renew: { exit, stdout: "", stderr: "anywhere-device: refused\n" } });
      expect(outcome.error, String(exit)).toMatchObject({ code, status: http });
      expect(scripts, String(exit)).toEqual(["status", "renew"]);
    }
  }, 90_000);

  it("a renewal the session drops is UNCONFIRMED (409, not retryable), never a retryable failure", async () => {
    const { outcome, scripts } = await startRun(statusLine({ leafNotAfter: nearItsEnd }), { renew: { exit: 0, stdout: renewedLine(leafSha256), drop: true } });
    expect(outcome.error).toMatchObject({ code: "SSH_DEVICE_RUNTIME_START_UNCONFIRMED", status: 409, retryable: false });
    expect(scripts).toEqual(["status", "renew"]);
  }, 30_000);

  it("a renewed Runtime that fails to confirm is put back by the restoration, never left on the new leaf", async () => {
    // Confirmed: nothing is undone after a successful renewal, and `stop` is not this request's to send.
    const fine = await startRun(statusLine({ leafNotAfter: nearItsEnd }));
    expect(fine.scripts).toEqual(["status", "renew", "renew-commit"]);
    for (const call of fine.seen) expect(call.script).not.toBe("stop");
    // The renewed leaf is the one the handshake sees, but the Runtime is another Device. It is this request's
    // listener, on a leaf this request put there: the restoration is what undoes that, and it is sent. The
    // start is then refused as one that did not hold — it is not a success on the previous leaf either.
    const { outcome, scripts } = await startRun(statusLine({ leafNotAfter: nearItsEnd }), {}, { deviceId: "other.device" });
    expect(outcome.error).toMatchObject({ code: "SSH_DEVICE_RUNTIME_START_UNCONFIRMED", status: 409, retryable: false });
    expect(scripts).toEqual(["status", "renew", "renew-rollback"]);
  }, 60_000);

  it("a renewal that put its listener on a leaf the host then cannot restore is recovery required, and the diagnosis is kept", async () => {
    // The restoration is refused by the host: the new leaf is still in place and the backup is still there.
    const { outcome, scripts } = await startRun(statusLine({ leafNotAfter: nearItsEnd }),
      { "renew-rollback": { exit: 44, stdout: "", stderr: "anywhere-device: residue\n" } }, { deviceId: "other.device" });
    expect(outcome.error).toMatchObject({ code: "SSH_DEVICE_RUNTIME_UPGRADE_RECOVERY_REQUIRED", status: 409, retryable: false });
    expect(scripts).toEqual(["status", "renew", "renew-rollback"]);
  }, 30_000);

  it("a leaf whose end cannot be read is not renewed, by decision: the start goes ahead as it is", async () => {
    // Not openssl's shape, not a date, a day the month does not have, an hour past 23 — and the field absent
    // altogether or not a string. None is a guess the product will make.
    for (const leafNotAfter of ["notAfter=Mar 26 17:20:08 2027 GMT", "2027-03-26T17:20:08.000Z", "Mar 26 17:20 2027 GMT", "Feb 29 12:00:00 2027 GMT",
      "Mar 26 25:20:08 2027 GMT", "", "tomorrow", 20270326, null, undefined]) {
      const { outcome, scripts } = await startRun(statusLine({ leafNotAfter, leafSha256: "0".repeat(64) }));
      // Still a start, still confirmed as any start is: the leaf the script reports is the one that must be seen.
      expect(outcome.proof, JSON.stringify(leafNotAfter) + " -> " + String(leafNotAfter)).toMatchObject({ runtimeInstanceId: "inst-1" });
      expect(scripts, String(leafNotAfter)).toEqual(["status", "start"]);
    }
    // A status whose line is not JSON at all is no evidence of a leaf either: the start is sent.
    for (const stdout of ["", "not json\n", "null\n", "[1]\n", JSON.stringify({ installed: true }) + "\n"]) {
      const { outcome, scripts } = await startRun(stdout);
      expect(outcome.proof, stdout).toMatchObject({ runtimeInstanceId: "inst-1" });
      expect(scripts, stdout).toEqual(["status", "start"]);
    }
  }, 120_000);

  it("a status the host refuses or cannot answer is no evidence of anything: the start is sent and answers for itself", async () => {
    // 70 is the transport's own "the outcome is unknown", which every script here may answer with.
    for (const answer of [{ exit: 41, stdout: "" }, { exit: 53, stdout: "" }, { exit: 70, stdout: "" }]) {
      const { outcome, scripts } = await startRun(statusLine({ leafNotAfter: nearItsEnd }), { status: answer });
      // The status said nothing about the leaf, so nothing was renewed; the start went ahead and confirmed.
      expect(outcome.proof, JSON.stringify(answer)).toMatchObject({ runtimeInstanceId: "inst-1" });
      expect(scripts, JSON.stringify(answer)).toEqual(["status", "start"]);
    }
  }, 60_000);

  it("the leaf's end is read on the host's clock and the start is sent within the same session: one session, every script", async () => {
    const { seen } = await startRun(statusLine({ leafNotAfter: nearItsEnd }));
    // Every script the start sent went under the fixed environment with its own name as `$0`.
    for (const call of seen.slice(0, 3)) {
      expect(call.text).toBe(placeholder(call.script));
      expect(call.rootRisk).toBe(false);
    }
  }, 30_000);

  it("the root-risk acknowledgement travels on a renewal as on every script", async () => {
    const live = await liveRuntime();
    const h = await scriptHost("pw");
    const ssh = await connect(h, "pw");
    h.answer("status", { exit: 0, stdout: statusLine({ leafNotAfter: nearItsEnd }, live.leafSha256) });
    h.answer("renew", { exit: 0, stdout: renewedLine(live.leafSha256) });
    h.answer("renew-commit", { exit: 0, stdout: "" });
    await startRustManualHttpsRuntime(ssh, requestArtifact, { ...target, port: live.port, acceptRootRisk: true }, { token, caPem: live.ca.caPem });
    expect(h.seen.map(call => [call.script, call.rootRisk])).toEqual([["status", true], ["renew", true], ["renew-commit", true]]);
    ssh.destroy();
  }, 30_000);

  /** `status`'s answer when a renewal was interrupted after its switch: the new leaf is on the disk, its backup beside it. */
  const leftoverLine = (patch: Record<string, unknown> = {}, leaf?: string) => (presented: string): string =>
    statusLine({ leafNotAfter: opensslNotAfter(90), residue: true, residueStage: "renewed", running: true, ...patch }, leaf ?? presented);

  it("a leftover renewal whose new leaf confirms is committed, and the request goes on to its own start", async () => {
    const { outcome, scripts, seen } = await startRun(leftoverLine());
    expect(scripts.slice(0, 2)).toEqual(["status", "renew-commit"]);
    // The leaf that was kept is the new one, with its 90 days: nothing further is renewed, and the start goes on.
    expect(scripts).toEqual(["status", "renew-commit", "start"]);
    expect(outcome.proof).toMatchObject({ runtimeInstanceId: "inst-1" });
    // Nothing was rolled back and no new leaf was minted: the interrupted one was good, and it was simply kept.
    expect(seen.some(call => call.script === "renew" || call.script === "renew-rollback")).toBe(false);
  }, 30_000);

  it("a leftover renewal whose new leaf does not confirm is rolled back, and the request goes on", async () => {
    // The new leaf on the disk is not the one the Runtime presents, so it does not confirm and is put back.
    // The restoration reports the previous leaf back, with 80 of its days left: nothing further is renewed,
    // and the start that follows confirms as any start does.
    const { outcome, scripts } = await startRun(leftoverLine({}, "0".repeat(64)), {}, {}, 80);
    expect(scripts).toEqual(["status", "renew-rollback", "start"]);
    expect(outcome.proof).toMatchObject({ runtimeInstanceId: "inst-1" });
  }, 30_000);

  it("a leftover rolled back to a leaf that is still near its end is renewed again before the start", async () => {
    // Nothing was running when the interrupted renewal left its backup, so there was no new leaf to confirm:
    // it is put back, and the leaf put back is near its end. With nothing running, the renewal that follows
    // starts no listener either, so there is nothing for it to confirm: it is committed, and the start follows.
    const notRunning = JSON.stringify({ renewed: true, running: false, leafSha256: leafSha256, notAfter: opensslNotAfter(90) }) + "\n";
    const { outcome, scripts } = await startRun(leftoverLine({ running: false }), { renew: { exit: 0, stdout: notRunning } }, {}, 20);
    expect(scripts).toEqual(["status", "renew-rollback", "renew", "renew-commit", "start"]);
    expect(outcome.proof).toMatchObject({ runtimeInstanceId: "inst-1" });
  }, 30_000);

  it("a leftover rolled back to a leaf near its end while the listener was running: it is renewed, and the renewed listener is the start's", async () => {
    // The restoration restarts the listener on the previous leaf, which is near its end, so the renewal that
    // follows restarts it once more on a new one — and a renewal that restarted the listener IS the start: no
    // start is sent after it.
    const live = await liveRuntime();
    const h = await scriptHost("pw");
    const ssh = await connect(h, "pw");
    h.answer("status", { exit: 0, stdout: leftoverLine({}, "0".repeat(64))(live.leafSha256) });
    h.answer("renew-rollback", { exit: 0, stdout: JSON.stringify({ renewed: false, running: true, leafSha256: leafSha256, notAfter: opensslNotAfter(20),
      started: { pid: 7, startTime: 8, uid: 1000, exe: "/x/bin/anywhere-device" } }) + "\n" });
    h.answer("renew", { exit: 0, stdout: renewedLine(live.leafSha256) });
    h.answer("renew-commit", { exit: 0, stdout: "" });
    const proof = await startRustManualHttpsRuntime(ssh, requestArtifact, { ...target, port: live.port }, { token, caPem: live.ca.caPem });
    expect(proof).toMatchObject({ runtimeInstanceId: "inst-1", leafSha256: live.leafSha256 });
    expect(scriptsOf(h)).toEqual(["status", "renew-rollback", "renew", "renew-commit"]);
    ssh.destroy();
  }, 30_000);

  it("a leftover renewal that cannot be finished is recovery required, and the start is never sent", async () => {
    for (const script of ["renew-commit", "renew-rollback"]) {
      const { outcome, scripts } = await startRun(leftoverLine({}, script === "renew-commit" ? undefined : "0".repeat(64)), { [script]: { exit: 54, stdout: "" } });
      expect(outcome.error, script).toMatchObject({ code: "SSH_DEVICE_RUNTIME_UPGRADE_RECOVERY_REQUIRED", status: 409, retryable: false });
      expect(scripts, script).toEqual(["status", script]);
    }
  }, 60_000);

  it("a leftover whose restoration is not answered is UNCONFIRMED, and the start is never sent into it", async () => {
    const live = await liveRuntime();
    const h = await scriptHost("pw");
    const ssh = await connect(h, "pw");
    h.answer("status", { exit: 0, stdout: leftoverLine({}, "0".repeat(64))(live.leafSha256) });
    // The restoration's session ends without a status: whether the previous leaf is back is unknown.
    h.answer("renew-rollback", { exit: 0, stdout: rolledBackLine(20, live.leafSha256), drop: true });
    const error = await startRustManualHttpsRuntime(ssh, requestArtifact, { ...target, port: live.port }, { token, caPem: live.ca.caPem })
      .then(() => undefined, (reason: { code?: string; status?: number; retryable?: boolean }) => reason);
    expect(error).toMatchObject({ code: "SSH_DEVICE_RUNTIME_START_UNCONFIRMED", status: 409, retryable: false });
    expect(scriptsOf(h)).toEqual(["status", "renew-rollback"]);
    ssh.destroy();
  }, 30_000);

  it("a status read whose session ends is UNCONFIRMED rather than a failed start: nothing after it can be known", async () => {
    // The status read opens the start, and its connection is the session's: when it goes, so does everything
    // the start would have sent. No start was made, so nothing is reported as one that failed and can be retried.
    const h = await scriptHost("pw");
    const ssh = await connect(h, "pw");
    h.answer("status", { exit: 0, stdout: statusLine(), drop: true });
    const error = await startRustManualHttpsRuntime(ssh, requestArtifact, target, { token, caPem: anyCa })
      .then(() => undefined, (reason: { code?: string; status?: number; retryable?: boolean }) => reason);
    expect(error).toMatchObject({ code: "SSH_DEVICE_REMOTE_EXEC_FAILED", status: 502, retryable: true });
    expect(h.seen.map(call => call.script)).toEqual(["status"]);
    ssh.destroy();
  }, 30_000);

  it("a leftover an upgrade left is not a start's to settle: the start is sent and the host's refusal is passed on", async () => {
    for (const residueStage of ["switched", "stopped"]) {
      const { outcome, scripts } = await startRun(statusLine({ residue: true, residueStage, running: true }), { start: { exit: 54, stdout: "", stderr: "anywhere-device: residue\n" } });
      expect(outcome.error, residueStage).toMatchObject({ code: "SSH_DEVICE_INSTALL_FAILED", status: 502, detail: "anywhere-device: residue" });
      expect(scripts, residueStage).toEqual(["status", "start"]);
    }
  }, 60_000);
});
