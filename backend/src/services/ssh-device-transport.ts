import { createHash, timingSafeEqual } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { DEVICE_CONTRACT_DIGEST } from "@anywhere-x/device-protocol/v11";
import { Client, type ClientChannel } from "ssh2";
import { sshDeviceError, type SshDeviceAddress, type SshDeviceConfig } from "./ssh-device-config";
import { normalizeSshHttpsRuntimeConfiguration, sshDeviceSystemPath } from "./ssh-device-https-config";
import { accountDataStorageShell } from "./ssh-device-runtime-storage";

/** The Linux Rust Device install package bundled by the desktop. */
export interface RustDeviceArtifact {
  archive: string;
  digest: string;
  minimumGlibc: string;
  /** Fixed by the package; the executor is resolved only from the verified install root. */
  devicePath: string;
  deviceSha256: string;
}
const rustTarget = "linux-x64-glibc";
const rustDevicePath = "bin/anywhere-device";
const rustMinimumGlibc = "2.28";

export async function readRustDeviceArtifact(directory: string, verify = false): Promise<RustDeviceArtifact> {
  try {
    const manifestPath = path.join(directory, rustTarget + ".json");
    if ((await stat(manifestPath)).size > 8192) throw new Error();
    const metadata = JSON.parse(await readFile(manifestPath, "utf8"));
    const archiveName = rustTarget + ".tar.gz";
    if (metadata.schemaVersion !== 1 || metadata.profile !== "rust-device" || metadata.target !== rustTarget
      || metadata.archive !== archiveName || metadata.platform !== "linux" || metadata.arch !== "x64"
      || metadata.minimumGlibc !== rustMinimumGlibc || metadata.devicePath !== rustDevicePath
      || typeof metadata.deviceVersion !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(metadata.deviceVersion)
      || !/^[a-f0-9]{64}$/.test(metadata.deviceSha256) || !/^[a-f0-9]{64}$/.test(metadata.sha256)) throw new Error();
    if (metadata.protocolVersion !== 11 || metadata.contractDigest !== DEVICE_CONTRACT_DIGEST) {
      return sshDeviceError("SSH_DEVICE_ARTIFACT_INCOMPATIBLE", "The bundled Rust Device Runtime does not match this Anywhere build", 409);
    }
    const archive = path.join(directory, archiveName);
    const file = await stat(archive);
    if (!file.isFile() || !file.size || file.size > 256 * 1024 * 1024) throw new Error();
    if (verify) {
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(archive)) hash.update(chunk);
      if (hash.digest("hex") !== metadata.sha256) throw new Error();
    }
    return { archive, digest: metadata.sha256, minimumGlibc: rustMinimumGlibc, devicePath: rustDevicePath, deviceSha256: metadata.deviceSha256 };
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === "SSH_DEVICE_ARTIFACT_INCOMPATIBLE") throw error;
    return sshDeviceError("SSH_DEVICE_ARTIFACT_UNAVAILABLE", "The bundled Rust Device Runtime is missing or invalid");
  }
}

const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
const shell = (text: string) => "sh -c " + quote(text);
const accountDirectory = '"$HOME/.local/share/anywhere-device-runtime"';
const rustManifest = "manifest.json";
const rustUploadStage = ".upload-rust.XXXXXXXX";

function assertRustArtifactMetadata(artifact: RustDeviceArtifact): void {
  if (!/^[a-f0-9]{64}$/.test(artifact.digest) || !/^[a-f0-9]{64}$/.test(artifact.deviceSha256)
    || artifact.minimumGlibc !== rustMinimumGlibc || artifact.devicePath !== rustDevicePath) {
    return sshDeviceError("SSH_DEVICE_ARTIFACT_UNAVAILABLE", "The bundled Rust Device Runtime is missing or invalid");
  }
}

function linuxTargetCheck(artifact: Pick<RustDeviceArtifact, "minimumGlibc">): string {
  const minimum = Number(artifact.minimumGlibc.split(".")[1]);
  return `[ "$(uname -s)" = Linux ] && [ "$(uname -m)" = x86_64 ] || exit 42
libc=$(getconf GNU_LIBC_VERSION 2>/dev/null) || exit 42
case "$libc" in 'glibc 2.'*) ;; *) exit 42 ;; esac
minor=\${libc##*.}
case "$minor" in ''|*[!0-9]*) exit 42 ;; esac
[ "$minor" -ge ${minimum} ] || exit 42`;
}

function unsupportedLinuxTarget(artifact: Pick<RustDeviceArtifact, "minimumGlibc">): never {
  return sshDeviceError("SSH_DEVICE_TARGET_UNSUPPORTED", `Target must be Linux x64 with glibc ${artifact.minimumGlibc} or newer`, 422);
}

/**
 * The Runtime never runs as root: it is a persistent remote-execution agent, and its private directories,
 * ownership checks and systemd user manager all assume one ordinary account. A root login is refused by
 * name so the caller can offer to create a dedicated account instead.
 */
function rootAccountRefused(): never {
  return sshDeviceError("SSH_DEVICE_ACCOUNT_ROOT",
    "The Runtime cannot be installed for the root account. Create a dedicated account and install with it", 422);
}

/**
 * Receive the Rust archive on stdin and publish it after validating its digest,
 * its two ordinary file members and the executor bytes. An existing package
 * is verified and kept, including when another upload wins publication.
 */
export function rustRuntimeUploadScript(artifact: RustDeviceArtifact): { text: string } {
  assertRustArtifactMetadata(artifact);
  const script = `set -eu
umask 077
${linuxTargetCheck(artifact)}
for tool in sha256sum tar stat mktemp mv cmp cut sort tr sed grep wc; do
  command -v "$tool" >/dev/null || exit 58
done
uid=$(id -u)
# Name a root account by its own exit code: it is refused for a different reason than a missing tool. The
# caller that collected the user's explicit risk acceptance lifts the refusal with ANYWHERE_ACCEPT_ROOT_RISK=1.
case "$uid" in '') exit 69 ;; 0) [ "\${ANYWHERE_ACCEPT_ROOT_RISK:-}" = 1 ] || exit 69 ;; *[!0-9]*) exit 58 ;; esac
base=${accountDirectory}
mkdir -p -- "$base"
[ -d "$base" ] && [ ! -L "$base" ] || exit 53
[ "$(stat -c '%u' "$base")" = "$uid" ] || exit 53
[ "$((0$(stat -c '%a' "$base") & 022))" -eq 0 ] || exit 53
stage=$(mktemp -d "$base/${rustUploadStage}") || exit 58
trap 'rm -rf -- "$stage"' EXIT
trap 'exit 1' HUP INT TERM
archive="$stage/rust.tar.gz"
cat > "$archive"
[ -s "$archive" ] || exit 58
[ "$(stat -c '%s' "$archive")" -le 268435456 ] || exit 58
[ "$(sha256sum < "$archive" | cut -d ' ' -f 1)" = '${artifact.digest}' ] || exit 58
normalize() { tr -d '\\r' | sed -e 's#^\\./##' -e 's#/$##' -e '/^$/d' -e '/^\\.$/d' | sort; }
listing=$(tar -tzf "$archive" | normalize) || exit 58
details=$(tar -tvzf "$archive" | tr -d '\\r' | sed '/^$/d') || exit 58
[ "$(printf '%s\\n' "$listing" | sed '/^$/d' | wc -l)" -eq "$(printf '%s\\n' "$details" | wc -l)" ] || exit 58
[ -z "$(printf '%s\\n' "$details" | grep -v '^-')" ] || exit 58
[ "$listing" = 'bin/anywhere-device
${rustManifest}' ] || exit 58
mkdir "$stage/package" || exit 58
tar --no-same-owner --no-same-permissions -xzf "$archive" -C "$stage/package" -- bin/anywhere-device ${rustManifest} || exit 58
chmod 00700 "$stage/package"
[ -d "$stage/package/bin" ] && [ ! -L "$stage/package/bin" ] || exit 58
chmod 00700 "$stage/package/bin"
device="$stage/package/bin/anywhere-device"
[ -f "$device" ] && [ ! -L "$device" ] || exit 58
chmod 00700 "$device"
[ -x "$device" ] || exit 58
[ "$(sha256sum < "$device" | cut -d ' ' -f 1)" = '${artifact.deviceSha256}' ] || exit 58
manifest="$stage/package/${rustManifest}"
[ -f "$manifest" ] && [ ! -L "$manifest" ] || exit 58
chmod 0600 "$manifest"
printf '%s\\n' '${artifact.digest}' > "$stage/package/.anywhere-artifact-sha256"
printf '%s\\n' '${artifact.deviceSha256}' > "$stage/package/.anywhere-device-sha256"
# GNU mv -T -n reports success when it skips. Verify the winner either way.
destination="$base/${artifact.digest}"
if [ -e "$destination" ] || [ -L "$destination" ]; then rm -rf -- "$stage/package"
else mv -T -n -- "$stage/package" "$destination" || exit 58
fi
package="$destination"
[ -d "$package" ] && [ ! -L "$package" ] || exit 53
case "$(stat -c '%u:%a' "$package")" in "$uid:700"|"$uid:2700") ;; *) exit 53 ;; esac
[ -d "$package/bin" ] && [ ! -L "$package/bin" ] || exit 53
[ "$(stat -c '%u' "$package/bin")" = "$uid" ] && [ "$((0$(stat -c '%a' "$package/bin") & 022))" -eq 0 ] || exit 53
[ -f "$package/bin/anywhere-device" ] && [ ! -L "$package/bin/anywhere-device" ] && [ -x "$package/bin/anywhere-device" ] || exit 53
[ "$(sha256sum < "$package/bin/anywhere-device" | cut -d ' ' -f 1)" = '${artifact.deviceSha256}' ] || exit 53
for marker in .anywhere-artifact-sha256 .anywhere-device-sha256; do
  file="$package/$marker"
  [ -f "$file" ] && [ ! -L "$file" ] && [ "$(stat -c '%u:%a:%s' "$file")" = "$uid:600:65" ] || exit 53
done
printf '%s\\n' '${artifact.digest}' | cmp -s - "$package/.anywhere-artifact-sha256" || exit 53
printf '%s\\n' '${artifact.deviceSha256}' | cmp -s - "$package/.anywhere-device-sha256" || exit 53`;
  return { text: shell(script) };
}

function rustUploadFailure(status: number | undefined, artifact: RustDeviceArtifact): never {
  switch (status) {
    case 42: return unsupportedLinuxTarget(artifact);
    case 69: return rootAccountRefused();
    case 58: return sshDeviceError("SSH_DEVICE_RUST_ARTIFACT_UNAVAILABLE",
      "The Rust Device Runtime could not be transferred or verified on the device", 409);
    case 53: return sshDeviceError("SSH_DEVICE_RUST_ARTIFACT_REJECTED",
      "The Rust Device package could not be verified on the device", 409);
    default: return sshDeviceError("SSH_DEVICE_INSTALL_FAILED", "Could not upload or unpack the Rust Device Runtime", 502, true);
  }
}

/** Publish the verified Rust Device package over the SSH channel's stdin. */
export async function uploadRustRuntime(ssh: Client, artifact: RustDeviceArtifact, options: { acceptRootRisk?: boolean } = {}): Promise<void> {
  assertRustArtifactMetadata(artifact);
  const preflight = await commandResult(ssh, shell(`set -eu\n${linuxTargetCheck(artifact)}`), 10_000).catch(() => undefined);
  if (preflight === 42) return unsupportedLinuxTarget(artifact);
  if (preflight !== 0) return sshDeviceError("SSH_DEVICE_REMOTE_EXEC_FAILED", "Could not verify the Linux target after SSH login", 502, true);
  const upload = rustRuntimeUploadScript(artifact);
  // A prefix assignment, not a line of its own: the upload script runs in a child `sh -c`, and only an
  // assignment attached to that command reaches it.
  const text = options.acceptRootRisk === true ? `ANYWHERE_ACCEPT_ROOT_RISK=1 ${upload.text}` : upload.text;
  const exit = await commandResult(ssh, text, 120_000, artifact.archive).catch(() => undefined);
  if (exit !== 0) return rustUploadFailure(exit, artifact);
}

function sshConnectionOptions({ host, port, username }: SshDeviceAddress) {
  return { host, port, username, agentForward: false, readyTimeout: 10_000 };
}

function handshakeFailed(error?: Error & { level?: string }): boolean {
  return error?.level === "handshake" || error?.level === "protocol";
}

export function probeSshHostFingerprint(config: SshDeviceAddress): Promise<string> {
  return new Promise((resolve, reject) => {
    const ssh = new Client();
    let fingerprint: string | undefined;
    let settled = false;
    const finish = (result?: string, error?: Error & { level?: string }) => {
      if (settled) return;
      settled = true;
      ssh.destroy();
      if (result) resolve(result);
      else reject(Object.assign(new Error("Could not check the SSH host identity"), {
        code: handshakeFailed(error) ? "SSH_DEVICE_HANDSHAKE_FAILED" : "SSH_DEVICE_CONNECT_FAILED",
        status: 502, retryable: true,
      }));
    };
    // Only a completed key exchange proves possession; no auth methods are offered.
    ssh.once("handshake", () => finish(fingerprint));
    ssh.on("error", error => finish(undefined, error));
    ssh.once("close", () => finish());
    try {
      ssh.connect({ ...sshConnectionOptions(config),
        authHandler: () => false,
        hostVerifier: (key: Buffer) => {
          fingerprint = "SHA256:" + createHash("sha256").update(key).digest("base64").replace(/=+$/, "");
          return true;
        },
      });
    } catch {
      finish();
    }
  });
}

const pinnedAuthenticatedClients = new WeakSet<Client>();

export function connectSsh(config: SshDeviceConfig, password: string, signal: AbortSignal): Promise<Client> {
  if (!config.host_key_fingerprint) {
    return sshDeviceError("SSH_DEVICE_HOST_TRUST_REQUIRED", "Confirm the SSH host identity before connecting", 403);
  }
  if (!password) return sshDeviceError("SSH_DEVICE_AUTH_REQUIRED", "Enter the SSH password", 403);
  signal.throwIfAborted();
  const expected = Buffer.from(config.host_key_fingerprint.slice(7), "base64");
  // ssh2 accepts a Buffer internally. It retains the auth object, so scrub its
  // buffer at the end of authentication instead of passing a long-lived string.
  const secret = Buffer.from(password, "utf8");
  password = "";
  return new Promise((resolve, reject) => {
    const ssh = new Client();
    let hostVerified: boolean | undefined;
    let attempted = false;
    const stop = () => { secret.fill(0); ssh.destroy(); };
    signal.addEventListener("abort", stop, { once: true });
    ssh.once("close", () => {
      pinnedAuthenticatedClients.delete(ssh);
      secret.fill(0);
      signal.removeEventListener("abort", stop);
      reject(Object.assign(new Error("SSH connection closed"), { code: "SSH_DEVICE_CONNECT_FAILED", status: 502, retryable: true }));
    });
    ssh.on("error", (error: Error & { level?: string }) => {
      secret.fill(0);
      const mismatch = hostVerified === false;
      const auth = error.level === "client-authentication";
      reject(Object.assign(new Error(mismatch ? "SSH host identity has changed" : auth
        ? "SSH password authentication failed" : "Could not connect to the SSH device"), {
        status: mismatch || auth ? 403 : 502,
        code: mismatch ? "SSH_DEVICE_HOST_KEY_MISMATCH" : auth ? "SSH_DEVICE_AUTH_REQUIRED"
          : handshakeFailed(error) ? "SSH_DEVICE_HANDSHAKE_FAILED" : "SSH_DEVICE_CONNECT_FAILED",
        retryable: !mismatch && !auth,
      }));
    });
    ssh.once("ready", () => {
      secret.fill(0);
      if (hostVerified && attempted && !signal.aborted) pinnedAuthenticatedClients.add(ssh);
      resolve(ssh);
    });
    ssh.connect({ ...sshConnectionOptions(config),
      authHandler: (remaining, _partial, next) => {
        if (!hostVerified || attempted || (remaining && !remaining.includes("password"))) return false;
        attempted = true;
        next({ type: "password", username: config.username, password: secret as unknown as string });
      }, keepaliveInterval: 10_000, keepaliveCountMax: 2,
      hostVerifier: (key: Buffer) => {
        const digest = createHash("sha256").update(key).digest();
        hostVerified = expected.length === digest.length && timingSafeEqual(digest, expected);
        return hostVerified;
      },
    });
  });
}

function command(ssh: Client, text: string): Promise<ClientChannel> {
  return new Promise((resolve, reject) => {
    const error = Object.assign(new Error("SSH authentication succeeded, but the remote command could not be started"), {
      code: "SSH_DEVICE_REMOTE_EXEC_FAILED", status: 502, retryable: true,
    });
    let settled = false;
    const failed = () => {
      settled = true;
      clearTimeout(timer);
      ssh.off("close", failed);
      reject(error);
    };
    const timer = setTimeout(failed, 10_000);
    timer.unref();
    ssh.once("close", failed);
    try {
      ssh.exec(text, { pty: false }, (cause, channel) => {
        if (cause) { failed(); return; }
        if (settled) { channel.destroy(); return; }
        clearTimeout(timer);
        ssh.off("close", failed);
        settled = true;
        resolve(channel);
      });
    } catch { failed(); }
  });
}

async function commandResult(ssh: Client, text: string, timeout: number, archive?: string): Promise<number | undefined> {
  const channel = await command(ssh, text);
  channel.resume();
  channel.stderr.resume();
  let timer: NodeJS.Timeout | undefined;
  const exit = new Promise<number | undefined>((resolve, reject) => {
    channel.once("close", resolve);
    channel.once("error", reject);
    timer = setTimeout(() => { reject(new Error("SSH command timed out")); channel.destroy(); }, timeout);
    timer.unref();
  });
  try {
    if (!archive) { channel.end(); return await exit; }
    const [status, sent] = await Promise.allSettled([exit, pipeline(createReadStream(archive), channel)]);
    // Early remote validation can close the channel before the archive is sent.
    if (status.status === "fulfilled" && status.value !== undefined && status.value !== 0) return status.value;
    if (sent.status === "rejected") throw sent.reason;
    if (status.status === "rejected") throw status.reason;
    return status.value;
  } finally { clearTimeout(timer); }
}

function requirePinnedSsh(ssh: Client): void {
  if (!pinnedAuthenticatedClients.has(ssh)) {
    return sshDeviceError("SSH_DEVICE_HOST_TRUST_REQUIRED", "Runtime setup requires pinned and authenticated SSH", 403);
  }
}

/** How much of the remote's own diagnosis is kept. Enough for a traceback tail, far short of a log dump. */
const stderrKeepBytes = 4 * 1024;

/**
 * The last few lines the management command wrote to stderr, as one line.
 *
 * WHY THIS EXISTS. A failed installation reports an exit status, and an exit status alone says which rule was
 * broken but never why. The command prints its reason to stderr; discarding that left the caller guessing and
 * the user with nothing to act on. Only the tail is kept, whitespace and blanks collapsed, because the useful
 * line is the last one and a stack trace has many.
 */
function remoteDiagnosis(line: string): string | undefined {
  const text = line.split("\n").map(part => part.trim()).filter(Boolean).slice(-12).join(" ");
  if (!text) return undefined;
  // The reason is shown to the user, so it is clamped: a runaway error must not become the message.
  return text.length > 400 ? `${text.slice(0, 400)}…` : text;
}

async function receiveRustManagementOutput(ssh: Client, text: string, payload: Record<string, unknown>, timeout: number,
  failure: (status?: number, diagnosis?: string) => never): Promise<string> {
  const channel = await command(ssh, text);
  // The command explains its own refusal on stderr. It is read, not drained: without it a failure can only be
  // named by its exit status, and the user is told to check something rather than what happened.
  const stderr: Buffer[] = [];
  let stderrSize = 0;
  channel.stderr.on("data", (chunk: Buffer) => {
    if (stderrSize >= stderrKeepBytes) return;
    stderr.push(chunk);
    stderrSize += chunk.length;
  });
  const diagnosis = () => remoteDiagnosis(Buffer.concat(stderr).subarray(0, stderrKeepBytes).toString("utf8"));
  try {
    return await new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      let size = 0;
      const fail = (status?: number) => {
        try { failure(status, diagnosis()); }
        catch (error) { reject(error); }
      };
      const abort = () => { clearTimeout(deadline); fail(); channel.destroy(); };
      const deadline = setTimeout(abort, timeout);
      deadline.unref();
      channel.on("error", () => { clearTimeout(deadline); fail(); });
      channel.once("close", (status: number | undefined) => {
        clearTimeout(deadline);
        if (status !== 0) { fail(status); return; }
        try { resolve(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size))); }
        catch { fail(); }
      });
      channel.on("data", (chunk: Buffer) => {
        size += chunk.length;
        if (size > 64 * 1024) { abort(); return; }
        chunks.push(chunk);
      });
      channel.end(Buffer.from(JSON.stringify(payload), "utf8"));
    });
  } catch (error) { channel.destroy(); throw error; }
}

// The shell verifies the account, private data root and package before handing
// the request to the Rust CLI. The CLI owns the account and store locks.
const manualRuntimePrerequisites = String.raw`
for tool in id getent cut stat flock openssl env mktemp sha256sum tar mv cmp base64 tr readlink; do
  command -v "$tool" >/dev/null || exit 68
done
export LC_ALL=C
uid=$(id -u) || exit 68
# Root is allowed only when the user has explicitly accepted the risk (the caller sets
# ANYWHERE_ACCEPT_ROOT_RISK=1 after showing the warning). Otherwise the refusal is exit 69, and the client
# must collect that confirmation before it may try again.
case "$uid" in ''|*[!0-9]*) exit 68 ;; 0) [ "\${ANYWHERE_ACCEPT_ROOT_RISK:-}" = 1 ] || exit 69 ;; esac
passwd_entry=$(getent passwd "$uid") || exit 68
passwd_home=$(printf '%s\n' "$passwd_entry" | cut -d : -f 6)
[ -n "$passwd_home" ] || exit 68
account_home=$(cd -P "$passwd_home" && pwd -P) || exit 68
[ "$account_home" != / ] && [ "$account_home" = "$(cd -P "$HOME" && pwd -P)" ] || exit 68
OPENSSL_CONF=/dev/null openssl version >/dev/null || exit 68`;

/**
 * Whether the HTTPS port this installation would listen on is already taken, checked BEFORE anything is
 * installed.
 *
 * WHY BEFORE. The port was only discovered to be busy after the new Runtime had already been placed and
 * started, and the refusal then read as a credential failure. A machine that runs Portainer on 9443 — the
 * default — could never take a device there, and nothing said so until after a failed installation.
 *
 * WHAT IT REPORTS. Exit 71 with the holder's description on stdout, so the product can name it ("Portainer")
 * rather than say "already in use". A port that is free, or held by a listener this account cannot see, exits 0:
 * an unreadable holder is not evidence of a conflict.
 */
/** The name of whatever already listens on this port, or undefined when the port is free or unreadable. */
const rustManualSubcommands = ["install-manual", "manual-start", "manual-stop", "manual-upgrade"] as const;
type RustManualSubcommand = typeof rustManualSubcommands[number];

function rustManualPackageCheck(artifact: RustDeviceArtifact): string {
  return `package=${accountDirectory}/${artifact.digest}
[ -d "$package" ] && [ ! -L "$package" ] || exit 53
case "$(stat -c '%u:%a' "$package")" in "$uid:700"|"$uid:2700") ;; *) exit 53 ;; esac
[ -d "$package/bin" ] && [ ! -L "$package/bin" ] || exit 53
[ "$(stat -c '%u' "$package/bin")" = "$uid" ] && [ "$((0$(stat -c '%a' "$package/bin") & 022))" -eq 0 ] || exit 53
[ -f "$package/bin/anywhere-device" ] && [ ! -L "$package/bin/anywhere-device" ] && [ -x "$package/bin/anywhere-device" ] || exit 53
[ "$(sha256sum < "$package/bin/anywhere-device" | cut -d ' ' -f 1)" = '${artifact.deviceSha256}' ] || exit 53
for marker in .anywhere-artifact-sha256 .anywhere-device-sha256; do
  file="$package/$marker"
  [ -f "$file" ] && [ ! -L "$file" ] && [ "$(stat -c '%u:%a:%s' "$file")" = "$uid:600:65" ] || exit 53
done
printf '%s\\n' '${artifact.digest}' | cmp -s - "$package/.anywhere-artifact-sha256" || exit 53
printf '%s\\n' '${artifact.deviceSha256}' | cmp -s - "$package/.anywhere-device-sha256" || exit 53`;
}

/** Pass the root as a base64 argument. The first stdout line is the verified physical root. */
export function rustManualManagementRequest(artifact: RustDeviceArtifact, subcommand: RustManualSubcommand, root: string,
  options: { acceptRootRisk?: boolean } = {}): string {
  assertRustArtifactMetadata(artifact);
  if (!rustManualSubcommands.includes(subcommand)) {
    return sshDeviceError("INVALID_ARGUMENT", "Enter a Rust management subcommand", 400);
  }
  // The risk acknowledgement is a fact the user produced, so it travels as an explicit environment variable
  // the script and the binary both check, not as a flag either has to infer from the account being root.
  // The outer env is what the checking shell runs with; the inner one is what the device binary runs with.
  const rootRisk = options.acceptRootRisk ? ' "ANYWHERE_ACCEPT_ROOT_RISK=1"' : '';
  const script = `set -eu
PATH='${sshDeviceSystemPath}'; export PATH; unset CDPATH
${manualRuntimePrerequisites}
${accountDataStorageShell}
select_data_storage "$1" yes
${rustManualPackageCheck(artifact)}
printf '%s\\n' "$data_root"
exec env -i "HOME=$account_home" "PATH=${sshDeviceSystemPath}" "LC_ALL=C" "ANYWHERE_DEVICE_DATA_ROOT=$data_root"${rootRisk} "$package/bin/anywhere-device" ${subcommand}`;
  return `/usr/bin/env -i "HOME=$HOME"${rootRisk} /bin/sh -c ${quote(script)} anywhere-device-install ${quote(Buffer.from(root).toString("base64"))}`;
}

export async function httpsPortHolder(ssh: Client, port: number): Promise<string | undefined> {
  const text = await readCommandOutput(ssh, httpsPortProbeScript(port), 10_000).catch(() => "");
  const holder = text.trim().split("\n")[0]?.trim();
  return holder || undefined;
}

/** A short command whose stdout is the answer. Separate from `commandResult`, which only keeps the status. */
async function readCommandOutput(ssh: Client, text: string, timeout: number): Promise<string> {
  const channel = await command(ssh, text);
  channel.stderr.resume();
  const chunks: Buffer[] = [];
  let size = 0;
  let timer: NodeJS.Timeout | undefined;
  const done = new Promise<number | undefined>((resolve, reject) => {
    channel.once("close", resolve);
    channel.once("error", reject);
    timer = setTimeout(() => { reject(new Error("SSH command timed out")); channel.destroy(); }, timeout);
    timer.unref();
  });
  channel.on("data", (chunk: Buffer) => {
    if (size >= 8 * 1024) return;
    chunks.push(chunk);
    size += chunk.length;
  });
  try {
    channel.end();
    await done;
    return Buffer.concat(chunks).subarray(0, 8 * 1024).toString("utf8");
  } finally { clearTimeout(timer); }
}

export function httpsPortProbeScript(port: number): string {
  // Either tool is enough, and either may be missing: `ss` is common on Linux and absent on macOS, `lsof` the
  // other way round. Trying them in order and stopping at the first that answers keeps a host without one of
  // them from looking like a host with a free port.
  return `set -u
port=${port}
found=""
if command -v ss >/dev/null 2>&1; then
  if ss -H -lnt 2>/dev/null | awk -v p=":$port" 'substr($4, length($4) - length(p) + 1) == p { f = 1 } END { exit f ? 0 : 1 }'; then
    found="yes"
  fi
fi
if [ -z "$found" ] && command -v lsof >/dev/null 2>&1; then
  if lsof -nP -iTCP:"$port" -sTCP:LISTEN >/dev/null 2>&1; then found="yes"; fi
fi
if [ -n "$found" ]; then
  holder=""
  if command -v lsof >/dev/null 2>&1; then
    holder=$(lsof -nP -iTCP:"$port" -sTCP:LISTEN 2>/dev/null | awk 'NR == 2 { print $1; exit }')
  fi
  printf '%s\n' "\${holder:-another service}"
  exit 71
fi
exit 0`;
}

/**
 * An unused HTTPS port on the host, so a conflict has an answer rather than only a complaint.
 *
 * WHY. Telling a user the port is taken leaves them to guess which port is free, and a guess that is wrong
 * costs another failed installation. The port is picked on the host itself, where the listeners actually are.
 *
 * WHAT IT AVOIDS. Ports below 1024 (privileged), the port already refused, and the well-known ranges other
 * services commonly claim. It reports the first candidate the host is not listening on; the install still has
 * to bind it, and a race lost between the two is reported as the same conflict.
 */
export async function suggestHttpsPort(ssh: Client, avoid: number): Promise<number | undefined> {
  const read = await readCommandOutput(ssh, httpsFreePortProbeScript(avoid), 10_000).catch(() => "");
  const port = Number(read.trim());
  return Number.isInteger(port) && port > 1024 && port < 65536 ? port : undefined;
}

/** Candidate ports, in the order a user is most likely to accept one. */
export function httpsFreePortProbeScript(avoid: number): string {
  // Same two-tool rule as the conflict probe: a candidate counts as free only when the tool that could have
  // seen a listener says there is none. With neither tool present this fails rather than guessing, and the
  // caller simply offers no suggestion.
  return `set -u
seen=0
if command -v ss >/dev/null 2>&1; then seen=1; fi
if command -v lsof >/dev/null 2>&1; then seen=1; fi
[ "$seen" -eq 1 ] || exit 1
busy() {
  if command -v ss >/dev/null 2>&1; then
    if ss -H -lnt 2>/dev/null | awk -v p=":$1" 'substr($4, length($4) - length(p) + 1) == p { f = 1 } END { exit f ? 0 : 1 }'; then return 0; fi
  fi
  if command -v lsof >/dev/null 2>&1; then
    if lsof -nP -iTCP:"$1" -sTCP:LISTEN >/dev/null 2>&1; then return 0; fi
  fi
  return 1
}
for candidate in 7443 8443 10443 11443 12443 13443 15443 16443 17443 18443 19443 20443; do
  [ "$candidate" = "${avoid}" ] && continue
  if ! busy "$candidate"; then
    printf '%s\n' "$candidate"
    exit 0
  fi
done
exit 1`;
}

const rustManualToken = /^dc1_[A-Za-z0-9_-]{43}$/;

export interface RustManualHttpsInstallInput {
  deviceId: string;
  endpointHost: string;
  port: number;
  /** As the user submitted it: an absolute Linux path, a `~/` path, or an un-normalized spelling. */
  root: string;
  token: string;
  /** The user confirmed installing as root after seeing the risk warning. */
  acceptRootRisk?: boolean;
}

export interface RustManualHttpsInstallation {
  deviceId: string;
  /** The physical data root the host verified. */
  root: string;
  caPem: string;
  artifactDigest: string;
  autostart: false;
}

export interface RustManualHttpsTarget {
  deviceId: string;
  /** The physical data root from the install receipt. */
  root: string;
  endpointHost: string;
  port: number;
  /** Lower-case hex, no colons: the SHA-256 of the saved CA. */
  caSha256: string;
  tokenSha256: string;
  /**
   * The Runtime is managed as root and the user accepted that risk when installing. The installer collects the
   * acceptance once; management operations on the same Runtime inherit it from the persisted record, because
   * refusing root here would strand a Runtime the user deliberately installed as root.
   */
  acceptRootRisk?: boolean;
}

export interface RustManualRuntimeProof {
  leafSha256: string;
  deviceId: string;
  runtimeInstanceId: string;
  contractDigest: string;
  kind: string;
  requestId: string;
  requestFingerprint: string;
}

function rustManualInstallInput(input: RustManualHttpsInstallInput): RustManualHttpsInstallInput {
  const config = normalizeSshHttpsRuntimeConfiguration(input);
  if (typeof input.token !== "string" || !rustManualToken.test(input.token)) {
    return sshDeviceError("INVALID_ARGUMENT", "A Runtime access token is required", 400);
  }
  return { ...config, token: input.token, ...(input.acceptRootRisk === true ? { acceptRootRisk: true } : {}) };
}

function splitRustManualOutput(text: string): { root: string; stdout: string } {
  const newline = text.indexOf("\n");
  if (newline < 0) throw new Error("The host did not report its data root");
  return { root: text.slice(0, newline), stdout: text.slice(newline + 1) };
}

function checkedRustManualRoot(root: string, expected: string): string {
  if (typeof root !== "string" || !root || root.includes("\0") || Buffer.byteLength(root) > 4095 || !path.posix.isAbsolute(root)
    || path.posix.resolve(root) !== root) {
    return sshDeviceError("SSH_DEVICE_INSTALL_CONFLICT", "The installed Device Runtime reported an invalid data root", 409);
  }
  // The user may have supplied a home relative path, directory alias or unnormalized spelling.
  if (root !== expected) {
    return sshDeviceError("SSH_DEVICE_INSTALL_CONFLICT", "The installed Device Runtime reported a different data root than the host verified", 409);
  }
  return root;
}

function rustManualReceipt(stdout: string, input: RustManualHttpsInstallInput, verifiedRoot: string): Omit<RustManualHttpsInstallation, "artifactDigest"> {
  let value: unknown;
  try { value = JSON.parse(stdout); } catch { return sshDeviceError("SSH_DEVICE_INSTALL_CONFLICT", "The Device Runtime returned an invalid installation receipt", 409); }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return sshDeviceError("SSH_DEVICE_INSTALL_CONFLICT", "The Device Runtime returned an invalid installation receipt", 409);
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.join(",") !== "autostart,caPem,deviceId,root" || record.autostart !== false || record.deviceId !== input.deviceId
    || typeof record.root !== "string" || typeof record.caPem !== "string") {
    return sshDeviceError("SSH_DEVICE_INSTALL_CONFLICT", "The Device Runtime returned an invalid installation receipt", 409);
  }
  const root = checkedRustManualRoot(record.root, verifiedRoot);
  if (!/^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+\n-----END CERTIFICATE-----\n$/.test(record.caPem)) {
    return sshDeviceError("SSH_DEVICE_INSTALL_CONFLICT", "The Device Runtime returned an invalid CA certificate", 409);
  }
  return { deviceId: input.deviceId, root, caPem: record.caPem, autostart: false };
}

const invalidProof = "The Runtime started, but its identity could not be confirmed. Check it before retrying";

function rustManualProof(stdout: string, target: RustManualHttpsTarget): RustManualRuntimeProof {
  const unconfirmed = () => sshDeviceError("SSH_DEVICE_RUNTIME_START_UNCONFIRMED", invalidProof, 409);
  let value: unknown;
  try { value = JSON.parse(stdout); } catch { return unconfirmed(); }
  if (!value || typeof value !== "object" || Array.isArray(value)) return unconfirmed();
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  if (keys.join(",") !== "contract_digest,device_id,kind,leaf_sha256,request_fingerprint,request_id,runtime_instance_id") {
    return unconfirmed();
  }
  const digest = (v: unknown): v is string => typeof v === "string" && /^[a-f0-9]{64}$/.test(v);
  const text = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 512 && /^[\x21-\x7e]+$/.test(v);
  const leafSha256 = record.leaf_sha256, deviceId = record.device_id, runtimeInstanceId = record.runtime_instance_id;
  const contractDigest = record.contract_digest, kind = record.kind, requestId = record.request_id, requestFingerprint = record.request_fingerprint;
  if (!digest(leafSha256) || deviceId !== target.deviceId || !text(runtimeInstanceId)
    || contractDigest !== DEVICE_CONTRACT_DIGEST || kind !== "run" || !text(requestId) || !text(requestFingerprint)) {
    return unconfirmed();
  }
  return { leafSha256, deviceId: target.deviceId, runtimeInstanceId, contractDigest, kind, requestId, requestFingerprint };
}

function checkedRustManualTarget(target: RustManualHttpsTarget): RustManualHttpsTarget {
  const config = normalizeSshHttpsRuntimeConfiguration(target);
  const { root, caSha256, tokenSha256 } = target;
  if (typeof root !== "string" || !path.posix.isAbsolute(root) || path.posix.resolve(root) !== root
    || Buffer.byteLength(root) > 4095 || /[\0\\]/.test(root)
    || typeof caSha256 !== "string" || !/^[a-f0-9]{64}$/.test(caSha256)
    || typeof tokenSha256 !== "string" || !/^[a-f0-9]{64}$/.test(tokenSha256)) {
    return sshDeviceError("INVALID_ARGUMENT", "Enter a verified Runtime target", 400);
  }
  return { ...config, root, caSha256, tokenSha256, ...(target.acceptRootRisk === true ? { acceptRootRisk: true } : {}) };
}

function rustManagementSetupFailure(status: number, artifact?: RustDeviceArtifact): never {
  switch (status) {
    case 42: return unsupportedLinuxTarget(artifact ?? { minimumGlibc: rustMinimumGlibc });
    case 69: return rootAccountRefused();
    case 43: return sshDeviceError("SSH_DEVICE_SYSTEMD_USER_UNAVAILABLE",
      "Installation requires a non-root Linux user with an active systemd user manager, linger enabled, and the required system tools", 422);
    case 45: return sshDeviceError("SSH_DEVICE_REMOTE_ROOT_INVALID", "The remote data root is inaccessible, unwritable, or reserved", 422);
    case 46: return sshDeviceError("SSH_DEVICE_INSTALL_CONFLICT", "A conflicting Runtime installation or systemd user unit exists on the device", 409);
    case 47: return sshDeviceError("SSH_DEVICE_RUNTIME_PORT_IN_USE", "The HTTPS port is already in use on the device", 409);
    case 48: return sshDeviceError("SSH_DEVICE_INSTALL_IN_PROGRESS", "A Runtime installation is already in progress on the device", 409, true);
    case 49: return sshDeviceError("SSH_DEVICE_RUNTIME_EXISTING_AMBIGUOUS", "More than one persistent Runtime matches the HTTPS endpoint", 409);
    case 50: return sshDeviceError("SSH_DEVICE_RUNTIME_EXISTING_UNVERIFIED", "Could not verify an existing Runtime identity or systemd unit", 409);
    case 52: return sshDeviceError("SSH_DEVICE_INSTALL_PATH_UNSAFE", "An account directory used for Runtime installation is unsafe", 422);
    case 65: return sshDeviceError("SSH_DEVICE_RUNTIME_STORAGE_UNSAFE", "The remote data root or its Device Runtime storage directory is unsafe", 422);
    case 66: return sshDeviceError("SSH_DEVICE_RUNTIME_LEGACY_LAYOUT_IN_USE", "A Runtime using the legacy layout on this account cannot protect the new installation's credentials", 409);
    case 67: return sshDeviceError("SSH_DEVICE_SYSTEMD_REGISTRY_UNAVAILABLE", "No secure persistent unit directory is available to the systemd user manager", 422);
    case 68: return sshDeviceError("SSH_DEVICE_RUNTIME_PREREQUISITES_UNAVAILABLE", "A non-root SSH account, OpenSSL and the required Linux tools are needed", 422);
    case 40:
    case 53: return sshDeviceError("SSH_DEVICE_INSTALL_ARTIFACT_CONFLICT", "The shared Runtime package directory or marker is missing or invalid", 409);
    default: return sshDeviceError("SSH_DEVICE_RUNTIME_START_FAILED", "Could not start and verify the persistent HTTPS Runtime on the device", 502, true);
  }
}

function rustManualFailure(status: number | undefined, action: "install" | "start" | "stop"): never {
  if (status === undefined || status === 44) {
    if (action === "stop") return sshDeviceError("SSH_DEVICE_RUNTIME_STOP_FAILED", "Could not stop the verified HTTPS Runtime", 502, true);
    if (action === "start") return sshDeviceError("SSH_DEVICE_RUNTIME_START_UNCONFIRMED", invalidProof, 409);
    return sshDeviceError("SSH_DEVICE_INSTALL_FAILED", "Could not install the Rust Device Runtime", 502, true);
  }
  switch (status) {
    case 2: return sshDeviceError("INVALID_ARGUMENT", "The Rust Device Runtime refused the management request", 400);
    case 41: return sshDeviceError("SSH_DEVICE_NOT_INSTALLED", "The saved HTTPS Runtime installation is missing", 409);
    // These four were one error. They are four different things with four different fixes, and reporting them
    // as "a conflicting installation" sent the user to the administrator for faults only they could settle.
    case 46: return sshDeviceError("SSH_DEVICE_INSTALL_CONFLICT",
      "A conflicting Runtime installation or systemd user unit already exists on the device", 409);
    case 47: return sshDeviceError("SSH_DEVICE_RUNTIME_PORT_IN_USE",
      "The HTTPS port is already taken on the device by another service", 409);
    case 61: return sshDeviceError("SSH_DEVICE_RUNTIME_UPGRADE_TARGET_MISMATCH",
      "The installed Runtime's address or CA certificate differs from what Anywhere saved", 409);
    case 62: return sshDeviceError("SSH_DEVICE_RUNTIME_UPGRADE_TOKEN_MISMATCH",
      "The installed Runtime's credential differs from the credential Anywhere saved", 409);
    case 59: return sshDeviceError("SSH_DEVICE_RUNTIME_UPGRADE_CONTRACT_MISMATCH", "The Rust Device Runtime did not match the expected protocol contract", 409);
    case 60: return sshDeviceError("SSH_DEVICE_RUNTIME_START_UNCONFIRMED", invalidProof, 409);
    case 53: return sshDeviceError("SSH_DEVICE_RUST_ARTIFACT_REJECTED", "The Rust Device package could not be verified on the device", 409);
    case 40: case 43: case 45: case 48: case 50: case 52: case 65: case 66: case 67: case 68: case 69:
      return rustManagementSetupFailure(status);
    default:
      if (action === "stop") return sshDeviceError("SSH_DEVICE_RUNTIME_STOP_FAILED", "Could not stop the verified HTTPS Runtime", 502, true);
      if (action === "start") return sshDeviceError("SSH_DEVICE_RUNTIME_START_FAILED", "Could not start and verify the persistent HTTPS Runtime on the device", 502, true);
      return sshDeviceError("SSH_DEVICE_INSTALL_FAILED", "Could not install the Rust Device Runtime", 502, true);
  }
}

async function runRustManual(ssh: Client, artifact: RustDeviceArtifact, subcommand: RustManualSubcommand, root: string, payload: Record<string, unknown>,
  action: "install" | "start" | "stop", timeout: number): Promise<{ root: string; stdout: string }> {
  requirePinnedSsh(ssh);
  const request = rustManualManagementRequest(artifact, subcommand, root, { acceptRootRisk: payload.acceptRootRisk === true });
  // Send credentials through stdin. The exec request itself only names paths and the subcommand.
  const response = await receiveRustManagementOutput(ssh, request, payload, timeout, status => rustManualFailure(status, action));
  try { return splitRustManualOutput(response); }
  catch { return rustManualFailure(undefined, action); }
}

/**
 * Create a dedicated ordinary account on the host, signing in as root over an already pinned session.
 *
 * WHY THIS EXISTS. The Runtime refuses to run as root, and many machines only hand out a root login. Rather
 * than leave the user to do it by hand, the one root login Anywhere already has creates the account the
 * Runtime will use.
 *
 * HOW IT STAYS NARROW. It runs only as root, creates exactly one named account that must not already
 * exist, and never touches an existing account: a name that is taken is reported, not adopted. The new
 * password travels on stdin, so it is in neither the command line nor the exit status. The result is read
 * back from the login database, not assumed from `useradd`'s own exit.
 */
const createAccountExit = { notRoot: 69, missingTool: 70, nameTaken: 71, refused: 72, unverified: 73 } as const;

/** The account name Anywhere will create. It is a login name, checked the same way on both sides. */
export function validRuntimeAccountName(username: string): boolean {
  return /^[a-z_][a-z0-9_-]{0,31}$/.test(username);
}

export interface RuntimeAccountCreation { username: string; uid: number; home: string; shell: string }

/**
 * The command for `createRustRuntimeAccount`. The two secrets arrive on stdin as one JSON line.
 * Exit codes name the refusal; stdout carries the created account's facts on success.
 */
export function rustCreateAccountRequest(username: string): string {
  if (!validRuntimeAccountName(username)) {
    return sshDeviceError("INVALID_ARGUMENT", "Enter a valid account name for the dedicated account", 400);
  }
  const script = `set -eu
PATH='${sshDeviceSystemPath}'; export PATH; unset CDPATH
export LC_ALL=C
[ "$(uname -s)" = Linux ] || exit ${createAccountExit.refused}
for tool in useradd getent cut chpasswd base64 head; do command -v "$tool" >/dev/null || exit ${createAccountExit.missingTool}; done
[ "$(id -u)" = 0 ] || exit ${createAccountExit.notRoot}
# A name that is already a login, a group or a systemd user is somebody's account. Leave it alone.
if getent passwd ${quote(username)} >/dev/null || getent group ${quote(username)} >/dev/null; then exit ${createAccountExit.nameTaken}; fi
anywhere_new_password=$(head -c 10923) || exit ${createAccountExit.refused}
case "$anywhere_new_password" in ''|*[!A-Za-z0-9+/=]*) exit ${createAccountExit.refused} ;; esac
anywhere_new_password=$(printf '%s' "$anywhere_new_password" | base64 -d) || exit ${createAccountExit.refused}
[ -n "$anywhere_new_password" ] && [ "$(printf '%s' "$anywhere_new_password" | wc -c)" -le 8192 ] || exit ${createAccountExit.refused}
useradd --create-home --shell /bin/bash --comment 'Anywhere Device Runtime' ${quote(username)} || exit ${createAccountExit.refused}
printf '%s:%s\\n' ${quote(username)} "$anywhere_new_password" | chpasswd || exit ${createAccountExit.refused}
unset anywhere_new_password
# Read the created account back. Only what the login database now says is reported.
anywhere_entry=$(getent passwd ${quote(username)}) || exit ${createAccountExit.unverified}
anywhere_uid=$(printf '%s\\n' "$anywhere_entry" | cut -d : -f 3)
anywhere_home=$(printf '%s\\n' "$anywhere_entry" | cut -d : -f 6)
anywhere_shell=$(printf '%s\\n' "$anywhere_entry" | cut -d : -f 7)
case "$anywhere_uid" in ''|0|*[!0-9]*) exit ${createAccountExit.unverified} ;; esac
[ -n "$anywhere_home" ] && [ "$anywhere_home" != / ] && [ -d "$anywhere_home" ] || exit ${createAccountExit.unverified}
[ -x "$anywhere_shell" ] || exit ${createAccountExit.unverified}
printf '%s\\n' "$anywhere_uid" "$anywhere_home" "$anywhere_shell"`;
  return `/usr/bin/env -i "HOME=/root" /bin/sh -c ${quote(script)} anywhere-device-account`;
}

/** What the host refused about creating the account, from the exit code it named. */
function createAccountFailure(status: number | undefined, username: string): never {
  switch (status) {
    case createAccountExit.notRoot: return rootAccountRefused();
    case createAccountExit.missingTool: return sshDeviceError("SSH_DEVICE_ACCOUNT_TOOLS_UNAVAILABLE",
      "The host cannot create an account: useradd or chpasswd is missing", 422);
    case createAccountExit.nameTaken: return sshDeviceError("SSH_DEVICE_ACCOUNT_EXISTS",
      `An account named ${username} already exists on the host`, 409);
    case createAccountExit.unverified: return sshDeviceError("SSH_DEVICE_ACCOUNT_UNVERIFIED",
      "The account was created but could not be verified on the host", 409);
    default: return sshDeviceError("SSH_DEVICE_ACCOUNT_CREATE_FAILED",
      "The host refused to create the account", 422);
  }
}

/** Create the dedicated account on a pinned, authenticated root session. The root password is not used here. */
export async function createRustRuntimeAccount(ssh: Client, username: string, newPassword: string): Promise<RuntimeAccountCreation> {
  requirePinnedSsh(ssh);
  if (typeof newPassword !== "string" || !newPassword || newPassword.includes("\0")
      || Buffer.byteLength(newPassword) > 8192) {
    return sshDeviceError("INVALID_ARGUMENT", "Enter a password for the dedicated account", 400);
  }
  const request = rustCreateAccountRequest(username);
  const channel = await command(ssh, request);
  channel.stderr.resume();
  let timer: NodeJS.Timeout | undefined;
  const outcome = new Promise<{ status: number | undefined; stdout: string }>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    const abort = () => { channel.destroy(); reject(new Error("SSH account creation timed out")); };
    timer = setTimeout(abort, 60_000);
    timer.unref();
    channel.on("error", (error: Error) => { clearTimeout(timer); reject(error); });
    channel.once("close", (status: number | undefined) => {
      clearTimeout(timer);
      resolve({ status, stdout: Buffer.concat(chunks, size).toString("utf8") });
    });
    channel.on("data", (chunk: Buffer) => { size += chunk.length; if (size <= 64 * 1024) chunks.push(chunk); });
  });
  try {
    // The password goes on stdin as base64 and nowhere else: not in the command, not in the exit status, not in logs.
    channel.end(Buffer.from(Buffer.from(newPassword, "utf8").toString("base64"), "utf8"), "utf8");
    const { status, stdout } = await outcome;
    if (status !== 0) createAccountFailure(status, username);
    // Three `printf '%s\n'` lines. The trailing newline is part of the format, so the split ends with one empty
    // element; anything beyond that is output the script did not mean to produce.
    const lines = stdout.split("\n");
    const [uidText, home, shell] = lines;
    const uid = Number(uidText);
    if (lines.length !== 4 || lines[3] !== "" || !uidText || !Number.isInteger(uid) || uid <= 0 || !home || !shell) {
      return sshDeviceError("SSH_DEVICE_ACCOUNT_UNVERIFIED", "The account was created but reported invalid facts", 409);
    }
    return { username, uid, home, shell };
  } catch (error: unknown) {
    if (recordError(error)) throw error;
    return sshDeviceError("SSH_DEVICE_ACCOUNT_CREATE_FAILED", "Could not run account creation on the SSH host", 502, true);
  } finally { clearTimeout(timer); channel.destroy(); }
}

function recordError(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && typeof (error as { code?: unknown }).code === "string";
}

/** Install the manual Rust Runtime below the account's verified data root. */
export async function installRustManualHttpsRuntime(ssh: Client, artifact: RustDeviceArtifact,
  input: RustManualHttpsInstallInput): Promise<RustManualHttpsInstallation> {
  const checked = rustManualInstallInput(input);
  // The probe talks to the same host the install will, so it owes the same trust: an unpinned session must not
  // run commands there. Checked first, before anything else touches the connection.
  requirePinnedSsh(ssh);
  // Ask before writing anything. A port taken by another service — Portainer answers on 9443 far and wide —
  // used to be discovered after the Runtime was placed and started, and then read as a credential failure.
  // Naming the holder here turns "check the device settings" into "9443 belongs to something else; pick
  // another port", which is the only advice that helps.
  const taken = await httpsPortHolder(ssh, checked.port);
  if (taken) {
    throw sshDeviceError("SSH_DEVICE_RUNTIME_PORT_IN_USE",
      `HTTPS port ${checked.port} is already in use on the device${taken ? ` by ${taken}` : ""}`, 409, false, taken);
  }
  const { root: verifiedRoot, stdout } = await runRustManual(ssh, artifact, "install-manual", checked.root, {
    deviceId: checked.deviceId, endpointHost: checked.endpointHost, port: checked.port, artifactDigest: artifact.digest, token: checked.token,
    ...(checked.acceptRootRisk === true ? { acceptRootRisk: true } : {}),
  }, "install", 120_000);
  const receipt = rustManualReceipt(stdout, checked, verifiedRoot);
  return { ...receipt, artifactDigest: artifact.digest };
}

/** Start the installed Runtime and return its authenticated proof. */
export async function startRustManualHttpsRuntime(ssh: Client, artifact: RustDeviceArtifact,
  target: RustManualHttpsTarget): Promise<RustManualRuntimeProof> {
  const checked = checkedRustManualTarget(target);
  const { stdout } = await runRustManual(ssh, artifact, "manual-start", checked.root, {
    deviceId: checked.deviceId, endpointHost: checked.endpointHost, port: checked.port, caSha256: checked.caSha256, tokenSha256: checked.tokenSha256,
    ...(checked.acceptRootRisk === true ? { acceptRootRisk: true } : {}),
  }, "start", 100_000);
  return rustManualProof(stdout, checked);
}

export async function stopRustManualHttpsRuntime(ssh: Client, artifact: RustDeviceArtifact, target: RustManualHttpsTarget): Promise<void> {
  const checked = checkedRustManualTarget(target);
  const { stdout } = await runRustManual(ssh, artifact, "manual-stop", checked.root, {
    deviceId: checked.deviceId, endpointHost: checked.endpointHost, port: checked.port, caSha256: checked.caSha256, tokenSha256: checked.tokenSha256,
    ...(checked.acceptRootRisk === true ? { acceptRootRisk: true } : {}),
  }, "stop", 60_000);
  if (stdout !== "") return rustManualFailure(undefined, "stop");
}

/** What an uninstall took off the device. The service and unit always go; the rest only when present. */
export interface RustManualUninstallOutcome {
  service: boolean;
  unit: boolean;
  packages: number;
  privateDirectory: boolean;
}

/**
 * Take the installed Runtime off the device: stop the service, remove its unit, the package this product
 * carried, and the private directory under the data root.
 *
 * WHAT NEVER GOES. The user's own files in the data root — workspaces, process logs, assets — are not the
 * Runtime's and are left exactly as they are. Only the private `.anywhere-device-runtime` directory, which the
 * installer created and owns, is removed.
 *
 * HOW IT STOPS. Through the same `manual-stop` the product has always used, which owns the commit pipe and
 * the control socket; a bare systemctl would leave the process half-asked. Everything else is done by a
 * script that reuses the account and store checks the installer uses, so an unpinned or root session gets
 * nowhere near a delete.
 */
export async function uninstallRustManualHttpsRuntime(ssh: Client, artifact: RustDeviceArtifact,
  target: RustManualHttpsTarget): Promise<RustManualUninstallOutcome> {
  const checked = checkedRustManualTarget(target);
  requirePinnedSsh(ssh);
  // Stop first, through the tool that owns the process's own shutdown path. A Runtime that refuses to stop
  // stops the uninstall: the alternative is deleting a unit under a live service.
  const { stdout } = await runRustManual(ssh, artifact, "manual-stop", checked.root, {
    deviceId: checked.deviceId, endpointHost: checked.endpointHost, port: checked.port, caSha256: checked.caSha256, tokenSha256: checked.tokenSha256,
    ...(checked.acceptRootRisk === true ? { acceptRootRisk: true } : {}),
  }, "stop", 60_000);
  if (stdout !== "") rustManualFailure(undefined, "stop");
  // The removal reuses the installer's own account and store checks, so it deletes only what those checks
  // allow this account to touch, and only by exact names: the unit's pattern, the package's digest, the
  // private directory under the verified root.
  const script = `set -eu
PATH='${sshDeviceSystemPath}'; export PATH; unset CDPATH
${manualRuntimePrerequisites}
${accountDataStorageShell}
base=${accountDirectory}
registry='' ; home_config="$account_home/.config/systemd/user"
if [ -d "$home_config" ] && [ ! -L "$home_config" ]; then registry="$home_config"; fi
removed_unit=0
if [ -n "$registry" ]; then
  for unit in "$registry"/anywhere-device-*.service; do
    [ -f "$unit" ] && [ ! -L "$unit" ] || continue
    # Only the exact shape the installer writes: a digest is 64 hex characters, so nothing a user or another
    # service named similarly can be caught by the glob.
    printf '%s' "$unit" | grep -qE "/anywhere-device-[a-f0-9]{64}[.]service$" || continue
    rm -f -- "$unit"
    removed_unit=1
  done
fi
systemctl --user daemon-reload 2>/dev/null || true
removed_pkg=0
if [ -d "$base" ] && [ ! -L "$base" ]; then
  for pkg in "$base"/*; do
    [ -d "$pkg" ] && [ ! -L "$pkg" ] || continue
    # Every package directory here is a Runtime version this account once installed; old digests left behind
    # are what a fresh installation then trips over. Only the exact 64-hex shape the installer writes is
    # removed, so a file a user or another service put next to them is never caught.
    printf '%s' "$pkg" | grep -qE "/[a-f0-9]{64}$" || continue
    rm -rf -- "$pkg"
    removed_pkg=$((removed_pkg + 1))
  done
fi
removed_private=0
# The resolver takes the root base64-encoded, as the installer passes it: decoding inside keeps arbitrary
# bytes in the path from becoming shell syntax.
resolved=$(anywhere_resolve_data_storage '${toShellBase64(checked.root)}' lookup 2>/dev/null) || resolved=""
if [ -n "$resolved" ]; then
  if [ -d "$resolved/.anywhere-device-runtime" ] && [ ! -L "$resolved/.anywhere-device-runtime" ]; then
    rm -rf -- "$resolved/.anywhere-device-runtime"
    removed_private=1
  fi
fi
printf 'unit=%s\npkg=%s\nprivate=%s\n' "$removed_unit" "$removed_pkg" "$removed_private"
`;
  const output = await readCommandOutput(ssh, script, 60_000);
  const fact = (name: string) => output.includes(`${name}=1`);
  return { service: true, unit: fact("unit"), packages: fact("pkg") ? 1 : 0, privateDirectory: fact("private") };
}

/** Base64 with no newline, for passing a path into a shell command as data rather than code. */
function toShellBase64(value: string): string {
  return Buffer.from(value, "utf8").toString("base64");
}

export interface RustManualPreviousArtifact {
  artifactDigest: string;
  deviceSha256: string;
  contractDigest: string;
}

type RustManualUpgradeReceipt = { running: false } | { running: true; proof: RustManualRuntimeProof };

function rustManualUpgradeFailure(status: number | undefined, artifact: RustDeviceArtifact, diagnosis?: string): never {
  // Every refusal carries what the command said, when it said anything: the code names the rule that was
  // broken and the diagnosis is the only thing that names the input that broke it.
  const fail = (code: string, message: string, httpStatus: number, retryable = false): never =>
    sshDeviceError(code, message, httpStatus, retryable, diagnosis);
  switch (status) {
    case 40:
    case 41: return sshDeviceError("SSH_DEVICE_NOT_INSTALLED", "The persistent Device Runtime or its systemd user service is missing", 409);
    case 43: return sshDeviceError("SSH_DEVICE_SYSTEMD_USER_UNAVAILABLE", "The SSH account's systemd user manager or required system tools are unavailable", 422);
    case 54: return sshDeviceError("SSH_DEVICE_RUNTIME_UPGRADE_RECOVERY_REQUIRED",
      "Runtime recovery could not finish. A private recovery directory was retained on the SSH target", 409);
    case 55: return sshDeviceError("SSH_DEVICE_RUNTIME_UPGRADE_DEPENDENCIES",
      "Other user units depend on this Runtime, or its autostart links are managed separately", 409);
    case 58: return sshDeviceError("SSH_DEVICE_ARTIFACT_UNAVAILABLE", "The bundled Linux Device Runtime could not be verified on the SSH target", 409);
    case 59: return sshDeviceError("SSH_DEVICE_RUNTIME_UPGRADE_CONTRACT_MISMATCH", "The Linux Device Runtime did not match the expected protocol contract", 409);
    case 60: return fail("SSH_DEVICE_RUNTIME_UPGRADE_AUTH_FAILED", "Could not verify the upgraded Runtime with the saved HTTPS credential", 409);
    // The manager refused to stop, reload or start, or the new service never came up. That is the commonest
    // failure and it is not a credential problem: the old Runtime is restored and the service never ran.
    case 44: return fail("SSH_DEVICE_RUNTIME_UPGRADE_SERVICE_FAILED",
      "The updated Runtime could not be started, or the previous one could not be stopped and restored", 502, true);
    case 61: return sshDeviceError("SSH_DEVICE_RUNTIME_UPGRADE_TARGET_MISMATCH", "The installed Runtime's address or CA differs from the saved settings", 409);
    case 62: return sshDeviceError("SSH_DEVICE_RUNTIME_UPGRADE_TOKEN_MISMATCH", "The installed Runtime's credential differs from the saved credential", 409);
    case 63: return sshDeviceError("SSH_DEVICE_RUNTIME_UPGRADE_BUSY", "The Runtime's systemd user units are changing state", 409, true);
    case 64: return sshDeviceError("SSH_DEVICE_RUNTIME_UPGRADE_IDENTITY_UNVERIFIED", "Could not verify the running old Runtime using its saved TLS identity", 409, true);
    case 42: case 45: case 46: case 47: case 48: case 49: case 50: case 52: case 53: case 65: case 67: case 68: case 69:
      return rustManagementSetupFailure(status, artifact);
    default: return sshDeviceError("SSH_DEVICE_RUNTIME_UPGRADE_FAILED", "Could not update and verify the persistent HTTPS Runtime on the device", 502, true);
  }
}

/** Switch the saved manual installation after the caller has verified and uploaded the next archive. */
export async function upgradeRustManualHttpsRuntime(ssh: Client, artifact: RustDeviceArtifact, target: RustManualHttpsTarget,
  previous: RustManualPreviousArtifact): Promise<RustManualUpgradeReceipt> {
  const checked = checkedRustManualTarget(target);
  if (![previous.artifactDigest, previous.deviceSha256, previous.contractDigest].every(value => /^[a-f0-9]{64}$/.test(value))) {
    return sshDeviceError("INVALID_ARGUMENT", "The saved Runtime package identity is invalid", 400);
  }
  requirePinnedSsh(ssh);
  const request = rustManualManagementRequest(artifact, "manual-upgrade", checked.root,
    { acceptRootRisk: checked.acceptRootRisk === true });
  const payload = {
    deviceId: checked.deviceId, endpointHost: checked.endpointHost, port: checked.port,
    caSha256: checked.caSha256, tokenSha256: checked.tokenSha256,
    previousArtifactDigest: previous.artifactDigest, previousDeviceSha256: previous.deviceSha256,
    previousContractDigest: previous.contractDigest, artifactDigest: artifact.digest,
    deviceSha256: artifact.deviceSha256, contractDigest: DEVICE_CONTRACT_DIGEST,
  };
  // A session that ends without a status says nothing about the Runtime: the connection went away while the
  // update was running, so the outcome is unknown rather than failed.
  const unconfirmed = () => sshDeviceError("SSH_DEVICE_RUNTIME_UPGRADE_AUTH_FAILED", "Could not confirm the upgraded Runtime's state", 409);
  const lostSession = () => sshDeviceError("SSH_DEVICE_RUNTIME_UPGRADE_UNREPORTED",
    "The SSH session ended before it reported the update's outcome", 502, true);
  const response = await receiveRustManagementOutput(ssh, request, payload, 180_000,
    (status, diagnosis) => status === undefined ? lostSession() : rustManualUpgradeFailure(status, artifact, diagnosis));
  let value: unknown;
  try {
    const { root, stdout } = splitRustManualOutput(response);
    if (root !== checked.root) return unconfirmed();
    value = JSON.parse(stdout);
  } catch { return unconfirmed(); }
  if (!value || typeof value !== "object" || Array.isArray(value)) return unconfirmed();
  const receipt = value as Record<string, unknown>;
  const keys = Object.keys(receipt).sort().join(",");
  if (receipt.artifactDigest !== artifact.digest) return unconfirmed();
  if (receipt.running === false && keys === "artifactDigest,running") return { running: false };
  if (receipt.running === true && keys === "artifactDigest,proof,running") {
    try { return { running: true, proof: rustManualProof(JSON.stringify(receipt.proof), checked) }; }
    catch { return unconfirmed(); }
  }
  return unconfirmed();
}
