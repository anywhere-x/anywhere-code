import { createHash, randomBytes, randomUUID } from "node:crypto";
import { isIPv6 } from "node:net";
import { Router, type Request, type Response } from "express";
import { EngineError, TransportError } from "@anywhere-x/engine-sdk";
import { DEVICE_PROTOCOL_VERSION } from "@anywhere-x/device-protocol";
import type { Client } from "ssh2";
import type { HttpsDeviceCreateAccountResult, HttpsDeviceHostCheckResult, HttpsDeviceInstallResult } from "../../../contracts/device-catalog";
import { resolveRequestUserId } from "../middleware/auth";
import { productConfig } from "../config";
import { getDb } from "../db";
import { normalizeSshRootConfig } from "../services/device-data-root";
import { deploymentDevice } from "../services/device-resolver";
import { checkDeviceBaseUrl } from "../services/device-url";
import { EngineContextError } from "../services/engine/context";
import { currentEngineRequest } from "../services/engine/request-context";
import { installedHttpsCa, isHttpsInstallRoot, isStoredHttpDeviceToken,
  prepareHttpDeviceToken, readManualHttpsRuntimeConfig, readRustHttpsRuntimeConfig } from "../services/http-device-config";
import { normalizeSshDeviceConfig, publicSshDeviceAddress } from "../services/ssh-device-config";
import { assertSshDeviceHost } from "../services/ssh-device-host";
import { forgetSshPassword, hasSshPassword, recalledSshPassword, rememberSshPassword, sshPasswordRememberable } from "../services/ssh-password-memory";
import { connectSsh, createRustRuntimeAccount, httpsPortHolder, installRustManualHttpsRuntime, probeSshHostFingerprint,
  readRustDeviceArtifact, suggestHttpsPort, uploadRustRuntime,
  validRuntimeAccountName, type RustDeviceArtifact, type RustManualHttpsInstallInput, type RustManualHttpsInstallation } from "../services/ssh-device-transport";
import type { SshDeviceAddress } from "../services/ssh-device-config";

const confirmationTtl = 120_000;
const maxConfirmations = 256;
const maxChecks = 64;
const maxInstalls = 8;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

class InstallError extends Error {
  /** `detail` is what the remote said when it refused, shown beside the message and never branched on. */
  constructor(readonly code: string, readonly status: number, message: string, readonly retryable = false,
    readonly detail?: string) { super(message); }
}
const invalid = () => new InstallError("HTTPS_INSTALL_INVALID_INPUT", 400, "Enter valid HTTPS installation settings and request identity");
const conflict = () => new InstallError("HTTPS_INSTALL_REQUEST_CONFLICT", 409, "This installation request already belongs to a different device, target, or Engine");
const expired = () => new InstallError("HTTPS_INSTALL_CONFIRMATION_EXPIRED", 409, "Check and confirm the SSH host again before installing", true);
const busy = () => new InstallError("HTTPS_INSTALL_BUSY", 503, "Too many HTTPS installations or host checks are in progress", true);
const badReceipt = () => new InstallError("HTTPS_INSTALL_INVALID_RECEIPT", 502, "The installed Device Runtime returned an invalid receipt", true);

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function input(body: unknown, fields: readonly string[], optional: readonly string[] = []): Record<string, unknown> {
  if (!record(body) || Object.keys(body).some(key => !fields.includes(key) && !optional.includes(key))
      || fields.some(key => !Object.hasOwn(body, key))) throw invalid();
  return body;
}
function requestIdentity(body: Record<string, unknown>) {
  const { connection_id: connectionId, request_id: rawRequestId } = body;
  if (typeof connectionId !== "string" || !/^[!-~]{1,128}$/.test(connectionId) || typeof rawRequestId !== "string" || !uuid.test(rawRequestId)) throw invalid();
  return { connectionId, rawRequestId, requestId: rawRequestId.toLowerCase() };
}
function parseTarget(body: Record<string, unknown>) {
  const { name, https_port: port, root_path: root } = body;
  if (typeof name !== "string" || !name.trim() || name.length > 256 || /\p{Cc}/u.test(name)
      || typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65535
      || typeof root !== "string" || Buffer.byteLength(root) > 4096) throw invalid();
  const address = publicSshDeviceAddress(normalizeSshDeviceConfig(input(body.ssh, ["host", "port", "username"])));
  let endpoint: URL;
  try { endpoint = new URL(`https://${isIPv6(address.host) ? `[${address.host}]` : address.host}:${port}`); }
  catch { throw invalid(); }
  const endpointHost = endpoint.hostname.replace(/^\[|\]$/g, "");
  // SSH and the certificate must refer to the same host. Reject non-canonical numeric hostname spellings.
  if (!isIPv6(address.host) && address.host !== endpointHost) throw invalid();
  address.host = endpointHost;
  const addressError = checkDeviceBaseUrl(endpoint.origin);
  if (addressError) throw new InstallError("HTTPS_INSTALL_HOST_DENIED", 400, addressError);
  return { address, endpointHost, port, baseUrl: endpoint.origin, root: normalizeSshRootConfig(root), name: name.trim() };
}
type Target = ReturnType<typeof parseTarget>;

function digest(purpose: string, value: unknown): string {
  return createHash("sha256").update(`anywhere/https-install/${purpose}\0`).update(JSON.stringify(value)).digest("base64url");
}
function capture({ connectionId, rawRequestId, requestId }: ReturnType<typeof requestIdentity>) {
  const scope = currentEngineRequest();
  const context = scope?.context;
  if (!scope || !context || !scope.assertPrincipalCurrent || context.target.scope !== "new_session"
      || context.target.window_id !== "device-https-install" || context.request_id !== rawRequestId
      || context.connection.connection_id !== connectionId) {
    throw new InstallError("ENGINE_CONTEXT_REQUIRED", 409, "Select an authorized Engine connection for HTTPS installation");
  }
  const { owner_user_id: owner, authentication_mode: mode } = scope.principal;
  const connection = context.connection;
  const assertEngine = () => {
    if (connection.owner_user_id !== owner || context.principal.owner_user_id !== owner || context.principal.authentication_mode !== mode) {
      throw new InstallError("ENGINE_OWNER_MISMATCH", 403, "The captured Engine connection does not belong to the current account");
    }
    scope.clients.assert(context);
    if (connection.kind === "manual_remote" && !connection.configuration_sharing_allowed) {
      throw new InstallError("ENGINE_RESOURCE_SHARING_REQUIRED", 403, "Authorize configuration sharing with the selected Engine before installing");
    }
  };
  const assertCurrent = async () => {
    assertEngine();
    await scope.assertPrincipalCurrent!();
    assertEngine();
  };
  // The principal epoch is per HTTP request. The owner and the exact connection generation bind both steps.
  const snapshot = digest("confirmation", [owner, mode, connectionId, connection.kind, connection.endpoint,
    connection.product_id, connection.connection_revision, connection.product_auth_version, connection.product_key_version,
    connection.credential_ref, connection.engine_subject, connection.transport_key_revision, connection.configuration_sharing_allowed]);
  return { context, owner, requestId, connectionId, snapshot, assertEngine, assertCurrent,
    key: JSON.stringify([owner, requestId]), deviceId: digest("device", [owner, requestId]).slice(0, 12) };
}
type Capture = ReturnType<typeof capture>;

function targetHash(capture: Capture, target: Target): string {
  const { kind, endpoint, product_id, engine_subject } = capture.context.connection;
  // Preserve the exact hash of existing Rust new-install receipts.
  return digest("target", [kind, endpoint, product_id, engine_subject, capture.connectionId,
    target.address, target.baseUrl, target.root, target.name, null, null]);
}
type Receipt = HttpsDeviceInstallResult;
interface Installation { target: Target; targetHash: string; snapshot: string }
interface InstalledRuntime extends RustManualHttpsInstallation {
  deviceSha256: string;
  protocolVersion: number;
}
interface Confirmation extends Installation {
  id: string;
  fingerprint: string;
  expiresAt: number;
  savedRowId?: string;
  /** The credential issued to the installer once for this confirmation. */
  token?: string;
  /** The remote installation receipt is kept so a retry can save it without reinstalling. */
  installed?: InstalledRuntime;
}
function tokenFor(confirmation: Confirmation): string {
  confirmation.token ??= `dc1_${randomBytes(32).toString("base64url")}`;
  return confirmation.token;
}

export const rustHttpsTransport = {
  /** Publish the verified Rust package, then install a manual Runtime. The token travels only over SSH stdin. */
  install: async (ssh: Client, artifact: RustDeviceArtifact, input: RustManualHttpsInstallInput): Promise<RustManualHttpsInstallation> => {
    await (input.acceptRootRisk === true ? uploadRustRuntime(ssh, artifact, { acceptRootRisk: true }) : uploadRustRuntime(ssh, artifact));
    return installRustManualHttpsRuntime(ssh, artifact, input);
  },
};
interface DeviceRow { id: string; owner_user_id: string; device_id: string; type: string; base_url: string; headers: string; config: string; enabled: number }
const deviceColumns = "id,owner_user_id,device_id,type,base_url,headers,config,enabled";

function assertInstallRequestRow(capture: Capture, rowId?: string): void {
  // Only the deterministic device ID can supply the receipt for this request.
  const matches = getDb().prepare<[string, string], { id: string }>(`SELECT id FROM devices WHERE owner_user_id=?
    AND CASE WHEN json_valid(config) THEN json_extract(config, '$.https_install_request_id') END=? LIMIT 2`)
    .all(capture.owner, capture.requestId);
  if (matches.length > 1 || (matches.length === 1 && matches[0].id !== rowId)) throw conflict();
}

function savedReceipt(capture: Capture, installation: Installation, expectedRowId?: string): Receipt | undefined {
  if (deploymentDevice(capture.deviceId)) throw conflict();
  const row = getDb().prepare<[string], DeviceRow>(`SELECT ${deviceColumns} FROM devices WHERE device_id=?`).get(capture.deviceId);
  assertInstallRequestRow(capture, row?.id);
  if (!row) {
    if (expectedRowId) throw conflict();
    return undefined;
  }
  // device_id is globally unique. Never adopt a row just because its short ID collided.
  if (row.owner_user_id !== capture.owner || row.type !== "http" || !row.enabled || row.base_url !== installation.target.baseUrl
      || (expectedRowId && row.id !== expectedRowId) || !isStoredHttpDeviceToken(row.headers)) throw conflict();
  let config: unknown;
  try { config = JSON.parse(row.config); } catch { throw conflict(); }
  if (!record(config) || typeof config.root_path !== "string" || typeof config.tls_ca_pem !== "string"
      || !readManualHttpsRuntimeConfig(config) || !readRustHttpsRuntimeConfig(config)
      || config.https_install_request_id !== capture.requestId || config.https_install_connection_id !== capture.connectionId
      || config.https_install_target_hash !== installation.targetHash) throw conflict();
  return { id: row.id, device_id: row.device_id, created: true };
}

function httpsOrigin(address: string | null | undefined): string | undefined {
  const parsed = address && URL.parse(address);
  return parsed && parsed.protocol === "https:" ? parsed.origin : undefined;
}

const reservedIds = new Set<string>();
const reservedOrigins = new Set<string>();
export function isHttpsRuntimeReserved(deviceId?: string, address?: string | null): boolean {
  const origin = httpsOrigin(address);
  return (!!deviceId && reservedIds.has(deviceId)) || (!!origin && reservedOrigins.has(origin));
}

export function reserveHttpsRuntime(deviceIds: readonly string[], origin: string): () => void {
  if (deviceIds.some(id => isHttpsRuntimeReserved(id, origin))) throw busy();
  for (const id of deviceIds) reservedIds.add(id);
  reservedOrigins.add(origin);
  return () => {
    for (const id of deviceIds) reservedIds.delete(id);
    reservedOrigins.delete(origin);
  };
}

/**
 * What already answers on the HTTPS port, named, with a port the user can take instead.
 *
 * WHY WHILE THE FORM IS OPEN. Discovering a taken port after a failed installation leaves the user with an
 * error and no next step. Here the answer arrives before anything is installed, so the fix is to edit a field.
 *
 * WHY IT MAY BE SILENT. Looking needs a signed-in session. Without a remembered password this returns
 * nothing: a port nobody could look at is not evidence of a conflict, and demanding a password merely to
 * check would make checking harder than installing.
 */
async function httpsPortConflict(owner: string, address: SshDeviceAddress, fingerprint: string, port: number):
Promise<{ holder: string; suggested_port?: number } | undefined> {
  const password = recalledSshPassword(owner, address);
  if (!password) return undefined;
  const controller = new AbortController();
  try {
    const ssh = await connectSsh({ ...address, host_key_fingerprint: fingerprint }, password, controller.signal);
    try {
      const holder = await httpsPortHolder(ssh, port);
      if (!holder) return undefined;
      const suggested_port = await suggestHttpsPort(ssh, port).catch(() => undefined);
      return { holder, ...(suggested_port ? { suggested_port } : {}) };
    } finally { controller.abort(); }
  } catch {
    // The port is a courtesy when it can be read. A session that closes, a password that expired, a host that
    // cannot answer: none of them is a reason to fail a host check that was otherwise complete.
    return undefined;
  }
}

function assertRuntimeNotRegistered(deviceId: string, address: string): void {
  const db = getDb();
  // A manually added HTTP(S) row can address the same service under a different product ID.
  const endpoints = db.prepare<[], { base_url: string }>("SELECT base_url FROM devices WHERE type='http' AND base_url IS NOT NULL").all();
  const claimed = db.prepare<[string], { id: string }>("SELECT id FROM devices WHERE device_id=?").get(deviceId);
  if (deploymentDevice(deviceId) || claimed || endpoints.some(row => httpsOrigin(row.base_url) === address)
      || productConfig.deviceInstances.some(definition => definition.type === "http" && httpsOrigin(definition.endpoints?.base_url) === address)) {
    throw new InstallError("HTTPS_INSTALL_RUNTIME_REGISTERED", 409, "This Runtime or HTTPS endpoint is already registered in Anywhere");
  }
}

function assertSameInstallation(expected: Installation, received: Installation): void {
  if (expected.snapshot !== received.snapshot) throw expired();
  if (expected.targetHash !== received.targetHash) throw conflict();
}

type InstallStep = "check_host" | "install";

function safeError(res: Response, step: InstallStep, error: unknown): void {
  // What the remote said, when it said anything, travels with the refusal: an exit code names the rule that
  // was broken, and only the remote's own words name the input that broke it. Shown, never branched on.
  const detail = typeof (error as { detail?: unknown })?.detail === "string" ? (error as { detail: string }).detail : undefined;
  const send = (status: number, code: string, message: string, retryable: boolean) => {
    // Desktop logs need the outcome, never the request, exception text, or SSH output.
    console.warn("[https-device-install-failed]", JSON.stringify({ step, status, code }));
    res.status(status).json({ code, error: message, retryable, ...(detail ? { detail } : {}) });
  };
  if (error instanceof InstallError || error instanceof EngineContextError) {
    send(error.status, error.code, error.message, error.retryable);
    return;
  }
  // Remote exception details, stdout, token material and unexpected error codes never reach the caller.
  const errors: Readonly<Record<string, [number, string, boolean]>> = {
    INVALID_ARGUMENT: [400, "Enter valid SSH settings and a Linux device root", false],
    UNAUTHORIZED: [401, "The current product sign-in expired", false],
    SSH_DEVICE_UNSUPPORTED: [409, "HTTPS installation requires a Anywhere Desktop host with a bundled Device Runtime", false],
    SSH_DEVICE_ARTIFACT_UNAVAILABLE: [503, "The bundled Linux Device Runtime is unavailable", false],
    SSH_DEVICE_ARTIFACT_INCOMPATIBLE: [409, "The bundled Linux Device Runtime does not match this version of Anywhere", false],
    DEVICE_PROTOCOL_INCOMPATIBLE: [409, "The HTTPS Device Runtime protocol does not match this version of Anywhere", false],
    DEVICE_PROTOCOL_TOO_OLD: [409, "The HTTPS Device Runtime protocol does not match this version of Anywhere", false],
    SSH_DEVICE_TARGET_UNSUPPORTED: [422, "The target does not meet the Linux x64 Device Runtime requirements", false],
    SSH_DEVICE_AUTH_REQUIRED: [403, "The SSH target rejected password authentication", false],
    SSH_DEVICE_HOST_KEY_MISMATCH: [403, "The SSH host key changed. Confirm the host again", false],
    SSH_DEVICE_HANDSHAKE_FAILED: [502, "Could not complete the SSH handshake", true],
    SSH_DEVICE_CONNECT_FAILED: [502, "Could not connect to the SSH target", true],
    SSH_DEVICE_REMOTE_EXEC_FAILED: [502, "Could not run the Device Runtime installer on the SSH target", true],
    SSH_DEVICE_RUNTIME_PREREQUISITES_UNAVAILABLE: [422, "HTTPS Runtime installation requires a non-root Linux account and the required system tools", false],
    SSH_DEVICE_ACCOUNT_ROOT: [422, "The Runtime never runs as root. Create a dedicated account for it", false],
    SSH_DEVICE_ACCOUNT_TOOLS_UNAVAILABLE: [422, "The host cannot create an account: useradd or chpasswd is missing", false],
    SSH_DEVICE_ACCOUNT_EXISTS: [409, "An account with this name already exists on the host. Choose another name", false],
    SSH_DEVICE_ACCOUNT_UNVERIFIED: [409, "The account was created but could not be verified on the host", false],
    SSH_DEVICE_ACCOUNT_CREATE_FAILED: [422, "The host refused to create the account", false],
    SSH_DEVICE_RUST_ARTIFACT_UNAVAILABLE: [409, "The bundled Linux Device Runtime could not be transferred to the device", false],
    SSH_DEVICE_RUST_ARTIFACT_REJECTED: [409, "The bundled Linux Device Runtime package could not be verified on the device", false],
    SSH_DEVICE_SYSTEMD_USER_UNAVAILABLE: [422, "The saved SSH account requires an active systemd user manager and linger for boot settings", false],
    SSH_DEVICE_REMOTE_ROOT_INVALID: [422, "The remote device root is inaccessible, unwritable, or reserved", false],
    SSH_DEVICE_RUNTIME_STORAGE_UNSAFE: [422, "Choose a data root the SSH account can create or use. Anywhere creates missing directories. An existing Runtime directory must be private and owned by the SSH account", false],
    SSH_DEVICE_INSTALL_PATH_UNSAFE: [422, "Ask the device administrator to check ownership and permissions on the systemd user manager's actual unit search paths for this SSH account", false],
    SSH_DEVICE_SYSTEMD_REGISTRY_UNAVAILABLE: [422, "The systemd user manager has no verified persistent unit directory writable by this SSH account", false],
    SSH_DEVICE_INSTALL_ARTIFACT_CONFLICT: [409, "The cached Runtime package on the target could not be verified", false],
    SSH_DEVICE_INSTALL_CONFLICT: [409, "The Runtime installation or systemd user unit failed verification", false],
    SSH_DEVICE_RUNTIME_EXISTING_AMBIGUOUS: [409, "Multiple existing Runtime instances match this HTTPS endpoint", false],
    SSH_DEVICE_RUNTIME_EXISTING_UNVERIFIED: [409, "The existing Runtime or its systemd user units could not be verified", false],
    SSH_DEVICE_RUNTIME_LEGACY_LAYOUT_IN_USE: [409, "This SSH account has older Runtimes. Update the Runtime on those devices first, or use a different SSH account for installation.", false],
    SSH_DEVICE_RUNTIME_PORT_IN_USE: [409, "The target HTTPS port is already in use", false],
    SSH_DEVICE_INSTALL_IN_PROGRESS: [409, "A Runtime installation is already in progress on the target", true],
    SSH_DEVICE_INSTALL_FAILED: [502, "Could not install the Device Runtime over SSH", true],
  };
  if (error instanceof TransportError || (error instanceof EngineError && error.status >= 500)) {
    send(502, "HTTPS_INSTALL_ENGINE_UNAVAILABLE", "Could not authorize the installation through the selected Engine", true);
    return;
  }
  const candidate = record(error) && typeof error.code === "string" ? error.code : "";
  const code = Object.hasOwn(errors, candidate) ? candidate : "HTTPS_INSTALL_FAILED";
  const [status, message, retryable] = errors[code] ?? [502, "Could not install the HTTPS Device Runtime", true];
  send(status, code, message, retryable);
}

function installGuard(capture: Capture, confirmation: Confirmation) {
  const assertUnchanged = () => {
    capture.assertEngine();
    if (savedReceipt(capture, confirmation, confirmation.savedRowId)) throw conflict();
  };
  return { assertUnchanged, fence: async () => { await capture.assertCurrent(); assertUnchanged(); } };
}

async function beginInstallation(capture: Capture, confirmation: Confirmation, password: string,
  options: { acceptRootRisk?: boolean } = {}): Promise<Receipt> {
  const { target } = confirmation;
  const { deviceId } = capture;
  const { fence, assertUnchanged } = installGuard(capture, confirmation);
  assertUnchanged();
  const done = confirmation.installed;
  if (done) {
    const release = reserveHttpsRuntime([deviceId], target.baseUrl);
    try {
      assertRuntimeNotRegistered(deviceId, target.baseUrl);
      return await saveInstallation(capture, confirmation, done, tokenFor(confirmation));
    } finally { release(); }
  }

  const { rustArtifactDirectory } = assertSshDeviceHost();
  if (!rustArtifactDirectory) {
    throw new InstallError("SSH_DEVICE_ARTIFACT_UNAVAILABLE", 503, "The bundled Rust Device Runtime installer is unavailable", false);
  }
  const artifact = await readRustDeviceArtifact(rustArtifactDirectory, true);
  await fence();
  const controller = new AbortController();
  try {
    const connecting = connectSsh({ ...target.address, host_key_fingerprint: confirmation.fingerprint }, password, controller.signal);
    password = "";
    const ssh = await connecting;
    await fence();
    const release = reserveHttpsRuntime([deviceId], target.baseUrl);
    try {
      assertRuntimeNotRegistered(deviceId, target.baseUrl);
      const token = tokenFor(confirmation);
      const installed = await rustHttpsTransport.install(ssh, artifact, { deviceId, endpointHost: target.endpointHost,
        // The acknowledgement is present only when the user produced it; an absent key, not an undefined one.
        ...(options?.acceptRootRisk ? { acceptRootRisk: true } : {}),
        port: target.port, root: target.root, token });
      await fence();
      if (installed?.deviceId !== deviceId || installed.artifactDigest !== artifact.digest) throw badReceipt();
      controller.abort();
      // The remote side is done. A retry only validates and saves the same receipt.
      confirmation.installed = { ...installed, deviceSha256: artifact.deviceSha256, protocolVersion: DEVICE_PROTOCOL_VERSION };
      return await saveInstallation(capture, confirmation, confirmation.installed, token);
    } finally { release(); }
  } finally { controller.abort(); }
}

async function saveInstallation(capture: Capture, confirmation: Confirmation, installed: InstalledRuntime, token: string): Promise<Receipt> {
  const { target } = confirmation;
  const { deviceId } = capture;
  const guard = installGuard(capture, confirmation);
  await guard.fence();
  if (installed.deviceId !== deviceId) throw badReceipt();
  const { root: resolvedRoot, autostart, artifactDigest, deviceSha256, protocolVersion } = installed;
  if (!isHttpsInstallRoot(resolvedRoot) || !/^dc1_[A-Za-z0-9_-]{43}$/.test(token) || autostart !== false) throw badReceipt();
  let caPem: string;
  try { caPem = installedHttpsCa(installed.caPem, target.baseUrl, true).pem; }
  catch { throw badReceipt(); }
  const db = getDb();
  const receipt = db.transaction((): Receipt => {
    guard.assertUnchanged();
    assertRuntimeNotRegistered(deviceId, target.baseUrl);
    const id = `dev_${randomUUID()}`;
    const headers = prepareHttpDeviceToken({ ownerUserId: capture.owner, rowId: id, endpoint: target.baseUrl, tlsCaPem: caPem, token });
    const config = JSON.stringify({ root_path: resolvedRoot, tls_ca_pem: caPem, https_installed: true, https_install_request_id: capture.requestId,
      https_install_connection_id: capture.connectionId, https_install_target_hash: confirmation.targetHash,
      https_runtime_mode: "manual", https_install_root: resolvedRoot, https_autostart: autostart,
      https_runtime_implementation: "rust", https_runtime_artifact_digest: artifactDigest,
      https_runtime_device_sha256: deviceSha256, https_runtime_protocol_version: protocolVersion,
      https_install_ssh: { ...target.address, host_key_fingerprint: confirmation.fingerprint } });
    const ts = new Date().toISOString();
    db.prepare(`INSERT INTO devices (id, owner_user_id, device_id, name, type, base_url, headers, config, enabled, sandbox_enabled, created_at, updated_at)
      VALUES (?, ?, ?, ?, 'http', ?, ?, ?, 1, 1, ?, ?)`).run(id, capture.owner, deviceId, target.name, target.baseUrl, headers, config, ts, ts);
    return { id, device_id: deviceId, created: true };
  }).immediate();
  confirmation.savedRowId = receipt.id;
  confirmation.expiresAt = Date.now() + confirmationTtl;
  return receipt;
}

/** The mounting owner captures the same explicitly authorized Engine for each step. */
export function createHttpsDeviceInstallRouter(): Router {
  const router = Router();
  const confirmations = new Map<string, Confirmation>();
  const checks = new Map<string, { installation: Installation; result: Promise<Confirmation> }>();
  const installs = new Map<string, Promise<Receipt>>();

  function prune(): void {
    for (const [key, entry] of confirmations) {
      if (installs.has(key) || entry.expiresAt > Date.now()) continue;
      confirmations.delete(key);
    }
  }

  const handle = (step: InstallStep, work: (req: Request) => Promise<unknown>) => async (req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    try { res.json(await work(req)); }
    catch (error) { safeError(res, step, error); }
  };

  async function readOutcome(captured: Capture, confirmation: Confirmation, active: Promise<Receipt>): Promise<Receipt> {
    await active;
    await captured.assertCurrent();
    const saved = savedReceipt(captured, confirmation, confirmation.savedRowId);
    if (!saved) throw conflict();
    return saved;
  }

  router.post("/https-install/check-host", handle("check_host", async req => {
    const body = input(req.body, ["connection_id", "request_id", "name", "ssh", "https_port", "root_path"]);
    const captureForCheck = capture(requestIdentity(body));
    const target = parseTarget(body);
    const { key, snapshot } = captureForCheck;
    const installation = { target, targetHash: targetHash(captureForCheck, target), snapshot };
    await captureForCheck.assertCurrent();
    const rememberedPassword = hasSshPassword(captureForCheck.owner, target.address);
    const saved = savedReceipt(captureForCheck, installation);
    prune();
    let confirmation = confirmations.get(key);
    if (confirmation && confirmation.snapshot !== snapshot && !installs.has(key)) {
      confirmations.delete(key);
      confirmation = undefined;
    }
    if (confirmation) assertSameInstallation(confirmation, installation);
    else {
      const existing = checks.get(key);
      if (existing) {
        assertSameInstallation(existing.installation, installation);
        confirmation = await existing.result;
      } else {
        if (checks.size >= maxChecks || checks.size + confirmations.size >= maxConfirmations) throw busy();
        assertSshDeviceHost();
        const result = (async (): Promise<Confirmation> => {
          const fingerprint = await probeSshHostFingerprint(target.address);
          await captureForCheck.assertCurrent();
          if (!/^SHA256:[A-Za-z0-9+/]{43}$/.test(fingerprint)) throw badReceipt();
          const current = savedReceipt(captureForCheck, installation, saved?.id);
          const checked = { ...installation, id: randomUUID(), fingerprint, expiresAt: Date.now() + confirmationTtl, savedRowId: current?.id };
          confirmations.set(key, checked);
          return checked;
        })();
        checks.set(key, { installation, result });
        try { confirmation = await result; }
        finally { checks.delete(key); }
      }
    }
    await captureForCheck.assertCurrent();
    savedReceipt(captureForCheck, confirmation, confirmation.savedRowId);
    // The port the installation would bind is checked while the form is still open, so a conflict becomes an
    // edit rather than a failed installation. It needs a signed-in session: a check with no password on hand
    // stays silent about the port instead of demanding one just to look.
    const portConflict = await httpsPortConflict(captureForCheck.owner, target.address, confirmation.fingerprint, target.port);
    // Root is not refused, but it is not silent either: the client must show the risk and collect an explicit
    // confirmation before it may install. The warning rides the check so the user sees it before any password.
    const rootWarning = target.address.username === "root" ? { root_warning: true as const } : {};
    const reply: HttpsDeviceHostCheckResult = { confirmation_id: confirmation.id, host: target.address.host, port: target.address.port, fingerprint: confirmation.fingerprint,
      ...(rememberedPassword ? { password_remembered: true as const } : {}),
      ...(portConflict ? { port_conflict: portConflict } : {}), ...rootWarning };
    return reply;
  }));
  router.post("/https-install", handle("install", async req => {
    const body = input(req.body, ["connection_id", "request_id", "confirmation_id"], ["password", "remember_password", "accept_root_risk"]);
    const captured = capture(requestIdentity(body));
    const { confirmation_id: confirmationId } = body;
    let supplied = body.password;
    if (typeof confirmationId !== "string" || !uuid.test(confirmationId) || (supplied !== undefined
        && (typeof supplied !== "string" || !supplied.length || Buffer.byteLength(supplied) > 8192))) throw invalid();
    delete body.password;
    await captured.assertCurrent();
    prune();
    const { key } = captured;
    const confirmation = confirmations.get(key);
    if (!confirmation || confirmation.id !== confirmationId.toLowerCase() || confirmation.snapshot !== captured.snapshot) throw expired();
    const account = confirmation.target.address;
    // A remembered password stands in for an omitted one, now that the confirmation has named the account.
    if (supplied === undefined) supplied = recalledSshPassword(captured.owner, account);
    const wantsRemember = body.remember_password === true;
    delete body.remember_password;
    if (typeof supplied !== "string" || !supplied.length || Buffer.byteLength(supplied) > 8192) {
      throw new InstallError("SSH_DEVICE_AUTH_REQUIRED", 403, "Enter the SSH password", false);
    }
    const existing = savedReceipt(captured, confirmation, confirmation.savedRowId);
    if (existing) return existing;
    const active = installs.get(key);
    if (active) return readOutcome(captured, confirmation, active);
    if (installs.size >= maxInstalls) throw busy();
    const password = supplied;
    supplied = undefined;
    const acceptRootRisk = body.accept_root_risk === true;
    const result = beginInstallation(captured, confirmation, password, { acceptRootRisk }).then(receipt => {
      // Only a password that completed an installation is worth remembering. A refused one is dropped, since the
      // account's password may have changed.
      if (wantsRemember && sshPasswordRememberable(account.username)) rememberSshPassword(captured.owner, account, password);
      return receipt;
    }).catch(error => {
      if (record(error) && error.code === "SSH_DEVICE_HOST_KEY_MISMATCH") confirmations.delete(key);
      if (record(error) && error.code === "SSH_DEVICE_AUTH_REQUIRED") forgetSshPassword(captured.owner, account);
      throw error;
    }).finally(() => installs.delete(key));
    installs.set(key, result);
    return readOutcome(captured, confirmation, result);
  }));
  router.post("/ssh-password/forget", handle("install", async req => {
    // Forgetting a password is the owner's own choice and needs no Engine connection.
    const body = input(req.body, ["host", "port", "username"]);
    forgetSshPassword(resolveRequestUserId(req), passwordAccount(body));
    return { forgotten: true };
  }));
  router.post("/https-install/create-account", handle("install", async req => {
    const body = input(req.body, ["connection_id", "request_id", "confirmation_id", "password", "username", "new_password"], ["remember_password"]);
    const captured = capture(requestIdentity(body));
    const { confirmation_id: confirmationId, username, new_password: newPassword } = body;
    let rootPassword = body.password;
    const wantsRemember = body.remember_password === true;
    delete body.password; delete body.new_password; delete body.remember_password;
    if (typeof confirmationId !== "string" || !uuid.test(confirmationId) || typeof rootPassword !== "string" || !rootPassword.length
        || Buffer.byteLength(rootPassword) > 8192 || typeof username !== "string" || !validRuntimeAccountName(username)
        || typeof newPassword !== "string" || !newPassword.length || newPassword.includes("\0") || Buffer.byteLength(newPassword) > 8192) throw invalid();
    await captured.assertCurrent();
    prune();
    const { key } = captured;
    const confirmation = confirmations.get(key);
    if (!confirmation || confirmation.id !== confirmationId.toLowerCase() || confirmation.snapshot !== captured.snapshot) throw expired();
    // Creating an account needs no installer and no HTTPS probe: only the pinned host identity and the root login.
    const { address } = confirmation.target;
    const controller = new AbortController();
    const secret = rootPassword;
    rootPassword = "";
    try {
      const connecting = connectSsh({ ...address, host_key_fingerprint: confirmation.fingerprint }, secret, controller.signal);
      const ssh = await connecting;
      await captured.assertCurrent();
      const created = await createRustRuntimeAccount(ssh, username, newPassword);
      // The new account is what installs from now on, so the root confirmation has done its one job.
      confirmations.delete(key);
      const account = { host: address.host, port: address.port, username: created.username };
      if (wantsRemember && sshPasswordRememberable(created.username)) rememberSshPassword(captured.owner, account, newPassword);
      const reply: HttpsDeviceCreateAccountResult = { username: created.username,
        ...(hasSshPassword(captured.owner, account) ? { password_remembered: true as const } : {}) };
      return reply;
    } finally { controller.abort(); }
  }));
  return router;
}

function passwordAccount(body: Record<string, unknown>): { host: string; port: number; username: string } {
  const { host, port = 22, username } = normalizeSshDeviceConfig({ host: body.host, port: body.port, username: body.username });
  return { host, port, username };
}
