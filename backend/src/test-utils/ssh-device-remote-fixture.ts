/**
 * An ordinary-SSH host, in a box, for the product's SSH device host.
 *
 * WHAT THIS IS. `ssh-device-host.ts` talks to a Linux account over SSH. Here that
 * account is a real ssh2 `Server` in this process and a private directory tree
 * standing in for its HOME. Everything the product sends is executed for real:
 * the client, the host-key pin, the password authentication, the exec requests,
 * the port forwarding, the upload script, the start script. Nothing on the
 * product side is replaced.
 *
 * WHAT IS STANDING IN. Two things, and only two:
 *   · the operating system — this is macOS, so a private `tools/` directory on
 *     PATH carries five stand-ins mapping the GNU invocations the scripts make
 *     onto their BSD counterparts, the same recipe `ssh-device-rust-start.test.ts`
 *     and `ssh-device-transport.rust-upload.test.ts` use;
 *   · the Device binary — `bin/anywhere-device` in the archive is a Node script
 *     that speaks the real Device protocol, paired by `DEVICE_PROTOCOL_VERSION`: the HTTP envelopes
 *     (`/v1/device/identity`, `POST /v1/device`) and the private IPC framing
 *     (4-byte big-endian length + JSON) that `RustReverseRuntime` runs over the
 *     same SSH channel. It records what it was asked; the test asserts on that.
 *
 * The Device script is the "simulated producer" the task allows: the real Rust
 * binary on this machine has no `--ssh-reverse-stdio`, so the dual binding is
 * proved against a producer that answers with genuine contract envelopes. The
 * host-key check, `uploadRustRuntime`, `startRemoteRustRuntime`, the tunnel,
 * `connectDeviceDetail`, `createRustSshReverseRuntime` and `ssh-device-host.ts`
 * itself all run for real.
 *
 * WHY THE DEVICE WRITES ITS OBSERVATIONS TO A FILE. It is a grandchild of this
 * process, started by the remote script in the background; its stdout is the
 * private IPC channel, which belongs to the product, and its stderr is the
 * script's. A file under the account's own store is the one channel the test
 * can read without touching either.
 */
import { execFile, spawn } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { connect as tcpConnect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEVICE_PROTOCOL_VERSION } from "@anywhere-x/device-protocol";
import { Server, utils, type Connection, type ServerChannel } from "ssh2";
import { promisify } from "node:util";

const run = promisify(execFile);
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
/**
 * The real contract module the simulated Device loads to compute request fingerprints. The backend
 * compiles to CommonJS (see `tsconfig.json`), so `require.resolve` is available. It is resolved through the
 * package's own `exports` rather than by naming a file inside `dist`, and what it names is the real entry
 * module; the simulated Device `import`s that absolute path, so this must be the file, not the bare specifier.
 * The package is ESM, so the named import below yields `requestFingerprint` directly.
 */
const protocolModule: string = require.resolve("@anywhere-x/device-protocol");
const target = "linux-x64-glibc";
/** Poll a cheap in-process fact until it holds or the deadline passes; returns as soon as it holds. */
async function until(fact: () => boolean, what: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!fact()) {
    if (Date.now() > deadline) throw new Error("Timed out waiting for " + what);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

/** One private-IPC frame or one HTTP request the Device received. */
export interface DeviceRequest {
  /** `ipc` for a frame on the SSH channel, `http` for a `POST /v1/device`. */
  transport: "ipc" | "http";
  /** For IPC: `initialize`, `dispatch`, or a method the producer refused. */
  method?: string;
  /** The product the `initialize` frame named. */
  productId?: string;
  /** The `DeviceRequest`, for `dispatch` and HTTP. */
  request?: Record<string, unknown>;
}

/** One launch of the simulated Device. */
export interface DeviceLaunch {
  /** The Device's pid when the producer announced one; the real Rust Device does not. */
  readonly pid?: number;
  /** The loopback port the Device's HTTP listener bound. */
  readonly port: number;
  /** Everything the Device was asked, across both channels, in arrival order. */
  readonly asked: DeviceRequest[];
  /** Resolves once the process has exited. */
  readonly exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

/** What the host saw, across every SSH connection, for the test to assert on. */
export interface RemoteObservation {
  /** Every exec request text, in arrival order. */
  readonly commands: string[];
  /** The archive bytes that arrived on an upload channel's stdin. */
  readonly uploads: Buffer[];
  /** Device launches, oldest first. */
  readonly devices: DeviceLaunch[];
  /** Accepted `tcpip` forwards: `[destIP, destPort]`. */
  readonly forwards: Array<[string, number]>;
  /** Forwarding requests refused because they named another address or port. */
  refusedForwards: number;
  /** How many SSH connections completed authentication. */
  connections(): number;
  /** How many SSH connections are open right now. */
  open(): number;
  /** Each exec's exit, as `[exit code | null, stderr text]`, in `commands` order, once it has exited. */
  readonly exits: Array<[number | null, string]>;
}

export interface RemoteFixture {
  readonly scratch: string;
  readonly home: string;
  /** `~/project`, the empty directory the Device is rooted in. */
  readonly project: string;
  /** The account's package store, `~/.local/share/anywhere-device-runtime`. */
  readonly store: string;
  readonly address: { host: string; port: number; username: string };
  readonly hostKeyFingerprint: string;
  readonly password: string;
  readonly observation: RemoteObservation;
  /** The file the simulated Device appends every request to, one JSON line each. */
  readonly log: string;
  /** Exec requests whose text contains `marker` are answered with `status` and never run. */
  refuseExec(marker: string, status: number): void;
  /** Drop every SSH connection the way a network failure does, stop the server, reclaim the tree. */
  /**
   * The network goes away under every open session: sockets destroyed, no channel close, no exit
   * status. The host stays up, so the test can then observe what the product cleans up.
   */
  dropConnections(): Promise<void>;
  /** Timing trail of every exec: `["eof"|"closed"|"exit", command head, ms since exec, code, signal]`. Diagnostics only. */
  readonly events: Array<[string, string, number, (number | null)?, (NodeJS.Signals | null)?]>;
  close(): Promise<void>;
}

const GNU_STAND_INS: Record<string, string> = {
  uname: '#!/bin/sh\n[ "$1" = -s ] && printf "Linux\\n" || printf "x86_64\\n"\n',
  getconf: '#!/bin/sh\nprintf "glibc 2.28\\n"\n',
  // GNU `stat -c FMT FILE`: %a permission bits, %s size in bytes, %u uid. BSD: %Lp, %z, %u.
  stat: '#!/bin/sh\nexec /usr/bin/stat -f "$(printf \'%s\' "$2" | sed -e \'s/%a/%Lp/g\' -e \'s/%s/%z/g\')" "$3"\n',
  sha256sum: '#!/bin/sh\nif [ $# -eq 0 ]; then cat | /usr/bin/shasum -a 256 | cut -d " " -f 1 | sed \'s/$/  -/\'; else for f in "$@"; do printf \'%s  %s\\n\' "$(/usr/bin/shasum -a 256 "$f" | cut -d " " -f 1)" "$f"; done; fi\n',
  // GNU `mv -T -n SRC DST`: `-n` skips an existing DST with exit 0; `-T` is accepted and dropped.
  mv: '#!/bin/sh\nno_clobber=false; while [ $# -gt 2 ]; do case "$1" in -T) shift;; -n) no_clobber=true; shift;; --) shift; break;; *) break;; esac; done\n'
    + 'if $no_clobber && { [ -e "$2" ] || [ -L "$2" ]; }; then exit 0; fi\nexec /bin/mv "$1" "$2"\n',
};

/**
 * The simulated `anywhere-device`. The production start script launches it with
 * the real argument list; it reads private-IPC frames from the stdin the script
 * left open and writes frames back on stdout. It serves HTTP on the loopback port
 * it bound, which it announces on stderr as `LISTENING <port>` — the one line it
 * ever writes there, the real Device writes none — and it appends every request
 * it receives, on either channel, to `$ANYWHERE_FIXTURE_LOG` as JSON lines.
 *
 * Run as ESM so it can `import` the real contract module by file URL.
 */
const DEVICE_SOURCE = String.raw`
import { createServer } from 'node:http';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
const args = process.argv.slice(2);
const option = (name) => { const index = args.indexOf(name); return index < 0 ? undefined : args[index + 1]; };
const listen = option('--listen'), deviceId = option('--device-id');
const credentialFile = option('--credential-sha256-file'), profileFile = option('--run-profile-file');
const reverse = args.includes('--ssh-reverse-stdio');
const { requestFingerprint } = await import(process.env.DEVICE_PROTOCOL_MODULE);
if (listen !== '127.0.0.1:0' || !deviceId || !credentialFile || !profileFile || !reverse) process.exit(2);
// The prelude above sets this in the environment; it is read here because a variable in that prelude is not
// visible to this module. The contract takes the version as a number, and rejects it as a string.
const DEVICE_PROTOCOL_VERSION = Number(process.env.DEVICE_PROTOCOL_VERSION);
// The host only ever gives the Device a SHA-256 of the bearer; a bearer is accepted iff it hashes to it.
const credentialDigest = readFileSync(credentialFile, 'utf8').trim();
const accepts = (bearer) => typeof bearer === 'string' && createHash('sha256').update(bearer).digest('hex') === credentialDigest;
const profile = JSON.parse(readFileSync(profileFile, 'utf8'));
const log = process.env.ANYWHERE_FIXTURE_LOG;
const record = (entry) => appendFileSync(log, JSON.stringify({ pid: process.pid, ...entry }) + '\n');
const instance = 'device-instance-' + process.pid;
const identity = { protocol_version: DEVICE_PROTOCOL_VERSION, device_id: deviceId, runtime_instance_id: instance };
const facts = (probe) => ({ protocol_version: DEVICE_PROTOCOL_VERSION, device_id: deviceId,
  runtime_instance_id: instance, runtime_version: 'simulated-device',
  os: 'linux', arch: 'x86_64', shell: '/bin/sh',
  ...(profile.allow_pty ? { terminal_input_dedupe_window: 4096 } : {}),
  directories: { home: process.env.DEVICE_HOME },
  directory_status: { home: 'available', tmp: 'missing', desktop: 'unsupported', downloads: 'unsupported',
    documents: 'missing', pictures: 'unknown', music: 'error', movies: 'unsupported' },
  sandbox: 'none', sandbox_reason: 'simulated producer',
  scan_no_follow_symlinks: true, request_dedupe: false,
  admission_clock: { domain: 'device_runtime_monotonic', clock_id: 'clock-' + instance, sample_id: 'sample-' + probe.request_id,
    runtime_instance_id: instance, probe_request_id: probe.request_id, device_sent_at: new Date().toISOString(),
    sample_expires_at: new Date(Date.now() + 330000).toISOString(), precision_ms: 1, max_rate_error_ppm: 1000,
    default_admission_horizon_ms: 30000, max_admission_horizon_ms: 300000 } });
const reply = (request, transport) => {
  const head = { device_id: deviceId, runtime_instance_id: instance, request_id: request.request_id,
    operation: request.operation, request_fingerprint: requestFingerprint(request) };
  if (!accepts(request.authorization?.device_auth?.credential)) {
    return { ...head, state: 'rejected', error: { code: 'CREDENTIAL_INVALID', detail: 'the bearer is not this Device credential' }, result_certainty: 'not_executed' };
  }
  if (request.operation === 'capabilities') return { ...head, state: 'completed', result: facts(request) };
  if (request.operation === 'file.list') return { ...head, state: 'completed', result: { entries: [
    { name: 'served-over-' + transport, type: 'file', size: 0, modified_at: new Date().toISOString() } ] } };
  return { ...head, state: 'rejected', error: { code: 'DEVICE_UNSUPPORTED', detail: 'the simulated Device does not serve ' + request.operation }, result_certainty: 'not_executed' };
};
const server = createServer(async (req, res) => {
  const json = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
  if (req.method === 'GET' && req.url === '/v1/device/identity') return json(200, identity);
  if (req.method === 'POST' && req.url === '/v1/device') {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    let request; try { request = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return json(400, { error: { code: 'INVALID_ARGUMENT', detail: 'not JSON' } }); }
    record({ transport: 'http', request });
    // The bearer travels in the request envelope's authorization.device_auth.credential, as the
    // contract defines; the Device judges it there, in reply, never by an HTTP header.
    return json(200, reply(request, 'http'));
  }
  json(404, { error: { code: 'DEVICE_UNSUPPORTED', detail: 'no such route' } });
});
// Readiness is the Device's own doing: the real Device writes this one line to stdout
// after its socket is bound, and stdout then becomes the private IPC channel. Same here, in that order.
server.listen(0, '127.0.0.1', () => {
  const port = server.address().port;
  process.stdout.write(JSON.stringify({ type: 'listening', address: '127.0.0.1:' + port }) + '\n', () => {
    // The host fixture learns the pid and port from this one stderr line; the product never sees it.
    process.stderr.write('LISTENING ' + process.pid + ' ' + port + '\n');
    process.stdin.on('data', onStdin);
  });
});
process.on('SIGTERM', () => process.exit(0));
process.stdin.on('end', () => process.exit(0));
// The private IPC: 4-byte big-endian length, then JSON. The start script already took the
// credential digest off this same stdin, so the first bytes read here are the first frame.
let buffered = Buffer.alloc(0);
const frame = (value) => { const text = JSON.stringify(value), head = Buffer.alloc(4); head.writeUInt32BE(Buffer.byteLength(text));
  return Buffer.concat([head, Buffer.from(text)]); };
const onFrame = (message) => {
  record({ transport: 'ipc', method: message.method, productId: message.params?.product_id, request: message.params });
  if (message.method === 'initialize') {
    process.stdout.write(frame({ id: message.id, result: { ipc_version: 2, identity } }));
  } else if (message.method === 'dispatch') {
    process.stdout.write(frame({ id: message.id, result: reply(message.params, 'ipc') }));
  } else process.stdout.write(frame({ id: message.id, error: { code: 'DEVICE_UNSUPPORTED', message: 'no such private method' } }));
};
// IPC frames are only read once the listening line has been flushed, so the two never interleave on stdout.
const onStdin = (chunk) => {
  buffered = Buffer.concat([buffered, chunk]);
  for (;;) {
    if (buffered.length < 4) return;
    const length = buffered.readUInt32BE(0);
    if (buffered.length < 4 + length) return;
    const message = JSON.parse(buffered.subarray(4, 4 + length).toString('utf8'));
    buffered = buffered.subarray(4 + length);
    onFrame(message);
  }
};
`;

export interface RustPackage { directory: string; digest: string }

/**
 * Build the Rust Device package with the layout `readRustDeviceArtifact` insists
 * on and `uploadRustRuntime` verifies member by member — exactly two ordinary
 * files, `bin/anywhere-device` and `manifest.json` — with the simulated Device
 * as the executable. The credential it will accept is baked into its bytes, so
 * the upload's SHA-256 checks cover it like any other byte of the binary.
 */
export async function rustPackage(scratch: string, home: string, log: string, deviceBinary?: string): Promise<RustPackage> {
  const directory = await realpath(await mkdtemp(path.join(scratch, "rust-artifact-")));
  const staging = path.join(directory, ".staging"), bin = path.join(staging, "bin");
  await mkdir(bin, { recursive: true });
  const executable = path.join(bin, "anywhere-device");
  if (deviceBinary) {
    // The explicit real-binary opt-in. The production script's own checks then admit it: owner, 0700,
    // executable, and the SHA-256 the upload wrote into the marker. Nothing else differs — the same
    // start script, the same arguments, the same two channels, the same assertions in the test.
    await copyFile(deviceBinary, executable);
    await chmod(executable, 0o700);
  } else {
  // The real `anywhere-device` is a static binary that needs nothing from PATH. The simulated one is a
  // Node script, so its shebang names this test's own `node` by absolute path: the account's PATH is
  // `tools:/usr/bin:/bin` and carries no interpreter, exactly as a minimal Linux account might not.
  await writeFile(executable, [
    `#!${process.execPath}`,
    ...[
      ["DEVICE_PROTOCOL_MODULE", protocolModule], ["DEVICE_PROTOCOL_VERSION", String(DEVICE_PROTOCOL_VERSION)],
      ["DEVICE_HOME", home], ["ANYWHERE_FIXTURE_LOG", log],
    ].map(([name, value]) => `process.env[${JSON.stringify(name)}] = ${JSON.stringify(value)};`),
    DEVICE_SOURCE, "",
  ].join("\n"), { mode: 0o700 });
  }
  await writeFile(path.join(staging, "manifest.json"), JSON.stringify({ schema: 1, profile: "rust-device", target, builtBy: "ssh-device-remote-fixture" }) + "\n");
  const archive = path.join(directory, target + ".tar.gz");
  await run("tar", ["-czf", archive, "-C", staging, "bin/anywhere-device", "manifest.json"]);  const digest = sha256(await readFile(archive)), deviceSha256 = sha256(await readFile(executable));
  await rm(staging, { recursive: true, force: true });
  await writeFile(path.join(directory, target + ".json"), JSON.stringify({ schemaVersion: 1, profile: "rust-device", target, archive: target + ".tar.gz",
    platform: "linux", arch: "x64", minimumGlibc: "2.28", devicePath: "bin/anywhere-device", deviceVersion: "0.0.0-fixture",
    deviceSha256, sha256: digest, protocolVersion: DEVICE_PROTOCOL_VERSION }));
  return { directory, digest };
}

/**
 * Bring up the ordinary-SSH host. The account is `fixture`; its HOME is a private
 * directory with an empty `project/` to root the Device in. The archive is
 * unpacked by the production upload script, so the Device that ends up running
 * is the one in the package, admitted by the production digest checks.
 */
export async function remoteFixture(): Promise<RemoteFixture> {
  const scratch = await realpath(await mkdtemp(path.join(tmpdir(), "ssh-product-remote-")));
  const home = path.join(scratch, "home"), tools = path.join(scratch, "tools"), project = path.join(home, "project");
  for (const directory of [home, tools, project]) await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const [name, body] of Object.entries(GNU_STAND_INS)) await writeFile(path.join(tools, name), body, { mode: 0o700 });
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "pkcs1", format: "pem" } });
  const key = utils.parseKey(privateKey);
  if (key instanceof Error || Array.isArray(key)) throw new Error("Could not construct the fixture host key");
  const hostKeyFingerprint = "SHA256:" + createHash("sha256").update(key.getPublicSSH()).digest("base64").replace(/=+$/, "");
  const password = "fixture password " + randomBytes(8).toString("hex");
  const devices: DeviceLaunch[] = [];
  const events: Array<[string, string, number, (number | null)?, (NodeJS.Signals | null)?]> = [];
  const sockets = new Set<Connection>(), refusals = new Map<string, number>();
  let connections = 0;
  const observation: RemoteObservation = { commands: [], uploads: [], devices, forwards: [], refusedForwards: 0, exits: [],
    connections: () => connections, open: () => sockets.size };
  const log = path.join(scratch, "device-requests.jsonl");
  await writeFile(log, "");
  const server = new Server({ hostKeys: [privateKey] }, (client) => {
    let runtime: DeviceLaunch | undefined;
    const publish = (launch: DeviceLaunch) => {
      runtime = launch;
      devices.push(launch);
      void launch.exited.then(() => { if (runtime === launch) runtime = undefined; });
    };
    sockets.add(client);
    client.on("error", () => undefined);
    client.once("close", () => sockets.delete(client));
    client.on("authentication", (ctx) => {
      if (ctx.method !== "password") { ctx.reject(["password"]); return; }
      if (ctx.username === "fixture" && ctx.password === password) { connections++; ctx.accept(); }
      else ctx.reject(["password"]);
    });
    client.on("session", (accept) => {
      accept().on("exec", (open, _reject, info) => {
        const command = info.command;
        observation.commands.push(command);
        const refusal = [...refusals].find(([marker]) => command.includes(marker));
        if (refusal) { const channel = open(); channel.exit(refusal[1]); channel.end(); return; }
        runExec(open(), command, publish);
      });
    });
    client.on("tcpip", (accept, reject, info) => {
      if (info.destIP !== "127.0.0.1" || !runtime || info.destPort !== runtime.port) { observation.refusedForwards++; reject(); return; }
      observation.forwards.push([info.destIP, info.destPort]);
      const channel = accept(), target = tcpConnect(info.destPort, info.destIP);
      target.on("error", () => channel.destroy());
      channel.once("close", () => target.destroy());
      channel.pipe(target).pipe(channel);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const env = { HOME: home, PATH: tools + ":/usr/bin:/bin", LC_ALL: "C" };
  /**
   * The cable comes out. The transport socket of every session is destroyed, so no DISCONNECT is
   * sent, no channel is closed and no exit status is delivered — the only thing the product can
   * learn is that the socket is gone. ssh2 exposes that socket only as an undocumented field, which
   * is why this one cast is here; `Connection.end()` would be a polite goodbye, not a fault.
   */
  const drop = async () => {
    for (const socket of sockets) ((socket as unknown as { _sock?: { destroy(): void } })._sock ?? (socket as unknown as { destroy(): void })).destroy();
    await until(() => sockets.size === 0, "every SSH connection to be gone");
  };

  /** Run one exec request the way a login shell would: `/bin/sh -c '<command>'`, its stdin on the channel. */
  function runExec(channel: ServerChannel, command: string, publish: (launch: DeviceLaunch) => void): void {
    const child = spawn("/bin/sh", ["-c", command], { env, cwd: home, stdio: ["pipe", "pipe", "pipe"] });
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) =>
      child.once("close", (code, signal) => resolve({ code, signal })));
    const isUpload = command.includes(".upload-rust."), uploaded: Buffer[] = [];
    const born = Date.now();
    const tag = command.includes(".upload-rust.") ? "upload" : command.includes("--ssh-reverse-stdio") ? "start" : "preflight";
    let scriptStderr = "";
    const closed = new Promise<void>((resolve) => channel.once("close", resolve));    channel.on("data", (chunk: Buffer) => { if (isUpload) uploaded.push(chunk); child.stdin.write(chunk); });
    // Stdin EOF and session close are two different things to a script, and the product uses both.
    // A preflight or upload ends stdin at once and means "input finished, run to completion"; the
    // start script leaves stdin open as the private IPC and it ends only when the session is torn
    // down. So EOF only closes the script's stdin. The signal is the session's: a real sshd sends
    // SIGHUP when the channel closes, which the production script's trap turns into the Device's
    // SIGTERM. Sending it on EOF instead would kill a preflight mid-run and read as a failed check.
    channel.once("end", () => { events.push(["eof", tag, Date.now() - born]); child.stdin.end(); });
    void closed.then(() => { events.push(["closed", (command.includes(".upload-rust.") ? "upload" : command.includes("--ssh-reverse-stdio") ? "start" : "preflight"), Date.now() - born]); });
    void closed.then(() => {
      child.stdin.destroy();
      try { process.kill(child.pid!, "SIGHUP"); } catch { /* already gone */ }
    });
    // The script's stderr is the channel's stderr, as under a real sshd.
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (text: string) => {
      // The simulated Device announces its pid and port once on stderr; the real Device writes nothing
      // there. The announcement is the host's to read, not the product's, so it is never forwarded.
      const announced = /^LISTENING (\d+) (\d+)\n$/m.exec(text);
      if (announced) {
        // Only the simulated Device writes this; the real one writes nothing to stderr. It carries the
        // pid, so the test can observe the process itself rather than only the script that waits on it.
        const pid = Number(announced[1]);
        const launch = devices.find((item) => item.pid === undefined);
        if (launch) Object.assign(launch, { pid, exited: new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
          const ask = () => { try { process.kill(pid, 0); } catch { resolve({ code: null, signal: null }); return; } setTimeout(ask, 20); };
          ask();
        }) });
        return;
      }
      channel.stderr.write(text);
      scriptStderr += text;    });
    // Readiness is the producer's own line on stdout, the one production contract every Device
    // honours; the loopback port it bound is learned here, for the simulated and the real one alike.
    let stdoutSeen = "";
    let announcedPort = false;
    child.stdout.on("data", (chunk: Buffer) => {
      channel.write(chunk);
      if (tag !== "start" || announcedPort) return;
      stdoutSeen += chunk.toString("utf8");
      // Parse complete readiness records for this launch only. Later output carries private IPC frames.
      for (let end = stdoutSeen.indexOf("\n"); end >= 0; end = stdoutSeen.indexOf("\n")) {
        const line = stdoutSeen.slice(0, end);
        stdoutSeen = stdoutSeen.slice(end + 1);
        let record: { type?: unknown; address?: unknown };
        try { record = JSON.parse(line); } catch { continue; }
        const address = typeof record?.address === "string" ? /^127\.0\.0\.1:(\d+)$/.exec(record.address) : null;
        const port = Number(address?.[1]);
        if (record?.type !== "listening" || !Number.isInteger(port) || port < 1 || port > 65535) continue;
        announcedPort = true;
        stdoutSeen = "";
        publish({ port, asked: [], exited });
        return;
      }
    });
    void exited.then(async (result) => {
      events.push(["exit", (command.includes(".upload-rust.") ? "upload" : command.includes("--ssh-reverse-stdio") ? "start" : "preflight"), Date.now() - born, result.code, result.signal]);
      if (isUpload && uploaded.length) observation.uploads.push(Buffer.concat(uploaded));
      observation.exits.push([result.code, scriptStderr]);
      channel.exit(result.code ?? 1);
      channel.end();
    }, () => { channel.exit(1); channel.end(); });
  }
  return {
    scratch, home, project, store: path.join(home, ".local", "share", "anywhere-device-runtime"), log,
    address: { host: "127.0.0.1", port: (server.address() as { port: number }).port, username: "fixture" }, hostKeyFingerprint, password, observation,
    refuseExec: (marker, status) => { refusals.set(marker, status); },
    events,
    dropConnections: drop,
    close: async () => {
      await drop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      // The script's own trap turns the hangup into the Device's SIGTERM; give it that chance before forcing.
      await Promise.all(devices.map((device) => Promise.race([device.exited, new Promise((resolve) => setTimeout(resolve, 3_000))])));
      for (const device of devices) { if (device.pid === undefined) continue; try { process.kill(device.pid, "SIGKILL"); } catch { /* already gone */ } }
      await rm(scratch, { recursive: true, force: true });
    },
  };
}

/**
 * Everything the simulated Devices have recorded so far, as the test-facing `DeviceRequest`s.
 * Each launch's `asked` is filled from the same read, so the two views never disagree.
 */
export async function deviceRequests(fixture: RemoteFixture): Promise<Array<DeviceRequest & { pid: number }>> {
  const text = await readFile(fixture.log, "utf8");
  const entries = text.split("\n").filter(Boolean).map((line) => JSON.parse(line) as DeviceRequest & { pid: number });
  for (const device of fixture.observation.devices) device.asked.splice(0, device.asked.length,
    ...entries.filter((entry) => entry.pid === device.pid).map(({ pid: _pid, ...rest }) => rest));
  return entries;
}

/** List the package directories the account's store holds (staging and private files excluded). */
export async function installedPackages(store: string): Promise<string[]> {
  return (await readdir(store)).filter((name) => !name.startsWith("."));
}
