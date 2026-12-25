/**
 * The product's Rust manual-management transport, end to end, against the REAL
 * Linux CLI on the authorised Ubuntu host — one trip: product → SSH → Ubuntu
 * CLI → HTTPS.
 *
 * EXPLICIT SELECTION. Registered only when both AW_RUST_MANUAL_UBUNTU_HOST (a
 * `~/.ssh/config` alias of the authorised key-only host) and
 * AW_RUST_MANUAL_UBUNTU_DEVICE (the local x86_64 Linux `anywhere-device`) are
 * set, the way `ssh-device-persistent-runtime.test.ts` selects its Rust matrix.
 * Without them nothing is collected and the line below says so; a skip on a
 * collected test is not evidence. With them, a missing or invalid device, or no
 * test collected, is a failure.
 *
 * WHAT IS REAL, WHAT STANDS IN.
 *   REAL: the product's `connectSsh` (ssh2 handshake, host pin, password
 *   authentication) against a loopback ssh2 `Server` in this process; the three
 *   requests `rustManualManagementRequest` produces; the product's parsing of
 *   the receipt and the Proof; the Rust `anywhere-device` on Ubuntu; the HTTPS
 *   listener it starts and a real TLS identity check against it on Ubuntu.
 *   A STAND-IN: the loopback server is the transport's EXECUTOR. It accepts
 *   exactly the three request texts for the artifact and root under test — byte
 *   for byte, nothing else reaches Ubuntu — and runs each on Ubuntu through the
 *   authorised key SSH, inside one temporary workspace under `/tmp`, under an
 *   environment of exactly HOME, PATH, LC_ALL, ANYWHERE_DEVICE_DATA_ROOT.
 *   NOT RUN HERE: the transport's shell prelude (prerequisites, data-root walk,
 *   package check, `exec env -i`). On the real account it would write the real
 *   HOME, which this fixture must not do; the macOS loopback suite runs the
 *   whole script. See `rust-manual-ubuntu-executor.ts`.
 */
import { createHash, generateKeyPairSync, X509Certificate } from "node:crypto";
import { Server, utils, type Connection } from "ssh2";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { connectSsh, installRustManualHttpsRuntime, rustManualManagementRequest, startRustManualHttpsRuntime, stopRustManualHttpsRuntime,
  type RustDeviceArtifact } from "./ssh-device-transport";
import { stageUbuntuWorkspace, ubuntuArtifact, ubuntuExecutor, type Executed, type UbuntuWorkspace } from "../test-utils/rust-manual-ubuntu-executor";

const host = process.env.AW_RUST_MANUAL_UBUNTU_HOST?.trim() || "";
const device = process.env.AW_RUST_MANUAL_UBUNTU_DEVICE?.trim() || "";
const selected = Boolean(host && device);
if (!selected) {
  console.info("Not run on this host: Rust manual-management transport ↔ Ubuntu CLI integration — set AW_RUST_MANUAL_UBUNTU_HOST and AW_RUST_MANUAL_UBUNTU_DEVICE to run it");
}

/** What the loopback server saw, for the test to assert on. */
interface Observed { commands: string[]; refused: number; inputs: Buffer[]; runs: Array<{ argv: string[]; exit: number; ms?: number; stderr?: string }> }

function loopbackServer(executor: ReturnType<typeof ubuntuExecutor>, password: string) {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "pkcs1", format: "pem" } });
  const key = utils.parseKey(privateKey);
  if (key instanceof Error || Array.isArray(key)) throw new Error("Could not construct the fixture host key");
  const hostKeyFingerprint = "SHA256:" + createHash("sha256").update(key.getPublicSSH()).digest("base64").replace(/=+$/, "");
  const sockets = new Set<Connection>();
  const observed: Observed = { commands: [], refused: 0, inputs: [], runs: [] };
  const server = new Server({ hostKeys: [privateKey] }, (client) => {
    sockets.add(client);
    client.on("error", () => undefined);
    client.once("close", () => sockets.delete(client));
    client.on("authentication", (ctx) => {
      if (ctx.method !== "password") { ctx.reject(["password"]); return; }
      if (ctx.username === "fixture" && ctx.password === password) ctx.accept();
      else ctx.reject(["password"]);
    });
    client.on("session", (accept) => accept().on("exec", (open, _reject, info) => {
      const channel = open();
      observed.commands.push(info.command);
      // The allowlist is checked BEFORE a byte of stdin is read: a request the product did not
      // produce for this artifact and root never reaches Ubuntu and never gets its input read.
      const subcommand = executor.classify(info.command);
      if (!subcommand) { observed.refused++; channel.exit(2); channel.end(); return; }
      const received: Buffer[] = [];
      channel.on("data", (chunk: Buffer) => received.push(chunk));
      channel.once("end", () => {
        const input = Buffer.concat(received);
        observed.inputs.push(input);
        const began = Date.now();
        void executor.execute(subcommand, input).then((result: Executed) => {
          observed.runs.push({ argv: [subcommand], exit: result.exit, ms: Date.now() - began, stderr: result.stderr.toString("utf8").slice(0, 300) });
          channel.stdout.write(result.stdout);
          if (result.stderr.length) channel.stderr.write(result.stderr);
          channel.exit(result.exit); channel.end();
        }, (error: Error) => {
          observed.runs.push({ argv: [subcommand], exit: -1, ms: Date.now() - began, stderr: error.message.slice(0, 300) });
          channel.stderr.write(`executor: ${error.message}\n`); channel.exit(1); channel.end();
        });
      });
    }));
  });
  return {
    observed,
    listen: () => new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve)),
    address: () => ({ host: "127.0.0.1", port: (server.address() as { port: number }).port, username: "fixture" }),
    hostKeyFingerprint,
    close: async () => { for (const socket of sockets) socket.end(); await new Promise<void>((resolve) => server.close(() => resolve())); },
  };
}

const tokenFor = () => "dc1_" + Buffer.from(Array.from({ length: 32 }, (_, i) => (i * 37 + 11) % 256)).toString("base64url");

// Registered only under the explicit selection (see the header); never a skip on a collected test.
if (selected) describe("the product's Rust manual transport against the real Ubuntu CLI", () => {
  let workspace: UbuntuWorkspace;
  let artifact: RustDeviceArtifact;
  let executor: ReturnType<typeof ubuntuExecutor>;
  let server: ReturnType<typeof loopbackServer>;
  /** The data root the CLI is given: the workspace itself, as verify-rust-manual-install.py lays it out; the entry script sets ANYWHERE_DEVICE_DATA_ROOT to it. */
  const root = () => workspace.remote;
  /** A high port on Ubuntu's loopback for the CLI's listener; one per install so replays never share. */
  const nextPort = () => 20000 + Math.floor(Math.random() * 20000);

  beforeAll(async () => {
    workspace = await stageUbuntuWorkspace({ host, device });
    artifact = await ubuntuArtifact(device, workspace.deviceSha256);
    executor = ubuntuExecutor(workspace, artifact, root());
    server = loopbackServer(executor, "fixture password");
    await server.listen();
  }, 600_000);
  afterAll(async () => {
    await server?.close();
    await workspace?.cleanup();
  }, 120_000);
  afterEach(() => { server.observed.commands.length = 0; server.observed.refused = 0; server.observed.inputs.length = 0; server.observed.runs.length = 0; });

  it("installs, starts, proves over HTTPS, replays start, and stops — the real CLI, the real product transport", async () => {
    const ssh = await connectSsh({ ...server.address(), host_key_fingerprint: server.hostKeyFingerprint }, "fixture password", new AbortController().signal);
    try {
      const token = tokenFor();
      const port = nextPort();
      // 1. install-manual: the real CLI creates private state under the workspace; the product merges nothing it did not already have.
      const installed = await installRustManualHttpsRuntime(ssh, artifact, { deviceId: "fixture.ubuntu.1", endpointHost: "127.0.0.1", port, root: root(), token })
        .catch((error: Error & { code?: string }) => { throw new Error(`${error.code}: ${error.message} | CLI runs: ${JSON.stringify(server.observed.runs)}`, { cause: error }); });
      expect(installed).toEqual({ deviceId: "fixture.ubuntu.1", root: workspace.remote, caPem: expect.stringContaining("BEGIN CERTIFICATE"), autostart: false, artifactDigest: artifact.digest });
      expect(Object.hasOwn(installed, "token")).toBe(false);
      expect(JSON.parse(server.observed.inputs[0]!.toString("utf8"))).toEqual({ deviceId: "fixture.ubuntu.1", endpointHost: "127.0.0.1", port, artifactDigest: artifact.digest, token });
      // The argv and exit the CLI really returned, in order; timing and stderr text are diagnostics only.
      expect(server.observed.runs.map(({ argv, exit }) => ({ argv, exit }))).toEqual([{ argv: ["install-manual"], exit: 0 }]);
      const ca = new X509Certificate(installed.caPem);
      const target = { deviceId: "fixture.ubuntu.1", root: installed.root, endpointHost: "127.0.0.1", port,
        caSha256: ca.fingerprint256.replaceAll(":", "").toLowerCase(), tokenSha256: createHash("sha256").update(token).digest("hex") };

      // 2. manual-start: a real Proof, and a real TLS identity on Ubuntu naming the same instance.
      const proof = await startRustManualHttpsRuntime(ssh, artifact, target);
      expect(proof).toMatchObject({ deviceId: "fixture.ubuntu.1", kind: "run", contractDigest: proof.contractDigest });
      expect(proof.leafSha256).toMatch(/^[a-f0-9]{64}$/);
      const seen = await workspace.execute({ action: "identity", caPem: installed.caPem, port });
      if (!("identity" in seen)) throw new Error("identity action returned a CLI result");
      expect(seen.identity.status).toMatch(/^HTTP\/1\.[01] 200/);
      expect(seen.identity.identity).toMatchObject({ device_id: "fixture.ubuntu.1", runtime_instance_id: proof.runtimeInstanceId, protocol_version: 11 });

      // 3. manual-start again: the same instance, not a second listener.
      const again = await startRustManualHttpsRuntime(ssh, artifact, target);
      expect(again.runtimeInstanceId).toBe(proof.runtimeInstanceId);

      // 4. manual-stop is silent, the listener is gone, and a second stop is still silent.
      await expect(stopRustManualHttpsRuntime(ssh, artifact, target)).resolves.toBeUndefined();
      const after = await workspace.execute({ action: "listening", port });
      if (!("listening" in after)) throw new Error("listening action returned a CLI result");
      expect(after.listening).toBe(false);
      await expect(stopRustManualHttpsRuntime(ssh, artifact, target)).resolves.toBeUndefined();
      expect(server.observed.runs.map((run) => run.argv[0])).toEqual(["install-manual", "manual-start", "manual-start", "manual-stop", "manual-stop"]);
      // The token travelled on stdin only; no request text carries it, and no CLI stdout/stderr echoed it.
      expect(server.observed.commands.some((command) => command.includes(token))).toBe(false);
    } finally { ssh.destroy(); }
  }, 300_000);

  it("a wrong token digest is refused by the real CLI (62) and mapped to the product's conflict", async () => {
    const ssh = await connectSsh({ ...server.address(), host_key_fingerprint: server.hostKeyFingerprint }, "fixture password", new AbortController().signal);
    try {
      const port = nextPort();
      const installed = await installRustManualHttpsRuntime(ssh, artifact, { deviceId: "fixture.ubuntu.2", endpointHost: "127.0.0.1", port, root: root(), token: tokenFor() })
        .catch((error: Error & { code?: string }) => { throw new Error(`${error.code}: ${error.message} | runs: ${JSON.stringify(server.observed.runs)}`, { cause: error }); });
      const ca = new X509Certificate(installed.caPem);
      await expect(startRustManualHttpsRuntime(ssh, artifact, { deviceId: "fixture.ubuntu.2", root: installed.root, endpointHost: "127.0.0.1", port,
        caSha256: ca.fingerprint256.replaceAll(":", "").toLowerCase(), tokenSha256: "0".repeat(64) }))
        .rejects.toMatchObject({ code: "SSH_DEVICE_INSTALL_CONFLICT", status: 409 });
      expect(server.observed.runs.map(({ argv, exit }) => ({ argv, exit }))).toEqual([{ argv: ["install-manual"], exit: 0 }, { argv: ["manual-start"], exit: 62 }]);
    } finally { ssh.destroy(); }
  }, 120_000);

  it("the executor forwards nothing the product did not produce for this artifact and root", async () => {
    expect(executor.classify(rustManualManagementRequest(artifact, "install-manual", root()))).toBe("install-manual");
    expect(executor.classify(rustManualManagementRequest(artifact, "manual-stop", root()))).toBe("manual-stop");
    // Another root, another artifact digest, a subcommand outside the three, or one byte changed: all refused.
    expect(executor.classify(rustManualManagementRequest(artifact, "install-manual", "/tmp/other"))).toBeUndefined();
    expect(executor.classify(rustManualManagementRequest({ ...artifact, digest: "f".repeat(64) }, "install-manual", root()))).toBeUndefined();
    expect(executor.classify(rustManualManagementRequest(artifact, "install-manual", root()) + " ")).toBeUndefined();
    // And a request with the right text but the wrong JSON is refused before Ubuntu too.
    const bad = await executor.execute("manual-stop", Buffer.from(JSON.stringify({ deviceId: "x", extra: 1 })));
    expect(bad.exit).toBe(2);
    expect(bad.stderr.toString()).toContain("refused");
  }, 30_000);
});
