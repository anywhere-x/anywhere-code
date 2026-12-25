/**
 * An executor for the Rust manual-management transport that runs the REAL
 * Linux CLI on the authorised Ubuntu host, from behind the product's own SSH.
 *
 * WHAT THIS IS. The product's `connectSsh` speaks password authentication, and
 * the Ubuntu account is key-only; its real HOME must not receive a package. So
 * the product is pointed at a loopback ssh2 `Server` in this process (the one
 * `ssh-device-transport.rust-manual.test.ts` already uses for the real
 * handshake), and that server EXECUTES each request on Ubuntu through the
 * already-authorised key SSH, inside one temporary workspace under `/tmp`.
 *
 * WHAT THE SERVER ACCEPTS. Exactly three exec requests, and nothing else: the
 * texts `rustManualManagementRequest` produces for `install-manual`,
 * `manual-start` and `manual-stop` for the artifact and root under test. A
 * request is matched byte for byte against those three BEFORE anything is read
 * from its stdin; anything else is refused without reaching Ubuntu. The stdin
 * is then parsed as the one bounded JSON object the subcommand takes, checked
 * field by field, and forwarded — as data, never as a command — to a fixed
 * entry script on Ubuntu that runs the real binary with exactly that argv.
 * The SSH to Ubuntu carries no text from the product: the remote command line
 * is the entry script's path and nothing else.
 *
 * WHAT RUNS WHERE (so a report can say it precisely):
 *   · ssh2 handshake, host pin, password auth, exec/stdin/stdout/exit-status
 *     plumbing: the product's, for real, against the loopback server.
 *   · the transport's shell prelude (prerequisites, data-root walk, package
 *     check, `exec env -i`): NOT run here — it would write the account's real
 *     HOME. It is covered by the macOS loopback suite, where the whole script
 *     runs. Here its last mile is reproduced by the entry script: the binary
 *     is run under an environment of exactly HOME, PATH, LC_ALL and
 *     ANYWHERE_DEVICE_DATA_ROOT, with the data root under the temporary workspace.
 *   · the Rust CLI (`anywhere-device` built for x86_64 Linux): the real
 *     executable, the one named by AW_RUST_MANUAL_UBUNTU_DEVICE, on Ubuntu.
 *   · HTTPS identity check: a real TLS connection to the CLI's listener, made
 *     on Ubuntu itself against 127.0.0.1, with the CA the receipt carried.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { rustManualManagementRequest, type RustDeviceArtifact } from "../services/ssh-device-transport";

const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

/** The allowlist: the subcommands the entry script will run, and the fields each request may carry. */
const REQUESTS = {
  "install-manual": ["artifactDigest", "deviceId", "endpointHost", "port", "token"],
  "manual-start": ["caSha256", "deviceId", "endpointHost", "port", "tokenSha256"],
  "manual-stop": ["caSha256", "deviceId", "endpointHost", "port", "tokenSha256"],
} as const;
type Subcommand = keyof typeof REQUESTS;
const REQUEST_BYTES = 16 * 1024;

/**
 * The entry script, written into the workspace and run as `python3 <path>`. One
 * request on stdin: `{"argv":["install-manual"],"json":{...}}` or
 * `{"action":"identity"}`; one JSON line on stdout: `{exit, stdout(base64),
 * stderr(base64)}` or `{identity:…}`. It runs the binary with exactly the argv
 * it was asked for, from a list of three, and builds the environment itself.
 */
const ENTRY = String.raw`
import base64, json, os, socket, ssl, subprocess, sys
WORK = os.path.dirname(os.path.abspath(__file__))
BINARY = os.path.join(WORK, 'anywhere-device')
# The layout verify-rust-manual-install.py already ran on this host: the workspace itself is the
# data root (the CLI creates .anywhere-device-runtime inside it) and also HOME, so the CLI's
# account-store and unit-directory reservations are the workspace's own, never the real account's.
ROOT = WORK
ALLOWED = {'install-manual', 'manual-start', 'manual-stop'}
FIELDS = {
    'install-manual': {'deviceId', 'endpointHost', 'port', 'artifactDigest', 'token'},
    'manual-start': {'deviceId', 'endpointHost', 'port', 'caSha256', 'tokenSha256'},
    'manual-stop': {'deviceId', 'endpointHost', 'port', 'caSha256', 'tokenSha256'},
}
def encode(result, prefix=b''):
    return dict(exit=result.returncode,
                stdout=base64.b64encode(prefix + result.stdout).decode(),
                stderr=base64.b64encode(result.stderr).decode())
def run_cli(sub, body):
    if set(body) != FIELDS[sub]:
        return dict(exit=2, stdout='', stderr=b'refused: request fields'.decode())
    # The CLI opens the private store and requires it to be exactly 0700 and this account's; the
    # product's shell prelude creates it on a real host, so the entry does the same here.
    store = os.path.join(ROOT, '.anywhere-device-runtime')
    if not os.path.isdir(store):
        os.mkdir(store, 0o700)
    environment = dict(HOME=WORK, PATH='/usr/sbin:/usr/bin:/sbin:/bin', LC_ALL='C', ANYWHERE_DEVICE_DATA_ROOT=ROOT)
    result = subprocess.run([BINARY, sub], env=environment, input=json.dumps(body).encode(), capture_output=True, timeout=50)
    # The transport's shell prelude ends by printing the verified data root as the FIRST line of
    # stdout, ahead of the CLI's own output; the product splits on it. The prelude does not run
    # here, so the entry reproduces that one line from the root the CLI was given.
    return encode(result, prefix=(ROOT + '\n').encode())
def identity(ca_pem, port):
    context = ssl.create_default_context(cadata=ca_pem)
    with socket.create_connection(('127.0.0.1', port), timeout=5) as network:
        with context.wrap_socket(network, server_hostname='127.0.0.1') as tls:
            tls.sendall(b'GET /v1/device/identity HTTP/1.1\r\nHost: localhost\r\nConnection: close\r\n\r\n')
            response = tls.makefile('rb').read(65536)
    head, _, body = response.partition(b'\r\n\r\n')
    return dict(status=head.split(b'\r\n')[0].decode(), identity=json.loads(body))
def listening(port):
    try:
        socket.create_connection(('127.0.0.1', port), timeout=2).close()
        return True
    except OSError:
        return False
request = json.loads(sys.stdin.buffer.read(65537))
if request.get('action') == 'identity':
    out = dict(identity=identity(request['caPem'], request['port']))
elif request.get('action') == 'listening':
    out = dict(listening=listening(request['port']))
else:
    argv = request.get('argv')
    if not isinstance(argv, list) or len(argv) != 1 or argv[0] not in ALLOWED:
        sys.exit(3)
    out = run_cli(argv[0], request['json'])
sys.stdout.write(json.dumps(out) + '\n')
`;

export interface UbuntuWorkspace {
  /** `/tmp/aw-ts-manual.XXXXXXXX` on Ubuntu; everything this fixture writes lives under it. */
  readonly remote: string;
  /** The real executable's SHA-256, read back from Ubuntu after the upload. */
  readonly deviceSha256: string;
  /** Run the entry script with one request; refuse anything but the allowlisted argv. */
  execute(request: { argv: [Subcommand]; json: Record<string, unknown> } | { action: "identity"; caPem: string; port: number } | { action: "listening"; port: number }): Promise<Executed>;
  /** Kill what the CLI left running, remove the workspace, and confirm it is gone. */
  cleanup(): Promise<void>;
}

export interface Executed { exit: number; stdout: Buffer; stderr: Buffer }

export interface ExecutorOptions {
  /** The `~/.ssh/config` alias of the authorised host; the connection is key-only, batch, strict, no forwarding. */
  host: string;
  /** The local x86_64 Linux `anywhere-device` to upload. */
  device: string;
}

/** One `ssh` to the host running `python3 <entry>`; stdin and stdout are the fixture's protocol. No text from the product is on the command line. */
async function sshPython<T>(host: string, entry: string, request: unknown): Promise<T> {
  const child = spawn("ssh", ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ClearAllForwardings=yes", "-o", "ConnectTimeout=10", host, "python3", entry],
    { stdio: ["pipe", "pipe", "pipe"] });
  const out: Buffer[] = [], err: Buffer[] = [];
  child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
  child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
  child.stdin.end(JSON.stringify(request));
  const code = await new Promise<number | null>((resolve) => child.once("close", resolve));
  const text = Buffer.concat(out).toString("utf8");
  if (code !== 0) throw new Error(`Ubuntu entry exited ${code}: ${Buffer.concat(err).toString("utf8").trim()}`);
  return JSON.parse(text) as T;
}

/** Create the workspace, upload the binary, write the entry script. Nothing is written outside `remote`. */
export async function stageUbuntuWorkspace(options: ExecutorOptions): Promise<UbuntuWorkspace> {
  const local = await readFile(options.device);
  // `ssh host sh -c '<script>'`: ssh joins its arguments with spaces and hands the line to the remote
  // login shell, so the script is quoted once here and arrives intact for the remote `sh` to run.
  const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
  const ssh = (script: string, input?: Buffer) => new Promise<{ code: number; stdout: string; stderr: string }>((resolve, reject) => {
    const child = spawn("ssh", ["-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "ClearAllForwardings=yes", "-o", "ConnectTimeout=10", options.host, `sh -c ${quote(script)}`],
      { stdio: ["pipe", "pipe", "pipe"] });
    const out: Buffer[] = [], err: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.once("error", reject);
    child.once("close", (code) => resolve({ code: code ?? 1, stdout: Buffer.concat(out).toString("utf8"), stderr: Buffer.concat(err).toString("utf8") }));
    child.stdin.end(input);
  });
  const made = await ssh("umask 077 && d=$(mktemp -d /tmp/aw-ts-manual.XXXXXXXX) && printf '%s' \"$d\"");
  if (made.code !== 0 || !/^\/tmp\/aw-ts-manual\.[A-Za-z0-9]{8}$/.test(made.stdout)) {
    throw new Error(`Could not create the Ubuntu workspace: exit ${made.code}, stdout ${JSON.stringify(made.stdout)}, stderr ${JSON.stringify(made.stderr)}`);
  }
  const remote = made.stdout;
  const uploaded = await ssh(`cat > '${remote}/anywhere-device' && chmod 700 '${remote}/anywhere-device' && sha256sum < '${remote}/anywhere-device'`, local);
  if (uploaded.code !== 0) throw new Error(`Could not upload the device: ${uploaded.stderr}`);
  const deviceSha256 = uploaded.stdout.trim().split(/\s/)[0] ?? "";
  if (deviceSha256 !== sha256(local)) throw new Error(`Uploaded device hash ${deviceSha256} differs from ${sha256(local)}`);
  const written = await ssh(`cat > '${remote}/entry.py' && chmod 600 '${remote}/entry.py'`, Buffer.from(ENTRY, "utf8"));
  if (written.code !== 0) throw new Error(`Could not write the entry script: ${written.stderr}`);
  return {
    remote, deviceSha256,
    execute: async (request) => {
      if ("argv" in request) {
        const result = await sshPython<{ exit: number; stdout: string; stderr: string }>(options.host, `${remote}/entry.py`, request);
        return { exit: result.exit, stdout: Buffer.from(result.stdout, "base64"), stderr: Buffer.from(result.stderr, "base64") };
      }
      return sshPython(options.host, `${remote}/entry.py`, request) as Promise<Executed>;
    },
    cleanup: async () => {
      // Kill the CLI's listener by its executable path, then remove the tree. The pattern is written
      // with a bracketed first letter (`[a]nywhere-device`): it matches the running CLI, but not the
      // `sh -c` that carries this very line, whose command line holds the bracketed spelling — a plain
      // `pgrep -f`/`pkill -f` would list and kill its own shell and cut the removal short.
      const removed = await ssh(`for p in $(pgrep -f '${remote}/[a]nywhere-device'); do kill "$p" 2>/dev/null; done; sleep 1; rm -rf -- '${remote}'; [ ! -e '${remote}' ] && printf gone || printf present`);
      if (removed.stdout.trim() !== "gone") throw new Error(`The Ubuntu workspace ${remote} is still present`);
    },
  };
}

/**
 * Bind the workspace to one artifact and root: the three requests the product
 * may send, as texts, and the executor that answers them.
 */
export function ubuntuExecutor(workspace: UbuntuWorkspace, artifact: RustDeviceArtifact, root: string) {
  const allowed = new Map<string, Subcommand>();
  for (const subcommand of Object.keys(REQUESTS) as Subcommand[]) allowed.set(rustManualManagementRequest(artifact, subcommand, root), subcommand);
  return {
    /** The product's request text, resolved to its subcommand, or undefined for anything not on the allowlist. */
    classify: (command: string): Subcommand | undefined => allowed.get(command),
    /** Run one allowlisted request; `stdin` is the JSON the product wrote. */
    execute: async (subcommand: Subcommand, stdin: Buffer): Promise<Executed> => {
      if (stdin.length > REQUEST_BYTES) return { exit: 2, stdout: Buffer.alloc(0), stderr: Buffer.from("refused: request too large") };
      let json: unknown;
      try { json = JSON.parse(stdin.toString("utf8")); } catch { return { exit: 2, stdout: Buffer.alloc(0), stderr: Buffer.from("refused: not JSON") }; }
      const fields = REQUESTS[subcommand];
      if (!json || typeof json !== "object" || Array.isArray(json)
        || Object.keys(json).sort().join(",") !== [...fields].sort().join(",")) {
        return { exit: 2, stdout: Buffer.alloc(0), stderr: Buffer.from("refused: request fields") };
      }
      return workspace.execute({ argv: [subcommand], json: json as Record<string, unknown> });
    },
  };
}

/**
 * Describe the Linux executable as the artifact the transport names. `verify-rust-manual-install.py`
 * hands the CLI `artifactDigest = sha256(binary)`, and the CLI records it as the installation's
 * package; the same value is used here for both pins so the request matches what the CLI accepted
 * on its own run. There is no archive: `archive` names the executable for the error paths only.
 */
export async function ubuntuArtifact(device: string, deviceSha256: string): Promise<RustDeviceArtifact> {
  return { archive: path.basename(device), digest: sha256(await readFile(device)), minimumGlibc: "2.28",
    devicePath: "bin/anywhere-device", deviceSha256 };
}
