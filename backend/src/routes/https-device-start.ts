import { createHash, randomUUID } from "node:crypto";
import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { Router, type Request, type Response } from "express";
import { DEVICE_PROTOCOL_VERSION } from "@anywhere-x/device-protocol";
import type { HttpsDeviceRuntimeAction, HttpsDeviceStartHostCheckResult, HttpsDeviceStartResult } from "../../../contracts/device-catalog";
import { getDb } from "../db";
import { requireDeviceDataRoot } from "../services/device-data-root";
import { probeEngineHostedDevice } from "../services/device-probe";
import { resolveDeviceForEngine, type DeviceDetail } from "../services/device-resolver";
import { connectProductDevice } from "../services/device-runtime-client";
import { checkDeviceBaseUrl } from "../services/device-url";
import { EngineContextError } from "../services/engine/context";
import { assertEngineConfigurationSharing, currentEngineRequest } from "../services/engine/request-context";
import { httpCredentialForDevice, httpsRuntimeConfigFields, installedHttpsCa, isInstalledHttpsConfig, isStoredHttpDeviceToken,
  readHttpsInstallSsh, readManualHttpsRuntimeConfig, readRustHttpsRuntimeConfig } from "../services/http-device-config";
import type { SshDeviceAddress } from "../services/ssh-device-config";
import { assertSshDeviceHost } from "../services/ssh-device-host";
import { forgetSshPassword, hasSshPassword, recalledSshPassword, rememberSshPassword, sshPasswordRememberable } from "../services/ssh-password-memory";
import { connectSsh, readRustDeviceArtifact, startRustManualHttpsRuntime, stopRustManualHttpsRuntime,
  uninstallRustManualHttpsRuntime, upgradeRustManualHttpsRuntime, uploadRustRuntime, type RustDeviceArtifact,
  type RustManualRuntimeCredential } from "../services/ssh-device-transport";
import { isHttpsRuntimeReserved, reserveHttpsRuntime } from "./https-device-install";

const confirmationTtl = 120_000;
const maxConfirmations = 256;
const maxChecks = 64;
const maxStarts = 8;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const identifier = /^[!-~]{1,128}$/;

class StartError extends Error {
  /** `detail` is what the remote said, shown beside the message and never branched on. */
  constructor(readonly code: string, readonly status: number, message: string, readonly retryable = false,
    readonly detail?: string) { super(message); }
}
const invalid = () => new StartError("HTTPS_START_INVALID_INPUT", 400, "Enter a valid device, Engine connection and SSH settings");
const invalidSavedSsh = () => new StartError("HTTPS_START_SSH_INVALID", 409, "The saved SSH management settings or host key are invalid");
const expired = () => new StartError("HTTPS_START_CONFIRMATION_EXPIRED", 409, "Check and confirm the SSH host again before managing this Runtime", true);
const changed = () => new StartError("DEVICE_SETTINGS_CHANGED", 409, "The saved HTTPS device changed during this request", true);
const endpointChanged = () => new StartError("HTTPS_START_ENDPOINT_CHANGED", 409, "Use the original HTTPS address of the installed Device Runtime without a route prefix");
const unsupported = () => new StartError("HTTPS_START_UNSUPPORTED", 409, "Only enabled HTTPS runtimes installed through Anywhere support SSH management");
const unreachable = () => new StartError("HTTPS_START_UNREACHABLE", 502, "The selected Engine could not reach and verify the HTTPS Device Runtime after SSH start", true);
/**
 * The saved installation record names a package that cannot be managed. Every management script on the device
 * finds the installed package by digests this record carries, so no action can be carried out, and the
 * Runtime has to be installed again. Said before SSH, because the answer does not depend on the host.
 */
const recordDamaged = () => new StartError("HTTPS_UPGRADE_RECORD_DAMAGED", 409,
  "The saved installation record is damaged and this Runtime cannot be managed where it is. Uninstall it and install it again");

type Operation = "start" | HttpsDeviceRuntimeAction | "uninstall";

function operationFor(body: Record<string, unknown>): Operation {
  if (!Object.hasOwn(body, "action")) return "start";
  const { action } = body;
  if (action === "upgrade" || action === "stop" || action === "uninstall") return action;
  throw invalid();
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function input(body: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!record(body) || required.some(key => !Object.hasOwn(body, key))
    || Object.keys(body).some(key => !required.includes(key) && !optional.includes(key))) throw invalid();
  return body;
}
function codeOf(error: unknown): string {
  return record(error) && typeof error.code === "string" ? error.code : "";
}
function digest(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("base64url");
}

function capture(body: Record<string, unknown>) {
  const { id, connection_id: connectionId } = body;
  if (typeof id !== "string" || !identifier.test(id) || typeof connectionId !== "string" || !identifier.test(connectionId)) throw invalid();
  const scope = currentEngineRequest(), context = scope?.context;
  const assertPrincipalCurrent = scope?.assertPrincipalCurrent;
  if (!scope || !context || !assertPrincipalCurrent || context.target.scope !== "new_session" || context.target.window_id !== "device-https-start"
      || !uuid.test(context.request_id) || context.connection.connection_id !== connectionId) {
    throw new StartError("ENGINE_CONTEXT_REQUIRED", 409, "Select an authorized Engine connection before starting this HTTPS device");
  }
  const { owner_user_id: owner, authentication_mode: mode } = scope.principal;
  const connection = context.connection;
  const assertEngine = () => {
    if (connection.owner_user_id !== owner || context.principal.owner_user_id !== owner || context.principal.authentication_mode !== mode) {
      throw new StartError("ENGINE_OWNER_MISMATCH", 403, "The captured Engine connection does not belong to the current account");
    }
    scope.clients.assert(context);
    assertEngineConfigurationSharing();
  };
  const assertCurrent = async () => {
    assertEngine();
    await assertPrincipalCurrent();
    assertEngine();
  };
  // The request id and principal epoch are per HTTP request. Bind the two requests to the same owner and Engine revision.
  const engine = digest([owner, mode, connectionId, connection.kind, connection.endpoint, connection.product_id,
    connection.connection_revision, connection.product_auth_version, connection.product_key_version,
    connection.credential_ref, connection.engine_subject, connection.transport_key_revision, connection.configuration_sharing_allowed]);
  return { id, owner, requestId: context.request_id, key: JSON.stringify([owner, id]), engine,
    connectionRevision: connection.connection_revision, assertCurrent };
}
type Capture = ReturnType<typeof capture>;

interface DeviceRow {
  id: string;
  device_id: string;
  type: string;
  enabled: number;
  base_url: string | null;
  headers: string;
  config: string;
  created_at: string;
  updated_at: string;
}
function readRow({ id, owner }: Capture): DeviceRow | undefined {
  return getDb().prepare<[string, string], DeviceRow>(`SELECT id,device_id,type,enabled,base_url,headers,config,created_at,updated_at
    FROM devices WHERE id=? AND owner_user_id=?`).get(id, owner);
}
function validateAddress(baseUrl: string): void {
  const reason = checkDeviceBaseUrl(baseUrl);
  if (reason) throw new StartError("HTTPS_START_HOST_DENIED", 400, reason);
}
function sshOrigin(host: string, port: number): string {
  return `https://${isIP(host) === 6 ? `[${host}]` : host}:${port}`;
}
function urlHostname(url: URL): string {
  return url.hostname.replace(/^\[|\]$/g, "").replace(/\.+$/, "");
}
function sshHostname({ host, port }: SshDeviceAddress): string {
  const origin = sshOrigin(host, port);
  const url = URL.parse(origin);
  if (!url) throw invalidSavedSsh();
  const canonical = urlHostname(url);
  // Do not resolve alternate numeric address spellings through the system resolver.
  if (!isIP(host) && canonical !== host) throw invalidSavedSsh();
  validateAddress(origin);
  return canonical;
}
function readTarget(captured: Capture, expectedUpdatedAt?: string) {
  const row = readRow(captured);
  if (!row) throw new StartError("DEVICE_NOT_FOUND", 404, "Device not found");
  if (expectedUpdatedAt !== undefined && row.updated_at !== expectedUpdatedAt) throw changed();
  const { base_url: endpoint } = row;
  if (row.type !== "http" || row.enabled !== 1 || !endpoint || !/^https:\/\//i.test(endpoint)) throw unsupported();
  let config: unknown;
  try { config = JSON.parse(row.config); } catch { throw unsupported(); }
  if (!record(config) || !isInstalledHttpsConfig(config) || !isStoredHttpDeviceToken(row.headers)) throw unsupported();
  validateAddress(endpoint);
  const url = new URL(endpoint);
  const endpointHost = urlHostname(url), endpointPort = Number(url.port || 443);
  // Check the saved URL itself because the parser can normalize a non-root path to `/`.
  if (!/^https:\/\/[^/]+\/?$/i.test(endpoint) || endpointPort === 0) throw endpointChanged();
  const management = readHttpsInstallSsh(config.https_install_ssh);
  if (!management) throw invalidSavedSsh();
  if (sshHostname(management) !== endpointHost) throw endpointChanged();
  const manual = readManualHttpsRuntimeConfig(config);
  // Everything above is what lets this device be reached at all: the row, its HTTPS address and the saved SSH
  // address. No operation is refused for the two records below here, because what they must carry depends on
  // the operation; `assertOperationSupported` judges each one. Only this is judged for all of them: the
  // install location is where every management script starts, and a Rust installation is always a manually
  // managed one, so a Rust record without it, or runtime fields without either, is not an installation any
  // action could recognise.
  const rust = readRustHttpsRuntimeConfig(config);
  if (!manual && (rust || httpsRuntimeConfigFields.some(field => Object.hasOwn(config, field)))) throw recordDamaged();
  return { row, endpoint, endpointHost, endpointPort, config, management, manual, rust, snapshot: digest(row) };
}
type Target = ReturnType<typeof readTarget>;

/** A target every operation can be carried out on: an installation with a place to work in. */
type ManagedTarget = Target & { manual: NonNullable<Target["manual"]> };

/**
 * Whether this is an installation any operation can be carried out on. The one fact every operation needs from
 * the saved record is the install location: it is where every management script on the device starts, and
 * `readTarget` has already refused a record whose location is unreadable. A row without one is not a Rust
 * installation at all, but one managed by a path that was retired; so is a row that declares no Rust package,
 * whatever else it records. A Rust installation whose package cannot be read is still one, and is judged by
 * the operation, because only some operations need the package; see `installedPackageFor`.
 */
function assertOperationSupported(target: Target): asserts target is ManagedTarget {
  // `undefined` is a row that declares no Rust package. `null` is a Rust installation whose package cannot be
  // read, which is still an installation, and is left for the operation to judge.
  if (!target.manual || target.rust === undefined) {
    throw new StartError("HTTPS_START_UNSUPPORTED", 409, "SSH management requires a Rust HTTPS Device installed through Anywhere");
  }
}

/**
 * The package the saved record names, for the one operation that must name it. A start is refused unless the
 * bundled package is the one the device was installed from. An upgrade must also name the package being left,
 * because the host switches between two named packages and puts the first back if the second is refused.
 *
 * A stop and an uninstall take no package from the record: they are carried out by the package this build
 * carries or the device's own binary. So they never call this, and stay available for a record whose package
 * cannot be read. Removing the Runtime is the way out of such a record, and refusing it would leave a device
 * that can be neither managed nor removed.
 *
 * The protocol version is never required. A record that lacks it is a Runtime from before Runtimes were paired
 * by protocol, which is the state an upgrade exists to fix, and no version is ever made up for it. A record
 * from before the installer wrote the executable digest is older in the same way; an upgrade is the one thing
 * it cannot be given for, because that digest cannot be inferred either.
 */
function installedPackageFor(target: ManagedTarget, operation: "upgrade"): NonNullable<Target["rust"]> & { deviceSha256: string };
function installedPackageFor(target: ManagedTarget, operation: "start"): NonNullable<Target["rust"]>;
/** For a caller that only needs the refusal, whichever of the two operations it is. */
function installedPackageFor(target: ManagedTarget, operation: "start" | "upgrade"): NonNullable<Target["rust"]>;
function installedPackageFor(target: ManagedTarget, operation: "start" | "upgrade"): NonNullable<Target["rust"]> {
  const { rust } = target;
  // A package the record cannot name is one the host cannot be told to run or to leave. Said before SSH,
  // because the host cannot change what is saved here. That this is a Rust installation at all, and not a row
  // managed by a retired path, was settled by `assertOperationSupported`.
  if (rust === null || rust === undefined || (operation === "upgrade" && !rust.deviceSha256)) throw recordDamaged();
  return rust;
}

function savedCa(target: Target): { fingerprint: string; pem: string } {
  // Manual SSH management verifies the saved CA's identity even when its HTTPS validity period has ended.
  // The same validated certificate is what the start and upgrade probes trust, so the fingerprint the
  // host is checked against and the root the Runtime is checked against cannot be two different CAs.
  try {
    const { fingerprint, pem } = installedHttpsCa(target.config.tls_ca_pem, target.endpoint, !target.manual);
    return { fingerprint, pem };
  } catch { throw new StartError("DEVICE_TLS_CA_INVALID", 409, "The installed HTTPS Runtime's saved CA is invalid or expired"); }
}

async function dialHostFor(address: SshDeviceAddress): Promise<string> {
  const host = sshHostname(address);
  if (isIP(host)) return host;
  // Validate the resolved address and pass it to SSH to avoid a second DNS lookup.
  const resolved = await sshOperation(() => lookup(host), "SSH_DEVICE_CONNECT_FAILED");
  validateAddress(sshOrigin(resolved.address, address.port));
  return resolved.address;
}

const sshErrors: Readonly<Record<string, [number, string, boolean]>> = {
  SSH_DEVICE_UNSUPPORTED: [409, "Managing an HTTPS Device Runtime through SSH requires Anywhere Desktop", false],
  SSH_DEVICE_TARGET_UNSUPPORTED: [422, "Runtime updates require Linux x64 with the bundled Runtime's minimum glibc version", false],
  SSH_DEVICE_CONNECT_FAILED: [502, "Could not reach the SSH host", true],
  SSH_DEVICE_HANDSHAKE_FAILED: [502, "Could not complete the SSH handshake", true],
  SSH_DEVICE_AUTH_REQUIRED: [403, "The SSH host rejected the password", false],
  SSH_DEVICE_HOST_KEY_MISMATCH: [403, "The SSH host key did not match the trusted fingerprint", false],
  SSH_DEVICE_NOT_INSTALLED: [409, "The installed HTTPS Device Runtime was not found in this SSH account", false],
  SSH_DEVICE_RUNTIME_REINSTALL_PENDING: [409, "The HTTPS Device Runtime was restored and is awaiting updated connection settings", true],
  SSH_DEVICE_RUNTIME_PREREQUISITES_UNAVAILABLE: [422, "Runtime management requires a non-root Linux account and the required system tools", false],
  SSH_DEVICE_ACCOUNT_ROOT: [422, "The Runtime never runs as root. Create a dedicated account for it", false],
  SSH_DEVICE_SYSTEMD_USER_UNAVAILABLE: [422, "The saved SSH account's systemd user manager or the prerequisites for this action are unavailable", false],
  SSH_DEVICE_REMOTE_ROOT_INVALID: [422, "The installed Runtime's data directory is inaccessible", false],
  SSH_DEVICE_INSTALL_PATH_UNSAFE: [422, "The Runtime or systemd user directory could not be verified", false],
  SSH_DEVICE_SYSTEMD_REGISTRY_UNAVAILABLE: [422, "The systemd user manager has no verified persistent unit directory writable by this SSH account", false],
  SSH_DEVICE_RUNTIME_STORAGE_UNSAFE: [422, "The installed Runtime's private directory or its data root could not be verified", false],
  SSH_DEVICE_ARTIFACT_UNAVAILABLE: [503, "The bundled Linux Device Runtime is unavailable", false],
  SSH_DEVICE_ARTIFACT_INCOMPATIBLE: [409, "The bundled Linux Device Runtime does not match this version of Anywhere", false],
  SSH_DEVICE_INSTALL_ARTIFACT_CONFLICT: [409, "The installed Runtime package failed verification", false],
  SSH_DEVICE_INSTALL_CONFLICT: [409, "The remote installation does not match the saved HTTPS Device Runtime", false],
  SSH_DEVICE_RUNTIME_EXISTING_STALE: [409, "The remote installation changed. Check the Runtime again", true],
  SSH_DEVICE_INSTALL_IN_PROGRESS: [409, "Another Runtime action is already in progress on the SSH host", true],
  SSH_DEVICE_RUNTIME_PORT_IN_USE: [409, "The configured HTTPS port is already in use on the SSH host", false],
  HTTPS_REINSTALL_FAILED: [502, "Could not restore the missing HTTPS Device Runtime on the SSH host", true],
  SSH_DEVICE_REMOTE_EXEC_FAILED: [502, "Could not run the Runtime management command on the SSH host", true],
  SSH_DEVICE_RUNTIME_START_FAILED: [502, "Could not start the installed HTTPS Device Runtime on the SSH host", true],
  SSH_DEVICE_RUNTIME_START_UNCONFIRMED: [409, "The Runtime start request was sent, but its running state could not be confirmed. Check the Runtime before retrying.", false],
  SSH_DEVICE_RUNTIME_STOP_FAILED: [502, "Could not stop the installed HTTPS Device Runtime on the SSH host", true],
  SSH_DEVICE_RUNTIME_UNINSTALL_FAILED: [502, "Could not remove the installed HTTPS Device Runtime from the SSH host", true],
  SSH_DEVICE_RUNTIME_AUTOSTART_FAILED: [502, "Could not change the installed HTTPS Device Runtime's boot settings", true],
  SSH_DEVICE_RUNTIME_UPGRADE_CONTRACT_MISMATCH: [409, "The updated Runtime could not prove its protocol identity", false],
  SSH_DEVICE_RUNTIME_UPGRADE_AUTH_FAILED: [409, "The updated Runtime could not authenticate the saved device credential and verify its capabilities", false],
  SSH_DEVICE_RUNTIME_UPGRADE_SERVICE_FAILED: [502, "The updated Runtime could not be started, or the previous one could not be restored", true],
  SSH_DEVICE_RUNTIME_UPGRADE_UNREPORTED: [502, "The SSH session ended before the update reported its outcome", true],
  SSH_DEVICE_RUNTIME_UPGRADE_TARGET_MISMATCH: [409, "The installed Runtime's address or CA differs from the saved settings", false],
  SSH_DEVICE_RUNTIME_UPGRADE_TOKEN_MISMATCH: [409, "The installed Runtime's credential differs from the saved credential", false],
  SSH_DEVICE_RUNTIME_UPGRADE_BUSY: [409, "The Runtime's systemd user units are changing state", true],
  SSH_DEVICE_RUNTIME_UPGRADE_IDENTITY_UNVERIFIED: [409, "Could not verify the running old Runtime using its saved TLS identity", true],
  SSH_DEVICE_RUNTIME_UPGRADE_DEPENDENCIES: [409, "External systemd dependencies prevent restarting this Runtime safely", false],
  SSH_DEVICE_RUNTIME_UPGRADE_FAILED: [502, "Could not apply the Runtime update", true],
  SSH_DEVICE_RUNTIME_UPGRADE_RECOVERY_REQUIRED: [409, "The Runtime update needs recovery. Its private backup is on the SSH host", false],
  // The Rust management CLI, on the same pinned SSH session. It names its own refusals so the caller can tell
  // a package it rejected from a start whose outcome it could not report.
  SSH_DEVICE_RUST_ARTIFACT_REJECTED: [409, "The bundled Rust Device Runtime package could not be verified on the SSH host", false],
  SSH_DEVICE_INSTALL_FAILED: [502, "Could not run the Rust Device Runtime management command on the SSH host", true],
};
async function sshOperation<T>(operation: () => T | Promise<T>, fallback: string): Promise<T> {
  try { return await operation(); }
  catch (error) {
    const candidate = codeOf(error);
    const code = Object.hasOwn(sshErrors, candidate) ? candidate : fallback;
    // The remote's own words survive to the client: a code names the rule, only the remote knows which of its
    // inputs broke it. Dropping this is what left the user with "check the installation" and nothing to check.
    const detail = (error as { detail?: unknown })?.detail;
    throw new StartError(code, ...sshErrors[code], typeof detail === "string" ? detail : undefined);
  }
}

interface Confirmation {
  id: string;
  engine: string;
  snapshot: string;
  operation: Operation;
  upgradeArtifact?: { digest: string; deviceSha256: string };
  expiresAt: number;
}

async function assertTargetCurrent(captured: Capture, target: Target): Promise<void> {
  await captured.assertCurrent();
  const current = readRow(captured);
  if (!current || target.snapshot !== digest(current)) throw changed();
}

function saveUpgrade(captured: Capture, target: Target, artifact: RustDeviceArtifact): void {
  const { row } = target;
  const config = { ...target.config, https_runtime_artifact_digest: artifact.digest,
    https_runtime_device_sha256: artifact.deviceSha256, https_runtime_protocol_version: DEVICE_PROTOCOL_VERSION };
  const result = getDb().prepare(`UPDATE devices SET config=?, updated_at=? WHERE id=? AND owner_user_id=? AND device_id=?
    AND type='http' AND enabled=1 AND base_url=? AND headers=? AND config=? AND created_at=? AND updated_at=?`)
    .run(JSON.stringify(config), new Date().toISOString(), row.id, captured.owner, row.device_id, target.endpoint,
      row.headers, row.config, row.created_at, row.updated_at);
  if (result.changes !== 1) throw changed();
}

/** Facts the Rust installer owns. Uninstall removes exactly these, leaving the SSH address for a reinstall. */
const uninstallStrips = ["https_installed", "https_runtime_mode", "https_runtime_implementation",
  "https_runtime_artifact_digest", "https_runtime_device_sha256", "https_runtime_protocol_version",
  "https_autostart", "https_install_root", "tls_ca_pem"] as const;

/**
 * Return the record to "no Runtime here": the installation facts go, the SSH address and install location
 * stay so the card can offer a reinstall without asking for the host again. The row itself is the caller's
 * to delete — the contract says so — so this only strips what the device no longer has.
 */
function saveUninstall(captured: Capture, target: Target): void {
  const { row } = target;
  const config: Record<string, unknown> = { ...target.config };
  for (const key of uninstallStrips) delete config[key];
  const result = getDb().prepare(`UPDATE devices SET config=?, updated_at=? WHERE id=? AND owner_user_id=? AND device_id=?
    AND type='http' AND enabled=1 AND base_url=? AND headers=? AND config=? AND created_at=? AND updated_at=?`)
    .run(JSON.stringify(config), new Date().toISOString(), row.id, captured.owner, row.device_id, target.endpoint,
      row.headers, row.config, row.created_at, row.updated_at);
  if (result.changes !== 1) throw changed();
}

function currentDetail(captured: Capture, target: Target): DeviceDetail {
  const { row } = target;
  const detail = resolveDeviceForEngine(row.device_id, captured.owner);
  if (!detail?.installedHttps || detail.httpRow?.rowId !== row.id || detail.httpRow.config !== row.config
      || detail.httpRow.headers !== row.headers || detail.endpoints?.base_url !== target.endpoint) throw changed();
  return detail;
}

function runtimeCredentialDigest(detail: DeviceDetail): string {
  try {
    const token = httpCredentialForDevice(detail);
    if (!token) throw new Error();
    return createHash("sha256").update(token).digest("hex");
  } catch {
    throw new StartError("DEVICE_TOKEN_UNAVAILABLE", 503, "The saved HTTPS Device Runtime token could not be verified");
  }
}

/**
 * The credential a start or an upgrade confirms a Runtime with: the saved token, opened from the sealed
 * store for this one call, and the validated CA the probe trusts.
 *
 * It is required, not optional. The confirmation asks the Runtime whether it honours the saved token, and
 * a start that skipped that question would be a start nobody confirmed. So a token that cannot be
 * opened is reported here as unavailable rather than gone without.
 *
 * The token exists in memory for the length of that one call and is dropped afterwards. It is never
 * written down: not to a log, not to an error, not to the catalogue, and not to the host, which is
 * handed only its SHA-256.
 */
function runtimeCredential(detail: DeviceDetail, ca: { pem: string }): RustManualRuntimeCredential {
  const token = httpCredentialForDevice(detail);
  if (!token) throw new StartError("DEVICE_TOKEN_UNAVAILABLE", 503, "The saved HTTPS Device Runtime token could not be verified");
  return { token, caPem: ca.pem };
}

function availableRuntimeOrigin(target: Target): string {
  const origin = new URL(target.endpoint).origin;
  if (isHttpsRuntimeReserved(target.row.device_id, origin)) {
    throw new StartError("SSH_DEVICE_INSTALL_IN_PROGRESS", 409, "Another Runtime action is in progress", true);
  }
  return origin;
}

/**
 * The verified Rust Device package a Rust installation is managed with, and only the one it was installed
 * from. The Rust management CLI runs the package's own executable, so a different archive would manage the
 * Runtime with a program the installation never recorded. A mismatch is refused by name: the caller is told
 * the package differs from the record and must upgrade explicitly, never silently substituted.
 * A build without the package is refused by name too, before SSH.
 */
async function rustArtifactFor(platform: ReturnType<typeof assertSshDeviceHost>, expectedDigest?: string): Promise<RustDeviceArtifact> {
  const directory = platform.rustArtifactDirectory;
  if (!directory) {
    throw new StartError("SSH_DEVICE_ARTIFACT_UNAVAILABLE", 503, "The bundled Rust Device Runtime is unavailable", false);
  }
  const artifact = await sshOperation(() => readRustDeviceArtifact(directory, true), "SSH_DEVICE_ARTIFACT_UNAVAILABLE");
  if (expectedDigest !== undefined && artifact.digest !== expectedDigest) {
    throw new StartError("SSH_DEVICE_RUNTIME_ARTIFACT_MISMATCH", 409,
      "The bundled Rust Device Runtime differs from the one this HTTPS Runtime was installed from. Upgrade it explicitly", false);
  }
  return artifact;
}

const managementFailureCode: Record<Operation, string> = {
  start: "SSH_DEVICE_RUNTIME_START_FAILED",
  upgrade: "SSH_DEVICE_RUNTIME_UPGRADE_FAILED",
  stop: "SSH_DEVICE_RUNTIME_STOP_FAILED",
  uninstall: "SSH_DEVICE_RUNTIME_UNINSTALL_FAILED",
};

/** Requires the mounting owner to capture an explicit, authorized Engine connection for both routes. */
export function createHttpsDeviceStartRouter(): Router {
  const router = Router();
  const confirmations = new Map<string, Confirmation>();
  const checks = new Set<string>(), starts = new Set<string>();

  const busy = (key: string, count: number, limit: number) => {
    if (checks.has(key) || starts.has(key)) throw new StartError("HTTPS_START_BUSY", 409, "Another SSH action is in progress for this device", true);
    if (count >= limit) throw new StartError("HTTPS_START_BUSY", 503, "Too many HTTPS Runtime SSH actions are in progress", true);
  };
  const prune = () => {
    for (const [key, confirmation] of confirmations) if (confirmation.expiresAt <= Date.now()) confirmations.delete(key);
  };
  const handle = (work: (req: Request) => Promise<unknown>) => async (req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    try { res.json(await work(req)); }
    catch (error) {
      const safe = error instanceof StartError || error instanceof EngineContextError ? error
        : codeOf(error) === "UNAUTHORIZED" ? new StartError("UNAUTHORIZED", 401, "The current product sign-in expired")
          : new StartError("HTTPS_START_FAILED", 502, "Could not complete the HTTPS Device Runtime action", true);
      // Only a StartError carries what the remote said; an Engine context refusal is about this side.
      const detail = safe instanceof StartError ? safe.detail : undefined;
      // The outcome is logged so a failure can be diagnosed afterwards. Never the request, the password, or
      // the remote's raw output — only the code, the status, and the short diagnosis the caller already sees.
      console.warn("[https-device-start-failed]", JSON.stringify({ status: safe.status, code: safe.code, ...(detail ? { detail } : {}) }));
      res.status(safe.status).json({ code: safe.code, error: safe.message, retryable: safe.retryable,
        ...(detail ? { detail } : {}) });
    }
  };

  router.post("/https-start/check-host", handle(async req => {
    const body = input(req.body, ["id", "connection_id", "expected_updated_at", "expected_connection_revision"], ["action"]);
    const operation = operationFor(body);
    const { expected_updated_at: expectedUpdatedAt, expected_connection_revision: expectedConnectionRevision } = body;
    if (typeof expectedUpdatedAt !== "string" || !expectedUpdatedAt
        || typeof expectedConnectionRevision !== "string" || !expectedConnectionRevision) throw invalid();
    const captured = capture(body), { key } = captured;
    await captured.assertCurrent();
    if (expectedConnectionRevision !== captured.connectionRevision) {
      throw new EngineContextError("ENGINE_CONTEXT_STALE", "The selected Engine connection changed before the device check");
    }
    const target = readTarget(captured, expectedUpdatedAt);
    assertOperationSupported(target);
    // Judged before the host is asked anything, so a record that cannot name its package is refused here
    // rather than after a platform check, a connection or a password.
    if (operation === "start" || operation === "upgrade") installedPackageFor(target, operation);
    savedCa(target);
    prune();
    busy(key, checks.size, maxChecks);
    availableRuntimeOrigin(target);
    if (!confirmations.has(key) && confirmations.size + checks.size >= maxConfirmations) {
      throw new StartError("HTTPS_START_BUSY", 503, "Too many active SSH host confirmations", true);
    }
    confirmations.delete(key);
    checks.add(key);
    try {
      const platform = await sshOperation(assertSshDeviceHost, "SSH_DEVICE_UNSUPPORTED");
      // Only a start needs the local package to be the one the device was installed from. A stop or an
      // uninstall is carried out by the binary already on the device, so a newer bundled package must not
      // block removing or stopping an older installation.
      const artifact = await rustArtifactFor(platform, operation === "start" ? installedPackageFor(target, "start").artifactDigest : undefined);
      const upgradeArtifact = operation === "upgrade" ? { digest: artifact.digest, deviceSha256: artifact.deviceSha256 } : undefined;
      await assertTargetCurrent(captured, target);
      const confirmation: Confirmation = { id: randomUUID(), engine: captured.engine, snapshot: target.snapshot,
        operation, upgradeArtifact, expiresAt: Date.now() + confirmationTtl };
      confirmations.set(key, confirmation);
      const { host, port, host_key_fingerprint: fingerprint } = target.management;
      const result: HttpsDeviceStartHostCheckResult = { confirmation_id: confirmation.id, host, port, fingerprint, trusted: true,
        ...(hasSshPassword(captured.owner, { host, port, username: target.management.username }) ? { password_remembered: true as const } : {}) };
      return result;
    } finally { checks.delete(key); }
  }));

  router.post("/https-start", handle(async (req): Promise<HttpsDeviceStartResult> => {
    const body = input(req.body, ["id", "connection_id", "confirmation_id"], ["password", "action", "remember_password"]);
    let supplied = body.password;
    const wantsRemember = body.remember_password === true;
    delete body.password; delete body.remember_password;
    const { confirmation_id: confirmationId } = body;
    if (typeof confirmationId !== "string" || !uuid.test(confirmationId) || (supplied !== undefined
        && (typeof supplied !== "string" || !supplied.length || Buffer.byteLength(supplied) > 8192))) throw invalid();
    const operation = operationFor(body);
    const captured = capture(body), { key } = captured;
    await captured.assertCurrent();
    const target = readTarget(captured);
    assertOperationSupported(target);
    // The same judgement the host check made, repeated on this request: the record may have changed in between,
    // and it is read before a password is asked for or a connection is opened.
    if (operation === "start" || operation === "upgrade") installedPackageFor(target, operation);
    const { row, manual } = target;
    // A remembered password stands in for an omitted one, for the saved account this device is managed through.
    const account: SshDeviceAddress = { host: target.management.host, port: target.management.port, username: target.management.username };
    if (supplied === undefined) supplied = recalledSshPassword(captured.owner, account);
    if (typeof supplied !== "string" || !supplied.length || Buffer.byteLength(supplied) > 8192) {
      throw new StartError("SSH_DEVICE_AUTH_REQUIRED", ...sshErrors.SSH_DEVICE_AUTH_REQUIRED);
    }
    let password = supplied;
    supplied = undefined;
    busy(key, starts.size, maxStarts);
    prune();
    const confirmation = confirmations.get(key);
    if (!confirmation || confirmation.id !== confirmationId.toLowerCase() || confirmation.engine !== captured.engine
        || confirmation.snapshot !== target.snapshot || confirmation.operation !== operation) throw expired();
    const ca = savedCa(target);
    const caSha256 = ca.fingerprint.replaceAll(":", "").toLowerCase();
    const detail = currentDetail(captured, target);
    const release = reserveHttpsRuntime([row.device_id], availableRuntimeOrigin(target));
    // Consume the confirmation before SSH login, binding the authorized action to one attempt.
    confirmations.delete(key);
    starts.add(key);
    const controller = new AbortController();
    const fence = () => assertTargetCurrent(captured, target);
    const receipt = { id: row.id, device_id: row.device_id };
    let upgrade: { artifact: RustDeviceArtifact; running: boolean } | undefined;
    // What an uninstall took off the host, reported to the caller as it happened.
    let uninstall: Awaited<ReturnType<typeof uninstallRustManualHttpsRuntime>> | undefined;
    // The Engine and product must both reach the instance proven by the Rust management command.
    let rustInstance: string | undefined;
    try {
      try {
        const platform = await sshOperation(assertSshDeviceHost, "SSH_DEVICE_UNSUPPORTED");
        const upgradeArtifact = confirmation.upgradeArtifact;
        if (operation === "upgrade" && !upgradeArtifact) throw expired();
        const rustTarget = await rustArtifactFor(platform,
          operation === "upgrade" ? upgradeArtifact?.digest : operation === "start" ? installedPackageFor(target, "start").artifactDigest : undefined);
        if (upgradeArtifact && rustTarget.deviceSha256 !== upgradeArtifact.deviceSha256) {
          throw new StartError("SSH_DEVICE_RUNTIME_ARTIFACT_MISMATCH", 409,
            "The bundled Rust Device executable changed after host confirmation. Check the host again", false);
        }
        const { management } = target;
        const host = await dialHostFor(management);
        await fence();
        validateAddress(sshOrigin(host, management.port));
        if (confirmation.expiresAt <= Date.now()) throw expired();
        const secret = password as string;
        const pending = sshOperation(() => connectSsh({ ...management, host }, secret, controller.signal), "SSH_DEVICE_CONNECT_FAILED");
        password = "";
        const ssh = await pending;
        await fence();
        // The host accepted this password, so it is the one worth keeping for the next start, stop or upgrade.
        // A remembered one that was used is not re-remembered: its own clock keeps running.
        if (wantsRemember && sshPasswordRememberable(account.username)) rememberSshPassword(captured.owner, account, secret);
        if (confirmation.expiresAt <= Date.now()) throw expired();
        const { endpointHost, endpointPort } = target;
        const fallback = managementFailureCode[operation];
        const config = { deviceId: row.device_id, root: manual.root, endpointHost, port: endpointPort,
          caSha256, tokenSha256: runtimeCredentialDigest(detail),
          // A root Runtime exists only because the user accepted the risk at install time; its management
          // operations inherit that acceptance, or every later start/stop/upgrade would be refused again.
          ...(target.management.username === "root" ? { acceptRootRisk: true } : {}) };
        if (operation === "start") {
          const proof = await sshOperation(() => startRustManualHttpsRuntime(ssh, rustTarget, config, runtimeCredential(detail, ca)), fallback);
          if (proof?.deviceId !== row.device_id || typeof proof.runtimeInstanceId !== "string" || !proof.runtimeInstanceId
              || proof.protocolVersion !== DEVICE_PROTOCOL_VERSION) {
            throw new StartError("SSH_DEVICE_RUNTIME_START_UNCONFIRMED", ...sshErrors.SSH_DEVICE_RUNTIME_START_UNCONFIRMED);
          }
          rustInstance = proof.runtimeInstanceId;
        } else if (operation === "upgrade") {
          // The package being left, by the two digests the host switches on. The protocol version is not passed
          // on: the host never reads it, and a record from before pairing has none.
          const { artifactDigest, deviceSha256 } = installedPackageFor(target, "upgrade");
          const previous = { artifactDigest, deviceSha256 };
          await sshOperation(() => target.management.username === "root"
            ? uploadRustRuntime(ssh, rustTarget, { acceptRootRisk: true })
            : uploadRustRuntime(ssh, rustTarget), fallback);
          await fence();
          const result = await sshOperation(() => upgradeRustManualHttpsRuntime(ssh, rustTarget, config,
            previous, runtimeCredential(detail, ca)), fallback);
          upgrade = { artifact: rustTarget, running: result.running };
          if (result.running) rustInstance = result.proof.runtimeInstanceId;
        } else if (operation === "uninstall") {
          uninstall = await sshOperation(() => uninstallRustManualHttpsRuntime(ssh, rustTarget, config), fallback);
        } else {
          await sshOperation(() => stopRustManualHttpsRuntime(ssh, rustTarget, config), fallback);
        }
      } finally { controller.abort(); }
      await fence();
      if (upgrade && !upgrade.running) {
        saveUpgrade(captured, target, upgrade.artifact);
        return { ...receipt, updated: true, running: false };
      }
      if (operation === "stop") return { ...receipt, stopped: true };
      if (operation === "uninstall") {
        const removed = uninstall ?? { packages: 0, privateDirectory: false };
        saveUninstall(captured, target);
        return { id: row.id, device_id: row.device_id, uninstalled: true as const, removed };
      }
      const verified = await probeEngineHostedDevice(detail);
      await fence();
      const ready = verified.online && verified.device_id === row.device_id && verified.capabilities?.device_id === row.device_id
        && typeof verified.capabilities?.shell === "string" && verified.capabilities.shell.trim().length > 0;
      if (!ready) {
        if (operation === "upgrade") {
          throw new StartError("HTTPS_UPGRADE_ENGINE_UNVERIFIED", 502, "The Runtime was updated, but the selected Engine could not verify its HTTPS connection", true);
        }
        if (verified.error_code === "DEVICE_TLS_VERIFICATION_FAILED") {
          throw new StartError("DEVICE_TLS_VERIFICATION_FAILED", 502, "The Engine could not verify the HTTPS Device Runtime certificate");
        }
        if (verified.error_code === "DEVICE_PROTOCOL_INCOMPATIBLE") {
          throw new StartError("DEVICE_PROTOCOL_INCOMPATIBLE", 409, "The HTTPS Device Runtime protocol does not match this version of Anywhere");
        }
        throw unreachable();
      }
      // A Rust start must reach the very instance its management command proved it started. An Engine probe that answers
      // with another instance — an older Runtime still holding the port, or a restart racing this request — proves nothing
      // about the start that was requested, so it is reported as unverified rather than as success.
      const engineInstance = verified.capabilities?.runtime_instance_id;
      if (rustInstance !== undefined && engineInstance !== rustInstance) {
        if (operation === "upgrade") {
          throw new StartError("HTTPS_UPGRADE_ENGINE_UNVERIFIED", 502, "The selected Engine could not verify the upgraded HTTPS Runtime instance", true);
        }
        throw unreachable();
      }
      if (manual || operation === "upgrade") {
        // File browsing goes straight from Anywhere to the HTTPS Runtime. A successful Engine probe alone cannot prove that path works.
        try {
          const root = requireDeviceDataRoot(detail);
          const runtimeInstanceId = rustInstance ?? (typeof engineInstance === "string" ? engineInstance : undefined);
          if (typeof runtimeInstanceId !== "string") throw new Error();
          const device = await connectProductDevice(row.device_id, captured.owner, root, {
            authorizationContextId: captured.requestId, timeoutMs: 8_000,
            expectedIdentity: { stableDeviceId: row.device_id, runtimeInstanceId },
          });
          await fence();
          await device.files.list(root);
        } catch {
          if (operation === "upgrade") {
            throw new StartError("HTTPS_UPGRADE_DIRECTORY_UNAVAILABLE", 502, "The Runtime was updated, but Anywhere could not verify its configured data directory", true);
          }
          throw new StartError("HTTPS_START_DIRECTORY_UNAVAILABLE", 502, "The Runtime started, but Anywhere could not verify its configured data directory", true);
        } finally { await fence(); }
      }
      if (upgrade) {
        saveUpgrade(captured, target, upgrade.artifact);
        return { ...receipt, updated: true, running: true };
      }
      return { ...receipt, started: true };
    } catch (error) {
      // A password the host refused is not kept: the account's password has changed, and a stale one would only
      // keep failing on the user's behalf.
      if (codeOf(error) === "SSH_DEVICE_AUTH_REQUIRED") forgetSshPassword(captured.owner, account);
      throw error;
    } finally {
      password = "";
      starts.delete(key);
      release();
    }
  }));
  return router;
}
