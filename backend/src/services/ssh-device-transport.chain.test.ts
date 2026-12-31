/**
 * The remote-Device chain the product ships TODAY, run for real over SSH: the package goes up, the host
 * mints the installation's TLS material and installs the Runtime beneath a verified data root, the product
 * asks the host to start it, and the product's own TLS-verified confirmation judges the answer.
 *
 * WHAT RUNS FOR REAL — everything on the product side, and the scripts themselves.
 *   · `connectSsh`: the ssh2 client, the host-key pin, the password authentication.
 *   · `uploadRustRuntime`, `installRustManualHttpsRuntime`, `startRustManualHttpsRuntime`: the exec requests the
 *     product composes (a whole script by name, its arguments, the archive or one JSON object on stdin), the
 *     exit-status mapping, the receipt checked against what the product already knows, and `probeRuntime`'s
 *     confirmation over TLS against the saved CA and the leaf the script read off the disk.
 *   · The fifteen remote scripts' REAL text, from the registry, executed by a real `/bin/sh`. What is
 *     asserted is what landed on disk.
 *   · `connectDeviceDetail`, the product's own way to a Device client, and one real `file.read` through it.
 *
 * WHAT STANDS IN — the operating system, and the Device binary. This is macOS, not the Linux x86_64 glibc
 * host the scripts target, so a private `tools/` directory carries stand-ins mapping the GNU invocations the
 * scripts make onto their BSD counterparts (the recipe `ssh-device-transport.rust-upload.test.ts` uses). The
 * Device binary is a Node script that speaks the real Device protocol over HTTPS with the certificate the
 * install script minted; it validates its own `capabilities` reply with the contract's `assertDeviceFacts`
 * before it is ever sent, and accepts a bearer iff it hashes to the credential digest the install wrote —
 * all the real Device is ever given, too.
 *
 * TWO REWRITES, MADE ONLY TO THE COPY THE HOST EXECUTES, never to the request the product sent. The scripts
 * fix their own PATH in the first line of the preamble, and the product sends every request through
 * `/usr/bin/env -i`, so no environment handed to the child can carry the stand-ins into a script. On the
 * executed copy only: the system PATH literal is replaced by one with `tools/` in front, and the account-home
 * seam the scripts provide for exactly this (`ANYWHERE_DEVICE_ACCOUNT_HOME_TEST`; a Mac has no `getent`) is
 * set. Every request the product composed is asserted on untouched, from `commands`.
 *
 * ── THE BOUNDARY. Read this before trusting a green run. ───────────────────────────────────────────────
 * The whole chain needs TWO things of its host, and macOS has neither: a `/proc` the start script can read a
 * process identity from, and an `openssl verify` that accepts `-verify_ip` / `-verify_hostname` (OpenSSL
 * 1.1.1 or newer; macOS ships LibreSSL, whose `verify` has neither option). The blocks below are selected by
 * those two host facts, measured at load, and they prove DIFFERENT things. A block is never "skipped": on any
 * given host exactly one has a body to run, and its name says what it proved there.
 *
 *   Linux with OpenSSL >= 1.1.1 (`/proc` present, `-verify_ip` accepted) proves the WHOLE chain: upload →
 *   install → start → the product's TLS confirmation → a request served by the started Device. That is what
 *   this file is for, and it is the ONLY host on which it is proved.
 *
 *   macOS (`/proc` absent, `-verify_ip` not accepted) proves the chain UP TO the install — the package goes up
 *   and the store layout is right, byte for byte; the data root is resolved and its private storage created —
 *   and then proves that the install is REFUSED, by the script's own certificate self-check, on a real
 *   channel, with the product mapping it to its own error. It does NOT prove an installation, a start, or a
 *   request, and a green run here is NOT "the chain works".
 *
 * WHY THE macOS REFUSALS ARE PROVED FROM A RE- RUN OF THE SENT SCRIPT, AND NOT FROM ITS STDERR. Both refusals
 * are the scripts' own doing and both hide their cause by design: `fail` prints one line carrying no path,
 * host, digest or material, and the certificate self-check discards `openssl`'s output outright. So the
 * product's stderr can never name `/proc` or `-verify_ip`. What CAN be examined is the exact text the product
 * sent (taken from `commands`, never re-typed here): it is re-run under `sh -x` with `$LINENO` in the prompt,
 * and the last line executed before the refusal must be the `/proc` read, or the `openssl verify` that this
 * host's `openssl` cannot run. Each refusal is thereby tied to its cause, and not merely to "something failed".
 *
 * EACH HOST FACT IS ASSERTED, NOT ASSUMED. The macOS block begins by asserting that this host's `openssl
 * verify` rejects `-verify_ip` and that `/proc` is absent. If macOS ever ships an OpenSSL that accepts it, or
 * a `/proc`, that assertion turns red rather than letting the block pass for a reason that is no longer true.
 *
 * NEITHER host proves the real Rust Device runs on Linux: that needs a Linux x86_64 glibc host and the real
 * binary, and is the guest smoke's to show (`scripts/rust-ssh-guest-smoke.mjs`).
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, generateKeyPairSync, X509Certificate } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEVICE_PROTOCOL_VERSION, type DeviceFacts } from "@anywhere-x/device-protocol";
import type { Device } from "@anywhere-x/engine-sdk";
import { Client, Server, utils, type Connection } from "ssh2";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { rustPackage } from "../test-utils/ssh-device-remote-fixture";
import { parseRemoteScriptRequest, type RemoteScriptRequest } from "../test-utils/remote-script-request";
import { connectDeviceDetail } from "./device-runtime-client";
import { remoteScript, type RemoteScriptName } from "./remote-device-scripts-registry";
import { connectSsh, installRustManualHttpsRuntime, startRustManualHttpsRuntime, uploadRustRuntime,
  type RustDeviceArtifact, type RustManualHttpsInstallation, type RustManualHttpsTarget, type RustManualRuntimeCredential } from "./ssh-device-transport";

const run = promisify(execFile);
const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const posix = process.platform !== "win32";
/** Whether the start script can read a process identity on this host. */
const hasProc = existsSync("/proc/self");
/**
 * Whether this host's `openssl verify` accepts the option the install script's certificate self-check passes.
 * Measured the way the script uses it — `-verify_ip` against a throwaway self-signed certificate — so the
 * answer is about the binary the script will resolve, not about a version string. OpenSSL >= 1.1.1 verifies
 * it; LibreSSL prints its usage and fails.
 */
function opensslVerifiesIp(): boolean {
  const directory = mkdtempSync(path.join(tmpdir(), "openssl-fact-"));
  try {
    // Test option support with a certificate that actually covers the requested IP.
    writeFileSync(path.join(directory, "req.cnf"),
      "[req]\ndistinguished_name=dn\nx509_extensions=ext\n[dn]\n[ext]\nsubjectAltName=IP:127.0.0.1\n");
    execFileSync("/usr/bin/openssl", ["req", "-config", "req.cnf", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
      "-keyout", "k.pem", "-out", "c.pem", "-subj", "/CN=anywhere-fact", "-days", "1"], { cwd: directory, stdio: "ignore" });
    const result = spawnSync("/usr/bin/openssl", ["verify", "-CAfile", "c.pem", "-verify_ip", "127.0.0.1", "c.pem"], { cwd: directory, encoding: "utf8" });
    return result.status === 0;
  } finally { rmSync(directory, { recursive: true, force: true }); }
}
const opensslVerifies = opensslVerifiesIp();
/** The one system PATH every script fixes for itself in the first line of its preamble. */
const systemPath = "/usr/sbin:/usr/bin:/sbin:/bin";
const password = "fixture-chain-password";
const deviceId = "device-chain-1";
const port = 28443;
const token = "dc1_" + "b".repeat(43);
const knownFile = "known.txt";
const knownBytes = "known bytes, written before the Device ever ran\n";

/**
 * GNU `stat -c FMT FILE`, one conversion at a time, onto BSD `stat -f`. Three differences matter here:
 *   · a path that does not exist is a FAILURE with no output. The data-root walk's `if ! x=$(stat …)` is what
 *     decides to create a missing directory; a successful `0000::::` reads as "exists, and is not a directory";
 *   · `%f` is the raw mode in HEX. BSD prints it as OCTAL text, so it is read back as octal and printed as hex:
 *     a 0700 directory is `41c0`, which is what the walk's `4[0-9a-f][0-9a-f][0-9a-f]` directory test wants;
 *   · `%a` is the permission bits, which BSD spells `%OLp`.
 * Only the conversions the scripts use are translated; any other is an error, never a guess.
 */
const GNU_STAT = `#!/bin/sh
[ -e "$3" ] || [ -L "$3" ] || exit 1
fmt="$2"; file="$3"; out=""
while [ -n "$fmt" ]; do
  letter=
  case "$fmt" in
    %*) letter=$(printf '%s' "$fmt" | cut -c2); fmt=$(printf '%s' "$fmt" | cut -c3-) ;;
    *) out="$out$(printf '%s' "$fmt" | cut -c1)"; fmt=$(printf '%s' "$fmt" | cut -c2-) ;;
  esac
  case "$letter" in
    f) out="$out$(printf '%04x' "0$(/usr/bin/stat -f '%p' "$file")")";;
    a) out="$out$(/usr/bin/stat -f '%OLp' "$file")";;
    u) out="$out$(/usr/bin/stat -f '%u' "$file")";;
    s) out="$out$(/usr/bin/stat -f '%z' "$file")";;
    d) out="$out$(/usr/bin/stat -f '%d' "$file")";;
    i) out="$out$(/usr/bin/stat -f '%i' "$file")";;
    '') ;;
    *) exit 1;;
  esac
done
printf '%s\\n' "$out"
`;

/**
 * The simulated Device. The REAL start script launches it with the REAL argument list; it serves the Device
 * protocol over HTTPS with the certificate the install script minted (`--tls-bundle-file`), so the product's
 * `probeRuntime` verifies it exactly as it would the real binary. It serves identity, capabilities and
 * `file.read`; everything else gets the contract's own `rejected` envelope. It appends every request it
 * receives to a log file — the one channel the test can read without touching a channel that is the product's.
 */
const DEVICE_SOURCE = String.raw`
import { createServer } from 'node:https';
import { createHash } from 'node:crypto';
import { appendFileSync, readFileSync } from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2);
const option = (name) => { const index = args.indexOf(name); return index < 0 ? undefined : args[index + 1]; };
const listen = option('--listen'), deviceId = option('--device-id');
const credentialFile = option('--credential-sha256-file'), tlsFile = option('--tls-bundle-file');
const log = process.env.ANYWHERE_FIXTURE_LOG, home = process.env.DEVICE_HOME;
if (args[0] !== 'http' || !listen || !deviceId || !credentialFile || !tlsFile || !log) process.exit(2);
const { requestFingerprint, assertDeviceFacts } = await import(process.env.DEVICE_PROTOCOL_MODULE);
const version = Number(process.env.DEVICE_PROTOCOL_VERSION);
const credentialDigest = readFileSync(credentialFile, 'utf8').trim();
const accepts = (bearer) => typeof bearer === 'string' && createHash('sha256').update(bearer).digest('hex') === credentialDigest;
const record = (entry) => appendFileSync(log, JSON.stringify({ pid: process.pid, ...entry }) + '\n');
const instance = 'device-instance-' + process.pid;
const identity = { protocol_version: version, device_id: deviceId, runtime_instance_id: instance };
const facts = (request) => ({ protocol_version: version, device_id: deviceId, runtime_instance_id: instance,
  runtime_version: 'simulated-device', os: 'linux', arch: 'x86_64', shell: '/bin/sh', terminal_input_dedupe_window: 4096,
  directories: { home },
  directory_status: { home: 'available', tmp: 'missing', desktop: 'unsupported', downloads: 'unsupported',
    documents: 'missing', pictures: 'unknown', music: 'error', movies: 'unsupported' },
  sandbox: 'none', sandbox_reason: 'simulated producer', scan_no_follow_symlinks: true, request_dedupe: false,
  admission_clock: { domain: 'device_runtime_monotonic', clock_id: 'clock-' + instance, sample_id: 'sample-' + request.request_id,
    runtime_instance_id: instance, probe_request_id: request.request_id, device_sent_at: new Date().toISOString(),
    sample_expires_at: new Date(Date.now() + 330000).toISOString(), precision_ms: 1, max_rate_error_ppm: 1000,
    default_admission_horizon_ms: 30000, max_admission_horizon_ms: 300000 } });
const reply = (request) => {
  const head = { device_id: deviceId, runtime_instance_id: instance, request_id: request.request_id,
    operation: request.operation, request_fingerprint: requestFingerprint(request) };
  if (!accepts(request.authorization?.device_auth?.credential)) {
    return { ...head, state: 'rejected', error: { code: 'CREDENTIAL_INVALID', detail: 'the bearer is not this Device credential' }, result_certainty: 'not_executed' };
  }
  if (request.operation === 'capabilities') { const value = facts(request); assertDeviceFacts(value); return { ...head, state: 'completed', result: value }; }
  if (request.operation === 'file.read') {
    // root is the data root the product resolved; path is relative to it.
    const target = path.resolve(request.params.root, request.params.path);
    try {
      const data = readFileSync(target), offset = request.params.offset ?? 0;
      if (offset > data.length) return { ...head, state: 'rejected', error: { code: 'INVALID_ARGUMENT', detail: 'offset past end' }, result_certainty: 'not_executed' };
      const slice = data.subarray(offset);
      return { ...head, state: 'completed', result: { delivery: 'inline', size: data.length, byte_length: slice.length, offset,
        next_offset: offset + slice.length, eof: offset + slice.length >= data.length, data_b64: slice.toString('base64') } };
    } catch { return { ...head, state: 'rejected', error: { code: 'FILE_NOT_FOUND', detail: 'no such file' }, result_certainty: 'not_executed' }; }
  }
  return { ...head, state: 'rejected', error: { code: 'DEVICE_UNSUPPORTED', detail: 'the simulated Device does not serve ' + request.operation }, result_certainty: 'not_executed' };
};
// One request per connection and no keep-alive, as the real Device serves.
const server = createServer({ key: readFileSync(tlsFile), cert: readFileSync(tlsFile), keepAlive: false }, async (req, res) => {
  const json = (status, value) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(value)); };
  if (req.method === 'GET' && req.url === '/v1/device/identity') return json(200, identity);
  if (req.method === 'POST' && req.url === '/v1/device') {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    let request; try { request = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { return json(400, { error: { code: 'INVALID_ARGUMENT', detail: 'not JSON' } }); }
    record({ transport: 'http', listenerId: instance, op: request.operation, device_id: request.device_id, runtime_instance_id: request.runtime_instance_id,
      stage: request.authorization?.stage, transport_authorization: request.authorization?.transport, auth_context: request.authorization?.auth_context,
      request_id: request.request_id, params: request.params });
    return json(200, reply(request));
  }
  json(404, { error: { code: 'DEVICE_UNSUPPORTED', detail: 'no such route' } });
});
const host = listen.startsWith('[') ? listen.slice(1, listen.indexOf(']')) : listen.slice(0, listen.lastIndexOf(':'));
const port = Number(listen.slice(listen.lastIndexOf(':') + 1));
server.listen(port, host, () => {
  // The one line of the production contract every Device honours: ready on stdout, then stdout is the product's.
  process.stdout.write(JSON.stringify({ type: 'listening', address: listen }) + '\n', () => {
    // The host fixture reads pid and port from this line. The real Device writes nothing to stderr; this one
    // line is the host's to read and is never forwarded to the product.
    process.stderr.write('LISTENING ' + process.pid + ' ' + server.address().port + '\n');
  });
});
process.on('SIGTERM', () => process.exit(0));
// --parent-control: EOF on stdin is the graceful stop, the same path SIGTERM takes.
process.stdin.on('end', () => process.exit(0));
process.stdin.resume();
`;

/** One stand-in per GNU invocation the management scripts make that a macOS host does not carry. */
const standIns = (home: string): Record<string, string> => ({
  uname: '#!/bin/sh\n[ "$1" = -s ] && printf "Linux\\n" || printf "x86_64\\n"\n',
  getconf: '#!/bin/sh\nprintf "glibc 2.28\\n"\n',
  // Only the one lookup the account check makes: this account's home. The scripts' own test seam names it instead.
  getent: `#!/bin/sh\n[ "$1" = passwd ] && printf 'fixture:x:501:501::${home}:/bin/sh\\n'\n`,
  // A single test process holds no other lock, so the account is never contended: held for this shell's life.
  flock: '#!/bin/sh\nexit 0\n',
  // GNU setsid detaches into a new session. There is no macOS setsid; the program is run as this shell's child.
  setsid: '#!/bin/sh\nexec "$@"\n',
  readlink: '#!/bin/sh\n[ "$1" = -f ] && exec /bin/realpath "$2"\nexec /usr/bin/readlink "$@"\n',
  sha256sum: '#!/bin/sh\nif [ $# -eq 0 ]; then cat | /usr/bin/shasum -a 256 | cut -d " " -f 1 | sed \'s/$/  -/\'; else for f in "$@"; do printf \'%s  %s\\n\' "$(/usr/bin/shasum -a 256 "$f" | cut -d " " -f 1)" "$f"; done; fi\n',
  stat: GNU_STAT,
});

interface Host {
  readonly scratch: string;
  readonly home: string;
  readonly tools: string;
  readonly project: string;
  /** The simulated Device's request log. */
  readonly log: string;
  /** Every exec request the product sent, untouched, in arrival order. */
  readonly commands: string[];
  /** Every script that exited, as `[name, exit code, stderr]`, in the order they exited. */
  readonly exits: Array<[string, number | null, string]>;
  /** The bytes that reached the upload channel's stdin. */
  readonly uploads: Buffer[];
  /** The pids the simulated Device announced for itself. */
  readonly devicePids: number[];
  readonly address: { host: string; port: number; username: string; host_key_fingerprint: string };
}
interface Chain {
  /** The private tree the host's HOME and tools/ live in. */
  readonly scratch: string;
  readonly host: Host;
  readonly artifact: RustDeviceArtifact;
  readonly ssh: Client;
  installation?: RustManualHttpsInstallation;
  /** The Runtime instance the product's own probe confirmed; the identity every later request is bound to. */
  runtimeInstanceId?: string;
  target?: RustManualHttpsTarget;
  credential?: RustManualRuntimeCredential;
}

const scratches: string[] = [];
const servers: Array<{ server: Server; sockets: Set<Connection> }> = [];
const clients: Client[] = [];
const children = new Set<ChildProcess>();

async function stopEverything(): Promise<void> {
  for (const client of clients) { try { client.end(); } catch { /* already gone */ } }
  clients.length = 0;
  for (const child of children) { try { child.kill("SIGKILL"); } catch { /* already gone */ } }
  children.clear();
  for (const { server, sockets } of servers) {
    for (const socket of sockets) { try { socket.end(); } catch { /* already gone */ } }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  servers.length = 0;
  for (const dir of scratches) await rm(dir, { recursive: true, force: true });
  scratches.length = 0;
}

/** The two rewrites of the file header, applied to the copy the host executes and to nothing else. */
const forExecution = (command: string, host: Host): string => command.replaceAll(systemPath, `${host.tools}:${systemPath}`)
  .replace('"HOME=$HOME"', `"HOME=$HOME" "ANYWHERE_DEVICE_ACCOUNT_HOME_TEST=${host.home}"`);

/**
 * The "remote" host: a real ssh2 server whose every exec is RUN, the way a login shell would run it. Every
 * request is recorded untouched FIRST; only the copy handed to `/bin/sh` is rewritten. Anything that is not
 * one of the product's remote-script requests is refused and never run — with the one exception of the
 * product's read-only port query, which is answered without a shell.
 */
async function startHost(): Promise<Host> {
  const scratch = await realpath(await mkdtemp(path.join(tmpdir(), "ssh-device-chain-")));
  scratches.push(scratch);
  const home = path.join(scratch, "home"), tools = path.join(scratch, "tools"), project = path.join(home, "project");
  for (const directory of [home, tools, project]) await mkdir(directory, { recursive: true, mode: 0o700 });
  // GNU stat already implements -c on Linux. The macOS adapter calls BSD stat -f.
  if (process.platform === "darwin") {
    for (const [name, body] of Object.entries(standIns(home))) await writeFile(path.join(tools, name), body, { mode: 0o700 });
  }
  const log = path.join(scratch, "device-requests.jsonl");
  await writeFile(log, "");
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "pkcs1", format: "pem" } });
  const key = utils.parseKey(privateKey);
  if (key instanceof Error || Array.isArray(key)) throw new Error("Could not construct the fixture host key");
  const hostKeyFingerprint = "SHA256:" + createHash("sha256").update(key.getPublicSSH()).digest("base64").replace(/=+$/, "");
  const commands: string[] = [], exits: Array<[string, number | null, string]> = [], uploads: Buffer[] = [], devicePids: number[] = [];
  const sockets = new Set<Connection>();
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
      const request = parseRemoteScriptRequest(info.command);
      if (!request) {
        if (/^set -u\nport=\d+\n/.test(info.command)) {
          const channel = open();
          // The readable side must be resumed or the EOF that ends the query is never seen. (`stderr` here is
          // the writable side the host answers on — it has no resume.)
          channel.resume();
          channel.once("end", () => { channel.exit(0); channel.end(); });
          return;
        }
        reject(); return;
      }
      const child = spawn("/bin/sh", ["-c", forExecution(info.command, host)], { env: { HOME: home, PATH: tools + ":" + systemPath, LC_ALL: "C" },
        cwd: home, stdio: ["pipe", "pipe", "pipe"] });
      children.add(child);
      child.once("close", () => children.delete(child));
      const channel = open();
      const received: Buffer[] = [];
      channel.on("data", (chunk: Buffer) => { received.push(Buffer.from(chunk)); child.stdin.write(chunk); });
      channel.once("end", () => child.stdin.end());
      // An upload refused before it reads closes its stdin early; the child's write side must not keep it alive.
      child.stdin.on("error", () => undefined);
      let stderr = "";
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (text: string) => {
        const announced = /^LISTENING (\d+) (\d+)\n/m.exec(text);
        if (announced) { devicePids.push(Number(announced[1])); return; }
        stderr += text;
        channel.stderr.write(text);
      });
      let size = 0;
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 64 * 1024) { channel.destroy(); return; }
        channel.stdout.write(chunk);
      });
      child.once("error", () => reject());
      child.once("close", (code) => {
        if (request.script === "package-publish" && received.length) uploads.push(Buffer.concat(received));
        exits.push([request.script, code, stderr]);
        channel.exit(code ?? 1); channel.end();
      });
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push({ server, sockets });
  const host: Host = { scratch, home, tools, project, log, commands, exits, uploads, devicePids,
    address: { host: "127.0.0.1", port: (server.address() as { port: number }).port, username: "fixture", host_key_fingerprint: hostKeyFingerprint } };
  return host;
}

const sent = (host: Host, from = 0): RemoteScriptRequest[] => host.commands.slice(from).map(parseRemoteScriptRequest)
  .map((item) => { if (!item) throw new Error("The product sent something that is not a remote-script request"); return item; });
const names = (requests: RemoteScriptRequest[]): string[] => requests.map((item) => item.script);
const mode = async (file: string) => ((await stat(file)).mode & 0o777).toString(8);
const entries = async (directory: string) => (await readdir(directory)).sort();
const b64 = (text: string) => Buffer.from(text).toString("base64");

/** Bring the host up, pin a session to it with the product's own `connectSsh`, and build a real package. */
async function bringUp(): Promise<Chain> {
  const host = await startHost();
  await writeFile(path.join(host.project, knownFile), knownBytes);
  const prelude = [`#!${process.execPath}`,
    ...[["DEVICE_PROTOCOL_MODULE", require.resolve("@anywhere-x/device-protocol")], ["DEVICE_PROTOCOL_VERSION", String(DEVICE_PROTOCOL_VERSION)],
      ["DEVICE_HOME", host.home], ["ANYWHERE_FIXTURE_LOG", host.log]]
      .map(([name, value]) => `process.env[${JSON.stringify(name)}] = ${JSON.stringify(value)};`),
  ].join("\n") + "\n";
  let executable = Buffer.from(prelude + DEVICE_SOURCE);
  if (process.platform === "linux") {
    // A shebang would identify Node itself as the package in /proc/<pid>/exe.
    const fixture = path.join(host.scratch, "listener.mjs");
    const launcher = path.join(host.scratch, "listener");
    await writeFile(fixture, executable);
    await run("cc", [path.resolve("src/test-utils/ssh-listener-fixture.c"), "-o", launcher,
      "-DNODE_EXECUTABLE=" + JSON.stringify(process.execPath), "-DFIXTURE_MODULE=" + JSON.stringify(fixture)]);
    executable = await readFile(launcher);
  }
  const pkg = await rustPackage(host.scratch, "", "", executable);
  const manifest = JSON.parse(await readFile(path.join(pkg.directory, "linux-x64-glibc.json"), "utf8")) as { deviceSha256: string };
  const artifact: RustDeviceArtifact = { archive: path.join(pkg.directory, "linux-x64-glibc.tar.gz"), digest: pkg.digest,
    minimumGlibc: "2.28", devicePath: "bin/anywhere-device", deviceSha256: manifest.deviceSha256 };
  const ssh = await connectSsh(host.address, password, new AbortController().signal);
  clients.push(ssh);
  return { scratch: host.scratch, host, artifact, ssh };
}

/** One real request through the product's own client: read the known file back and compare the bytes. */
async function readThroughProductClient(current: Chain, runtimeInstanceId: string): Promise<void> {
  const { host, installation } = current;
  const root = installation!.root;
  // A deployment-style detail: the credential rides in the headers the product would otherwise unseal from a row.
  const detail = { device_id: deviceId, name: "chain", description: "", type: "http", config: { root_path: root },
    endpoints: { base_url: `https://127.0.0.1:${port}`, root_path: root, tls_ca_pem: installation!.caPem, headers: { Authorization: "Bearer " + token } } };
  const device: Device = await connectDeviceDetail(detail as never, root, {
    authContext: { kind: "direct_device", authorization_context_id: "chain-test-selection" },
    timeoutMs: 20_000, expectedIdentity: { stableDeviceId: deviceId, runtimeInstanceId } });
  // `capabilities()` is the friendly declaration, whose runtime_instance_id is optional. The verified facts,
  // bound to the instance, are what the product itself reads (device-runtime-client.ts: terminalDeviceFacts).
  await device.capabilities();
  const verified = (device as Device & { verifiedCapabilities?: Readonly<DeviceFacts> }).verifiedCapabilities;
  if (!verified) throw new Error("The client holds no verified capabilities after its capabilities read");
  const facts: DeviceFacts = { ...verified };
  expect(facts).toMatchObject({ device_id: deviceId, protocol_version: DEVICE_PROTOCOL_VERSION, runtime_instance_id: runtimeInstanceId });
  const file = await device.files.read(knownFile);
  expect(Buffer.from(file.bytes).toString("utf8")).toBe(knownBytes);
  expect(file.size).toBe(Buffer.byteLength(knownBytes));
  // And the Device saw it in the contract's shape, bound to the instance the product pinned.
  const seen = await deviceLog(host);
  const read = seen.find((entry) => entry.op === "file.read");
  expect(read).toMatchObject({ device_id: deviceId, listenerId: runtimeInstanceId, runtime_instance_id: runtimeInstanceId, stage: "device_dispatch", transport: "http" });
}

interface DeviceLogEntry { op: string; device_id: string; listenerId: string; runtime_instance_id?: string; stage: string; transport: string }
const deviceLog = async (host: Host): Promise<DeviceLogEntry[]> => (await readFile(host.log, "utf8")).split("\n").filter(Boolean)
  .map((line) => JSON.parse(line) as DeviceLogEntry & { transport_authorization?: string })
  .map(({ transport_authorization, ...entry }) => ({ ...entry, transport: transport_authorization ?? "" }));

/** Step 1, on every host: the package goes up and is published under its digest. */
async function upload(current: Chain): Promise<void> {
  const { host, artifact, ssh } = current;
  const before = host.commands.length;
  await uploadRustRuntime(ssh, artifact);
  const requests = sent(host, before);
  expect(names(requests)).toEqual(["package-publish"]);
  expect(requests[0]!.text).toBe(remoteScript("package-publish"));
  expect(requests[0]!.args).toEqual([artifact.digest, artifact.deviceSha256]);
  expect(requests[0]!.rootRisk).toBe(false);
  expect(host.commands[before]).not.toContain(artifact.archive);
  expect(host.uploads).toEqual([await readFile(artifact.archive)]);
  expect(host.exits.filter(([name]) => name === "package-publish")).toEqual([["package-publish", 0, ""]]);
  // What landed is the released store layout, checked field by field on the bytes on disk.
  const base = path.join(host.home, ".local", "share", "anywhere-device-runtime"), pkg = path.join(base, artifact.digest);
  expect(await entries(base)).toEqual([artifact.digest]);
  expect(await entries(pkg)).toEqual([".anywhere-artifact-sha256", ".anywhere-device-sha256", "bin", "manifest.json"]);
  expect(await mode(pkg)).toBe("700");
  expect(await mode(path.join(pkg, "bin", "anywhere-device"))).toBe("700");
  expect(await mode(path.join(pkg, "manifest.json"))).toBe("600");
  for (const [marker, value] of [[".anywhere-artifact-sha256", artifact.digest], [".anywhere-device-sha256", artifact.deviceSha256]] as const) {
    expect(await readFile(path.join(pkg, marker), "utf8"), marker).toBe(value + "\n");
  }
  expect(sha256(await readFile(path.join(pkg, "bin", "anywhere-device")))).toBe(artifact.deviceSha256);
  // No staging left behind.
  expect((await entries(base)).filter((name) => name.startsWith("."))).toEqual([]);
}

/**
 * Step 2: the product asks the host to install. Unlike `upload` this does not assert the outcome — on macOS
 * the install is legitimately refused — it records what the product and the host each said, and returns both.
 */
async function install(current: Chain): Promise<{ outcome: "installed"; installation: RustManualHttpsInstallation } | { outcome: "refused"; error: { code?: string; status?: number; retryable?: boolean } }> {
  const { host, artifact, ssh } = current;
  const before = host.commands.length;
  const result = await installRustManualHttpsRuntime(ssh, artifact, { deviceId, endpointHost: "127.0.0.1", port, root: "~/project", token })
    .then((installation) => ({ outcome: "installed" as const, installation }),
      (error: unknown) => ({ outcome: "refused" as const, error: error as { code?: string; status?: number; retryable?: boolean } }));
  // The port is asked about before anything is written — a plain read-only query, not one of the scripts —
  // then storage resolves the root, then install mints. Identical on every host.
  const commands = host.commands.slice(before);
  expect(commands[0]).toMatch(/^set -u\nport=\d+\n/);
  const requests = sent(host, before + 1);
  expect(names(requests)).toEqual(["storage", "install"]);
  for (const request of requests) expect(request.text).toBe(remoteScript(request.script as RemoteScriptName));
  expect(requests[0]!.args).toEqual([b64("~/project"), "yes"]);
  expect(requests[1]!.args).toEqual([b64("~/project"), artifact.digest, artifact.deviceSha256]);
  expect(requests.every((item) => item.rootRisk === false)).toBe(true);
  // The token never travels in a command line; only its digest reaches the host, on stdin.
  for (const command of commands) expect(command).not.toContain(token);
  expect(host.exits.filter(([name]) => name === "storage").at(-1)).toEqual(["storage", 0, ""]);
  if (result.outcome === "installed") {
    current.installation = result.installation;
    current.target = { deviceId, root: result.installation.root, endpointHost: "127.0.0.1", port,
      caSha256: new X509Certificate(result.installation.caPem).fingerprint256.replaceAll(":", "").toLowerCase(), tokenSha256: sha256(token) };
    current.credential = { token, caPem: result.installation.caPem };
  }
  return result;
}

/** What `storage` having answered 0 put on disk: the physical data root, with its private storage opened. */
async function assertStorageResolved(current: Chain): Promise<string> {
  const { host } = current;
  const store = path.join(await realpath(host.project), ".anywhere-device-runtime");
  expect(await mode(store)).toBe("700");
  expect(await entries(store)).toEqual(current.installation ? ["anywhere-device-" + sha256(deviceId)] : []);
  return store;
}

/** What must be on disk once `install` answered 0: the receipt is checked against what the product already knows. */
async function assertInstalled(current: Chain): Promise<void> {
  const { host, artifact } = current;
  const installation = current.installation!;
  expect(host.exits.find(([name]) => name === "install")).toEqual(["install", 0, ""]);
  expect(host.exits.map(([name, code, stderr]) => [name, code, stderr])).toEqual([["package-publish", 0, ""], ["storage", 0, ""], ["install", 0, ""]]);
  expect(installation).toMatchObject({ deviceId, autostart: false, artifactDigest: artifact.digest });
  expect(installation.root).toBe(await realpath(host.project));
  expect(installation.caPem).toMatch(/^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+\n-----END CERTIFICATE-----\n$/);
  const ca = new X509Certificate(installation.caPem);
  expect(ca.ca && ca.checkIssued(ca) && ca.verify(ca.publicKey)).toBe(true);
  // The installation's private tree: the receipt's CA is the file on disk, and every member is 0600 in a 0700 directory.
  const state = path.join(installation.root, ".anywhere-device-runtime", "anywhere-device-" + sha256(deviceId));
  expect(await mode(state)).toBe("700");
  for (const member of ["identity.json", "credential.sha256", "run-profile.json", "manual-rust", "ca.key", "ca.pem", "tls.pem"]) {
    expect(await mode(path.join(state, member)), member).toBe("600");
  }
  expect(await readFile(path.join(state, "ca.pem"), "utf8")).toBe(installation.caPem);
  expect(await readFile(path.join(state, "credential.sha256"), "utf8")).toBe(sha256(token) + "\n");
  expect(await readFile(path.join(state, "manual-rust"), "utf8")).toBe("1\n");
  const identity = JSON.parse(await readFile(path.join(state, "identity.json"), "utf8")) as Record<string, unknown>;
  expect(identity).toMatchObject({ schema: 1, deviceId, endpointHost: "127.0.0.1", port, root: installation.root, artifactDigest: artifact.digest, bindHost: "::" });
  // The leaf is issued by the CA for exactly the address the product will dial.
  const tls = await readFile(path.join(state, "tls.pem"), "utf8");
  const leaf = new X509Certificate(tls.match(/-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+-----END CERTIFICATE-----\n/)![0]);
  expect(leaf.checkIssued(ca) && leaf.verify(ca.publicKey)).toBe(true);
  expect(leaf.checkIP("127.0.0.1")).toBe("127.0.0.1");
}

/**
 * Re-run, under `sh -x` with `$LINENO` in the prompt, the VERY text the product sent for one script, with the
 * input the product gave it. Returns the exit code and the traced lines.
 *
 * This is how a refusal's cause is established on a host that cannot carry the chain: the scripts discard the
 * evidence by design (see the file header), so the only honest witness is the script's own execution.
 *
 * TWO COORDINATES, DELIBERATELY NEVER MIXED. A traced line reports `$LINENO`, which counts from the start of
 * the RETRACED text — the sent text plus the few lines that switch the trace on. How far that shifts the
 * numbers is a property of the shell (bash 3.2 numbers the first command after an `exec` redirect one lower
 * than its file line), and an earlier version of this helper reasoned about it, was off by one, and pinned a
 * refusal to the line above the one that caused it. So the numbers are used for ONE thing only, inside one
 * coordinate system: whether the line after a command repeats that command's own number (the `exit` that
 * belongs to it). To find a traced command IN THE SENT TEXT, its own words are looked up there — a string
 * fact, with no arithmetic in it.
 */
async function retraced(current: Chain, request: RemoteScriptRequest, input: string): Promise<{ code: number | null; lines: string[] }> {
  const { host } = current;
  const trace = path.join(current.scratch, request.script + ".trace");
  const preamble = "PS4='+L$LINENO: '\nexec 2>'" + trace + "'\nset -x\n";
  const traced = forExecution(request.text, host).replace("\numask 077\n", "\numask 077\n" + preamble);
  const child = spawn("/bin/sh", ["-c", traced, "anywhere-device-" + request.script, ...request.args],
    { env: { HOME: host.home, PATH: host.tools + ":" + systemPath, LC_ALL: "C", ANYWHERE_DEVICE_ACCOUNT_HOME_TEST: host.home }, cwd: host.home, stdio: ["pipe", "pipe", "pipe"] });
  children.add(child);
  child.once("close", () => children.delete(child));
  child.stdin.on("error", () => undefined);
  child.stdin.end(input);
  const code = await new Promise<number | null>((resolve) => child.once("close", (value) => resolve(value)));
  return { code, lines: (await readFile(trace, "utf8")).split("\n").filter((line) => /^\+L\d+: /.test(line)) };
}
/** The number a traced line reports, in the retraced text's own coordinates. */
const reportedLine = (line: string): string => /^\+L(\d+): /.exec(line)![1]!;
const tracedCommand = (line: string) => line.replace(/^\+L\d+: \+?/, "");
/** The processes under THIS test's account store. Never the user's own `/Applications/Anywhere.app` devices. */
async function ownDeviceProcesses(host: Host): Promise<Array<{ pid: number; command: string }>> {
  const { stdout } = await run("/bin/ps", ["-axo", "pid=,command="]);
  const store = path.join(host.home, ".local", "share", "anywhere-device-runtime") + "/";
  return stdout.split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    return match && match[2]!.includes(store) ? [{ pid: Number(match[1]), command: match[2]! }] : [];
  });
}

const posixOnly = describe.skipIf(!posix);
/** Linux with a capable OpenSSL: the only host on which the whole chain is proved. */
const fullChainHost = hasProc && opensslVerifies;
/** macOS as it ships today: no `/proc`, and an `openssl verify` without `-verify_ip`. */
const macOSHost = !hasProc && !opensslVerifies;

posixOnly("Linux with OpenSSL >= 1.1.1: the whole remote-Device chain runs — upload, install, start, the product's TLS confirmation, and a request served", () => {
  let current: Chain;
  beforeAll(async () => { current = await bringUp(); }, 60_000);
  afterAll(stopEverything, 60_000);

  describe.runIf(fullChainHost)("this host has /proc and an openssl verify that accepts -verify_ip, so every step is proved", () => {
    it("uploads the package: one whole script, the two digests as its only arguments, the archive on stdin, the released store layout on disk", async () => {
      await upload(current);
    }, 60_000);

    it("installs the Runtime beneath the verified data root and brings back a receipt the product checks against its own facts", async () => {
      const result = await install(current);
      expect(result.outcome).toBe("installed");
      await assertStorageResolved(current);
      await assertInstalled(current);
    }, 120_000);

    it("starts the Runtime: the script answers 0 and the product's own probe confirms the device, the instance and the protocol over TLS", async () => {
      const before = current.host.commands.length;
      const proof = await startRustManualHttpsRuntime(current.ssh, current.artifact, current.target!, current.credential!);
      expect(names(sent(current.host, before))).toEqual(["status", "start"]);
      expect(proof).toMatchObject({ deviceId, protocolVersion: DEVICE_PROTOCOL_VERSION, leafSha256: expect.stringMatching(/^[a-f0-9]{64}$/) });
      expect(proof.runtimeInstanceId).toMatch(/^device-instance-\d+$/);
      expect(current.host.exits.find(([name]) => name === "start")).toEqual(["start", 0, ""]);
      // The product's confirmation reached the Device over the TLS the host minted: an anonymous identity read,
      // then an authenticated capabilities read on the instance the product then reports.
      const seen = await deviceLog(current.host);
      expect(seen.map((entry) => entry.op)).toEqual(["capabilities"]);
      // The first probe learns the instance from the response. Only admitted operations send it back.
      expect(seen[0]).not.toHaveProperty("runtime_instance_id");
      expect(seen[0]).toMatchObject({ device_id: deviceId, listenerId: proof.runtimeInstanceId, stage: "device_dispatch", transport: "http" });
      // The leaf the product saw is the one on the disk, and it is the one the script reported.
      const state = path.join(current.installation!.root, ".anywhere-device-runtime", "anywhere-device-" + sha256(deviceId));
      // The launcher redirects the Device stderr into the private runtime log.
      const listener = await readFile(path.join(state, "run/listener.log"), "utf8");
      const announced = /^LISTENING (\d+) (\d+)$/m.exec(listener);
      expect(Number(announced?.[2])).toBe(port);
      current.host.devicePids.push(Number(announced![1]));
      const tls = await readFile(path.join(state, "tls.pem"), "utf8");
      const leaf = new X509Certificate(tls.match(/-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+-----END CERTIFICATE-----\n/)![0]);
      expect(sha256(leaf.raw)).toBe(proof.leafSha256);
      current.runtimeInstanceId = proof.runtimeInstanceId;
    }, 120_000);

    it("serves a real request through connectDeviceDetail: the known file comes back byte for byte, and the Device saw it in the contract's shape", async () => {
      await readThroughProductClient(current, current.runtimeInstanceId!);
    }, 60_000);

    it("leaves nothing running once the product stops the Runtime, and refuses to stop it twice", async () => {
      const { stopRustManualHttpsRuntime } = await import("./ssh-device-transport");
      await stopRustManualHttpsRuntime(current.ssh, current.artifact, current.target!);
      expect(current.host.exits.find(([name]) => name === "stop")).toEqual(["stop", 0, ""]);
      await vi.waitFor(async () => { expect(await ownDeviceProcesses(current.host)).toEqual([]); }, { timeout: 15_000, interval: 100 });
      expect(current.host.devicePids.length).toBeGreaterThan(0);
      for (const pid of current.host.devicePids) expect(() => process.kill(pid, 0)).toThrow();
    }, 60_000);
  });
});

posixOnly("macOS: upload and storage succeed; install is refused by the certificate self-check LibreSSL cannot run", () => {
  let current: Chain;
  beforeAll(async () => { current = await bringUp(); }, 60_000);
  afterAll(stopEverything, 60_000);

  describe.runIf(macOSHost)("this host has no /proc and an openssl verify without -verify_ip: the chain is proved up to the install, and the install's refusal is proved to be its certificate self-check", () => {
    it("locks the premises this block rests on: /proc is absent, and this host's openssl verify rejects -verify_ip", () => {
      // If macOS ever ships either, these turn red instead of letting the rest pass for a reason that is no longer true.
      expect(hasProc).toBe(false);
      expect(opensslVerifies).toBe(false);
      // The option is rejected as an UNKNOWN OPTION — the usage text — not because of anything about the certificate.
      const directory = mkdtempSync(path.join(tmpdir(), "openssl-evidence-"));
      try {
        execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
          "-keyout", "k.pem", "-out", "c.pem", "-subj", "/CN=anywhere-evidence", "-days", "1"], { cwd: directory, stdio: "ignore" });
        const verify = spawnSync("/usr/bin/openssl", ["verify", "-CAfile", "c.pem", "-verify_ip", "127.0.0.1", "c.pem"], { cwd: directory, encoding: "utf8" });
        expect(verify.status).toBe(1);
        expect(verify.stderr).toMatch(/^usage: verify \[-CAfile file\]/);
        expect(verify.stderr).not.toContain("-verify_ip");
        // The very same certificate verifies WITHOUT the option: the certificate is fine, the option is what is missing.
        const plain = spawnSync("/usr/bin/openssl", ["verify", "-CAfile", "c.pem", "c.pem"], { cwd: directory, encoding: "utf8" });
        expect(plain.status).toBe(0);
      } finally { rmSync(directory, { recursive: true, force: true }); }
    });

    it("uploads the package: one whole script, the two digests as its only arguments, the archive on stdin, the released store layout on disk", async () => {
      await upload(current);
    }, 60_000);

    it("resolves the data root and opens its private storage: storage answers 0 and the physical root is what the product is told", async () => {
      const result = await install(current);
      // storage passed …
      expect(current.host.exits.find(([name]) => name === "storage")).toEqual(["storage", 0, ""]);
      const store = await assertStorageResolved(current);
      // … and nothing of an installation was left under it: the install that follows minted into a stage it removed.
      expect(await entries(store)).toEqual([]);
      expect(result.outcome).toBe("refused");
    }, 120_000);

    it("refuses the install as a conflict — never a success, and never retryable — and takes its staging away with it", async () => {
      const result = await install(current);
      expect(result.outcome).toBe("refused");
      if (result.outcome !== "refused") return;
      expect(result.error).toMatchObject({ code: "SSH_DEVICE_INSTALL_CONFLICT", status: 409, retryable: false });
      // The script's own verdict: 46, in the material stage. Its one stderr line names the stage and nothing else, by design.
      expect(current.host.exits.find(([name]) => name === "install")).toEqual(["install", 46, "anywhere-device: material\n"]);
      const store = await assertStorageResolved(current);
      expect(await entries(store)).toEqual([]);
      // No installation record exists, so nothing can be started or stopped here.
      const base = path.join(current.host.home, ".local", "share", "anywhere-device-runtime");
      expect((await entries(base)).filter((name) => name.startsWith("."))).toEqual([]);
    }, 120_000);

    it("names the cause from evidence: the last thing the install script did before refusing was its certificate self-check — the openssl verify this host's LibreSSL cannot run", async () => {
      const result = await install(current);
      expect(result.outcome).toBe("refused");
      // The script the PRODUCT sent, re-run on the same host with the input the product gave it. `$LINENO` in
      // the prompt numbers the lines OF THE SENT TEXT, so what the script did last is read off the trace.
      const request = current.host.commands.map(parseRemoteScriptRequest)
        .filter((item): item is RemoteScriptRequest => item?.script === "install").at(-1)!;
      const input = JSON.stringify({ deviceId, endpointHost: "127.0.0.1", port, artifactDigest: current.artifact.digest, token });
      const { code, lines } = await retraced(current, request, input);
      expect(code).toBe(46);
      const done = lines.map(tracedCommand);
      // The material is minted whole first — the CA, a leaf for the very address the product will dial — and
      // then self-checked. Nothing before the checks refused.
      const checkend = done.findIndex((command) => command.startsWith("openssl x509 -in ca.pem -noout -checkend"));
      const verify = done.findIndex((command) => /^openssl verify -CAfile ca\.pem -verify_ip 127\.0\.0\.1 leaf\.pem$/.test(command));
      expect(checkend).toBeGreaterThan(0);
      expect(verify).toBe(checkend + 1);
      expect(done.slice(0, checkend).some((command) => /^exit \d+$/.test(command))).toBe(false);
      // The first self-check passed: nothing follows it but the second.
      // The second is where the script stops: its own line number is repeated with `exit 46` immediately after.
      expect(lines[verify + 1]).toBe(`+L${reportedLine(lines[verify]!)}: exit 46`);
      // … and the check that DID pass was not followed off its own line, which is what tells the two apart.
      expect(lines[checkend + 1]).not.toBe(`+L${reportedLine(lines[checkend]!)}: exit 46`);
      // Those two commands are lines of the text the product sent: found in it by their own words — never by a
      // line number carried across coordinate systems, and never typed from memory here.
      const text = request.text.split("\n");
      const sentLineContaining = (words: string): number => { const index = text.findIndex((line) => line.includes(words)); expect(index, words).toBeGreaterThanOrEqual(0); return index + 1; };
      const verifySent = sentLineContaining('openssl verify -CAfile ca.pem "$anywhere_verify" "$endpoint_host" leaf.pem');
      const checkendSent = sentLineContaining("openssl x509 -in ca.pem -noout -checkend");
      // In the sent text, as in the trace, the verify is the self-check that follows the checkend, one line apart.
      expect(verifySent).toBe(checkendSent + 1);
      // The option that stopped it is one the product's own request made this host pass: an IP literal endpoint.
      expect(text.filter((line) => line.includes("anywhere_verify=-verify_ip"))).toHaveLength(2);
      // … and no script that passed on this host needed it.
      for (const name of ["package-publish", "storage"] as const) expect(remoteScript(name)).not.toContain("-verify_ip");
      // Nothing was left behind by the re-run: no process, no stage.
      expect(await ownDeviceProcesses(current.host)).toEqual([]);
      expect(current.host.devicePids).toEqual([]);
    }, 120_000);
  });
});

posixOnly("a host with exactly one of the two facts is not a host this file knows how to prove anything on", () => {
  describe.runIf(posix && !fullChainHost && !macOSHost)("and says so, rather than passing for a reason that is not asserted", () => {
    it("fails with both facts named", () => {
      throw new Error(`This host has /proc: ${hasProc}, and an openssl verify that accepts -verify_ip: ${opensslVerifies}. `
        + "The whole chain needs both, and the macOS block needs neither. Extend this file for that combination; do not relax either block.");
    });
  });
});
