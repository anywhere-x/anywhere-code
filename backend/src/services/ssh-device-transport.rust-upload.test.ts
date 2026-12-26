/**
 * The Rust package upload for an ordinary SSH host, RUN rather than string-matched.
 *
 * `uploadRustRuntime` in `ssh-device-transport.ts` sends ONE remote script — the real
 * `anywhere-device-package-publish` — and streams the archive into its stdin. The tests here drive the
 * REAL exported function over a REAL SSH transport: the ssh2 client, the host-key pin, the password
 * authentication of `connectSsh`, and the exec request the product composes. The host is an ssh2 server
 * that, for this suite only, does what a real one does with an exec: it runs the request's text with a
 * real `/bin/sh -c` child and wires the channel to that child's stdin/stdout/stderr. So the product's
 * streaming of the archive, its reading of the exit status, and the script's own work are exercised end
 * to end, and the assertions are on what actually landed on disk.
 *
 * WHY THE SCRIPT IS RUN FOR REAL HERE. Design B.3 moved the upload into a script. What that script
 * guarantees — the exact store layout, the modes, the two markers, never overwriting a package that is
 * already there, never repairing one that was tampered with, leaving no staging behind — is checked below
 * against the bytes on disk, exactly as it was for the product-side script it replaced. Those guarantees
 * did not change; only where the shell text lives did.
 *
 * Linux, on a Mac. The script insists on Linux x64 with glibc 2.28 and uses GNU tools and `flock`; a
 * Linux host needs none of this. Here a private `tools/` on PATH carries stand-ins for exactly the
 * invocations the script makes: `uname`, `getconf`, `stat -c`, `sha256sum`, `readlink -f`, and `flock`
 * (free: a single test process holds no other lock). Everything else — tar, mktemp, cmp, the modes,
 * the cleanup, the bytes — is real. The script finds the account's home through the seam its authors
 * provide for exactly this, `ANYWHERE_DEVICE_ACCOUNT_HOME_TEST`, because a Mac has no `getent`; every
 * owner, mode and link check still runs on the directory it names.
 *
 * WHAT IS THE FIXTURE'S AND WHAT IS THE PRODUCT'S. Two rewrites are made to the copy of the request
 * the server EXECUTES, and never to the request the product sent: the system PATH literal is replaced
 * by one with the stand-ins in front, and the account-home seam is set. The request itself — its shape,
 * the script it names, its two arguments, the archive on its stdin — is asserted on as the product
 * composed it, from `commands`, which records it untouched.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, generateKeyPairSync } from "node:crypto";
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import type { Duplex } from "node:stream";
import { tmpdir } from "node:os";
import path from "node:path";
import { Server, utils, type Connection } from "ssh2";
import { promisify } from "node:util";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { parseRemoteScriptRequest, type RemoteScriptRequest } from "../test-utils/remote-script-request";
import { remoteScript } from "./remote-device-scripts-registry";
import { connectSsh, readRustDeviceArtifact, uploadRustRuntime, type RustDeviceArtifact } from "./ssh-device-transport";

const run = promisify(execFile);
// These fixtures execute /bin/sh and verify POSIX filesystem modes on the test host.
const posixFixture = describe.skipIf(process.platform === "win32");
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

const scratches = new Set<string>();
const spawned = new Set<ChildProcess>();
const servers: Array<{ server: Server; sockets: Set<Connection> }> = [];
afterEach(async () => {
  for (const child of spawned) { try { child.kill("SIGKILL"); } catch { /* already gone */ } }
  spawned.clear();
  for (const { server, sockets } of servers) {
    for (const socket of sockets) socket.end();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
  servers.length = 0;
  for (const dir of scratches) await rm(dir, { recursive: true, force: true });
  scratches.clear();
});

const deviceBytes = Buffer.from("#!/bin/sh\necho this is not the real executor; only its bytes matter\n");
/** The one system PATH the scripts fix for themselves; the fixture puts its stand-ins in front of it. */
const systemPath = "/usr/sbin:/usr/bin:/sbin:/bin";
const password = "fixture-password";

/**
 * A private Linux-shaped account: an isolated HOME, the GNU stand-ins, and a
 * real Rust package archive built the way the package builder builds it.
 */
async function host() {
  const scratch = await realpath(await mkdtemp(path.join(tmpdir(), "ssh-rust-upload-")));
  scratches.add(scratch);
  const home = path.join(scratch, "home"), tools = path.join(scratch, "tools");
  for (const directory of [home, tools]) await mkdir(directory, { recursive: true, mode: 0o700 });
  const standIns: Record<string, string> = {
    uname: '#!/bin/sh\n[ "$1" = -s ] && printf "Linux\\n" || printf "x86_64\\n"\n',
    getconf: '#!/bin/sh\nprintf "glibc 2.28\\n"\n',
    // GNU `stat -c FMT FILE`, for the five formats the script and the fragments it inlines use. BSD
    // `stat -f`: %Lp permission bits, %z size, %u uid.
    stat: '#!/bin/sh\nfmt="$2"; file="$3"\ncase "$fmt" in\n'
      + "  '%u') exec /usr/bin/stat -f '%u' \"$file\" ;;\n"
      + "  '%a') exec /usr/bin/stat -f '%Lp' \"$file\" ;;\n"
      + "  '%s') exec /usr/bin/stat -f '%z' \"$file\" ;;\n"
      + "  '%u:%a') exec /usr/bin/stat -f '%u:%Lp' \"$file\" ;;\n"
      + "  '%u:%a:%s') exec /usr/bin/stat -f '%u:%Lp:%z' \"$file\" ;;\n"
      + '  *) exit 1 ;;\nesac\n',
    // GNU `sha256sum` prints `<hex>  -` for stdin and `<hex>  <file>` for a file. The script only reads field 1.
    sha256sum: '#!/bin/sh\nif [ $# -eq 0 ]; then cat | /usr/bin/shasum -a 256 | cut -d " " -f 1 | sed \'s/$/  -/\'; else for f in "$@"; do printf \'%s  %s\\n\' "$(/usr/bin/shasum -a 256 "$f" | cut -d " " -f 1)" "$f"; done; fi\n',
    // GNU `readlink -f`: the physical path with every link resolved. macOS has realpath(1) for exactly that.
    readlink: '#!/bin/sh\n[ "$1" = -f ] && exec /bin/realpath "$2"\nexec /usr/bin/readlink "$@"\n',
    // A single test process holds no other lock, so the account is never contended. It is "held" by
    // this shell and so released when the script exits, as a real flock would be.
    flock: '#!/bin/sh\nexit 0\n',
  };
  // Linux provides these GNU commands with the interface the real script uses.
  if (process.platform === "linux") {
    delete standIns.stat;
    delete standIns.sha256sum;
    delete standIns.readlink;
  }
  for (const [name, body] of Object.entries(standIns)) await writeFile(path.join(tools, name), body, { mode: 0o700 });
  const env = { HOME: home, PATH: tools + ":" + systemPath, LC_ALL: "C" };
  const base = path.join(home, ".local", "share", "anywhere-device-runtime");
  return { scratch, home, tools, env, base };
}
type Host = Awaited<ReturnType<typeof host>>;

/** Build a real archive from the given package tree, with the exact members the builder writes. */
async function archiveOf(h: Host, members: string[], source = path.join(h.scratch, "pkg"), extra: Record<string, string> = {}) {
  await mkdir(path.join(source, "bin"), { recursive: true });
  await writeFile(path.join(source, "bin", "anywhere-device"), deviceBytes, { mode: 0o755 });
  await writeFile(path.join(source, "manifest.json"), '{"schemaVersion":1}\n');
  for (const [name, body] of Object.entries(extra)) await writeFile(path.join(source, name), body);
  const archive = path.join(h.scratch, `linux-x64-glibc.${sha(members.join(",")).slice(0, 8)}.tar.gz`);
  await run("tar", ["-czf", archive, "-C", source, ...members]);
  return archive;
}

function artifactOf(archive: string, deviceSha256 = sha(deviceBytes)): RustDeviceArtifact {
  return { archive, digest: "", minimumGlibc: "2.28", devicePath: "bin/anywhere-device", deviceSha256 };
}

/** An `RustDeviceArtifact` whose digest is the archive's real SHA-256, as `readRustDeviceArtifact` would produce. */
async function verifiedArtifact(archive: string, deviceSha256 = sha(deviceBytes)): Promise<RustDeviceArtifact> {
  return { ...artifactOf(archive, deviceSha256), digest: sha(await readFile(archive)) };
}

/**
 * An ssh2 server that stands in for the remote host and RUNS what it is asked to.
 *
 * Every exec is recorded untouched in `commands`. Its text is then run the way a remote login shell
 * would run it — `/bin/sh -c '<text>'` — with the channel bound to that child: what the product writes
 * on the channel's stdin reaches the script, and the script's stdout/stderr and exit status come back.
 * Only the copy handed to the child carries the two rewrites the header describes.
 */
async function runningHost(h: Host) {
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" },
    publicKeyEncoding: { type: "pkcs1", format: "pem" } });
  const key = utils.parseKey(privateKey);
  if (key instanceof Error || Array.isArray(key)) throw new Error("Could not construct the fixture host key");
  const hostKeyFingerprint = "SHA256:" + createHash("sha256").update(key.getPublicSSH()).digest("base64").replace(/=+$/, "");
  const sockets = new Set<Connection>();
  const commands: string[] = [];
  /** Everything that reached a script on stdin, per request: the archive, whole. */
  const stdinOf: Buffer[][] = [];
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
      const parsed = parseRemoteScriptRequest(info.command);
      // Anything that is not one remote-script request is refused, so a stray command never runs here.
      if (!parsed) { reject(); return; }
      const run = info.command.replaceAll(systemPath, `${h.tools}:${systemPath}`)
        .replace('"HOME=$HOME"', '"HOME=$HOME" "ANYWHERE_DEVICE_ACCOUNT_HOME_TEST=$HOME"');
      const child = spawn("/bin/sh", ["-c", run], { env: h.env, stdio: ["pipe", "pipe", "pipe"] });
      spawned.add(child);
      child.once("close", () => spawned.delete(child));
      const received: Buffer[] = [];
      stdinOf.push(received);
      child.stdout.once("data", () => undefined);
      const channel = open();
      channel.on("data", (chunk: Buffer) => { received.push(Buffer.from(chunk)); child.stdin.write(chunk); });
      channel.once("end", () => child.stdin.end());
      // An upload refused before it reads closes its stdin early; the child's write side must not keep it alive.
      child.stdin.on("error", () => undefined);
      channel.stderr.on("data", () => undefined);
      let size = 0;
      child.stdout.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 64 * 1024) { channel.destroy(); return; }
        channel.stdout.write(chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => channel.stderr.write(chunk));
      child.once("error", () => { reject(); });
      child.once("close", (code) => { channel.exit(code ?? 1); channel.end(); });
    }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push({ server, sockets });
  return {
    commands, stdinOf,
    config: { host: "127.0.0.1", port: (server.address() as { port: number }).port, username: "fixture", host_key_fingerprint: hostKeyFingerprint },
  };
}
type RunningHost = Awaited<ReturnType<typeof runningHost>>;

/** A pinned, authenticated Client from the real `connectSsh`: the only way the product pins one. */
async function pinnedClient(server: RunningHost) {
  const ssh = await connectSsh(server.config, password, new AbortController().signal);
  // The product's rule is one request per connection; a test's own teardown must not outlive the process.
  servers.push({ server: { close: (cb: () => void) => { ssh.end(); cb(); } } as unknown as Server, sockets: new Set() });
  return ssh;
}

const mode = async (file: string) => ((await stat(file)).mode & 0o777).toString(8);
const entries = async (directory: string) => (await readdir(directory)).sort();
const stagesOf = async (base: string) => (await entries(base)).filter(name => name.startsWith(".upload-rust."));

/** The request the product sent, taken apart; and it must be the upload, and nothing else. */
function theUpload(server: RunningHost): RemoteScriptRequest {
  expect(server.commands).toHaveLength(1);
  const parsed = parseRemoteScriptRequest(server.commands[0]!);
  expect(parsed).toBeDefined();
  expect(parsed!.script).toBe("package-publish");
  return parsed!;
}

describe("the upload is one whole script: the package-publish text, the two digests as arguments, the archive on stdin", () => {
  const good = () => ({ ...artifactOf("fixture-only.tgz"), digest: "a".repeat(64) });

  it("refuses a malformed artifact before anything is sent to any host", async () => {
    // No connection is needed: the package's identity is judged before SSH state is consulted.
    // Each refusal is awaited on its own: an assertion left to run in the background would fail
    // silently and the case would pass without having checked it.
    const refused = async (patch: Record<string, unknown>) => {
      const client = { exec: () => { throw new Error("exec must not be reached"); } } as unknown as import("ssh2").Client;
      await expect(uploadRustRuntime(client, { ...good(), ...patch } as never), JSON.stringify(patch))
        .rejects.toMatchObject({ code: "SSH_DEVICE_ARTIFACT_UNAVAILABLE" });
    };
    for (const patch of [{ digest: "nothex" }, { deviceSha256: "" }, { minimumGlibc: "2.17" }, { devicePath: "bin/other" },
      // The archive itself is part of the package's identity: there is nothing to send without one.
      { archive: undefined }, { archive: "" }]) await refused(patch);
  });

  it("a named archive that is not there is refused before any exec: the host is never asked", async () => {
    const h = await host();
    const server = await runningHost(h);
    const ssh = await pinnedClient(server);
    await expect(uploadRustRuntime(ssh, { ...good(), archive: path.join(h.scratch, "no-such-archive", "x.tgz") }))
      .rejects.toMatchObject({ code: "SSH_DEVICE_ARTIFACT_UNAVAILABLE" });
    // The product looks for the file before it makes the request. A missing one is its own fault, and
    // costs the host nothing: no exec was started, so nothing had to be torn down or waited for.
    expect(server.commands).toEqual([]);
    expect(await readdir(h.home)).toEqual([]);
  });

  it("an unpinned Client is refused before any exec: the upload is a management call like the others", async () => {
    // A plain ssh2 Client that completed a handshake on its own is NOT pinned by the product's rule.
    const h = await host();
    const server = await runningHost(h);
    const { Client } = await import("ssh2");
    const stray = new Client();
    await new Promise<void>((resolve, reject) => {
      stray.once("error", reject);
      stray.on("ready", resolve);
      stray.connect({ ...server.config, password, readyTimeout: 10_000, agentForwarding: false });
    }).finally(() => stray.end());
    await expect(uploadRustRuntime(stray as unknown as import("ssh2").Client, good() as never))
      .rejects.toMatchObject({ code: "SSH_DEVICE_HOST_TRUST_REQUIRED", status: 403 });
    expect(server.commands).toEqual([]);
  });
});

posixFixture("uploadRustRuntime publishes the released layout, really running the package-publish script", () => {
  it("sends the whole script with the digests as its only arguments, streams the archive on stdin, lands exactly the package store layout, and leaves no staging behind", async () => {
    const h = await host();
    const archive = await archiveOf(h, ["bin/anywhere-device", "manifest.json"]);
    const artifact = await verifiedArtifact(archive);
    const server = await runningHost(h);
    const ssh = await pinnedClient(server);
    await uploadRustRuntime(ssh, artifact);

    // One request — no platform lookup of the product's own first.
    const request = theUpload(server);
    // The script is the registry's whole text, quoted as one shell word; the digests are its only
    // arguments. Nothing about the package is spliced into the text: neither digest nor the local path.
    expect(request.text).toBe(remoteScript("package-publish"));
    expect(request.args).toEqual([artifact.digest, artifact.deviceSha256]);
    expect(request.rootRisk).toBe(false);
    expect(server.commands[0]).not.toContain(artifact.archive);
    expect(server.commands[0]).not.toContain("bin/node");
    expect(server.commands[0]).not.toContain(".cjs");
    // The archive went in on stdin, whole.
    expect(server.stdinOf).toHaveLength(1);
    expect(Buffer.concat(server.stdinOf[0]!)).toEqual(await readFile(archive));
    // The on-disk result is the layout `prepareRustPackage` leaves, checked field by field.
    const pkg = path.join(h.base, artifact.digest);
    expect(await entries(h.base)).toEqual([artifact.digest]);
    expect(await entries(pkg)).toEqual([".anywhere-artifact-sha256", ".anywhere-device-sha256", "bin", "manifest.json"]);
    expect(await mode(pkg)).toBe("700");
    expect(await mode(path.join(pkg, "bin"))).toBe("700");
    expect(await mode(path.join(pkg, "bin", "anywhere-device"))).toBe("700");
    expect(await mode(path.join(pkg, "manifest.json"))).toBe("600");
    for (const [marker, value] of [[".anywhere-artifact-sha256", artifact.digest], [".anywhere-device-sha256", artifact.deviceSha256]] as const) {
      const file = path.join(pkg, marker);
      expect(await mode(file), marker).toBe("600");
      expect((await stat(file)).size, marker).toBe(65);
      expect(await readFile(file, "utf8"), marker).toBe(value + "\n");
    }
    expect(sha(await readFile(path.join(pkg, "bin", "anywhere-device")))).toBe(artifact.deviceSha256);
    expect((await stat(path.join(pkg, "bin", "anywhere-device"))).uid).toBe(process.getuid?.());
    expect(await stagesOf(h.base)).toEqual([]);
  }, 30_000);

  it("accepts the package the released upgrade already published: same digest, verified and left byte-for-byte alone", async () => {
    const h = await host();
    const archive = await archiveOf(h, ["bin/anywhere-device", "manifest.json"]);
    const artifact = await verifiedArtifact(archive);
    // Lay the released layout down first, exactly as `prepareRustPackage` does, with a distinctive inner file.
    const pkg = path.join(h.base, artifact.digest);
    await mkdir(path.join(pkg, "bin"), { recursive: true, mode: 0o700 });
    await copyFile(path.join(h.scratch, "pkg", "bin", "anywhere-device"), path.join(pkg, "bin", "anywhere-device"));
    await chmod(path.join(pkg, "bin", "anywhere-device"), 0o700);
    await writeFile(path.join(pkg, ".anywhere-artifact-sha256"), artifact.digest + "\n", { mode: 0o600 });
    await writeFile(path.join(pkg, ".anywhere-device-sha256"), artifact.deviceSha256 + "\n", { mode: 0o600 });
    await chmod(pkg, 0o700);
    // No manifest.json on purpose: the existing package is the winner and is not completed or repaired.
    const before = (await stat(path.join(pkg, "bin", "anywhere-device"))).mtimeMs;
    const server = await runningHost(h);
    await uploadRustRuntime(await pinnedClient(server), artifact);
    expect(await entries(pkg)).toEqual([".anywhere-artifact-sha256", ".anywhere-device-sha256", "bin"]);
    expect((await stat(path.join(pkg, "bin", "anywhere-device"))).mtimeMs).toBe(before);
    expect(await stagesOf(h.base)).toEqual([]);
  }, 30_000);
});

posixFixture("refuses, and leaves nothing behind, when the archive or the host is not what it claims", () => {
  const refuses = async (h: Host, artifact: RustDeviceArtifact, expected: Record<string, unknown>) => {
    const server = await runningHost(h);
    await expect(uploadRustRuntime(await pinnedClient(server), artifact)).rejects.toMatchObject(expected);
    return server;
  };

  it("58: the archive bytes do not hash to the declared digest", async () => {
    const h = await host();
    const archive = await archiveOf(h, ["bin/anywhere-device", "manifest.json"]);
    const artifact = { ...(await verifiedArtifact(archive)), digest: "c".repeat(64) };
    await refuses(h, artifact, { code: "SSH_DEVICE_RUST_ARTIFACT_UNAVAILABLE", status: 409 });
    expect(await readdir(h.base)).toEqual([]);
    expect(await stagesOf(h.base)).toEqual([]);
  });

  it("58: the executable inside does not hash to the declared device SHA-256", async () => {
    const h = await host();
    const archive = await archiveOf(h, ["bin/anywhere-device", "manifest.json"]);
    await refuses(h, await verifiedArtifact(archive, "d".repeat(64)), { code: "SSH_DEVICE_RUST_ARTIFACT_UNAVAILABLE" });
    expect(await readdir(h.base)).toEqual([]);
    expect(await stagesOf(h.base)).toEqual([]);
  });

  it("58: the archive carries an extra member", async () => {
    const h = await host();
    const archive = await archiveOf(h, ["bin/anywhere-device", "manifest.json", "extra.txt"], undefined, { "extra.txt": "surprise\n" });
    await refuses(h, await verifiedArtifact(archive), { code: "SSH_DEVICE_RUST_ARTIFACT_UNAVAILABLE" });
    expect(await readdir(h.base)).toEqual([]);
    expect(await stagesOf(h.base)).toEqual([]);
  });

  it("58: a member with the right NAME but the wrong KIND — a symlink, a hard link or a directory — is refused before extraction", async () => {
    const h = await host();
    // The member names are exactly the two the package defines, so the name check passes them; only the
    // row-type check (every row must start with '-') can refuse. This is the case that matters: an
    // archive whose `bin/anywhere-device` is a symlink would otherwise be unpacked as a link.
    for (const kind of ["symlink", "hardlink", "directory"] as const) {
      const source = path.join(h.scratch, "evil-" + kind);
      await mkdir(source, { recursive: true });
      await writeFile(path.join(source, "manifest.json"), "{}\n");
      if (kind === "symlink") { await mkdir(path.join(source, "bin")); await symlink("../../etc/passwd", path.join(source, "bin", "anywhere-device")); }
      if (kind === "hardlink") { await mkdir(path.join(source, "bin")); await link(path.join(source, "manifest.json"), path.join(source, "bin", "anywhere-device")); }
      if (kind === "directory") await mkdir(path.join(source, "bin", "anywhere-device"), { recursive: true });
      const archive = path.join(h.scratch, `evil-${kind}.tar.gz`);
      await run("tar", ["-czf", archive, "-C", source, "bin/anywhere-device", "manifest.json"]);
      await refuses(h, await verifiedArtifact(archive), { code: "SSH_DEVICE_RUST_ARTIFACT_UNAVAILABLE" });
      expect(await readdir(h.base), kind).toEqual([]);
      expect(await stagesOf(h.base), kind).toEqual([]);
    }
  });

  it("58: a 'bin/' directory entry in the archive is refused even though both files are present", async () => {
    const h = await host();
    // A `bin/` directory row is a non-regular member with a name that normalizes to 'bin': not one of
    // the two files, so the name check refuses it — and the row-type check would too. Either way: nothing lands.
    const archive = await archiveOf(h, ["bin", "bin/anywhere-device", "manifest.json"]);
    await refuses(h, await verifiedArtifact(archive), { code: "SSH_DEVICE_RUST_ARTIFACT_UNAVAILABLE" });
    expect(await readdir(h.base)).toEqual([]);
  });

  it("58: a member of the archive is missing", async () => {
    const h = await host();
    const archive = await archiveOf(h, ["bin/anywhere-device"]);
    await refuses(h, await verifiedArtifact(archive), { code: "SSH_DEVICE_RUST_ARTIFACT_UNAVAILABLE" });
    expect(await readdir(h.base)).toEqual([]);
  });

  it("42: not a Linux x64 host — refused by the script before any byte of the archive is read", async () => {
    const h = await host();
    await writeFile(path.join(h.tools, "uname"), '#!/bin/sh\nprintf "Darwin\\n"\n', { mode: 0o700 });
    const archive = await archiveOf(h, ["bin/anywhere-device", "manifest.json"]);
    const server = await refuses(h, await verifiedArtifact(archive), { code: "SSH_DEVICE_TARGET_UNSUPPORTED", status: 422 });
    // There is no platform lookup of the product's own any more: the one request is the upload, and the
    // script refuses it before it reads. The account's home was not written to at all.
    theUpload(server);
    expect(await readdir(h.home)).toEqual([]);
  });

  it("42: a host whose glibc is older than the package needs — refused the same way, before any byte is read", async () => {
    // The glibc floor used to be checked by a lookup of the product's own. It is the script's now, and
    // this is what shows the floor is still held once that lookup is gone.
    const h = await host();
    await writeFile(path.join(h.tools, "getconf"), '#!/bin/sh\nprintf "glibc 2.17\\n"\n', { mode: 0o700 });
    const archive = await archiveOf(h, ["bin/anywhere-device", "manifest.json"]);
    const server = await refuses(h, await verifiedArtifact(archive), { code: "SSH_DEVICE_TARGET_UNSUPPORTED", status: 422 });
    theUpload(server);
    expect(await readdir(h.home)).toEqual([]);
  });

  it("53: an existing package at the destination is tampered with — refused, never repaired", async () => {
    const h = await host();
    const archive = await archiveOf(h, ["bin/anywhere-device", "manifest.json"]);
    const artifact = await verifiedArtifact(archive);
    const pkg = path.join(h.base, artifact.digest);
    await mkdir(path.join(pkg, "bin"), { recursive: true, mode: 0o700 });
    await writeFile(path.join(pkg, "bin", "anywhere-device"), Buffer.concat([deviceBytes, Buffer.from("#one byte")]), { mode: 0o700 });
    await writeFile(path.join(pkg, ".anywhere-artifact-sha256"), artifact.digest + "\n", { mode: 0o600 });
    await writeFile(path.join(pkg, ".anywhere-device-sha256"), artifact.deviceSha256 + "\n", { mode: 0o600 });
    await chmod(pkg, 0o700);
    const tampered = await readFile(path.join(pkg, "bin", "anywhere-device"));
    await refuses(h, artifact, { code: "SSH_DEVICE_RUST_ARTIFACT_REJECTED", status: 409 });
    // The tampered bytes are still there: an existing package is verified, not overwritten.
    expect((await readFile(path.join(pkg, "bin", "anywhere-device"))).equals(tampered)).toBe(true);
    expect(await stagesOf(h.base)).toEqual([]);
  }, 30_000);

  it("53: an existing package whose marker has the right size and mode but the wrong bytes — refused, never repaired", async () => {
    const h = await host();
    const archive = await archiveOf(h, ["bin/anywhere-device", "manifest.json"]);
    const artifact = await verifiedArtifact(archive);
    const pkg = path.join(h.base, artifact.digest);
    await mkdir(path.join(pkg, "bin"), { recursive: true, mode: 0o700 });
    await copyFile(path.join(h.scratch, "pkg", "bin", "anywhere-device"), path.join(pkg, "bin", "anywhere-device"));
    await chmod(path.join(pkg, "bin", "anywhere-device"), 0o700);
    await writeFile(path.join(pkg, ".anywhere-artifact-sha256"), "f".repeat(64) + "\n", { mode: 0o600 });
    await writeFile(path.join(pkg, ".anywhere-device-sha256"), artifact.deviceSha256 + "\n", { mode: 0o600 });
    await chmod(pkg, 0o700);
    // 65 bytes, 0600, right owner: only the byte comparison can refuse this one.
    await refuses(h, artifact, { code: "SSH_DEVICE_RUST_ARTIFACT_REJECTED" });
    expect(await readFile(path.join(pkg, ".anywhere-artifact-sha256"), "utf8")).toBe("f".repeat(64) + "\n");
    expect(await stagesOf(h.base)).toEqual([]);
  }, 30_000);

  it("53: an existing package whose bin directory is group-writable is refused", async () => {
    if (process.getuid?.() === 0) throw new Error("Permission bits bind no root: this case must run as an unprivileged account");
    const h = await host();
    const archive = await archiveOf(h, ["bin/anywhere-device", "manifest.json"]);
    const artifact = await verifiedArtifact(archive);
    const pkg = path.join(h.base, artifact.digest);
    await mkdir(path.join(pkg, "bin"), { recursive: true, mode: 0o700 });
    await copyFile(path.join(h.scratch, "pkg", "bin", "anywhere-device"), path.join(pkg, "bin", "anywhere-device"));
    await chmod(path.join(pkg, "bin", "anywhere-device"), 0o700);
    await writeFile(path.join(pkg, ".anywhere-artifact-sha256"), artifact.digest + "\n", { mode: 0o600 });
    await writeFile(path.join(pkg, ".anywhere-device-sha256"), artifact.deviceSha256 + "\n", { mode: 0o600 });
    await chmod(pkg, 0o700);
    await chmod(path.join(pkg, "bin"), 0o720);
    await refuses(h, artifact, { code: "SSH_DEVICE_RUST_ARTIFACT_REJECTED" });
  }, 30_000);

  it("52: the package store itself, when group- or other-writable, is refused before any upload", async () => {
    // This used to be reported as 53, "the package could not be verified". It is the store that is
    // unsafe, not the package, and the script now says so: 52 is the code for an unsafe account
    // directory. The refusal is the same; only its name became exact.
    if (process.getuid?.() === 0) throw new Error("Permission bits bind no root: this case must run as an unprivileged account");
    const h = await host();
    await mkdir(h.base, { recursive: true, mode: 0o700 });
    await chmod(h.base, 0o770);
    const archive = await archiveOf(h, ["bin/anywhere-device", "manifest.json"]);
    const server = await refuses(h, await verifiedArtifact(archive), { code: "SSH_DEVICE_INSTALL_PATH_UNSAFE", status: 422 });
    theUpload(server);
    expect(await readdir(h.base)).toEqual([]);
  }, 30_000);

  it("53: a dangling symlink at the destination is not followed, written through, or replaced", async () => {
    const h = await host();
    const archive = await archiveOf(h, ["bin/anywhere-device", "manifest.json"]);
    const artifact = await verifiedArtifact(archive);
    await mkdir(h.base, { recursive: true, mode: 0o700 });
    const elsewhere = path.join(h.scratch, "elsewhere");
    await symlink(elsewhere, path.join(h.base, artifact.digest));
    await refuses(h, artifact, { code: "SSH_DEVICE_RUST_ARTIFACT_REJECTED" });
    // Nothing was created through the link (the target never came to exist), the link is still a
    // link pointing where it did, and no staging directory was left behind.
    await expect(stat(elsewhere)).rejects.toBeDefined();
    expect((await lstat(path.join(h.base, artifact.digest))).isSymbolicLink()).toBe(true);
    expect(await realpath(path.join(h.base, artifact.digest)).catch(() => undefined)).toBeUndefined();
    expect(await stagesOf(h.base)).toEqual([]);
  }, 30_000);

  it("53: an existing package whose DEVICE marker has the right size and mode but the wrong bytes — refused", async () => {
    const h = await host();
    const archive = await archiveOf(h, ["bin/anywhere-device", "manifest.json"]);
    const artifact = await verifiedArtifact(archive);
    const pkg = path.join(h.base, artifact.digest);
    await mkdir(path.join(pkg, "bin"), { recursive: true, mode: 0o700 });
    await copyFile(path.join(h.scratch, "pkg", "bin", "anywhere-device"), path.join(pkg, "bin", "anywhere-device"));
    await chmod(path.join(pkg, "bin", "anywhere-device"), 0o700);
    await writeFile(path.join(pkg, ".anywhere-artifact-sha256"), artifact.digest + "\n", { mode: 0o600 });
    // The executable's own marker is wrong while the executable itself is right: only its byte comparison can refuse.
    await writeFile(path.join(pkg, ".anywhere-device-sha256"), "e".repeat(64) + "\n", { mode: 0o600 });
    await chmod(pkg, 0o700);
    await refuses(h, artifact, { code: "SSH_DEVICE_RUST_ARTIFACT_REJECTED" });
    expect(await readFile(path.join(pkg, ".anywhere-device-sha256"), "utf8")).toBe("e".repeat(64) + "\n");
    expect(await stagesOf(h.base)).toEqual([]);
  }, 30_000);

  it("never replaces an existing package even when it would verify: the winner's inode and bytes are the ones that were there", async () => {
    const h = await host();
    const archive = await archiveOf(h, ["bin/anywhere-device", "manifest.json"]);
    const artifact = await verifiedArtifact(archive);
    // A complete, valid package — but with a manifest.json of OUR choosing, so that if the upload
    // had replaced the directory with its own staged copy, the file would be the archive's bytes instead.
    const pkg = path.join(h.base, artifact.digest);
    await mkdir(path.join(pkg, "bin"), { recursive: true, mode: 0o700 });
    await copyFile(path.join(h.scratch, "pkg", "bin", "anywhere-device"), path.join(pkg, "bin", "anywhere-device"));
    await chmod(path.join(pkg, "bin", "anywhere-device"), 0o700);
    const mine = '{"schemaVersion":1,"publishedBy":"the-released-upgrade"}\n';
    await writeFile(path.join(pkg, "manifest.json"), mine, { mode: 0o600 });
    await writeFile(path.join(pkg, ".anywhere-artifact-sha256"), artifact.digest + "\n", { mode: 0o600 });
    await writeFile(path.join(pkg, ".anywhere-device-sha256"), artifact.deviceSha256 + "\n", { mode: 0o600 });
    await chmod(pkg, 0o700);
    const before = await stat(pkg), contents = await entries(pkg);
    const server = await runningHost(h);
    await uploadRustRuntime(await pinnedClient(server), artifact);
    // Same directory inode, the same entries, and our manifest is still there: the staged copy was
    // discarded — neither swapped in for the winner, nor moved into it as a stray `package/` child.
    const after = await stat(pkg);
    expect(after.ino).toBe(before.ino);
    expect(await entries(pkg)).toEqual(contents);
    expect(await readFile(path.join(pkg, "manifest.json"), "utf8")).toBe(mine);
    expect(await stagesOf(h.base)).toEqual([]);
  }, 30_000);

  it("53: an existing package with a lax directory mode is refused", async () => {
    const h = await host();
    const archive = await archiveOf(h, ["bin/anywhere-device", "manifest.json"]);
    const artifact = await verifiedArtifact(archive);
    const pkg = path.join(h.base, artifact.digest);
    await mkdir(path.join(pkg, "bin"), { recursive: true, mode: 0o700 });
    await copyFile(path.join(h.scratch, "pkg", "bin", "anywhere-device"), path.join(pkg, "bin", "anywhere-device"));
    await chmod(path.join(pkg, "bin", "anywhere-device"), 0o700);
    await writeFile(path.join(pkg, ".anywhere-artifact-sha256"), artifact.digest + "\n", { mode: 0o600 });
    await writeFile(path.join(pkg, ".anywhere-device-sha256"), artifact.deviceSha256 + "\n", { mode: 0o600 });
    await chmod(pkg, 0o755);
    await refuses(h, artifact, { code: "SSH_DEVICE_RUST_ARTIFACT_REJECTED" });
  }, 30_000);

  it("48: another operation holds the account — refused, and nothing is written", async () => {
    // The lock is the one thing the product-side script did not have: two uploads could interleave.
    const h = await host();
    await writeFile(path.join(h.tools, "flock"), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    const archive = await archiveOf(h, ["bin/anywhere-device", "manifest.json"]);
    const server = await refuses(h, await verifiedArtifact(archive), { code: "SSH_DEVICE_INSTALL_IN_PROGRESS", status: 409, retryable: true });
    theUpload(server);
    expect(await readdir(h.base)).toEqual([]);
    expect(await stagesOf(h.base)).toEqual([]);
  }, 30_000);

  it("69: a root account without the user's acceptance — refused by name", async () => {
    // The script checks `uid` itself. A stand-in `id` is the one way to be root here without being root.
    const h = await host();
    const archive = await archiveOf(h, ["bin/anywhere-device", "manifest.json"]);
    await writeFile(path.join(h.tools, "id"), '#!/bin/sh\n[ "$1" = -u ] && printf "0\\n" || exec /usr/bin/id "$@"\n', { mode: 0o700 });
    const server = await refuses(h, await verifiedArtifact(archive), { code: "SSH_DEVICE_ACCOUNT_ROOT", status: 422 });
    theUpload(server);
    expect(await readdir(h.home)).toEqual([]);
  }, 30_000);

  it("the root-risk acknowledgement travels as the exact environment variable, and only when it was given", async () => {
    const h = await host();
    const archive = await archiveOf(h, ["bin/anywhere-device", "manifest.json"]);
    const artifact = await verifiedArtifact(archive);
    const server = await runningHost(h);
    const ssh = await pinnedClient(server);
    await uploadRustRuntime(ssh, artifact, { acceptRootRisk: true });
    expect(theUpload(server).rootRisk).toBe(true);
    expect(server.commands[0]).toMatch(/^\/usr\/bin\/env -i "HOME=\$HOME" "ANYWHERE_ACCEPT_ROOT_RISK=1" \/bin\/sh -c /);
    const second = await runningHost(h);
    await uploadRustRuntime(await pinnedClient(second), artifact);
    expect(theUpload(second).rootRisk).toBe(false);
    expect(second.commands[0]).toMatch(/^\/usr\/bin\/env -i "HOME=\$HOME" \/bin\/sh -c /);
  }, 30_000);
});

describe("the script's exit codes are mapped by the one table every management script uses", () => {
  /** A real archive on disk, so the product has something to stream; its content is never what decides these cases. */
  let realArchive: string;
  let bytes: Buffer;
  // One archive for the whole block. It is made outside `scratches` on purpose: that set is emptied
  // after EVERY test, and an archive removed after the first case would make the rest refuse for a
  // reason none of them is about.
  let archiveScratch: string;
  beforeAll(async () => {
    archiveScratch = await realpath(await mkdtemp(path.join(tmpdir(), "ssh-rust-upload-map-")));
    realArchive = path.join(archiveScratch, "archive.tar.gz");
    // A few megabytes: enough that the product is still streaming when an early refusal arrives.
    bytes = Buffer.alloc(4 * 1024 * 1024, 0x5a);
    await writeFile(realArchive, bytes);
  });
  afterAll(async () => { await rm(archiveScratch, { recursive: true, force: true }); });
  const artifact = () => ({ ...artifactOf(realArchive), digest: sha(bytes), deviceSha256: "b".repeat(64) });

  /**
   * An ssh2 server that answers the ONE exec it expects with a status, the way a script that refuses
   * early does: as soon as the first bytes of the archive arrive, the status is given and the channel is
   * closed — long before the archive is all sent. A session that ends without a status is the one case
   * where the connection is simply dropped instead.
   */
  async function answering(status: number | undefined, stderrLine?: string) {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" },
      publicKeyEncoding: { type: "pkcs1", format: "pem" } });
    const key = utils.parseKey(privateKey);
    if (key instanceof Error || Array.isArray(key)) throw new Error("Could not construct the fixture host key");
    const hostKeyFingerprint = "SHA256:" + createHash("sha256").update(key.getPublicSSH()).digest("base64").replace(/=+$/, "");
    const sockets = new Set<Connection>();
    const commands: string[] = [];
    let calls = 0;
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
        if (!parseRemoteScriptRequest(info.command)) { reject(); return; }
        calls++;
        const channel = open();
        let answered = false;
        // Answer on the FIRST byte, not on EOF: this is what a refusal before reading looks like from
        // the sending side, and the product must take the status over the broken send.
        const answer = () => {
          if (answered) return;
          answered = true;
          if (stderrLine) channel.stderr.write(stderrLine);
          if (status === undefined) { for (const socket of sockets) socket.end(); return; }
          channel.exit(status); channel.end();
        };
        channel.on("data", () => answer());
        channel.once("end", () => answer());
        channel.resume();
      }));
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    servers.push({ server, sockets });
    return {
      commands,
      calls: () => calls,
      client: () => pinnedClient({ commands, stdinOf: [], config: { host: "127.0.0.1", port: (server.address() as { port: number }).port, username: "fixture", host_key_fingerprint: hostKeyFingerprint } }),
    };
  }

  it.each([
    [2, "INVALID_ARGUMENT", 400, false],
    [42, "SSH_DEVICE_TARGET_UNSUPPORTED", 422, false],
    [48, "SSH_DEVICE_INSTALL_IN_PROGRESS", 409, true],
    [52, "SSH_DEVICE_INSTALL_PATH_UNSAFE", 422, false],
    [53, "SSH_DEVICE_RUST_ARTIFACT_REJECTED", 409, false],
    [58, "SSH_DEVICE_RUST_ARTIFACT_UNAVAILABLE", 409, false],
    [65, "SSH_DEVICE_RUNTIME_STORAGE_UNSAFE", 422, false],
    [68, "SSH_DEVICE_RUNTIME_PREREQUISITES_UNAVAILABLE", 422, false],
    [69, "SSH_DEVICE_ACCOUNT_ROOT", 422, false],
    // A code no script is documented to give, and a session that ends without one: a failed upload,
    // to be retried — the script never overwrites, so a retry cannot damage what may have landed.
    [1, "SSH_DEVICE_INSTALL_FAILED", 502, true],
    [undefined, "SSH_DEVICE_INSTALL_FAILED", 502, true],
  ] as const)("maps %s to %s, taking the status over a send the script cut short", async (status, code, http, retryable) => {
    const host = await answering(status);
    await expect(uploadRustRuntime(await host.client(), artifact()), String(status))
      .rejects.toMatchObject({ code, status: http, retryable });
    expect(host.calls()).toBe(1);
    // The one request was the upload, with the digests as its arguments.
    expect(parseRemoteScriptRequest(host.commands[0]!)?.args).toEqual([artifact().digest, artifact().deviceSha256]);
  });

  it("keeps the remote's own reason on the refusal, so the cause can be shown", async () => {
    const host = await answering(48, "anywhere-device: lock\n");
    await expect(uploadRustRuntime(await host.client(), artifact())).rejects.toMatchObject({
      code: "SSH_DEVICE_INSTALL_IN_PROGRESS", detail: "anywhere-device: lock",
    });
  });

  it("readRustDeviceArtifact sits beside the upload so a caller treats both packages with one import", () => {
    expect(typeof readRustDeviceArtifact).toBe("function");
    expect(typeof uploadRustRuntime).toBe("function");
  });
});
