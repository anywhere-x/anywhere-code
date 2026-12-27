import path from "node:path";
import { DEVICE_PROTOCOL_VERSION } from "@anywhere-x/device-protocol";
import { sshDeviceError } from "./ssh-device-config";
import { normalizeSshHttpsRuntimeConfiguration, type SshHttpsRuntimeConfiguration } from "./ssh-device-https-config";
import { probeRuntime, type RuntimeProbeCredential } from "./remote-runtime-probe";
import { remoteScript, RemoteScriptMissingError, type RemoteScriptName } from "./remote-device-scripts-registry";

/**
 * The five things the product does to a remote Device Runtime — install, start, stop, upgrade,
 * uninstall — each as one whole script sent over SSH, and the product's own reading of what came back.
 *
 * WHY SCRIPTS. These used to be four subcommands of the Device binary. By the project's ruling the Device
 * program only speaks the device protocol; starting and stopping are the product's business. So the
 * product sends a script, the script does the remote part in one piece, and the product turns the
 * script's answer into the value its callers already expect.
 *
 * WHAT THE PRODUCT STILL OWNS, AND WHAT IT GAVE UP.
 *   Kept: checking the port before an install (design §5.3 says so), verifying the receipt and every
 *   reply against what this product itself knows, mapping a refusal to the product's own error codes,
 *   and confirming a start or an upgrade over HTTPS from the product to the Runtime.
 *   Given up: the account, tool and root prelude, the data-root walk and the package check that the
 *   product used to prepend to every request. They are the scripts' now (B.1, B.2, B.4), written once
 *   there instead of being re-sent before each command. Doing both would be the same check twice.
 *
 * THE PRODUCT NEVER SENDS A LOOSE COMMAND. It sends one of these whole scripts by name, or a read-only
 * query. No value the user supplied is ever spliced into a script's text: the data root travels as a
 * base64 argument, everything else as one JSON object on stdin, and the only literals in a script are
 * the digests the product itself fixed, which a script validates again before it uses them.
 */

/** How a script is invoked, how it is answered, and how long it may take. */
/** What a script reads on stdin: one JSON object, or one local file streamed to it as it is. Never both. */
export type RemoteScriptInput =
  | { readonly stdin: Record<string, unknown>; readonly stdinFile?: undefined }
  | { readonly stdinFile: string; readonly stdin?: undefined }
  | { readonly stdin?: undefined; readonly stdinFile?: undefined };

/** Everything about one script call except what it reads. */
interface RemoteScriptCallBase {
  readonly name: RemoteScriptName;
  /** Positional arguments, appended after the script's `$0`, in order. */
  readonly args: readonly string[];
  readonly timeoutMs: number;
  /**
   * The user accepted running the Runtime as root when installing. It travels as the one environment
   * variable the scripts check, with exactly the value they require, and never as anything a script has
   * to infer from the account being root.
   */
  readonly acceptRootRisk?: boolean;
  /** `true` when the connection ending without a status leaves the outcome unknown rather than failed. */
  readonly outcomeMayBeUnknown?: boolean;
}

/** How a script is invoked and what it reads: the call the product sends, and nothing the script did not ask for. */
export type RemoteScriptCall = RemoteScriptCallBase & RemoteScriptInput;

export interface RemoteScriptReply {
  readonly status: number | undefined;
  /** Everything the script wrote to stdout, up to the bound. */
  readonly stdout: string;
  /** The last of what the script said on stderr, collapsed to one line. */
  readonly diagnosis?: string;
}

/** Sends one script and brings back its answer. Implemented over the SSH channel in `ssh-device-transport.ts`. */
export type RemoteScriptRunner = (call: RemoteScriptCall) => Promise<RemoteScriptReply>;

const quote = (text: string) => "'" + text.replaceAll("'", "'\\''") + "'";
const base64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

/**
 * The exec request for one script: the script's whole text, the fixed environment, its name as `$0`,
 * and its arguments. `acceptRootRisk` rides as the exact environment variable the scripts check, never
 * as anything a script has to infer from the account being root.
 */
export function remoteScriptCommand(call: RemoteScriptCall): string {
  const rootRisk = call.acceptRootRisk === true ? ' "ANYWHERE_ACCEPT_ROOT_RISK=1"' : "";
  return `/usr/bin/env -i "HOME=\$HOME"${rootRisk} /bin/sh -c ${quote(remoteScript(call.name))} anywhere-device-${call.name}`
    + call.args.map(arg => " " + quote(arg)).join("");
}

const invalidProof = "The Runtime started, but its identity could not be confirmed. Check it before retrying";

function startUnconfirmed(diagnosis?: string): never {
  return sshDeviceError("SSH_DEVICE_RUNTIME_START_UNCONFIRMED", invalidProof, 409, false, diagnosis);
}

function unsupportedLinuxTarget(): never {
  return sshDeviceError("SSH_DEVICE_TARGET_UNSUPPORTED", "Target must be Linux x64 with glibc 2.28 or newer", 422);
}

function rootAccountRefused(): never {
  return sshDeviceError("SSH_DEVICE_ACCOUNT_ROOT",
    "The Runtime cannot be installed for the root account. Create a dedicated account and install with it", 422);
}

/**
 * A refusal of the setup every management script shares: the account, the tools, the storage, the
 * package. One table, because the scripts share one vocabulary of exit codes (design B.11).
 */
function setupFailure(status: number, diagnosis?: string): never {
  const fail = (code: string, message: string, httpStatus: number, retryable = false): never =>
    sshDeviceError(code, message, httpStatus, retryable, diagnosis);
  switch (status) {
    case 2: return fail("INVALID_ARGUMENT", "The host refused the management request", 400);
    case 42: return unsupportedLinuxTarget();
    case 44: return fail("SSH_DEVICE_INSTALL_FAILED", "The host could not carry out the request", 502, true);
    case 46: return fail("SSH_DEVICE_INSTALL_CONFLICT", "A conflicting Runtime installation exists on the device", 409);
    case 47: return fail("SSH_DEVICE_RUNTIME_PORT_IN_USE", "The HTTPS port is already taken on the device by another service", 409);
    case 48: return fail("SSH_DEVICE_INSTALL_IN_PROGRESS", "Another Runtime operation is already in progress on the device", 409, true);
    case 50: return fail("SSH_DEVICE_RUNTIME_EXISTING_UNVERIFIED", "Could not verify an existing Runtime identity", 409);
    case 52: return fail("SSH_DEVICE_INSTALL_PATH_UNSAFE", "An account directory used for Runtime installation is unsafe", 422);
    case 53: return fail("SSH_DEVICE_RUST_ARTIFACT_REJECTED", "The Rust Device package could not be verified on the device", 409);
    case 58: return fail("SSH_DEVICE_RUST_ARTIFACT_UNAVAILABLE",
      "A tool the Runtime needs is missing on the device, or the Runtime could not be transferred", 409);
    case 61: return fail("SSH_DEVICE_RUNTIME_UPGRADE_TARGET_MISMATCH",
      "The installed Runtime's address or CA certificate differs from what Anywhere saved", 409);
    case 62: return fail("SSH_DEVICE_RUNTIME_UPGRADE_TOKEN_MISMATCH",
      "The installed Runtime's credential differs from the credential Anywhere saved", 409);
    case 65: return fail("SSH_DEVICE_RUNTIME_STORAGE_UNSAFE",
      "The remote data root or its Device Runtime storage directory is unsafe", 422);
    case 68: return fail("SSH_DEVICE_RUNTIME_PREREQUISITES_UNAVAILABLE",
      "A non-root SSH account, OpenSSL and the required Linux tools are needed", 422);
    case 69: return rootAccountRefused();
    default: return fail("SSH_DEVICE_INSTALL_FAILED", "Could not carry out the Runtime request on the device", 502, true);
  }
}

/** Not installed here: the storage lookup found no private directory. */
const notInstalled = (): never => sshDeviceError("SSH_DEVICE_NOT_INSTALLED", "The saved HTTPS Runtime installation is missing", 409);

const isDigest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 512 && /^[\x21-\x7e]+$/.test(value);

/** The script's one JSON line, as an object, or the refusal named by `invalid`. */
function jsonObject<T extends Record<string, unknown>>(stdout: string, invalid: () => never): T {
  let value: unknown;
  try { value = JSON.parse(stdout); } catch { return invalid(); }
  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  return value as T;
}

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

/** What confirms that a start or an upgrade reached the Runtime it meant to: public facts only. */
export interface RustManualRuntimeProof {
  /** The leaf certificate on the Runtime's disk, as the script read it back. */
  leafSha256: string;
  deviceId: string;
  runtimeInstanceId: string;
  protocolVersion: number;
}

/** The credential the product holds in memory for one confirmation. Never stored, never logged. */
export type RustManualRuntimeCredential = RuntimeProbeCredential;

/** What an uninstall took off the device. */
export interface RustManualUninstallOutcome {
  /** Package directories removed, every version this account had installed. */
  packages: number;
  /** The Runtime's private directory under the data root was removed. */
  privateDirectory: boolean;
}

/** The two digests that name a Device package on the host. Every management script checks both. */
interface RustDeviceArtifactLike {
  digest: string;
  deviceSha256: string;
  /** Where the archive is, locally. Only the upload reads it. */
  archive?: string;
}

/**
 * The package an upgrade leaves, by the two digests every management script names it with. That is all the
 * host is told about it, so that is all this carries: the protocol version of the package being left was
 * never sent and never read here, and an installation from before Runtimes were paired has none to give.
 */
export interface RustManualPreviousArtifact {
  artifactDigest: string;
  deviceSha256: string;
}

export type RustManualUpgradeReceipt = { running: false } | { running: true; proof: RustManualRuntimeProof };

/** The target and the digests a management script needs, checked once for all five operations. */
interface CheckedTarget {
  readonly deviceId: string;
  readonly root: string;
  readonly endpointHost: string;
  readonly port: number;
  readonly caSha256: string;
  readonly tokenSha256: string;
  readonly acceptRootRisk: boolean;
}

const validToken = /^dc1_[A-Za-z0-9_-]{43}$/;

/**
 * An install request, checked by the product's own rules for a Device identity, an HTTPS host, a port and
 * a Linux data root. The same validator the routes use, so nothing is admitted here that they would refuse.
 */
export function checkedInstallRequest(input: RustManualHttpsInstallInput, artifactDigest: string): RustManualHttpsInstallInput {
  const config = normalizeSshHttpsRuntimeConfiguration(input as SshHttpsRuntimeConfiguration);
  if (typeof input.token !== "string" || !validToken.test(input.token)) {
    return sshDeviceError("INVALID_ARGUMENT", "A Runtime access token is required", 400);
  }
  // `artifactDigest` is the product's own fact and is only ever compared, here and on the host.
  if (!isDigest(artifactDigest)) return sshDeviceError("SSH_DEVICE_ARTIFACT_UNAVAILABLE", "The bundled Rust Device Runtime is missing or invalid");
  return { ...config, token: input.token, ...(input.acceptRootRisk === true ? { acceptRootRisk: true } : {}) };
}

/** A management target: an install request's shape, plus the two digests the host compares against. */
function checkedTarget(target: RustManualHttpsTarget): CheckedTarget {
  const config = normalizeSshHttpsRuntimeConfiguration(target as SshHttpsRuntimeConfiguration);
  const { root, caSha256, tokenSha256 } = target;
  // The root is the one the install receipt reported: canonical, absolute, and nothing a path can hide in.
  if (typeof root !== "string" || !path.posix.isAbsolute(root) || path.posix.resolve(root) !== root
    || Buffer.byteLength(root) > 4095 || /[\0\\]/.test(root)
    || !isDigest(caSha256) || !isDigest(tokenSha256)) {
    return sshDeviceError("INVALID_ARGUMENT", "Enter a verified Runtime target", 400);
  }
  return { ...config, root, caSha256, tokenSha256, acceptRootRisk: target.acceptRootRisk === true };
}

function checkedCredential(credential: RustManualRuntimeCredential | undefined): RustManualRuntimeCredential {
  if (!credential || typeof credential.token !== "string" || !validToken.test(credential.token)
    || typeof credential.caPem !== "string" || !/^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+\n-----END CERTIFICATE-----\n$/.test(credential.caPem)) {
    return startUnconfirmed();
  }
  return credential;
}

/** What the management scripts take on stdin: who the installation is, as digests the host can compare. */
function targetPayload(target: CheckedTarget): Record<string, unknown> {
  return { deviceId: target.deviceId, endpointHost: target.endpointHost, port: target.port,
    caSha256: target.caSha256, tokenSha256: target.tokenSha256 };
}

const installTimeoutMs = 120_000, startTimeoutMs = 100_000, stopTimeoutMs = 60_000, upgradeTimeoutMs = 180_000;
/** A renewal stops and restarts the listener like a start, and mints a leaf first; it answers within a start's own budget. */
const renewTimeoutMs = startTimeoutMs;
/**
 * How long before its end a leaf is renewed: 30 days, a third of the 90 days a leaf is minted for. A leaf with
 * less than this left is renewed before the Runtime is started; one with more is left alone.
 */
const renewWithinMs = 30 * 24 * 60 * 60 * 1000;
/** The stage `status` names an unfinished renewal by. Every other residue is an upgrade's, and not a start's to settle. */
const renewedStage = "renewed";

const uploadTimeoutMs = 120_000;

/**
 * Publish the Device package in the account's store on the host.
 *
 * One script does it all — the platform check, the account check, the transfer, the verification of
 * every byte against the two digests the product fixed, and the publication that never overwrites —
 * under one lock, so two uploads cannot interleave. The product sends the digests as arguments and the
 * archive on stdin; nothing about the package is ever spliced into the script's text.
 *
 * There is no separate platform lookup before it. The script refuses an unsupported host itself, with
 * the same 42, before it reads a byte of the archive; a lookup of the product's own beforehand was the
 * same question asked twice.
 */
export async function publishRuntime(run: RemoteScriptRunner, artifact: RustDeviceArtifactLike,
  options: { acceptRootRisk?: boolean } = {}): Promise<void> {
  if (!isDigest(artifact?.digest) || !isDigest(artifact?.deviceSha256) || typeof artifact.archive !== "string" || !artifact.archive) {
    return sshDeviceError("SSH_DEVICE_ARTIFACT_UNAVAILABLE", "The bundled Rust Device Runtime is missing or invalid");
  }
  const published = await run({ name: "package-publish", args: [artifact.digest, artifact.deviceSha256], stdinFile: artifact.archive,
    timeoutMs: uploadTimeoutMs, ...(options.acceptRootRisk === true ? { acceptRootRisk: true } : {}) });
  if (published.status === 0) return;
  // A session that ended without a status says nothing about whether the package was published. That
  // is a failed upload, to be retried: the script never overwrites, so a retry cannot damage what may
  // have landed.
  if (published.status === undefined) {
    return sshDeviceError("SSH_DEVICE_INSTALL_FAILED", "Could not upload or unpack the Rust Device Runtime", 502, true, published.diagnosis);
  }
  // Every code the script can give is in the one table the other scripts use.
  return setupFailure(published.status, published.diagnosis);
}

/**
 * Install the manual Runtime below the verified data root: open the private storage, then let the host
 * mint the installation's material and publish it.
 *
 * The port is asked about before anything is written (`portHolder` is the product's own earlier lookup):
 * a port taken by another service used to be discovered only after the Runtime had been placed, and then
 * read as a credential failure.
 */
export async function installRuntime(run: RemoteScriptRunner, input: RustManualHttpsInstallInput, artifact: RustDeviceArtifactLike,
  options: { portHolder?: string | undefined } = {}): Promise<RustManualHttpsInstallation> {
  const checked = checkedInstallRequest(input, artifact.digest);
  if (!isDigest(artifact.deviceSha256)) return sshDeviceError("SSH_DEVICE_ARTIFACT_UNAVAILABLE", "The bundled Rust Device Runtime is missing or invalid");
  if (options.portHolder !== undefined) {
    const holder = options.portHolder || undefined;
    throw sshDeviceError("SSH_DEVICE_RUNTIME_PORT_IN_USE",
      `HTTPS port ${checked.port} is already in use on the device${holder ? ` by ${holder}` : ""}`, 409, false, holder);
  }
  const accept = checked.acceptRootRisk === true ? { acceptRootRisk: true } : {};
  // The user's own spelling goes to the host; the host resolves it and reports the physical path.
  const root = base64(checked.root);
  const storage = await run({ name: "storage", args: [root, "yes"], timeoutMs: installTimeoutMs, ...accept });
  if (storage.status !== 0) return storageFailure(storage);
  // The root is judged as soon as the host names it, before anything is minted under it: an answer that is
  // not one canonical physical path is not a root to install beneath, whatever the install would report.
  const verified = verifiedRoot(storage.stdout, storage.diagnosis);
  const receipt = await run({ name: "install", args: [root, artifact.digest, artifact.deviceSha256], timeoutMs: installTimeoutMs, ...accept,
    stdin: { deviceId: checked.deviceId, endpointHost: checked.endpointHost, port: checked.port, artifactDigest: artifact.digest, token: checked.token } });
  if (receipt.status !== 0) return installFailure(receipt);
  return readReceipt(receipt.stdout, checked, verified, artifact.digest);
}

function storageFailure(reply: RemoteScriptReply): never {
  if (reply.status === undefined) return sshDeviceError("SSH_DEVICE_INSTALL_FAILED", "Could not prepare the Runtime's data root on the device", 502, true, reply.diagnosis);
  // 41 is the lookup's own answer: there is no installation here.
  if (reply.status === 41) return notInstalled();
  return setupFailure(reply.status, reply.diagnosis);
}

function installFailure(reply: RemoteScriptReply): never {
  if (reply.status === undefined) return sshDeviceError("SSH_DEVICE_INSTALL_FAILED", "Could not install the Rust Device Runtime", 502, true, reply.diagnosis);
  return setupFailure(reply.status, reply.diagnosis);
}

/** The physical data root the `storage` script reported, or the refusal if it is not a usable path. */
function verifiedRoot(stdout: string, diagnosis?: string): string {
  const root = stdout.replace(/\n$/, "");
  if (!root || root.includes("\n") || root.includes("\0") || Buffer.byteLength(root) > 4095 || !root.startsWith("/")
    || root.startsWith("//") || /\/\.{1,2}(\/|$)/.test(root) || (root.length > 1 && root.endsWith("/"))) {
    return sshDeviceError("SSH_DEVICE_INSTALL_CONFLICT", "The host reported an invalid data root", 409, false, diagnosis);
  }
  return root;
}

/**
 * The installation receipt, checked against what this product already knows rather than trusted: the
 * Device it asked for, the root the host verified, one PEM certificate, and no key it does not expect —
 * in particular no token, which the product issued and never takes back from a receipt.
 */
function readReceipt(stdout: string, input: RustManualHttpsInstallInput, verified: string, artifactDigest: string): RustManualHttpsInstallation {
  const invalid = (diagnosis?: string) => sshDeviceError("SSH_DEVICE_INSTALL_CONFLICT", "The Device Runtime returned an invalid installation receipt", 409, false, diagnosis);
  const receipt = jsonObject<Record<string, unknown>>(stdout, () => invalid());
  const keys = Object.keys(receipt).sort().join(",");
  if (keys !== "autostart,caPem,deviceId,root" || receipt.autostart !== false || typeof receipt.root !== "string"
    || typeof receipt.caPem !== "string" || receipt.deviceId !== input.deviceId) return invalid();
  if (receipt.root !== verified) {
    return sshDeviceError("SSH_DEVICE_INSTALL_CONFLICT",
      "The installed Device Runtime reported a different data root than the host verified", 409);
  }
  if (!/^-----BEGIN CERTIFICATE-----\n[A-Za-z0-9+/=\n]+\n-----END CERTIFICATE-----\n$/.test(receipt.caPem)) {
    return sshDeviceError("SSH_DEVICE_INSTALL_CONFLICT", "The Device Runtime returned an invalid CA certificate", 409);
  }
  return { deviceId: input.deviceId, root: receipt.root, caPem: receipt.caPem, autostart: false, artifactDigest };
}

/**
 * What a script reports about the listener it found or started: how to tell that process from any other
 * (design §5.6 — the facts `stop` checks before it signals anything), and the leaf on the disk, which
 * only the script can see. These are facts about a process, not proof of anything: proof is the probe's.
 */
interface StartedProcess {
  pid: number;
  exe: string;
  startTime: number;
  leafSha256: string;
}

function readStartedProcess(value: Record<string, unknown>, diagnosis?: string): StartedProcess {
  const invalid = () => startUnconfirmed(diagnosis);
  const pid = value.pid, exe = value.exe, startTime = value.startTime, leafSha256 = value.leafSha256;
  if (!Number.isInteger(pid) || (pid as number) <= 0 || typeof exe !== "string" || !exe.startsWith("/")
    || /[^\x21-\x7e]/.test(exe) || !Number.isInteger(startTime) || !isDigest(leafSha256)) return invalid();
  return { pid: pid as number, exe, startTime: startTime as number, leafSha256 };
}

/** `start`'s one JSON line: whether it started a listener or found one already running, and which. */
interface Started extends StartedProcess {
  /** This request started the listener. False when one was already running and was left alone. */
  started: boolean;
}

function readStarted(stdout: string, diagnosis?: string): Started {
  const invalid = () => startUnconfirmed(diagnosis);
  const value = jsonObject<Record<string, unknown>>(stdout, invalid);
  if (value.started !== true && value.started !== false) return invalid();
  // The pair has one meaning: a listener that was already running is reported as not started, and one
  // that was just started is never also "already running". Any other combination says nothing.
  if (value.alreadyRunning !== (value.started === false)) return invalid();
  return { ...readStartedProcess(value, diagnosis), started: value.started };
}

function startFailure(reply: RemoteScriptReply): never {
  // No status at all, or 44: the host could not say the listener is up. The outcome is unknown, which for
  // a start is exactly what "unconfirmed" means — never a retryable failure, which would invite a second
  // start against a listener that may well be running.
  if (reply.status === undefined || reply.status === 44) return startUnconfirmed(reply.diagnosis);
  if (reply.status === 41) return notInstalled();
  if (reply.status === 60) return startUnconfirmed(reply.diagnosis);
  return setupFailure(reply.status, reply.diagnosis);
}

/**
 * Start the installed Runtime, then confirm it from here.
 *
 * Two things have to hold, and neither can stand in for the other. The script starts the listener and
 * reads back the leaf on the disk; it cannot see the address the product will use. The product then asks
 * the Runtime, at that address, who it is and whether it honours the saved token. If any of that does not
 * hold, the start has not succeeded: the Runtime is stopped again and the start is reported unconfirmed.
 *
 * THE LEAF IS RENEWED HERE, BEFORE THE START, AND NOWHERE ELSE. A leaf lives 90 days and nothing on the host
 * renews it: there is no timer, by design. So this is the trigger — every time the product starts a Runtime it
 * first reads the leaf's end from `status`, and when less than `renewWithinMs` is left it renews the leaf
 * before it starts. A Runtime that is started at all is therefore never left to run out of its certificate.
 * The renewal is the upgrade's transaction, step for step: the host switches, the product's own probe
 * decides, and the backup is committed or put back — never both skipped, never reported on an unanswered
 * request.
 */
export async function startRuntime(run: RemoteScriptRunner, artifact: RustDeviceArtifactLike, target: RustManualHttpsTarget,
  credential: RustManualRuntimeCredential): Promise<RustManualRuntimeProof> {
  const checked = checkedTarget(target);
  if (!isDigest(artifact?.digest) || !isDigest(artifact?.deviceSha256)) {
    return sshDeviceError("SSH_DEVICE_ARTIFACT_UNAVAILABLE", "The bundled Rust Device Runtime is missing or invalid");
  }
  // The credential is required, not optional: without the authenticated read there is no confirmation.
  const secret = checkedCredential(credential);
  const root = base64(checked.root), payload = targetPayload(checked);
  // The status read takes no lock on the host, so it answers even while another operation is under way.
  const status = await run({ name: "status", args: [root, artifact.digest, artifact.deviceSha256], stdin: payload,
    timeoutMs: startTimeoutMs, ...(checked.acceptRootRisk ? { acceptRootRisk: true } : {}) });
  const state = readStatus(status);
  // An unfinished renewal is settled first, so that it is this request's own renewal — and not a leftover —
  // that the decision below is about. What the settling leaves on the disk is the latest fact about the leaf.
  const leaf = state?.residueStage === renewedStage ? await settleRenewal(run, checked, secret, artifact, state, root, payload) : state;
  // A leaf whose end cannot be read is not renewed. That is a decision, not an oversight: whether it needs
  // renewing cannot be known, and guessing either way is wrong — renewing a leaf that did not need it
  // restarts a healthy Runtime for nothing, and refusing the start strands one that is fine. So the start
  // goes ahead as it is, and the host's own refusal is passed on as it stands.
  if (leaf && leafNearItsEnd(leaf.leafNotAfter)) {
    const renewed = await renewLeaf(run, checked, secret, artifact, root, payload);
    // A renewal that restarted the listener returns that listener's confirmed proof: it is this request's
    // start, returned as it stands, and no second start is sent against it.
    if (renewed !== undefined) return renewed;
  }
  const started = await run({ name: "start", args: [base64(checked.root), artifact.digest, artifact.deviceSha256], stdin: targetPayload(checked),
    timeoutMs: startTimeoutMs, outcomeMayBeUnknown: true, ...(checked.acceptRootRisk ? { acceptRootRisk: true } : {}) });
  if (started.status !== 0) return startFailure(started);
  // From here the host has said the listener is up. Everything that can still go wrong — a report the
  // product cannot read, a confirmation that does not hold — leaves the same question open: is a listener
  // of this request's running? The answer is to ask the host to stop it, which is safe because `stop`
  // checks the process's identity before it signals anything and refuses what it cannot vouch for. Only
  // a listener the report says was already running, and so was not this request's to start, is left alone.
  const unconfirmed = async (whetherToStop: () => boolean, diagnosis?: string): Promise<never> => {
    let said = diagnosis;
    if (whetherToStop()) {
      const stopped = await run({ name: "stop", args: [base64(checked.root), artifact.digest, artifact.deviceSha256], stdin: targetPayload(checked),
        timeoutMs: stopTimeoutMs, ...(checked.acceptRootRisk ? { acceptRootRisk: true } : {}) });
      // The refusal is the same either way, by contract: an unconfirmed start is never a success. But a
      // listener left running because it could not be stopped is something the user must be told, so it
      // is said in the diagnosis rather than dropped.
      if (stopped.status !== 0) {
        said = [said, "the Runtime could not be stopped after it failed to confirm"].filter(Boolean).join(" ");
      }
    }
    return startUnconfirmed(said);
  };
  let report: Started;
  try { report = readStarted(started.stdout, started.diagnosis); }
  catch (error) {
    // The report cannot be read, so whether a listener was just started is unknown: err on stopping.
    return unconfirmed(() => true, started.diagnosis);
  }
  const proof = await confirmRuntime(checked, report.leafSha256, secret);
  if (proof) return proof;
  return unconfirmed(() => report.started, started.diagnosis);
}

/** The product's own confirmation, or undefined when it did not hold. */
async function confirmRuntime(target: CheckedTarget, leafSha256: string, credential: RustManualRuntimeCredential): Promise<RustManualRuntimeProof | undefined> {
  try {
    const confirmed = await probeRuntime({ endpointHost: target.endpointHost, port: target.port, leafSha256, deviceId: target.deviceId }, credential);
    return { leafSha256: confirmed.leafSha256, deviceId: confirmed.deviceId, runtimeInstanceId: confirmed.runtimeInstanceId,
      protocolVersion: confirmed.protocolVersion };
  } catch { return undefined; }
}

/** What `status` says about the leaf, which is all a start needs from it: the leaf on the disk, and its end. */
interface LeafState {
  readonly leafSha256: unknown;
  /** As openssl prints a certificate's `notAfter`. */
  readonly leafNotAfter: unknown;
}

/**
 * `status`'s one JSON line, reduced to the leaf. A status the product could not read is no evidence of
 * anything: it returns undefined and the start that follows is answered by the host's own refusal.
 */
function readStatus(reply: RemoteScriptReply): (LeafState & { readonly residueStage: unknown; readonly running: unknown }) | undefined {
  if (reply.status !== 0) return undefined;
  try {
    const value = JSON.parse(reply.stdout) as unknown;
    if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
    const { leafSha256, leafNotAfter, residue, residueStage, running } = value as Record<string, unknown>;
    return { leafSha256, leafNotAfter, residueStage: residue === true ? residueStage : undefined, running };
  } catch { return undefined; }
}

const opensslMonths = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * The moment a leaf ends, from the text openssl prints for `notAfter`: `Mar 26 17:20:08 2027 GMT`, the day of
 * the month right-aligned in two columns. Read by shape and then by range — a month that is not one, a day the
 * month does not have, an hour past 23 — and anything that is not exactly that is undefined, never a guess.
 */
function leafEnd(notAfter: unknown): number | undefined {
  if (typeof notAfter !== "string") return undefined;
  const match = /^([A-Z][a-z]{2}) ([0-9 ]{2}) (\d{2}):(\d{2}):(\d{2}) (\d{4}) GMT$/.exec(notAfter.trim());
  if (!match) return undefined;
  const month = opensslMonths.indexOf(match[1]!);
  const day = Number(match[2]), hour = Number(match[3]), minute = Number(match[4]), second = Number(match[5]), year = Number(match[6]);
  if (month < 0 || day < 1 || day > new Date(Date.UTC(year, month + 1, 0)).getUTCDate()
    || hour > 23 || minute > 59 || second > 59 || year < 1970 || year > 9999) return undefined;
  return Date.UTC(year, month, day, hour, minute, second);
}

/**
 * Whether the leaf is near enough to its end to be renewed before a start. An end that cannot be read is
 * `false`: the start goes ahead without renewing, by the decision written at the call site.
 */
function leafNearItsEnd(notAfter: unknown): boolean {
  const end = leafEnd(notAfter);
  return end !== undefined && end - Date.now() < renewWithinMs;
}

/** A refusal of the renewal transaction: the host's own code when it gave one, the vocabulary of a start when it did not. */
function renewFailure(reply: RemoteScriptReply): never {
  // The session ended, or the host could not say the listener is up: whether it is running is exactly what
  // the product cannot know. Never a retryable failure, which would invite a second operation against a
  // listener that may well be running. The next start settles whatever residue this left.
  if (reply.status === undefined || reply.status === 44 || reply.status === 60) return startUnconfirmed(reply.diagnosis);
  if (reply.status === 41) return notInstalled();
  if (reply.status === 54) return recoveryRequired(reply.diagnosis);
  return setupFailure(reply.status, reply.diagnosis);
}

/** An unfinished operation's private backup is still on the host and nothing else may step into the middle. */
function recoveryRequired(diagnosis?: string): never {
  return sshDeviceError("SSH_DEVICE_RUNTIME_UPGRADE_RECOVERY_REQUIRED",
    "Runtime recovery could not finish. A private recovery directory was retained on the SSH target", 409, false, diagnosis);
}

/** What `renew` and `renew-rollback` report: the leaf now on the disk, and the listener if one is running. */
type Renewed = { running: false; leafSha256: string; leafNotAfter: unknown } | { running: true; process: StartedProcess; leafNotAfter: unknown };

function readRenewed(stdout: string, renewed: boolean, diagnosis?: string): Renewed {
  const invalid = () => startUnconfirmed(diagnosis);
  const value = jsonObject<Record<string, unknown>>(stdout, invalid);
  // `renewed` says which way the leaf went: true from the renewal, false from the restoration. Anything else
  // is not a report of either, and a running installation without its process identity is not one either.
  if (value.renewed !== renewed) return invalid();
  const keys = Object.keys(value).sort().join(",");
  if (!isDigest(value.leafSha256)) return invalid();
  // The leaf's end is `notAfter` in these two scripts' reports. (`status` calls the same fact `leafNotAfter`,
  // because there it sits beside `caNotAfter`; here there is only one certificate being spoken of.)
  if (value.running === false && keys === "leafSha256,notAfter,renewed,running") {
    return { running: false, leafSha256: value.leafSha256, leafNotAfter: value.notAfter };
  }
  if (value.running === true && keys === "leafSha256,notAfter,renewed,running,started") {
    const inner: unknown = value.started;
    if (!inner || typeof inner !== "object" || Array.isArray(inner)) return invalid();
    const { pid, exe, startTime } = inner as Record<string, unknown>;
    const process = readStartedProcess({ pid, exe, startTime, leafSha256: value.leafSha256 }, diagnosis);
    return { running: true, process, leafNotAfter: value.notAfter };
  }
  return invalid();
}

/**
 * Settle a renewal that was interrupted between its switch and its commit, if there is one.
 *
 * The same move an upgrade's leftover gets, for the same reason: a leftover is not an error to hand the user.
 * The new leaf is on the disk and the listener, if one is running, presents it. It is confirmed from here,
 * exactly as the interrupted request would have: passing commits, failing rolls back. Only a finishing script
 * that itself fails, or is not answered, is reported.
 *
 * Returns the leaf the settling left on the disk: by the status read when it committed (the status read the
 * new leaf, and the new leaf is what was kept), and by the restoration's own report when it rolled back.
 */
async function settleRenewal(run: RemoteScriptRunner, target: CheckedTarget, credential: RustManualRuntimeCredential,
  artifact: RustDeviceArtifactLike, state: LeafState & { readonly residueStage: unknown; readonly running: unknown }, root: string,
  payload: Record<string, unknown>): Promise<LeafState> {
  const call = (name: "renew-commit" | "renew-rollback"): RemoteScriptCall =>
    ({ name, args: [root, artifact.digest, artifact.deviceSha256], stdin: payload, timeoutMs: renewTimeoutMs,
      ...(target.acceptRootRisk ? { acceptRootRisk: true } : {}) });
  // The new leaf is confirmed exactly as the interrupted request would have — but only when a listener is
  // running to confirm: with nothing running there is no handshake to see, and the leaf is put back.
  if (state.running === true && isDigest(state.leafSha256) && await confirmRuntime(target, state.leafSha256, credential)) {
    // The interrupted renewal was a good one: finish it.
    const committed = await run(call("renew-commit"));
    if (committed.status === 0) return state;
    return recoveryRequired(committed.diagnosis);
  }
  const rolled = await run(call("renew-rollback"));
  if (rolled.status === undefined) return startUnconfirmed(rolled.diagnosis);
  if (rolled.status !== 0) return recoveryRequired(rolled.diagnosis);
  // The previous leaf is back on the disk: its end is what the start that follows decides on. A rollback
  // that answered without reporting a restoration has not said it is back, so the backup is named instead.
  let restored: Renewed;
  try { restored = readRenewed(rolled.stdout, false, rolled.diagnosis); }
  catch { return recoveryRequired(rolled.diagnosis); }
  // The restoration restarts the listener when one had been running, so the leaf may be named by its process.
  return { leafSha256: restored.running ? restored.process.leafSha256 : restored.leafSha256, leafNotAfter: restored.leafNotAfter };
}

/**
 * Renew the leaf, then confirm from here, then commit or roll back. The upgrade's transaction, on a leaf.
 *
 *   the listener was running → the host restarted it on the new leaf; the product's probe decides, and
 *                       passing commits and returns the confirmed proof — that listener IS this request's
 *                       start, so no start is sent after it — and failing rolls back;
 *   it was not        → nothing is running, so there is nothing to confirm: the switch stands on its own and
 *                       is committed. Returns undefined and the caller starts as usual;
 *   neither ends      → recovery is reported as required (54). That is the one outcome the user must act on.
 *
 * THE PROOF IS THE PROBE'S, MADE ONCE. The confirmation that decides the commit is the same one that stands
 * as the start's proof. A second probe after the commit could only disagree with the first, and by then the
 * backup is gone: the previous leaf could not be put back, and stopping the listener would leave a Runtime
 * that was running, stopped. So nothing is asked twice, and nothing is undone after the commit.
 *
 * A renewal that did not confirm is rolled back and the request is refused as a start that did not hold.
 * It is not reported as a success on the old leaf, though that leaf is back: the leaf is still near its end,
 * and a start that quietly left it there is the failure this renewal exists to prevent.
 */
async function renewLeaf(run: RemoteScriptRunner, target: CheckedTarget, credential: RustManualRuntimeCredential,
  artifact: RustDeviceArtifactLike, root: string, payload: Record<string, unknown>): Promise<RustManualRuntimeProof | undefined> {
  const call = (name: "renew" | "renew-commit" | "renew-rollback", outcomeMayBeUnknown?: boolean): RemoteScriptCall =>
    ({ name, args: [root, artifact.digest, artifact.deviceSha256], stdin: payload, timeoutMs: renewTimeoutMs,
      ...(outcomeMayBeUnknown ? { outcomeMayBeUnknown: true } : {}), ...(target.acceptRootRisk ? { acceptRootRisk: true } : {}) });
  const renewed = await run(call("renew", true));
  if (renewed.status !== 0) return renewFailure(renewed);
  const outcome = readRenewed(renewed.stdout, true, renewed.diagnosis);
  if (!outcome.running) {
    // Nothing is running, so there is nothing to confirm: the switch stands on its own.
    const committed = await run(call("renew-commit"));
    if (committed.status === 0) return undefined;
    // The leaf is in place and was never run; only the backup is still there. Nothing is broken, but the
    // leftover would refuse the next operation, so it is named rather than reported as success.
    return recoveryRequired(committed.diagnosis);
  }
  const confirmed = await confirmRuntime(target, outcome.process.leafSha256, credential);
  if (confirmed) {
    const committed = await run(call("renew-commit"));
    // EVERY STEP'S ANSWER IS READ: a commit whose script failed is never treated as done.
    if (committed.status === 0) return confirmed;
    return recoveryRequired(committed.diagnosis);
  }
  // The new leaf did not confirm. Put the previous one back; the request is then refused below.
  const rolled = await run(call("renew-rollback"));
  if (rolled.status === undefined || rolled.status !== 0) return recoveryRequired(rolled.diagnosis ?? renewed.diagnosis);
  // The answer is read, not merely received: a rollback that did not report a restoration has not said the
  // previous leaf is back. The backup is still there then, so it is named — never reported as a request that
  // merely went unconfirmed, which is what an unreadable report would otherwise read as.
  try { readRenewed(rolled.stdout, false, rolled.diagnosis); }
  catch { return recoveryRequired(rolled.diagnosis ?? renewed.diagnosis); }
  return startUnconfirmed(renewed.diagnosis);
}

function stopFailure(reply: RemoteScriptReply): never {
  if (reply.status === undefined || reply.status === 44) {
    return sshDeviceError("SSH_DEVICE_RUNTIME_STOP_FAILED", "Could not stop the verified HTTPS Runtime", 502, true, reply.diagnosis);
  }
  if (reply.status === 41) return notInstalled();
  return setupFailure(reply.status, reply.diagnosis);
}

/** Stop the listener after checking, on the host, that the process is the one this installation started. */
export async function stopRuntime(run: RemoteScriptRunner, artifact: RustDeviceArtifactLike, target: RustManualHttpsTarget): Promise<void> {
  const checked = checkedTarget(target);
  const stopped = await run({ name: "stop", args: [base64(checked.root), artifact.digest, artifact.deviceSha256], stdin: targetPayload(checked),
    timeoutMs: stopTimeoutMs, ...(checked.acceptRootRisk ? { acceptRootRisk: true } : {}) });
  if (stopped.status !== 0) return stopFailure(stopped);
  if (stopped.stdout !== "") return sshDeviceError("SSH_DEVICE_RUNTIME_STOP_FAILED", "Could not stop the verified HTTPS Runtime", 502, true);
}

/** `packages=<n> private=<0|1>`, as the uninstall script writes it. */
function readUninstalled(stdout: string, diagnosis?: string): RustManualUninstallOutcome {
  const invalid = () => sshDeviceError("SSH_DEVICE_RUNTIME_UNINSTALL_FAILED", "The Runtime was not removed cleanly from the device", 502, true, diagnosis);
  const match = /^packages=(\d+) private=([01])\n?$/.exec(stdout);
  if (!match) return invalid();
  const packages = Number(match[1]);
  if (!Number.isSafeInteger(packages)) return invalid();
  return { packages, privateDirectory: match[2] === "1" };
}

/**
 * Take the Runtime off the device: stop it, then remove every package this account installed and the
 * private directory under the data root. The user's own files in the data root are not the Runtime's
 * and are never touched. A Runtime that will not stop stops the uninstall: the alternative is deleting
 * files under a live process.
 */
export async function uninstallRuntime(run: RemoteScriptRunner, artifact: RustDeviceArtifactLike, target: RustManualHttpsTarget): Promise<RustManualUninstallOutcome> {
  const checked = checkedTarget(target);
  // The uninstall names the package like every other script, and the device it is to take off.
  const removed = await run({ name: "uninstall", args: [base64(checked.root), artifact.digest, artifact.deviceSha256], stdin: targetPayload(checked),
    timeoutMs: stopTimeoutMs, ...(checked.acceptRootRisk ? { acceptRootRisk: true } : {}) });
  if (removed.status !== 0) return uninstallFailure(removed);
  return readUninstalled(removed.stdout, removed.diagnosis);
}

function uninstallFailure(reply: RemoteScriptReply): never {
  if (reply.status === undefined || reply.status === 44) {
    return sshDeviceError("SSH_DEVICE_RUNTIME_STOP_FAILED", "Could not stop the verified HTTPS Runtime", 502, true, reply.diagnosis);
  }
  if (reply.status === 41) return notInstalled();
  return setupFailure(reply.status, reply.diagnosis);
}

function upgradeFailure(status: number | undefined, diagnosis?: string): never {
  const fail = (code: string, message: string, httpStatus: number, retryable = false): never =>
    sshDeviceError(code, message, httpStatus, retryable, diagnosis);
  switch (status) {
    case undefined:
      return fail("SSH_DEVICE_RUNTIME_UPGRADE_UNREPORTED", "The SSH session ended before it reported the update's outcome", 502, true);
    case 40: case 41: return fail("SSH_DEVICE_NOT_INSTALLED", "The saved HTTPS Runtime installation is missing", 409);
    case 44: return fail("SSH_DEVICE_RUNTIME_UPGRADE_SERVICE_FAILED",
      "The updated Runtime could not be started, or the previous one could not be stopped and restored", 502, true);
    case 54: return fail("SSH_DEVICE_RUNTIME_UPGRADE_RECOVERY_REQUIRED",
      "Runtime recovery could not finish. A private recovery directory was retained on the SSH target", 409);
    case 60: return fail("SSH_DEVICE_RUNTIME_UPGRADE_AUTH_FAILED", "Could not verify the upgraded Runtime with the saved HTTPS credential", 409);
    default: return setupFailure(status, diagnosis);
  }
}

/** What the `upgrade` script reports once it has switched the installation to the new package. */
type Switched = { artifactDigest: string; running: false } | { artifactDigest: string; running: true; process: StartedProcess };

function readSwitched(stdout: string, artifact: RustDeviceArtifactLike, diagnosis?: string): Switched {
  const invalid = () => upgradeFailure(60, diagnosis);
  const value = jsonObject<Record<string, unknown>>(stdout, invalid);
  if (value.artifactDigest !== artifact.digest) return invalid();
  const keys = Object.keys(value).sort().join(",");
  if (value.running === false && keys === "artifactDigest,running") return { artifactDigest: artifact.digest, running: false };
  if (value.running === true && keys === "artifactDigest,running,started") {
    const inner: unknown = value.started;
    if (!inner || typeof inner !== "object" || Array.isArray(inner)) return invalid();
    return { artifactDigest: artifact.digest, running: true, process: readStartedProcess(inner as Record<string, unknown>, diagnosis) };
  }
  return invalid();
}

/**
 * Upgrade: switch, confirm from here, then commit or roll back.
 *
 * The switch is one script and atomic. It stops the old Runtime if it was running, points the
 * installation record at the new package, starts the new one if the old was running, and leaves a backup
 * that only `upgrade-commit` removes. In between sits the product's own confirmation.
 *
 *   it holds      → the backup is removed and the upgrade is reported done;
 *   it does not   → `upgrade-rollback` puts the previous package back, the previous Runtime is confirmed
 *                   again from here, and the refusal that caused it is reported — a successful rollback
 *                   is not a successful upgrade;
 *   neither ends  → recovery is reported as required (54). That is the one outcome the user must act on.
 *
 * All three of the upgrade's scripts take the same five arguments and the same input: the root, both
 * packages, and who the installation is. Each insists, on the host, that the residue it is finishing
 * belongs to exactly those packages, so a leftover from some other upgrade is refused (54) rather than
 * finished with the wrong files.
 *
 * EVERY STEP'S ANSWER IS READ. A commit or a rollback whose script failed is never treated as done: the
 * product reports what the host said, or that it said nothing. Reporting success on an unanswered
 * request is the one failure this transaction must not have.
 */
export async function upgradeRuntime(run: RemoteScriptRunner, artifact: RustDeviceArtifactLike, target: RustManualHttpsTarget,
  previous: RustManualPreviousArtifact, credential: RustManualRuntimeCredential): Promise<RustManualUpgradeReceipt> {
  const checked = checkedTarget(target);
  if (!isDigest(previous?.artifactDigest) || !isDigest(previous?.deviceSha256)) {
    return sshDeviceError("INVALID_ARGUMENT", "The saved Runtime package identity is invalid", 400);
  }
  if (!isDigest(artifact?.digest) || !isDigest(artifact?.deviceSha256)) {
    return sshDeviceError("SSH_DEVICE_ARTIFACT_UNAVAILABLE", "The bundled Rust Device Runtime is missing or invalid");
  }
  if (artifact.digest === previous.artifactDigest) {
    return sshDeviceError("INVALID_ARGUMENT", "The bundled Rust Device Runtime is already the installed one", 400);
  }
  const secret = checkedCredential(credential);
  const root = base64(checked.root), payload = targetPayload(checked);
  const call = (name: RemoteScriptName, args: readonly string[], timeoutMs: number, stdin?: Record<string, unknown>): RemoteScriptCall =>
    ({ name, args, timeoutMs, ...(stdin ? { stdin } : { stdin: undefined, stdinFile: undefined }), ...(checked.acceptRootRisk ? { acceptRootRisk: true } : {}) });
  // Every upgrade script names both packages, the one being left and the one being taken up.
  const packages = [previous.artifactDigest, previous.deviceSha256, artifact.digest, artifact.deviceSha256];
  const recoveryRequired = (diagnosis?: string): never =>
    sshDeviceError("SSH_DEVICE_RUNTIME_UPGRADE_RECOVERY_REQUIRED",
      "Runtime recovery could not finish. A private recovery directory was retained on the SSH target", 409, false, diagnosis);
  const unreported = (doing: string): never => sshDeviceError("SSH_DEVICE_RUNTIME_UPGRADE_UNREPORTED",
    `The SSH session ended ${doing}. Check the Runtime before retrying`, 502, true);

  // An upgrade interrupted earlier is settled first, so that it is this request's switch — and not a
  // leftover — that the confirmation below is about.
  const settled = await settleResidue(run, checked, secret, previous, artifact, call, root, payload, recoveryRequired, unreported);
  if (settled !== undefined) return settled;

  const switched = await run({ ...call("upgrade", [root, ...packages], upgradeTimeoutMs, payload), outcomeMayBeUnknown: true });
  if (switched.status === undefined) return unreported("while the Runtime was being switched to the new package");
  if (switched.status !== 0) return upgradeFailure(switched.status, switched.diagnosis);
  const outcome = readSwitched(switched.stdout, artifact, switched.diagnosis);
  const commit = call("upgrade-commit", [root, ...packages], upgradeTimeoutMs, payload);
  if (!outcome.running) {
    // Nothing is running, so there is nothing to confirm: the switch stands on its own.
    return commitOr(run, commit, { running: false }, recoveryRequired);
  }
  const confirmed = await confirmRuntime(checked, outcome.process.leafSha256, secret);
  if (confirmed) return commitOr(run, commit, { running: true, proof: confirmed }, recoveryRequired);

  // The new Runtime did not confirm. Put the previous package back, confirm that the previous Runtime is
  // the one this product saved, and only then report why the new one was refused.
  const rolled = await run(call("upgrade-rollback", [root, ...packages], upgradeTimeoutMs, payload));
  if (rolled.status === undefined) return unreported("while the previous Runtime was being restored");
  if (rolled.status !== 0) return recoveryRequired(rolled.diagnosis ?? switched.diagnosis);
  const restored = readRestored(rolled.stdout, previous, rolled.diagnosis);
  if (restored.running) {
    const back = await confirmRuntime(checked, restored.process.leafSha256, secret);
    // The previous package is in place but its Runtime did not confirm either: that is recovery's to finish.
    if (!back) return recoveryRequired(rolled.diagnosis ?? switched.diagnosis);
  }
  return upgradeFailure(60, switched.diagnosis);
}

/** Send the commit and insist on its answer: a receipt is only returned once the backup is known gone. */
async function commitOr(run: RemoteScriptRunner, commit: RemoteScriptCall, receipt: RustManualUpgradeReceipt,
  recoveryRequired: (diagnosis?: string) => never): Promise<RustManualUpgradeReceipt> {
  const committed = await run(commit);
  if (committed.status === 0) return receipt;
  // The switch held and was confirmed; only the backup is still there. Nothing is broken, but the
  // leftover would refuse the next operation, so it is named rather than reported as success.
  return recoveryRequired(committed.diagnosis);
}

/**
 * Settle an upgrade that was interrupted between its switch and its commit, if there is one.
 *
 * A leftover is not an error to hand the user. Each of its states has one right move, so the move is made:
 *   `switched` — the record points at the new package and that Runtime is running. It is confirmed from
 *                here, exactly as the interrupted request would have; passing commits, failing rolls back.
 *   `stopped`  — the old Runtime was stopped and the record never changed. No new Runtime ever ran, so
 *                there is nothing to confirm: the previous package is put back.
 * Only a rollback that itself fails, or a rollback that cannot be confirmed, is reported.
 *
 * Returns a refusal when the leftover could not be settled and the request must not continue; undefined
 * when there was nothing to settle or it was settled.
 */
async function settleResidue(run: RemoteScriptRunner, target: CheckedTarget, credential: RustManualRuntimeCredential,
  previous: RustManualPreviousArtifact, artifact: RustDeviceArtifactLike,
  call: (name: RemoteScriptName, args: readonly string[], timeoutMs: number, stdin?: Record<string, unknown>) => RemoteScriptCall,
  root: string, payload: Record<string, unknown>, recoveryRequired: (diagnosis?: string) => never,
  unreported: (doing: string) => never): Promise<RustManualUpgradeReceipt | undefined> {
  // The status read takes no lock on the host, so it answers even while another operation is under way.
  const status = await run(call("status", [root, artifact.digest, artifact.deviceSha256], startTimeoutMs, payload));
  // A status the product could not read is no evidence of a leftover. If there is one the upgrade that
  // follows is refused by the host, with the host's own reason, and that refusal is passed on as it stands.
  if (status.status !== 0) return undefined;
  let value: Record<string, unknown>;
  try { value = JSON.parse(status.stdout) as Record<string, unknown>; } catch { return undefined; }
  if (!value || typeof value !== "object" || value.residue !== true) return undefined;
  const packages = [previous.artifactDigest, previous.deviceSha256, artifact.digest, artifact.deviceSha256];
  if (value.residueStage === "switched" && value.running === true && isDigest(value.leafSha256)
    && await confirmRuntime(target, value.leafSha256, credential)) {
    // The interrupted switch was a good one: finish it.
    const committed = await run(call("upgrade-commit", [root, ...packages], upgradeTimeoutMs, payload));
    if (committed.status === 0) return undefined;
    return recoveryRequired(committed.diagnosis);
  }
  const rolled = await run(call("upgrade-rollback", [root, ...packages], upgradeTimeoutMs, payload));
  if (rolled.status === 0) return undefined;
  if (rolled.status === undefined) return unreported("while an interrupted Runtime update was being undone");
  return recoveryRequired(rolled.diagnosis);
}

/** What `upgrade-rollback` reports: the installation back on the previous package, and what is running. */
function readRestored(stdout: string, previous: RustManualPreviousArtifact, diagnosis?: string): Switched {
  const invalid = () => upgradeFailure(54, diagnosis);
  const value = jsonObject<Record<string, unknown>>(stdout, invalid);
  if (value.artifactDigest !== previous.artifactDigest) return invalid();
  const keys = Object.keys(value).sort().join(",");
  if (value.running === false && keys === "artifactDigest,running") return { artifactDigest: previous.artifactDigest, running: false };
  if (value.running === true && keys === "artifactDigest,running,started") {
    const inner: unknown = value.started;
    if (!inner || typeof inner !== "object" || Array.isArray(inner)) return invalid();
    return { artifactDigest: previous.artifactDigest, running: true, process: readStartedProcess(inner as Record<string, unknown>, diagnosis) };
  }
  return invalid();
}

export const remoteManagement = {
  install: installRuntime, start: startRuntime, stop: stopRuntime, uninstall: uninstallRuntime, upgrade: upgradeRuntime,
  command: remoteScriptCommand, DEVICE_PROTOCOL_VERSION,
};
export { RemoteScriptMissingError };
