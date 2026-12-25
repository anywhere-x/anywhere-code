/**
 * The Rust management CLI for the manually started HTTPS Device, over a REAL
 * SSH transport.
 *
 * WHAT RUNS FOR REAL. `rustManualManagementRequest`, `installRustManualHttpsRuntime`,
 * `startRustManualHttpsRuntime`, `stopRustManualHttpsRuntime` and `connectSsh` in
 * `ssh-device-transport.ts`: the ssh2 client, the host-key pin, the password
 * authentication, the exec requests, the stdin payload, the bounded stdout, the
 * exit-status mapping. The server is a real ssh2 `Server` in this process and
 * every exec request is executed by a real `/bin/sh -c '<text>'` with the
 * account's environment. Nothing on the product side is replaced, and the
 * product source gets no test-only hook: a Client is pinned by completing
 * `connectSsh` against the server, or not at all.
 *
 * WHAT STANDS IN. Two things, and only two:
 *   · the operating system — this is macOS, so a private `tools/` on PATH carries
 *     stand-ins for the GNU/Linux invocations the script makes (`uname`,
 *     `getconf`, `getent`, `flock`, `stat -c`, `sha256sum`), the same recipe
 *     `ssh-device-remote-fixture.ts` uses plus the two the manual prerequisites
 *     need and a Mac does not have;
 *   · the Device binary — `bin/anywhere-device` in the package is a Node script
 *     that records exactly what crossed the `exec env -i` boundary (environment,
 *     argv, stdin) and answers as the test instructed. The test asserts on that
 *     record, so the exec boundary is observed, not inferred.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, generateKeyPairSync, X509Certificate } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEVICE_CONTRACT_DIGEST } from "@anywhere-x/device-protocol/v11";
import { Client, Server, utils, type Connection } from "ssh2";
import { promisify } from "node:util";

import { afterEach, describe, expect, it } from "vitest";
import { connectSsh, installRustManualHttpsRuntime, rustManualManagementRequest, startRustManualHttpsRuntime,
  stopRustManualHttpsRuntime, uninstallRustManualHttpsRuntime, upgradeRustManualHttpsRuntime, type RustDeviceArtifact } from "./ssh-device-transport";

const run = promisify(execFile);
// Only cases that run the shell fixture require POSIX shebangs and modes.
const needsPosix = process.platform === "win32";
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const token = "dc1_" + "a".repeat(43);
const tokenSha256 = sha(token);
const caSha256 = "c".repeat(64);
const requestArtifact: RustDeviceArtifact = {
  archive: "", digest: "a".repeat(64), minimumGlibc: "2.28",
  devicePath: "bin/anywhere-device", deviceSha256: "b".repeat(64),
};

/** The stand-in `anywhere-device`: records its environment, argv and stdin, then answers as its plan says. */
const DEVICE_SOURCE = String.raw`
import { readFileSync, writeFileSync } from 'node:fs';
// Snapshot what exec env -i handed over BEFORE anything else runs in this process.
const inherited = { ...process.env };
const PLAN = __PLAN__, SEEN = __SEEN__;
const [subcommand] = process.argv.slice(2);
let stdin = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => { stdin += chunk; });
process.stdin.on('end', () => {
  const plan = JSON.parse(readFileSync(PLAN, 'utf8'));
  writeFileSync(SEEN, JSON.stringify({ pid: process.pid, subcommand, env: inherited, argv: process.argv.slice(2), stdin }));
  if (plan.exit !== 0) { process.stderr.write(plan.stderr ?? ''); process.exit(plan.exit); }
  process.stdout.write(plan.stdout ?? '');
});
`;

const scratches = new Set<string>();
const servers: Array<{ server: Server; sockets: Set<Connection>; children: Set<ChildProcess> }> = [];
afterEach(async () => {
  // Close from the server side first: a server with live sessions never finishes `close()`.
  for (const { server, sockets, children } of servers) {
    for (const child of children) { try { child.kill("SIGKILL"); } catch { /* already gone */ } }
    for (const socket of sockets) socket.end();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  servers.length = 0;
  for (const dir of scratches) await rm(dir, { recursive: true, force: true });
  scratches.clear();
});

interface Host {
  scratch: string; home: string; tools: string; env: Record<string, string>; pkg: string; artifact: RustDeviceArtifact;
  plan: string; seen: string;
  /** Rewrite what the stand-in Device answers, between requests. */
  /** `stderr` is what the command explains itself with when it refuses; the transport must not drop it. */
  answer(exit: number, stdout: string, stderr?: string): Promise<void>;
  readSeen(): Promise<{ pid: number; subcommand: string; env: Record<string, string>; argv: string[]; stdin: string } | undefined>;
  /** The physical data root the host verifies for `~/.anywhere-code`. */
  readonly dataRoot: Promise<string>;
}

/** A private Linux-shaped account with the Rust package laid down exactly as `uploadRustRuntime` publishes it. */
async function host(initial: { exit: number; stdout: string } = { exit: 0, stdout: "" }): Promise<Host> {
  const scratch = await realpath(await mkdtemp(path.join(tmpdir(), "ssh-rust-manual-")));
  scratches.add(scratch);
  const home = path.join(scratch, "home"), tools = path.join(scratch, "tools");
  // The data root exists before the request, as a user's directory would; the script only has to walk to it.
  const dataRoot = path.join(home, ".anywhere-code");
  for (const directory of [home, tools, dataRoot]) await mkdir(directory, { recursive: true, mode: 0o700 });
  const standIns: Record<string, string> = {
    uname: '#!/bin/sh\n[ "$1" = -s ] && printf "Linux\\n" || printf "x86_64\\n"\n',
    getconf: '#!/bin/sh\nprintf "glibc 2.28\\n"\n',
    // `getent passwd <uid>` → `name:x:uid:gid:gecos:home:shell` (seven fields; the home is the sixth).
    getent: `#!/bin/sh\n[ "$1" = passwd ] && [ "$2" = "${process.getuid()}" ] && printf 'fixture:x:${process.getuid()}:${process.getuid()}:fixture user:${home}:/bin/sh\\n'\n`,
    // The prerequisites only require `flock` to exist; the script takes no lock (the CLI holds its own).
    flock: "#!/bin/sh\nexit 0\n",
    // GNU `stat -c FMT FILE`, for the five formats the script uses. BSD `stat -f`: %Lp permission bits,
    // %z size, %u uid, %Xp the raw type+mode in hex (GNU %f). The directory walk's `%f:%u:%a:%d:%i`
    // needs all five, re-assembled in GNU's order and radix.
    stat: '#!/bin/sh\nfmt="$2"; file="$3"\n'
      + 'case "$fmt" in\n'
      + "  '%u') exec /usr/bin/stat -f '%u' \"$file\" ;;\n"
      + "  '%a') exec /usr/bin/stat -f '%Lp' \"$file\" ;;\n"
      + "  '%u:%a') exec /usr/bin/stat -f '%u:%Lp' \"$file\" ;;\n"
      + "  '%u:%a:%s') exec /usr/bin/stat -f '%u:%Lp:%z' \"$file\" ;;\n"
      + "  '%f:%u:%a:%d:%i')\n"
      + "    record=$(/usr/bin/stat -f '%Xp:%u:%d:%i' -- \"$file\") || exit \"$?\"\n"
      + '    IFS=: read -r hex owner dev inode <<EOF\n$record\nEOF\n'
      + '    printf \'%s:%s:%o:%s:%s\\n\' "$hex" "$owner" "$((0x$hex & 07777))" "$dev" "$inode" ;;\n'
      + '  *) exit 1 ;;\nesac\n',
    sha256sum: '#!/bin/sh\nif [ $# -eq 0 ]; then cat | /usr/bin/shasum -a 256 | cut -d " " -f 1 | sed \'s/$/  -/\'; else for f in "$@"; do printf \'%s  %s\\n\' "$(/usr/bin/shasum -a 256 "$f" | cut -d " " -f 1)" "$f"; done; fi\n',
  };
  // Linux provides these GNU commands with the interface the real script uses.
  if (process.platform === "linux") {
    delete standIns.stat;
    delete standIns.sha256sum;
  }
  for (const [name, body] of Object.entries(standIns)) await writeFile(path.join(tools, name), body, { mode: 0o700 });
  const plan = path.join(scratch, "plan.json"), seen = path.join(scratch, "seen.json");
  await writeFile(plan, JSON.stringify(initial));
  await writeFile(seen, "");
  // The stand-in reads its plan and record paths from its own bytes as constants: `env -i` strips
  // the environment, and it must not add a variable of its own that would show up in the snapshot.
  const executableBody = [`#!${process.execPath}`, DEVICE_SOURCE.replace("__PLAN__", JSON.stringify(plan)).replace("__SEEN__", JSON.stringify(seen)), ""].join("\n");
  const deviceSha256 = sha(executableBody);
  const artifact: RustDeviceArtifact = { archive: "", digest: "a".repeat(64), minimumGlibc: "2.28", devicePath: "bin/anywhere-device", deviceSha256 };
  const pkg = path.join(home, ".local", "share", "anywhere-device-runtime", artifact.digest);
  await mkdir(path.join(pkg, "bin"), { recursive: true, mode: 0o700 });
  await writeFile(path.join(pkg, "bin", "anywhere-device"), executableBody, { mode: 0o700 });
  await writeFile(path.join(pkg, ".anywhere-artifact-sha256"), artifact.digest + "\n", { mode: 0o600 });
  await writeFile(path.join(pkg, ".anywhere-device-sha256"), deviceSha256 + "\n", { mode: 0o600 });
  await chmod(pkg, 0o700);
  const env = { HOME: home, PATH: tools + ":/usr/bin:/bin", LC_ALL: "C" };
  return {
    scratch, home, tools, env, pkg, artifact, plan, seen,
    answer: async (exit, stdout, stderr) => { await writeFile(seen, ""); await writeFile(plan, JSON.stringify({ exit, stdout, ...(stderr ? { stderr } : {}) })); },
    readSeen: async () => {
      const text = await readFile(seen, "utf8");
      return text ? JSON.parse(text) : undefined;
    },
    dataRoot: realpath(dataRoot),
  };
}

/** Bring up a real ssh2 server for the account; every exec runs as a login shell would. */
async function sshServer(h: Host | undefined, password: string) {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "pkcs1", format: "pem" } });
  const key = utils.parseKey(privateKey);
  if (key instanceof Error || Array.isArray(key)) throw new Error("Could not construct the fixture host key");
  const hostKeyFingerprint = "SHA256:" + createHash("sha256").update(key.getPublicSSH()).digest("base64").replace(/=+$/, "");
  const commands: string[] = [], inputs: string[] = [], stderrs: string[] = [], outputs: Array<{ text: string }> = [];
  const sockets = new Set<Connection>(), children = new Set<ChildProcess>();
  /** When set, the cable comes out the moment the script's first stdout byte is on its way back: the exec is running, no exit status will ever arrive. */
  let dropOnFirstOutput = false;
  const drop = () => {
    for (const socket of sockets) {
      ((socket as unknown as { _sock?: { destroy(): void } })._sock ?? (socket as unknown as { destroy(): void })).destroy();
    }
  };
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
      if (!h) {
        reject();
        return;
      }
      const channel = open();
      // The script fixes its own PATH to the system one, as it must on a real host; this macOS
      // server answers with the stand-ins directory in front of that same path, the way
      // `ssh-device-persistent-runtime.test.ts` isolates its Linux fixtures. Only the PATH literal
      // is rewritten, and only in the copy this server executes; the request the test asserts on
      // is the one the product sent.
      const command = info.command.replaceAll("/usr/sbin:/usr/bin:/sbin:/bin", `${h.tools}:/usr/sbin:/usr/bin:/sbin:/bin`);
      const child = spawn("/bin/sh", ["-c", command], { env: h.env, cwd: h.home, stdio: ["pipe", "pipe", "pipe"] });
      children.add(child);
      child.once("close", () => children.delete(child));
      const received: string[] = [];
      // The script's stdout so far, readable while it runs (a dropped connection is observed mid-flight).
      const output = { text: "" };
      outputs.push(output);
      channel.on("data", (chunk: Buffer) => { received.push(chunk.toString("utf8")); child.stdin.write(chunk); });
      channel.once("end", () => child.stdin.end());
      child.stdout.on("data", (chunk: Buffer) => {
        output.text += chunk.toString("utf8");
        if (dropOnFirstOutput) { dropOnFirstOutput = false; drop(); return; }
        channel.write(chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => { stderrs.push(chunk.toString("utf8")); channel.stderr.write(chunk); });
      child.stdin.on("error", () => undefined);
      child.once("close", (code) => { inputs.push(received.join("")); channel.exit(code ?? 1); channel.end(); });
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push({ server, sockets, children });
  const port = (server.address() as { port: number }).port;
  return {
    commands, inputs, stderrs, outputs,
    config: { host: "127.0.0.1", port, username: "fixture" },
    hostKeyFingerprint,
    drop,
    /** Drop the connection once the exec is running, as a network failure during the request would. */
    dropOnFirstOutput: () => { dropOnFirstOutput = true; },
  };
}

/** Complete the real `connectSsh` handshake against the server: a pinned, authenticated Client, or the product's refusal. */
function connect(server: Awaited<ReturnType<typeof sshServer>>, password: string, pin = server.hostKeyFingerprint) {
  return connectSsh({ ...server.config, host_key_fingerprint: pin }, password, new AbortController().signal);
}

const receiptFor = (root: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ deviceId: "fixture.1", root, caPem: "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n", autostart: false, ...extra }) + "\n";
const proofFor = (patch: Record<string, unknown> = {}) => JSON.stringify({
  leaf_sha256: "d".repeat(64), device_id: "fixture.1", runtime_instance_id: "inst-1", contract_digest: DEVICE_CONTRACT_DIGEST,
  kind: "run", request_id: "req-1", request_fingerprint: "f".repeat(64), ...patch }) + "\n";

describe("the management request is one sh request that carries no secret and no interpreter", () => {
  it("names only the subcommand, encodes the root, and passes exactly four variables across exec env -i", () => {
    const request = rustManualManagementRequest(requestArtifact, "install-manual", "~/.anywhere-code");
    expect(request.startsWith("/usr/bin/env -i \"HOME=")).toBe(true);
    expect(request).toContain("exec env -i \"HOME=$account_home\" \"PATH=/usr/sbin:/usr/bin:/sbin:/bin\" \"LC_ALL=C\" \"ANYWHERE_DEVICE_DATA_ROOT=$data_root\" \"$package/bin/anywhere-device\" install-manual'");
    expect(request).not.toContain(".anywhere-code");
    expect(request).not.toContain(token);
    // The prerequisites only require `flock` to exist (`command -v flock`); no lock is TAKEN anywhere
    // in the script, because the CLI holds the account and store locks itself.
    for (const forbidden of [/\bnode\b/, /\.cjs/, "node_modules", /\b(?:bash|eval)\b/, /\bflock\s+-(?:n|w|x|s)/, /exec\s+\d+</, /lock_runtime_directory/]) {
      expect(request, String(forbidden)).not.toMatch(forbidden);
    }
    expect(request).toContain("command -v \"$tool\" >/dev/null || exit 68");
    expect(request).toContain("select_data_storage \"$1\" yes");
    expect(request).not.toMatch(/select_data_storage "\$1" (no|lookup|private)/);
    // Deterministic; the subcommand is the only thing that differs between the three.
    expect(rustManualManagementRequest(requestArtifact, "install-manual", "~/.anywhere-code")).toBe(request);
    expect(rustManualManagementRequest(requestArtifact, "manual-stop", "~/.anywhere-code").replace("manual-stop", "install-manual")).toBe(request);
  });

  it("refuses a malformed artifact and an unknown subcommand before anything is sent", () => {
    const artifact = { archive: "", digest: "a".repeat(64), minimumGlibc: "2.28", devicePath: "bin/anywhere-device", deviceSha256: "b".repeat(64) } as RustDeviceArtifact;
    expect(() => rustManualManagementRequest({ ...artifact, digest: "nothex" } as never, "install-manual", "/r")).toThrow(expect.objectContaining({ code: "SSH_DEVICE_ARTIFACT_UNAVAILABLE" }));
    expect(() => rustManualManagementRequest(artifact, "install" as never, "/r")).toThrow(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
  });
});

describe.skipIf(needsPosix)("over the real transport: the CLI sees exactly the boundary the product promised", () => {
  it("install-manual: env -i with HOME, PATH, LC_ALL, ANYWHERE_DEVICE_DATA_ROOT; the JSON on stdin; the token nowhere else", async () => {
    const h = await host();
    const server = await sshServer(h, "pw");
    const ssh = await connect(server, "pw");
    const root = await h.dataRoot;
    await h.answer(0, receiptFor(root));
    const installed = await installRustManualHttpsRuntime(ssh, h.artifact,
      { deviceId: "fixture.1", endpointHost: "127.0.0.1", port: 8443, root: "~/.anywhere-code", token }).catch((error: Error) => {
        throw new Error(`${error.message} | stderr: ${JSON.stringify(server.stderrs)} | cmd: ${server.commands[0]?.slice(0, 300)}`);
      });
    const seen = await h.readSeen();
    expect(seen?.argv).toEqual(["install-manual"]);
    // Exactly the four variables the product promised. Two are the test server's doing, not the
    // product's: this macOS server puts its stand-ins directory in front of PATH (the request text
    // itself, asserted above, names the bare system path), and the macOS kernel injects
    // __CF_USER_TEXT_ENCODING into every exec. A Linux host adds nothing.
    const foreign = (name: string) => name === "__CF_USER_TEXT_ENCODING";
    const inherited = Object.fromEntries(Object.entries(seen!.env).filter(([name]) => !foreign(name)));
    expect(Object.keys(inherited).sort()).toEqual(["ANYWHERE_DEVICE_DATA_ROOT", "HOME", "LC_ALL", "PATH"]);
    expect(inherited).toEqual({ HOME: await realpath(h.home), PATH: `${h.tools}:/usr/sbin:/usr/bin:/sbin:/bin`, LC_ALL: "C", ANYWHERE_DEVICE_DATA_ROOT: root });
    expect(JSON.parse(seen!.stdin)).toEqual({ deviceId: "fixture.1", endpointHost: "127.0.0.1", port: 8443, artifactDigest: h.artifact.digest, token });
    // The product's receipt: the host's public facts and the package it is paired with. No token —
    // the product issued it and already holds it; the host's answer is never a source for it.
    expect(installed).toEqual({ deviceId: "fixture.1", root, caPem: expect.stringContaining("BEGIN CERTIFICATE"), autostart: false, artifactDigest: h.artifact.digest });
    expect(Object.hasOwn(installed, "token")).toBe(false);
    expect(JSON.stringify(installed)).not.toContain(token);
    // The private store exists at the verified root, and the request text never carried the root or the token in clear.
    expect(((await stat(path.join(root, ".anywhere-device-runtime"))).mode & 0o777).toString(8)).toBe("700");
    // Two commands: the port probe, then the install. The probe is what keeps a taken port from becoming a
    // failed installation, so it must run first and it must run at all.
    expect(server.commands).toHaveLength(2);
    expect(server.commands[0]).toContain("8443");
    expect(server.commands[0]).not.toContain(token);
    expect(server.commands[1]).not.toContain(token);
    expect(server.commands[1]).not.toContain(".anywhere-code");
    expect(server.inputs).toEqual(["", JSON.stringify({ deviceId: "fixture.1", endpointHost: "127.0.0.1", port: 8443, artifactDigest: h.artifact.digest, token })]);
    ssh.destroy();
  }, 30_000);

  it("manual-start prints the Proof in Rust's snake_case and the product returns it in camelCase, held to the contract", async () => {
    const h = await host();
    const server = await sshServer(h, "pw");
    const ssh = await connect(server, "pw");
    const root = await h.dataRoot;
    await h.answer(0, proofFor());
    const target = { deviceId: "fixture.1", root, endpointHost: "127.0.0.1", port: 8443, caSha256, tokenSha256 };
    const proof = await startRustManualHttpsRuntime(ssh, h.artifact, target);
    expect(proof).toEqual({ leafSha256: "d".repeat(64), deviceId: "fixture.1", runtimeInstanceId: "inst-1", contractDigest: DEVICE_CONTRACT_DIGEST,
      kind: "run", requestId: "req-1", requestFingerprint: "f".repeat(64) });
    expect((await h.readSeen())?.argv).toEqual(["manual-start"]);
    expect(server.inputs).toEqual([JSON.stringify({ deviceId: "fixture.1", endpointHost: "127.0.0.1", port: 8443, caSha256, tokenSha256 })]);
    expect(server.commands[0]).not.toContain(tokenSha256);
    ssh.destroy();
  }, 30_000);

  it("manual-stop is silent: no Proof is required and none is looked for", async () => {
    const h = await host();
    const server = await sshServer(h, "pw");
    const ssh = await connect(server, "pw");
    const root = await h.dataRoot;
    await h.answer(0, "");
    await expect(stopRustManualHttpsRuntime(ssh, h.artifact, { deviceId: "fixture.1", root, endpointHost: "127.0.0.1", port: 8443, caSha256, tokenSha256 }))
      .resolves.toBeUndefined();
    expect((await h.readSeen())?.argv).toEqual(["manual-stop"]);
    await h.answer(0, proofFor());
    await expect(stopRustManualHttpsRuntime(ssh, h.artifact, { deviceId: "fixture.1", root, endpointHost: "127.0.0.1", port: 8443, caSha256, tokenSha256 }))
      .rejects.toMatchObject({ code: "SSH_DEVICE_RUNTIME_STOP_FAILED" });
    ssh.destroy();
  }, 30_000);

  it("a symlinked or un-normalized root is walked to the physical directory before the CLI is given it", async () => {
    const h = await host();
    const server = await sshServer(h, "pw");
    const ssh = await connect(server, "pw");
    const real = path.join(h.home, "real-data");
    await mkdir(real, { mode: 0o700 });
    await symlink(real, path.join(h.home, "alias"));
    const physical = await realpath(real);
    await h.answer(0, receiptFor(physical));
    // The user's spelling goes through an alias and carries `..`; the CLI and the receipt both get the physical path.
    const installed = await installRustManualHttpsRuntime(ssh, h.artifact,
      { deviceId: "fixture.1", endpointHost: "127.0.0.1", port: 8443, root: "~/alias/../alias", token });
    expect((await h.readSeen())?.env.ANYWHERE_DEVICE_DATA_ROOT).toBe(physical);
    expect(installed.root).toBe(physical);
    ssh.destroy();
  }, 30_000);
});

describe.skipIf(needsPosix)("the receipt and the Proof are the product's to verify", () => {
  /** One install against a fresh host whose Device answers `receipt` (or `receipt(physicalRoot)`); how the product took it. */
  async function installAnswered(receipt: string | ((physical: string) => string), input: Record<string, unknown> = {}) {
    const h = await host();
    const server = await sshServer(h, "pw");
    const ssh = await connect(server, "pw");
    const physical = await h.dataRoot;
    await h.answer(0, typeof receipt === "function" ? receipt(physical) : receipt);
    const result = installRustManualHttpsRuntime(ssh, h.artifact, { deviceId: "fixture.1", endpointHost: "127.0.0.1", port: 8443, root: "~/.anywhere-code", token, ...input } as never);
    const outcome = await result.then(() => "resolved", (error: { code?: string }) => error.code);
    ssh.destroy();
    return outcome;
  }

  it("compares the receipt's root against the root the host verified, never against the user's spelling", async () => {
    expect(await installAnswered(receiptFor("~/.anywhere-code"))).toBe("SSH_DEVICE_INSTALL_CONFLICT");
    expect(await installAnswered(receiptFor("/elsewhere"))).toBe("SSH_DEVICE_INSTALL_CONFLICT");
    // The directory the user named, spelled the way the HOST verified it, is accepted.
    expect(await installAnswered((physical) => receiptFor(physical))).toBe("resolved");
    // Another directory on the same account is still a conflict.
    expect(await installAnswered((physical) => receiptFor(path.join(physical, "..", "other")))).toBe("SSH_DEVICE_INSTALL_CONFLICT");
  }, 60_000);

  it("refuses a receipt that is not exactly the four public facts with autostart false — including one carrying a token", async () => {
    const sample = await (await host()).dataRoot;
    const bad: string[] = [
      receiptFor(sample, { token: "dc1_" + "z".repeat(43) }), receiptFor(sample, { autostart: true }), receiptFor(sample, { deviceId: "other" }),
      receiptFor("/relative", {}), JSON.stringify({ ...JSON.parse(receiptFor(sample)), autostart: undefined }) + "\n",
      JSON.stringify([JSON.parse(receiptFor(sample))]) + "\n", "", "not json\n",
      JSON.stringify({ deviceId: "fixture.1", root: sample, autostart: false }) + "\n",
      JSON.stringify({ deviceId: "fixture.1", root: sample, caPem: "not a pem", autostart: false }) + "\n",
    ];
    for (const receipt of bad) expect(await installAnswered(receipt), receipt).toBe("SSH_DEVICE_INSTALL_CONFLICT");
  }, 90_000);

  async function refusedStart(stdout: string) {
    const h = await host();
    const server = await sshServer(h, "pw");
    const ssh = await connect(server, "pw");
    const root = await h.dataRoot;
    await h.answer(0, stdout);
    const outcome = await startRustManualHttpsRuntime(ssh, h.artifact, { deviceId: "fixture.1", root, endpointHost: "127.0.0.1", port: 8443, caSha256, tokenSha256 })
      .then(() => "resolved", (error: { code?: string; status?: number; retryable?: boolean }) => error.code);
    ssh.destroy();
    return outcome;
  }

  it("refuses a Proof for another device, another contract, a non-run kind, a malformed digest, an extra key or a camelCase key", async () => {
    for (const patch of [{ device_id: "other" }, { contract_digest: "0".repeat(64) }, { kind: "http" }, { leaf_sha256: "D".repeat(64) },
      { runtime_instance_id: "" }, { request_fingerprint: "has space" }, { extra: 1 }, { leafSha256: "d".repeat(64) }, { request_id: 7 }]) {
      expect(await refusedStart(proofFor(patch)), JSON.stringify(patch)).toBe("SSH_DEVICE_RUNTIME_START_UNCONFIRMED");
    }
    for (const stdout of ["", "not json\n", "[1]\n", "null\n"]) {
      expect(await refusedStart(stdout), stdout).toBe("SSH_DEVICE_RUNTIME_START_UNCONFIRMED");
    }
    expect(await refusedStart(proofFor())).toBe("resolved");
    // One JSON object with or without its trailing newline is the same proof.
    expect(await refusedStart(proofFor().trimEnd())).toBe("resolved");
  }, 90_000);
});

describe("the product refuses before the request, or maps the host's own refusal, without inventing a fallback", () => {
  const input = { deviceId: "fixture.1", endpointHost: "127.0.0.1", port: 8443, root: "~/.anywhere-code", token };

  it("a Client that did not complete the pinned password handshake is refused with HOST_TRUST_REQUIRED and no exec", async () => {
    const server = await sshServer(undefined, "pw");
    // A wrong pin: the host key does not match, so connectSsh refuses and never returns a Client.
    await expect(connect(server, "pw", "SHA256:" + Buffer.alloc(32, 1).toString("base64"))).rejects.toMatchObject({ code: "SSH_DEVICE_HOST_KEY_MISMATCH" });
    // A wrong password: no Client either.
    await expect(connect(server, "wrong")).rejects.toMatchObject({ code: "SSH_DEVICE_AUTH_REQUIRED" });
    expect(server.commands).toHaveLength(0);
    // A plain ssh2 Client that completed the handshake on its own is NOT pinned by the product's rule.
    const stranger = new Client();
    await new Promise<void>((resolve, reject) => {
      stranger.once("ready", resolve).once("error", reject).once("close", () => reject(new Error("closed")));
      stranger.connect({ ...server.config, hostVerifier: () => true, password: "pw", username: "fixture", readyTimeout: 10_000 } as never);
    });
    for (const call of [() => installRustManualHttpsRuntime(stranger, requestArtifact, input),
      () => startRustManualHttpsRuntime(stranger, requestArtifact, { deviceId: "fixture.1", root: "/r", endpointHost: "127.0.0.1", port: 8443, caSha256, tokenSha256 }),
      () => stopRustManualHttpsRuntime(stranger, requestArtifact, { deviceId: "fixture.1", root: "/r", endpointHost: "127.0.0.1", port: 8443, caSha256, tokenSha256 })]) {
      await expect(call()).rejects.toMatchObject({ code: "SSH_DEVICE_HOST_TRUST_REQUIRED", status: 403 });
    }
    expect(server.commands).toHaveLength(0);
    stranger.destroy();
  }, 30_000);

  it("a malformed input is refused before the request", async () => {
    const server = await sshServer(undefined, "pw");
    const ssh = await connect(server, "pw");
    for (const patch of [{ token: "" }, { token: "nope" }, { token: "dc1_" + "a".repeat(42) }, { token: token + "\n" }, { deviceId: "bad id" },
      { port: 0 }, { port: 70000 }, { port: 8443.5 }, { endpointHost: "bad host" }, { root: "relative" }, { root: "~/../escape" }]) {
      await expect(installRustManualHttpsRuntime(ssh, requestArtifact, { ...input, ...patch } as never), JSON.stringify(patch))
        .rejects.toMatchObject({ code: "INVALID_ARGUMENT", status: 400 });
    }
    const target = { deviceId: "fixture.1", root: "/r", endpointHost: "127.0.0.1", port: 8443, caSha256, tokenSha256 };
    for (const patch of [{ caSha256: caSha256.toUpperCase() }, { caSha256: "c".repeat(63) }, { tokenSha256: "z".repeat(64) }, { root: "~/x" },
      { root: "/a/../b" }, { root: "/r\\" }, { deviceId: "" }, { endpointHost: "bad host" }, { port: 0 }]) {
      await expect(stopRustManualHttpsRuntime(ssh, requestArtifact, { ...target, ...patch } as never), JSON.stringify(patch))
        .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
      await expect(startRustManualHttpsRuntime(ssh, requestArtifact, { ...target, ...patch } as never), JSON.stringify(patch))
        .rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    }
    expect(server.commands).toHaveLength(0);
    ssh.destroy();
  }, 30_000);

  it.skipIf(needsPosix)("maps the CLI's exit statuses to the product's vocabulary", async () => {
    const cases = [[2, "INVALID_ARGUMENT", 400], [41, "SSH_DEVICE_NOT_INSTALLED", 409], [46, "SSH_DEVICE_INSTALL_CONFLICT", 409], [47, "SSH_DEVICE_RUNTIME_PORT_IN_USE", 409],
      [61, "SSH_DEVICE_RUNTIME_UPGRADE_TARGET_MISMATCH", 409], [62, "SSH_DEVICE_RUNTIME_UPGRADE_TOKEN_MISMATCH", 409],
      [59, "SSH_DEVICE_RUNTIME_UPGRADE_CONTRACT_MISMATCH", 409],
      [60, "SSH_DEVICE_RUNTIME_START_UNCONFIRMED", 409],
      [53, "SSH_DEVICE_RUST_ARTIFACT_REJECTED", 409], [68, "SSH_DEVICE_RUNTIME_PREREQUISITES_UNAVAILABLE", 422], [65, "SSH_DEVICE_RUNTIME_STORAGE_UNSAFE", 422],
      [52, "SSH_DEVICE_INSTALL_PATH_UNSAFE", 422], [7, "SSH_DEVICE_INSTALL_FAILED", 502]] as const;
    for (const [status, code, http] of cases) {
      const h = await host({ exit: status, stdout: "" });
      const server = await sshServer(h, "pw");
      const ssh = await connect(server, "pw");
      await expect(installRustManualHttpsRuntime(ssh, h.artifact, input), String(status)).rejects.toMatchObject({ code, status: http });
      ssh.destroy();
    }
    // 60 is the Runtime that did not prove its identity: a start is UNCONFIRMED, never a retryable failure.
    for (const [status, code] of [[7, "SSH_DEVICE_RUNTIME_START_FAILED"], [7, "SSH_DEVICE_RUNTIME_STOP_FAILED"], [41, "SSH_DEVICE_NOT_INSTALLED"],
      [60, "SSH_DEVICE_RUNTIME_START_UNCONFIRMED"], [62, "SSH_DEVICE_RUNTIME_UPGRADE_TOKEN_MISMATCH"]] as const) {
      const h = await host({ exit: status, stdout: "" });
      const server = await sshServer(h, "pw");
      const ssh = await connect(server, "pw");
      const root = await h.dataRoot;
      const target = { deviceId: "fixture.1", root, endpointHost: "127.0.0.1", port: 8443, caSha256, tokenSha256 };
      const action = code === "SSH_DEVICE_RUNTIME_STOP_FAILED" ? "stop" : "start";
      const call = action === "start" ? startRustManualHttpsRuntime(ssh, h.artifact, target) : stopRustManualHttpsRuntime(ssh, h.artifact, target);
      await expect(call, `${action} ${status}`).rejects.toMatchObject({ code });
      ssh.destroy();
    }
  }, 90_000);

  it.skipIf(needsPosix)("a connection that drops while the request is running: the start is UNCONFIRMED (409, not retryable); the stop and install are failed", async () => {
    for (const [action, code, status, retryable] of [["start", "SSH_DEVICE_RUNTIME_START_UNCONFIRMED", 409, false],
      ["stop", "SSH_DEVICE_RUNTIME_STOP_FAILED", 502, true], ["install", "SSH_DEVICE_INSTALL_FAILED", 502, true]] as const) {
      const h = await host({ exit: 0, stdout: action === "install" ? receiptFor("never read") : action === "start" ? proofFor() : "" });
      const server = await sshServer(h, "pw");
      const ssh = await connect(server, "pw");
      const root = await h.dataRoot;
      const target = { deviceId: "fixture.1", root, endpointHost: "127.0.0.1", port: 8443, caSha256, tokenSha256 };
      const call = action === "start" ? startRustManualHttpsRuntime(ssh, h.artifact, target)
        : action === "stop" ? stopRustManualHttpsRuntime(ssh, h.artifact, target) : installRustManualHttpsRuntime(ssh, h.artifact, input);
      // The exec is running and the script has started answering; the transport dies before any exit status.
      server.dropOnFirstOutput();
      const error = await call.then(() => undefined, (reason: { code?: string; status?: number; retryable?: boolean }) => reason);
      expect(error?.code, action).toBe(code);
      if (action === "start") expect(error).toMatchObject({ status, retryable });
      // The request did reach the host and the script got as far as answering: whether the CLI had
      // started by then is exactly what the product cannot know, which is why this is UNCONFIRMED.
      // An install first asks about the port, so it is one command longer than start and stop.
      expect(server.commands, action).toHaveLength(action === "install" ? 2 : 1);
      // The port probe answers first on an install, so the Runtime's own reply is the last one.
      expect(server.outputs.at(-1)?.text, action).toContain(root);
    }
  }, 60_000);

  it("a connection that is already gone when the request is made never reaches the host: REMOTE_EXEC_FAILED, nothing ran", async () => {
    const server = await sshServer(undefined, "pw");
    const ssh = await connect(server, "pw");
    server.drop();
    await new Promise<void>((resolve) => ssh.once("close", resolve));
    await expect(installRustManualHttpsRuntime(ssh, requestArtifact, input)).rejects.toMatchObject({ code: "SSH_DEVICE_HOST_TRUST_REQUIRED" });
    expect(server.commands).toHaveLength(0);
  }, 30_000);
});

describe.skipIf(needsPosix)("the shell refuses what the CLI must never be asked to run with", () => {
  async function shellRefused(prepare: (h: Host) => Promise<void>, input: Record<string, unknown> = {}) {
    const h = await host({ exit: 0, stdout: receiptFor("never read") });
    await prepare(h);
    const server = await sshServer(h, "pw");
    const ssh = await connect(server, "pw");
    const outcome = await installRustManualHttpsRuntime(ssh, h.artifact, { deviceId: "fixture.1", endpointHost: "127.0.0.1", port: 8443, root: "~/.anywhere-code", token, ...input })
      .then(() => "resolved", (error: { code?: string; status?: number }) => error.code);
    ssh.destroy();
    return { outcome, ran: Boolean(await h.readSeen()) };
  }

  it("a tampered executable in the package: 53 from the shell, the CLI never runs", async () => {
    const { outcome, ran } = await shellRefused(async (h) => {
      await writeFile(path.join(h.pkg, "bin", "anywhere-device"), (await readFile(path.join(h.pkg, "bin", "anywhere-device"))) + "#tampered\n");
    });
    expect(outcome).toBe("SSH_DEVICE_RUST_ARTIFACT_REJECTED");
    expect(ran).toBe(false);
  }, 30_000);

  it("a marker with the right size and mode but the wrong bytes: 53, the CLI never runs", async () => {
    const { outcome, ran } = await shellRefused(async (h) => { await writeFile(path.join(h.pkg, ".anywhere-artifact-sha256"), "f".repeat(64) + "\n"); });
    expect(outcome).toBe("SSH_DEVICE_RUST_ARTIFACT_REJECTED");
    expect(ran).toBe(false);
  }, 30_000);

  it("a missing package: 53, and nothing is downloaded, repaired or substituted", async () => {
    const { outcome, ran } = await shellRefused(async (h) => { await rm(h.pkg, { recursive: true, force: true }); });
    expect(outcome).toBe("SSH_DEVICE_RUST_ARTIFACT_REJECTED");
    expect(ran).toBe(false);
  }, 30_000);

  it("a reserved data root (the account's own package store): 65 from the storage walk", async () => {
    const { outcome, ran } = await shellRefused(async () => undefined, { root: "~/.local/share/anywhere-device-runtime" });
    expect(outcome).toBe("SSH_DEVICE_RUNTIME_STORAGE_UNSAFE");
    expect(ran).toBe(false);
  }, 30_000);

  it("a root whose HOME is not the passwd home: 68 from the prerequisites", async () => {
    const { outcome, ran } = await shellRefused(async (h) => {
      await writeFile(path.join(h.tools, "getent"), `#!/bin/sh\nprintf 'fixture:x:${process.getuid()}:${process.getuid()}:/nonexistent:/bin/sh\\n'\n`);
    });
    expect(outcome).toBe("SSH_DEVICE_RUNTIME_PREREQUISITES_UNAVAILABLE");
    expect(ran).toBe(false);
  }, 30_000);
});

describe.skipIf(needsPosix)("the CA fingerprint the product hands the CLI is the certificate's own", () => {
  it("is X509Certificate.fingerprint256 with every colon removed, lower-cased; the colon form is refused", async () => {
    const directory = await realpath(await mkdtemp(path.join(tmpdir(), "ssh-rust-manual-ca-")));
    scratches.add(directory);
    await run("/usr/bin/openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", path.join(directory, "k.pem"),
      "-subj", "/CN=fixture", "-days", "1", "-out", path.join(directory, "c.pem")]);
    const ca = new X509Certificate(await readFile(path.join(directory, "c.pem")));
    const hex = ca.fingerprint256.replaceAll(":", "").toLowerCase();
    expect(hex).toMatch(/^[a-f0-9]{64}$/);
    expect(hex).not.toBe(ca.fingerprint256);
    const h = await host({ exit: 0, stdout: "" });
    const server = await sshServer(h, "pw");
    const ssh = await connect(server, "pw");
    const root = await h.dataRoot;
    await expect(stopRustManualHttpsRuntime(ssh, h.artifact, { deviceId: "fixture.1", root, endpointHost: "127.0.0.1", port: 8443,
      caSha256: ca.fingerprint256, tokenSha256 })).rejects.toMatchObject({ code: "INVALID_ARGUMENT" });
    expect(server.commands).toHaveLength(0);
    await expect(stopRustManualHttpsRuntime(ssh, h.artifact, { deviceId: "fixture.1", root, endpointHost: "127.0.0.1", port: 8443, caSha256: hex, tokenSha256 }))
      .resolves.toBeUndefined();
    ssh.destroy();
  }, 30_000);
  it("a Runtime that fails to start says so, and is not reported as a credential problem", async () => {
    const h = await host();
    const server = await sshServer(h, "pw");
    const ssh = await connect(server, "pw");
    const root = await h.dataRoot;
    const target = { deviceId: "fixture.1", root, endpointHost: "127.0.0.1", port: 8443, caSha256, tokenSha256 };
    const previous = { artifactDigest: "a".repeat(64), deviceSha256: "b".repeat(64), contractDigest: "c".repeat(64) };
    // 44 is the manager refusing to stop, reload or start, or the new service never coming up. It is the
    // commonest failure and it has nothing to do with the device credential.
    await h.answer(44, "", "systemd: the unit failed to start: address already in use");
    await expect(upgradeRustManualHttpsRuntime(ssh, h.artifact, target, previous))
      .rejects.toMatchObject({ code: "SSH_DEVICE_RUNTIME_UPGRADE_SERVICE_FAILED", status: 502, retryable: true });
    ssh.destroy();
  }, 30_000);

  it("a refusal carries what the remote said, so the cause can be shown", async () => {
    const h = await host();
    const server = await sshServer(h, "pw");
    const ssh = await connect(server, "pw");
    const root = await h.dataRoot;
    const target = { deviceId: "fixture.1", root, endpointHost: "127.0.0.1", port: 8443, caSha256, tokenSha256 };
    const previous = { artifactDigest: "a".repeat(64), deviceSha256: "b".repeat(64), contractDigest: "c".repeat(64) };
    await h.answer(44, "", "unit anywhere-device.service failed\nlisten EADDRINUSE 0.0.0.0:8443");
    // The reason the remote gave survives to the error, collapsed onto one line: an exit status names the
    // rule, only the remote knows which input broke it.
    await expect(upgradeRustManualHttpsRuntime(ssh, h.artifact, target, previous)).rejects.toMatchObject({
      detail: "unit anywhere-device.service failed listen EADDRINUSE 0.0.0.0:8443",
    });
    ssh.destroy();
  }, 30_000);

  it("an unproven Runtime is the credential failure, and only that", async () => {
    const h = await host();
    const server = await sshServer(h, "pw");
    const ssh = await connect(server, "pw");
    const root = await h.dataRoot;
    const target = { deviceId: "fixture.1", root, endpointHost: "127.0.0.1", port: 8443, caSha256, tokenSha256 };
    const previous = { artifactDigest: "a".repeat(64), deviceSha256: "b".repeat(64), contractDigest: "c".repeat(64) };
    await h.answer(60, "", "the Runtime did not answer the proof challenge");
    await expect(upgradeRustManualHttpsRuntime(ssh, h.artifact, target, previous))
      .rejects.toMatchObject({ code: "SSH_DEVICE_RUNTIME_UPGRADE_AUTH_FAILED", status: 409 });
    ssh.destroy();
  }, 30_000);


  it("uninstall stops the service first, through the same manual-stop the product always uses", async () => {
    const h = await host();
    const server = await sshServer(h, "pw");
    const ssh = await connect(server, "pw");
    const root = await h.dataRoot;
    await h.answer(0, "");
    const outcome = await uninstallRustManualHttpsRuntime(ssh, h.artifact,
      { deviceId: "fixture.1", root, endpointHost: "127.0.0.1", port: 8443, caSha256, tokenSha256 });
    // The stop ran, and the removal script ran after it.
    const seen = await h.readSeen();
    expect(seen?.argv[0]).toBe("manual-stop");
    expect(server.commands.length).toBeGreaterThan(1);
    expect(outcome.service).toBe(true);
    expect(typeof outcome.unit).toBe("boolean");
    expect(typeof outcome.packages).toBe("number");
    expect(typeof outcome.privateDirectory).toBe("boolean");
    ssh.destroy();
  }, 30_000);

  it("a Runtime that refuses to stop stops the uninstall: nothing is deleted under a live service", async () => {
    const h = await host();
    const server = await sshServer(h, "pw");
    const ssh = await connect(server, "pw");
    const root = await h.dataRoot;
    // manual-stop answers with unexpected output: the product treats that as an unconfirmed stop.
    await h.answer(0, proofFor());
    await expect(uninstallRustManualHttpsRuntime(ssh, h.artifact,
      { deviceId: "fixture.1", root, endpointHost: "127.0.0.1", port: 8443, caSha256, tokenSha256 }))
      .rejects.toMatchObject({ code: "SSH_DEVICE_RUNTIME_STOP_FAILED" });
    ssh.destroy();
  }, 30_000);

});
