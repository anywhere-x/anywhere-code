/**
 * The Rust archive upload for an ordinary SSH host, RUN rather than string-matched.
 *
 * `uploadRustRuntime` in `ssh-device-transport.ts` sends one POSIX shell
 * script over the exec channel and streams the archive into its stdin. The
 * tests here drive the REAL exported function through a fake `ssh2` `Client`
 * whose `exec` starts a real `/bin/sh -c <text>` child and wires the channel
 * to its stdin/stdout/stderr — so the production `commandResult` (with its
 * `createReadStream` → `pipeline` → channel archive streaming) is exercised
 * end to end, and every assertion is on what actually landed on disk.
 *
 * Linux, on a Mac. The script insists on Linux x64 with glibc 2.28 and uses
 * GNU tools; a Linux host needs none of this. Here a private `tools/` on PATH
 * carries stand-ins for exactly the GNU invocations the script makes:
 * `uname`, `getconf`, `stat -c`, `sha256sum`, and `mv -T -n` (whose skip
 * returns 0 — the very behaviour the script must not trust). Everything
 * else — tar, mktemp, cmp, the modes, the cleanup, the bytes — is real.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";
import { Duplex } from "node:stream";
import type { Client, ClientChannel } from "ssh2";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { readRustDeviceArtifact, rustRuntimeUploadScript, uploadRustRuntime } from "./ssh-device-transport";

const run = promisify(execFile);
// These fixtures execute /bin/sh and verify POSIX filesystem modes on the test host.
const posixFixture = describe.skipIf(process.platform === "win32");
const sha = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

const scratches = new Set<string>();
const spawned = new Set<ChildProcess>();
afterEach(async () => {
  for (const child of spawned) { try { child.kill("SIGKILL"); } catch { /* already gone */ } }
  spawned.clear();
  for (const dir of scratches) await rm(dir, { recursive: true, force: true });
  scratches.clear();
});

const deviceBytes = Buffer.from("#!/bin/sh\necho this is not the real executor; only its bytes matter\n");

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
    // GNU `stat -c FMT FILE`: %a is the permission bits, %s the size, %u the uid.
    stat: '#!/bin/sh\nexec /usr/bin/stat -f "$(printf \'%s\' "$2" | sed -e \'s/%a/%Lp/g\' -e \'s/%s/%z/g\' -e \'s/%u/%u/g\')" "$3"\n',
    // GNU `sha256sum` prints `<hex>  -` for stdin and `<hex>  <file>` for a file. The script only reads field 1.
    sha256sum: '#!/bin/sh\nif [ $# -eq 0 ]; then cat | /usr/bin/shasum -a 256 | cut -d " " -f 1 | sed \'s/$/  -/\'; else for f in "$@"; do printf \'%s  %s\\n\' "$(/usr/bin/shasum -a 256 "$f" | cut -d " " -f 1)" "$f"; done; fi\n',
    // GNU `mv -T -n SRC DST`, honouring the flags it is given: `-n` means an existing DST (or a
    // dangling link at DST) is SKIPPED with exit 0 — the behaviour the script must not trust on its
    // own; without `-n` GNU mv would move SRC INTO DST (a directory) or refuse, never atomically
    // replace it with -T. `-T` is accepted (macOS mv has no -T; rename is already "no-target").
    mv: '#!/bin/sh\nno_clobber=false; while [ $# -gt 2 ]; do case "$1" in -T) shift;; -n) no_clobber=true; shift;; --) shift; break;; *) break;; esac; done\n'
      + 'if $no_clobber && { [ -e "$2" ] || [ -L "$2" ]; }; then exit 0; fi\nexec /bin/mv "$1" "$2"\n',
  };
  // Linux provides these GNU commands with the interface the real script uses.
  if (process.platform === "linux") {
    delete standIns.stat;
    delete standIns.sha256sum;
  }
  for (const [name, body] of Object.entries(standIns)) await writeFile(path.join(tools, name), body, { mode: 0o700 });
  const env = { HOME: home, PATH: tools + ":/usr/bin:/bin", LC_ALL: "C" };
  const base = path.join(home, ".local", "share", "anywhere-device-runtime");
  return { scratch, home, tools, env, base };
}

/** Build a real archive from the given package tree, with the exact members the builder writes. */
async function archiveOf(h: Awaited<ReturnType<typeof host>>, members: string[], source = path.join(h.scratch, "pkg"), extra: Record<string, string> = {}) {
  await mkdir(path.join(source, "bin"), { recursive: true });
  await writeFile(path.join(source, "bin", "anywhere-device"), deviceBytes, { mode: 0o755 });
  await writeFile(path.join(source, "manifest.json"), '{"schemaVersion":1}\n');
  for (const [name, body] of Object.entries(extra)) await writeFile(path.join(source, name), body);
  const archive = path.join(h.scratch, `linux-x64-glibc.${sha(members.join(",")).slice(0, 8)}.tar.gz`);
  await run("tar", ["-czf", archive, "-C", source, ...members]);
  return archive;
}

function artifactOf(archive: string, deviceSha256 = sha(deviceBytes)) {
  return { archive, digest: "", minimumGlibc: "2.28", devicePath: "bin/anywhere-device", deviceSha256 };
}

/** An `RustDeviceArtifact` whose digest is the archive's real SHA-256, as `readRustDeviceArtifact` would produce. */
async function verifiedArtifact(archive: string, deviceSha256 = sha(deviceBytes)) {
  const artifact = artifactOf(archive, deviceSha256);
  return { ...artifact, digest: sha(await readFile(archive)) };
}

/**
 * An ssh2 `Client` whose `exec` runs the request text the way the remote login
 * shell does — `/bin/sh -c '<text>'` — and binds the channel to that child.
 * What is written to the channel's stdin reaches the script; the script's
 * stdout/stderr and exit status come back on the channel.
 */
function fakeSsh(h: Awaited<ReturnType<typeof host>>) {
  const client = new EventEmitter() as unknown as Client;
  const requests: string[] = [];
  return Object.assign(client, {
    requests,
    exec: (text: string, _options: unknown, callback: (error: Error | undefined, channel?: ClientChannel) => void) => {
      requests.push(text);
      const child = spawn("/bin/sh", ["-c", text], { env: h.env, stdio: ["pipe", "pipe", "pipe"] });
      spawned.add(child);
      child.once("close", () => spawned.delete(child));
      const stream = new Duplex({
        write(chunk: Buffer, _encoding, callback) { child.stdin.write(chunk, callback); },
        read() { /* the child pushes; nothing is pulled */ },
        final(callback) { child.stdin.end(); callback(); },
      });
      // ssh2 types stderr as Readable; it is a Duplex at run time, so the child's stderr is piped into the same object.
      const stderr = new Duplex({ write(_chunk: Buffer, _encoding, callback) { callback(); }, read() { /* drained by commandResult */ } });
      const channel = Object.assign(stream, { stderr }) as unknown as ClientChannel;
      child.stdout.pipe(stream, { end: false });
      child.stderr.pipe(stderr, { end: false });
      child.stdin.on("error", () => undefined);
      child.once("close", (code) => { stream.emit("close", code ?? undefined); });
      child.once("error", callback);
      child.once("spawn", () => { child.off("error", callback); callback(undefined, channel); });
    },
  });
}

const mode = async (file: string) => ((await stat(file)).mode & 0o777).toString(8);
const entries = async (directory: string) => (await readdir(directory)).sort();
const stagesOf = async (base: string) => (await entries(base)).filter(name => name.startsWith(".upload-rust."));

describe("the upload script is one sh request that names no interpreter", () => {
  it("has no node, no .cjs and no module path, and is deterministic", () => {
    const artifact = { ...artifactOf("fixture-only.tgz"), digest: "a".repeat(64) };
    const { text } = rustRuntimeUploadScript(artifact);
    expect(text.startsWith("sh -c 'set -eu\n")).toBe(true);
    for (const forbidden of ["bin/node", ".cjs", "node_modules", /\bnode\b/, /\b(?:python|perl|ruby|bash|eval)\b/]) {
      expect(text, String(forbidden)).not.toMatch(typeof forbidden === "string" ? new RegExp(forbidden.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")) : forbidden);
    }
    expect(rustRuntimeUploadScript(artifact).text).toBe(text);
  });

  it("refuses a malformed artifact before anything reaches the host", async () => {
    const good = { ...artifactOf("fixture-only.tgz"), digest: "a".repeat(64) };
    const refused = (patch: Record<string, unknown>) =>
      expect(() => rustRuntimeUploadScript({ ...good, ...patch } as never), JSON.stringify(patch))
        .toThrow(expect.objectContaining({ code: "SSH_DEVICE_ARTIFACT_UNAVAILABLE" }));
    refused({ digest: "nothex" }); refused({ deviceSha256: "" }); refused({ minimumGlibc: "2.17" });
    refused({ devicePath: "bin/other" });
    // The transport-level entry refuses the same inputs without issuing any exec at all.
    let requests = 0;
    const ssh = { exec: () => { requests++; } } as unknown as Client;
    await expect(uploadRustRuntime(ssh, { ...good, digest: "nothex" } as never)).rejects.toMatchObject({ code: "SSH_DEVICE_ARTIFACT_UNAVAILABLE" });
    expect(requests).toBe(0);
  });
});

posixFixture("uploadRustRuntime publishes the released layout over the real commandResult", () => {
  it("streams the archive on stdin, lands exactly the package store layout, and leaves no staging behind", async () => {
    const h = await host();
    const archive = await archiveOf(h, ["bin/anywhere-device", "manifest.json"]);
    const artifact = await verifiedArtifact(archive);
    const ssh = fakeSsh(h);
    await uploadRustRuntime(ssh as Client, artifact);

    // Two exec requests: the target preflight, then the upload itself. The archive went in on stdin, whole.
    expect(ssh.requests).toHaveLength(2);
    expect(ssh.requests[0]).toContain("uname -s");
    expect(ssh.requests[1]!.startsWith("sh -c 'set -eu\n")).toBe(true);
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
    await uploadRustRuntime(fakeSsh(h) as Client, artifact);
    expect(await entries(pkg)).toEqual([".anywhere-artifact-sha256", ".anywhere-device-sha256", "bin"]);
    expect((await stat(path.join(pkg, "bin", "anywhere-device"))).mtimeMs).toBe(before);
    expect(await stagesOf(h.base)).toEqual([]);
  }, 30_000);
});

posixFixture("refuses, and leaves nothing behind, when the archive or the host is not what it claims", () => {
  it("58: the archive bytes do not hash to the declared digest", async () => {
    const h = await host();
    const archive = await archiveOf(h, ["bin/anywhere-device", "manifest.json"]);
    const artifact = { ...(await verifiedArtifact(archive)), digest: "c".repeat(64) };
    await expect(uploadRustRuntime(fakeSsh(h) as Client, artifact)).rejects.toMatchObject({ code: "SSH_DEVICE_RUST_ARTIFACT_UNAVAILABLE", status: 409 });
    expect(await readdir(h.base)).toEqual([]);
    expect(await stagesOf(h.base)).toEqual([]);
  });

  it("58: the executable inside does not hash to the declared device SHA-256", async () => {
    const h = await host();
    const archive = await archiveOf(h, ["bin/anywhere-device", "manifest.json"]);
    const artifact = await verifiedArtifact(archive, "d".repeat(64));
    await expect(uploadRustRuntime(fakeSsh(h) as Client, artifact)).rejects.toMatchObject({ code: "SSH_DEVICE_RUST_ARTIFACT_UNAVAILABLE" });
    expect(await readdir(h.base)).toEqual([]);
    expect(await stagesOf(h.base)).toEqual([]);
  });

  it("58: the archive carries an extra member", async () => {
    const h = await host();
    const archive = await archiveOf(h, ["bin/anywhere-device", "manifest.json", "extra.txt"], undefined, { "extra.txt": "surprise\n" });
    await expect(uploadRustRuntime(fakeSsh(h) as Client, await verifiedArtifact(archive))).rejects.toMatchObject({ code: "SSH_DEVICE_RUST_ARTIFACT_UNAVAILABLE" });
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
      await expect(uploadRustRuntime(fakeSsh(h) as Client, await verifiedArtifact(archive)), kind)
        .rejects.toMatchObject({ code: "SSH_DEVICE_RUST_ARTIFACT_UNAVAILABLE" });
      expect(await readdir(h.base), kind).toEqual([]);
      expect(await stagesOf(h.base), kind).toEqual([]);
    }
  });

  it("58: a 'bin/' directory entry in the archive is refused even though both files are present", async () => {
    const h = await host();
    // A `bin/` directory row is a non-regular member with a name that normalizes to 'bin': not one of
    // the two files, so the name check refuses it — and the row-type check would too. Either way: nothing lands.
    const archive = await archiveOf(h, ["bin", "bin/anywhere-device", "manifest.json"]);
    await expect(uploadRustRuntime(fakeSsh(h) as Client, await verifiedArtifact(archive))).rejects.toMatchObject({ code: "SSH_DEVICE_RUST_ARTIFACT_UNAVAILABLE" });
    expect(await readdir(h.base)).toEqual([]);
  });

  it("58: a member of the archive is missing", async () => {
    const h = await host();
    const archive = await archiveOf(h, ["bin/anywhere-device"]);
    await expect(uploadRustRuntime(fakeSsh(h) as Client, await verifiedArtifact(archive))).rejects.toMatchObject({ code: "SSH_DEVICE_RUST_ARTIFACT_UNAVAILABLE" });
    expect(await readdir(h.base)).toEqual([]);
  });

  it("42: not a Linux x64 glibc host — refused before any byte is sent", async () => {
    const h = await host();
    await writeFile(path.join(h.tools, "uname"), '#!/bin/sh\nprintf "Darwin\\n"\n', { mode: 0o700 });
    const archive = await archiveOf(h, ["bin/anywhere-device", "manifest.json"]);
    const ssh = fakeSsh(h);
    await expect(uploadRustRuntime(ssh as Client, await verifiedArtifact(archive))).rejects.toMatchObject({ code: "SSH_DEVICE_TARGET_UNSUPPORTED", status: 422 });
    // Only the preflight ran; the upload script — and the archive — never reached the host.
    expect(ssh.requests).toHaveLength(1);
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
    await expect(uploadRustRuntime(fakeSsh(h) as Client, artifact)).rejects.toMatchObject({ code: "SSH_DEVICE_RUST_ARTIFACT_REJECTED", status: 409 });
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
    await expect(uploadRustRuntime(fakeSsh(h) as Client, artifact)).rejects.toMatchObject({ code: "SSH_DEVICE_RUST_ARTIFACT_REJECTED" });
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
    await expect(uploadRustRuntime(fakeSsh(h) as Client, artifact)).rejects.toMatchObject({ code: "SSH_DEVICE_RUST_ARTIFACT_REJECTED" });
  }, 30_000);

  it("53: the package store itself, when group- or other-writable, is refused before any upload", async () => {
    if (process.getuid?.() === 0) throw new Error("Permission bits bind no root: this case must run as an unprivileged account");
    const h = await host();
    await mkdir(h.base, { recursive: true, mode: 0o700 });
    await chmod(h.base, 0o770);
    const archive = await archiveOf(h, ["bin/anywhere-device", "manifest.json"]);
    const ssh = fakeSsh(h);
    await expect(uploadRustRuntime(ssh as Client, await verifiedArtifact(archive))).rejects.toMatchObject({ code: "SSH_DEVICE_RUST_ARTIFACT_REJECTED" });
    expect(ssh.requests).toHaveLength(2);
    expect(await readdir(h.base)).toEqual([]);
  }, 30_000);

  it("53: a dangling symlink at the destination is not followed, written through, or replaced", async () => {
    const h = await host();
    const archive = await archiveOf(h, ["bin/anywhere-device", "manifest.json"]);
    const artifact = await verifiedArtifact(archive);
    await mkdir(h.base, { recursive: true, mode: 0o700 });
    const elsewhere = path.join(h.scratch, "elsewhere");
    await symlink(elsewhere, path.join(h.base, artifact.digest));
    await expect(uploadRustRuntime(fakeSsh(h) as Client, artifact)).rejects.toMatchObject({ code: "SSH_DEVICE_RUST_ARTIFACT_REJECTED" });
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
    await expect(uploadRustRuntime(fakeSsh(h) as Client, artifact)).rejects.toMatchObject({ code: "SSH_DEVICE_RUST_ARTIFACT_REJECTED" });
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
    await uploadRustRuntime(fakeSsh(h) as Client, artifact);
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
    await expect(uploadRustRuntime(fakeSsh(h) as Client, artifact)).rejects.toMatchObject({ code: "SSH_DEVICE_RUST_ARTIFACT_REJECTED" });
  }, 30_000);
});

describe("the channel layer maps the remote status to the Rust error vocabulary", () => {
  const artifact = { archive: "", digest: "a".repeat(64), minimumGlibc: "2.28", devicePath: "bin/anywhere-device", deviceSha256: "b".repeat(64) };

  it("maps 58, 53 and anything else to the three codes, retrying only the generic failure", async () => {
    const cases = [[58, "SSH_DEVICE_RUST_ARTIFACT_UNAVAILABLE", false], [53, "SSH_DEVICE_RUST_ARTIFACT_REJECTED", false],
      [1, "SSH_DEVICE_INSTALL_FAILED", true], [undefined, "SSH_DEVICE_INSTALL_FAILED", true]] as const;
    for (const [status, code, retryable] of cases) {
      // The preflight is answered 0 so that the upload request is the one that fails.
      let n = 0;
      const client = new EventEmitter() as unknown as Client;
      const ssh = Object.assign(client, { exec: (_t: string, _o: unknown, cb: (e: Error | undefined, ch: ClientChannel) => void) => {
        const answer = n++ === 0 ? 0 : status;
        const stream = new Duplex({ write(_c: Buffer, _e: unknown, done: () => void) { done(); }, read() { /* nothing */ },
          final(done: (e?: Error | null) => void) { done(); } });
        const channel = Object.assign(stream, { stderr: new Duplex({ write(_c: Buffer, _e: unknown, cb: () => void) { cb(); }, read() { /* drained */ } }) }) as unknown as ClientChannel;
        queueMicrotask(() => { cb(undefined, channel); queueMicrotask(() => stream.emit("close", answer)); });
      } });
      await expect(uploadRustRuntime(ssh as Client, artifact), String(status)).rejects.toMatchObject({ code, retryable });
    }
  });

  it("maps a preflight that cannot be confirmed to REMOTE_EXEC_FAILED, and never sends the archive", async () => {
    let calls = 0;
    const client = new EventEmitter() as unknown as Client;
    const ssh = Object.assign(client, { exec: (_t: string, _o: unknown, cb: (e: Error | undefined, ch: ClientChannel) => void) => {
      calls++;
      const stream = new Duplex({ write(_c: Buffer, _e: unknown, done: () => void) { done(); }, read() { /* nothing */ },
        final(done: (e?: Error | null) => void) { done(); } });
      const channel = Object.assign(stream, { stderr: new Duplex({ write(_c: Buffer, _e: unknown, cb: () => void) { cb(); }, read() { /* drained */ } }) }) as unknown as ClientChannel;
      queueMicrotask(() => { cb(undefined, channel); queueMicrotask(() => stream.emit("close", undefined)); });
    } });
    await expect(uploadRustRuntime(ssh as Client, artifact)).rejects.toMatchObject({ code: "SSH_DEVICE_REMOTE_EXEC_FAILED", retryable: true });
    expect(calls).toBe(1);
  });
  it("readRustDeviceArtifact is re-exported beside the upload so a caller treats both packages with one import", () => {
    expect(typeof readRustDeviceArtifact).toBe("function");
    expect(typeof uploadRustRuntime).toBe("function");
    expect(typeof rustRuntimeUploadScript).toBe("function");
  });
});
