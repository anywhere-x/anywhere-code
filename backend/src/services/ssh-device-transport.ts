import { createHash, timingSafeEqual } from "node:crypto";
import { constants, createReadStream } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { DEVICE_PROTOCOL_VERSION } from "@anywhere-x/device-protocol";
import { Client, type ClientChannel } from "ssh2";
import { sshDeviceError, type SshDeviceAddress, type SshDeviceConfig } from "./ssh-device-config";
import { normalizeSshHttpsRuntimeConfiguration, sshDeviceSystemPath } from "./ssh-device-https-config";
import { checkedInstallRequest, installRuntime, publishRuntime, startRuntime, stopRuntime, uninstallRuntime, upgradeRuntime, remoteScriptCommand,
  type RustManualHttpsInstallInput, type RustManualHttpsInstallation, type RustManualHttpsTarget, type RustManualPreviousArtifact,
  type RustManualRuntimeProof, type RustManualRuntimeCredential, type RustManualUninstallOutcome, type RustManualUpgradeReceipt,
  type RemoteScriptCall, type RemoteScriptReply, type RemoteScriptRunner } from "./remote-device-management";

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
    if (metadata.protocolVersion !== DEVICE_PROTOCOL_VERSION) {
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

/** The upload is the one operation that needs the archive itself; without it there is nothing to send. */
function assertRustArchivePresent(artifact: Pick<RustDeviceArtifact, "archive">): void {
  if (typeof artifact.archive !== "string" || !artifact.archive) {
    return sshDeviceError("SSH_DEVICE_ARTIFACT_UNAVAILABLE", "The bundled Rust Device Runtime is missing or invalid");
  }
}

function assertRustArtifactMetadata(artifact: RustDeviceArtifact): void {
  if (!/^[a-f0-9]{64}$/.test(artifact.digest) || !/^[a-f0-9]{64}$/.test(artifact.deviceSha256)
    || artifact.minimumGlibc !== rustMinimumGlibc || artifact.devicePath !== rustDevicePath) {
    return sshDeviceError("SSH_DEVICE_ARTIFACT_UNAVAILABLE", "The bundled Rust Device Runtime is missing or invalid");
  }
}

/**
 * Publish the verified Rust Device package in the account's store on the host.
 *
 * One script does it all (design B.3): the platform check, the account check, the transfer, the
 * verification of every byte against the two digests the product fixed, and a publication that never
 * overwrites — under one lock, so two uploads cannot interleave. The digests go as arguments and the
 * archive on stdin; nothing about the package is spliced into the script's text.
 *
 * The root-risk acknowledgement rides as the exact environment variable the script checks, the same way
 * it does for every other management call.
 */
export async function uploadRustRuntime(ssh: Client, artifact: RustDeviceArtifact, options: { acceptRootRisk?: boolean } = {}): Promise<void> {
  // The package's identity — its two digests and the archive that must carry them — is the product's own
  // fact. All of it is judged before any SSH state is consulted, so a broken package is always named as
  // such, whichever session it was about to be sent over.
  assertRustArtifactMetadata(artifact);
  assertRustArchivePresent(artifact);
  await publishRuntime(scriptRunner(ssh), { digest: artifact.digest, deviceSha256: artifact.deviceSha256, archive: artifact.archive }, options);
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

export async function httpsPortHolder(ssh: Client, port: number): Promise<string | undefined> {
  const text = await readCommandOutput(ssh, httpsPortProbeScript(port), 10_000).catch(() => "");
  const holder = text.trim().split("\n")[0]?.trim();
  return holder || undefined;
}

/** A short read-only query whose stdout is the answer, such as the port lookup. Not a script that changes state: for those, `scriptRunner`. */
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
/**
 * The Runtime never runs as root: it is a persistent remote-execution agent, and its private directories
 * and ownership checks all assume one ordinary account. A root login is refused by name so the caller can
 * offer to create a dedicated account instead.
 */
function rootAccountRefused(): never {
  return sshDeviceError("SSH_DEVICE_ACCOUNT_ROOT",
    "The Runtime cannot be installed for the root account. Create a dedicated account and install with it", 422);
}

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

/**
 * One remote script over the pinned session: its text as the exec, its input on stdin, its answer brought back.
 *
 * The input is either one JSON object or one local file streamed in as it stands (the package archive,
 * which is far too large to hold in memory). Nothing the user supplied is ever part of the command.
 */
function scriptRunner(ssh: Client): RemoteScriptRunner {
  // Checked here, once, for every script: no command runs on a session whose host key was not pinned.
  requirePinnedSsh(ssh);
  // The call is passed on whole. Rebuilding it field by field dropped the root-risk acknowledgement
  // once, and a root installation whose acceptance never reaches the host is refused as if the user had
  // never agreed — so nothing is copied out by hand here.
  return async (call) => {
    const { stdin, stdinFile, timeoutMs } = call;
    // A script that reads a file gets one that can be read. Checked before the request is made, so a
    // missing archive costs the host nothing: no exec is started, nothing has to be torn down.
    if (stdinFile !== undefined) {
      await access(stdinFile, constants.R_OK).catch(() => {
        throw sshDeviceError("SSH_DEVICE_ARTIFACT_UNAVAILABLE", "The bundled Rust Device Runtime is missing or invalid");
      });
    }
    const channel = await command(ssh, remoteScriptCommand(call));
    // A script explains its refusal on stderr, in one line that carries no path, host or material. It is
    // read rather than drained: without it a refusal can only be named by its exit status.
    const stderr: Buffer[] = [];
    let stderrSize = 0;
    channel.stderr.on("data", (chunk: Buffer) => {
      if (stderrSize >= stderrKeepBytes) return;
      stderr.push(chunk);
      stderrSize += chunk.length;
    });
    const diagnosis = () => remoteDiagnosis(Buffer.concat(stderr).subarray(0, stderrKeepBytes).toString("utf8"));
    try {
      return await new Promise<RemoteScriptReply>((resolve, reject) => {
        const chunks: Buffer[] = [];
        let size = 0;
        let settled = false;
        // The script's stdout carries public facts only — a receipt, a process identity, a path — so it
        // is small. Anything that keeps writing past the bound is not an answer this product asked for.
        const abort = () => { clearTimeout(deadline); channel.destroy(); };
        const deadline = setTimeout(abort, timeoutMs);
        deadline.unref();
        channel.on("error", () => { clearTimeout(deadline); if (!settled) { settled = true; resolve({ status: undefined, stdout: "", diagnosis: diagnosis() }); } });
        channel.once("close", (status: number | undefined) => {
          clearTimeout(deadline);
          if (settled) return;
          settled = true;
          // A status that never arrived is reported as exactly that, `undefined`, and never as a zero:
          // whether the script finished is what the product cannot know, and each caller decides what
          // that means for its own operation.
          resolve({ status, stdout: Buffer.concat(chunks, size).toString("utf8"), diagnosis: diagnosis() });
        });
        channel.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > managementStdoutLimit) { abort(); return; }
          chunks.push(chunk);
        });
        if (stdinFile !== undefined) {
          // Streamed, never buffered: the archive is tens of megabytes.
          //
          // The script validates as it reads and may refuse — closing the channel — long before the
          // archive is all sent. That is its right, and the interrupted send is not an error of the
          // product's: the exit status is what says what happened. So a failure of the send is left
          // alone, and the status is waited for regardless.
          const stream = createReadStream(stdinFile);
          stream.on("error", () => channel.end());
          stream.pipe(channel);
          return;
        }
        channel.end(stdin ? Buffer.from(JSON.stringify(stdin), "utf8") : undefined);
      });
    } catch (error) { channel.destroy(); throw error; }
  };
}

/** The most a management script may answer with; a receipt with its CA is a few kilobytes. */
const managementStdoutLimit = 64 * 1024;

/** Install the manual Runtime: the host mints the installation's material and reports its public facts. */
export async function installRustManualHttpsRuntime(ssh: Client, artifact: RustDeviceArtifact,
  input: RustManualHttpsInstallInput): Promise<RustManualHttpsInstallation> {
  // The request is judged before anything is asked of the host: an invalid one is refused with no command
  // sent at all, the same as every other management call.
  const checked = checkedInstallRequest(input, artifact.digest);
  requirePinnedSsh(ssh);
  // Ask before writing anything. A port taken by another service — Portainer answers on 9443 far and
  // wide — used to be discovered after the Runtime was placed and started, and then read as a credential
  // failure. Naming the holder here turns "check the device settings" into "9443 belongs to something
  // else; pick another port", which is the only advice that helps.
  const taken = await httpsPortHolder(ssh, checked.port);
  return installRuntime(scriptRunner(ssh), checked, artifact, { portHolder: taken });
}

/** Start the installed Runtime and confirm, from here, that it is the Runtime this product saved. */
export async function startRustManualHttpsRuntime(ssh: Client, artifact: RustDeviceArtifact, target: RustManualHttpsTarget,
  credential: RustManualRuntimeCredential): Promise<RustManualRuntimeProof> {
  return startRuntime(scriptRunner(ssh), artifact, target, credential);
}

export async function stopRustManualHttpsRuntime(ssh: Client, artifact: RustDeviceArtifact, target: RustManualHttpsTarget): Promise<void> {
  return stopRuntime(scriptRunner(ssh), artifact, target);
}

/** Take the installed Runtime off the device. The user's own files in the data root are never touched. */
export async function uninstallRustManualHttpsRuntime(ssh: Client, artifact: RustDeviceArtifact,
  target: RustManualHttpsTarget): Promise<RustManualUninstallOutcome> {
  return uninstallRuntime(scriptRunner(ssh), artifact, target);
}

/** Switch to the next package, confirm it from here, and commit the switch or put the previous one back. */
export async function upgradeRustManualHttpsRuntime(ssh: Client, artifact: RustDeviceArtifact, target: RustManualHttpsTarget,
  previous: RustManualPreviousArtifact, credential: RustManualRuntimeCredential): Promise<RustManualUpgradeReceipt> {
  return upgradeRuntime(scriptRunner(ssh), artifact, target, previous, credential);
}

export type { RustManualHttpsInstallInput, RustManualHttpsInstallation, RustManualHttpsTarget, RustManualPreviousArtifact,
  RustManualRuntimeProof, RustManualRuntimeCredential, RustManualUninstallOutcome, RustManualUpgradeReceipt };
