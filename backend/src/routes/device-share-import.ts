import { randomBytes, randomUUID } from "node:crypto";
import { connectDevice, DeviceContractError, DeviceV11HttpError, EngineError, TransportError, type ProbeResponse, type WorkspaceDefinition } from "@anywhere-x/engine-sdk";
import type { RequestHandler, Response } from "express";
import type { DeviceShareConfiguration, DeviceShareImportResult } from "../../../contracts/device-catalog";
import { productConfig } from "../config";
import { getDb } from "../db";
import { normalizeDeviceRoot } from "../services/device-data-root";
import { httpDeviceToken } from "../services/device-headers";
import { isDeviceProtocolMismatch, requireDeviceProbeFacts } from "../services/device-probe";
import { deploymentDevice } from "../services/device-resolver";
import { normalizeDeviceShareConfiguration, normalizeSharedHttpsBaseUrl } from "../services/device-share-config";
import { normalizeDeviceTlsCa } from "../services/device-tls-config";
import { engineFailure } from "../services/engine/context";
import { EngineCredentialVault } from "../services/engine/credential-vault";
import { currentEngineRequest } from "../services/engine/request-context";
import { sealSecret } from "../services/engine/seal";
import { isHttpsRuntimeDeviceId, isStoredHttpDeviceToken, prepareHttpDeviceToken, readHttpsRuntimeDeviceId } from "../services/http-device-config";
import { prepareWsDeviceHeaders, readWsDeviceConfig, sameWsDeviceTarget } from "../services/ws-device-config";
import { isHttpsRuntimeReserved } from "./https-device-install";

const errors = {
  DEVICE_SHARE_INVALID_CONFIGURATION: [400, "Enter a valid Anywhere device share configuration", false],
  DEVICE_SHARE_CONFLICT: [409, "A device with different settings is already registered at this address", false],
  DEVICE_SHARE_ROOT_UNAVAILABLE: [422, "Could not browse the shared device root", false],
  DEVICE_SHARE_IMPORT_FAILED: [500, "Could not register the shared device", false],
  DEVICE_ID_ALLOCATION_FAILED: [503, "Could not allocate a device ID", true],
  DEVICE_SETTINGS_CHANGED: [409, "The saved device settings changed during import", true],
  ENGINE_CONTEXT_REQUIRED: [409, "Select an authorized Engine connection to import the device", false],
  ENGINE_CONTEXT_STALE: [409, "The Engine connection changed during import", true],
  ENGINE_CONNECTION_NOT_FOUND: [404, "The Engine connection is unavailable", false],
  ENGINE_CONNECTION_REMOVED: [409, "The Engine connection was removed during import", false],
  ENGINE_CREDENTIAL_UNAVAILABLE: [503, "The Engine connection credential is unavailable", false],
  ENGINE_CREDENTIAL_KEY_UNAVAILABLE: [503, "The credential vault key is unavailable", false],
  ENGINE_OWNER_MISMATCH: [403, "The current account does not own the Engine connection", false],
  ENGINE_RESOURCE_SHARING_REQUIRED: [403, "Authorize configuration sharing with the selected Engine before importing", false],
  ENGINE_TRANSPORT_KEY_STALE: [409, "The Engine transport key changed during import", true],
  ENGINE_TRANSPORT_KEY_UNSUPPORTED: [502, "The Engine transport key is incompatible", false],
  ENGINE_UNREACHABLE: [502, "Could not reach the selected Engine", true],
  ENGINE_AUTHENTICATION_FAILED: [502, "The selected Engine rejected product authentication", false],
  INVALID_REQUEST_ID: [400, "A stable request_id is required", false],
  UNAUTHORIZED: [401, "The current product sign-in expired", false],
  SSH_DEVICE_INSTALL_IN_PROGRESS: [409, "This HTTPS endpoint has a Runtime operation in progress", true],
  DEVICE_TLS_HTTPS_REQUIRED: [400, "The shared Runtime requires a valid HTTPS address", false],
  DEVICE_TLS_CA_INVALID: [400, "Enter a valid public TLS CA certificate", false],
  DEVICE_TLS_VERIFICATION_FAILED: [502, "Could not verify the Runtime certificate", false],
  DEVICE_IDENTITY_MISMATCH: [409, "The endpoint returned a different Device Runtime identity", false],
  DEVICE_PROTOCOL_INCOMPATIBLE: [409, "The Device Runtime protocol does not match this version of Anywhere", false],
  DEVICE_PROTOCOL_VIOLATION: [502, "The Device Runtime returned invalid protocol data", false],
  DEVICE_TOKEN_UNAVAILABLE: [503, "The saved device credential is unavailable", false],
  CREDENTIAL_INVALID: [502, "The Runtime rejected its access token", false],
  HTTPS_DEVICE_UNREACHABLE: [502, "The selected Engine could not reach the HTTPS device", true],
  HTTPS_DEVICE_PROBE_FAILED: [502, "Could not verify the HTTPS device through the selected Engine", true],
  WS_DEVICE_TARGET_INVALID: [400, "Enter a valid WebSocket device source and endpoint", false],
  WS_DEVICE_ENGINE_MISMATCH: [409, "Select the remote Engine and product that issued the WebSocket endpoint", false],
  WS_DEVICE_SOURCE_AMBIGUOUS: [409, "Multiple authorized Engine connections match this WebSocket device", false],
  WS_DEVICE_TOKEN_UNAVAILABLE: [503, "The saved WebSocket device token is unavailable", false],
  WS_DEVICE_UNREACHABLE: [502, "The selected Engine could not reach the WebSocket device", true],
  WS_DEVICE_PROBE_FAILED: [502, "Could not verify the WebSocket device through the selected Engine", true],
} as const;
type ErrorCode = keyof typeof errors;
const reject = (code: ErrorCode): never => engineFailure(code, errors[code][1], errors[code][0]);

function probeError(type: DeviceShareConfiguration["type"], error: unknown): ErrorCode {
  const code = (error as { code?: unknown } | null)?.code;
  if (isDeviceProtocolMismatch(code)) return "DEVICE_PROTOCOL_INCOMPATIBLE";
  if (error instanceof TransportError) return "ENGINE_UNREACHABLE";
  if (error instanceof EngineError) {
    // An Engine's refusal cannot challenge the current product account.
    if (code === "CREDENTIAL_INVALID" || code === "DEVICE_TLS_VERIFICATION_FAILED" || code === "DEVICE_PROTOCOL_VIOLATION") return code;
    if (error.status === 401 || error.status === 403) return "ENGINE_AUTHENTICATION_FAILED";
  } else if (typeof code === "string" && Object.hasOwn(errors, code)) return code as ErrorCode;
  return type === "http" ? "HTTPS_DEVICE_PROBE_FAILED" : "WS_DEVICE_PROBE_FAILED";
}

function sendFailure(res: Response, error: unknown): void {
  const candidate = (error as { code?: unknown } | null)?.code;
  const code: ErrorCode = typeof candidate === "string" && Object.hasOwn(errors, candidate)
    ? candidate as ErrorCode : "DEVICE_SHARE_IMPORT_FAILED";
  const [status, message, retryable] = errors[code];
  res.status(status).json({ code, error: message, retryable });
}

function parseInput(body: unknown) {
  const fields = ["connection_id", "expected_connection_revision", "request_id", "configuration"];
  if (!body || typeof body !== "object" || Array.isArray(body)
      || !Object.keys(body).every(key => key === "description" || fields.includes(key))
      || !fields.every(key => Object.hasOwn(body, key))) return reject("DEVICE_SHARE_INVALID_CONFIGURATION");
  const { connection_id: connectionId, expected_connection_revision: expectedRevision,
    request_id: requestId, configuration, description = "" } = body as Record<string, unknown>;
  if (typeof connectionId !== "string" || !/^[!-~]{1,128}$/.test(connectionId)
      || typeof expectedRevision !== "string" || !/^[1-9][0-9]{0,31}$/.test(expectedRevision) || typeof description !== "string") {
    return reject("DEVICE_SHARE_INVALID_CONFIGURATION");
  }
  if (typeof requestId !== "string" || !requestId.trim() || !/^[ -~]{1,128}$/.test(requestId)) return reject("INVALID_REQUEST_ID");
  return { connectionId, expectedRevision, requestId, description: description.trim(), configuration: normalizeDeviceShareConfiguration(configuration) };
}

function capture({ connectionId, expectedRevision, requestId, configuration }: ReturnType<typeof parseInput>) {
  const scope = currentEngineRequest(), context = scope?.context;
  const assertPrincipal = scope?.assertPrincipalCurrent;
  if (!scope || !context || !assertPrincipal || context.target.scope !== "new_session"
      || context.target.window_id !== "device-share-import" || context.request_id !== requestId
      || context.connection.connection_id !== connectionId) return reject("ENGINE_CONTEXT_REQUIRED");
  const { owner_user_id: owner, authentication_mode: mode, principal_epoch: epoch } = scope.principal;
  const connection = context.connection;
  if (connection.connection_revision !== expectedRevision) return reject("ENGINE_CONTEXT_STALE");
  const assertEngine = () => {
    if (context.principal.owner_user_id !== owner || connection.owner_user_id !== owner
        || context.principal.authentication_mode !== mode || context.principal.principal_epoch !== epoch) {
      reject("ENGINE_OWNER_MISMATCH");
    }
    scope.clients.assert(context);
    if (connection.kind === "manual_remote" && (!connection.configuration_sharing_allowed
        || !scope.store.allowsConfigurationSnapshot(owner, connectionId))) reject("ENGINE_RESOURCE_SHARING_REQUIRED");
    if (configuration.type === "ws") {
      const { engine_url, product_id } = configuration.ws;
      if (connection.kind !== "manual_remote" || connection.endpoint !== engine_url || connection.product_id !== product_id) {
        reject("WS_DEVICE_ENGINE_MISMATCH");
      }
      // Standalone file operations use the owner's unique authorized source.
      const sources = scope.store.list(owner).filter(entry => entry.kind === "manual_remote" && entry.endpoint === engine_url
        && entry.product_id === product_id && entry.state === "active" && entry.credential_configured && entry.configuration_sharing_allowed);
      if (sources.length > 1) reject("WS_DEVICE_SOURCE_AMBIGUOUS");
      if (sources[0]?.connection_id !== connectionId) reject("ENGINE_CONTEXT_STALE");
    }
  };
  const assertRuntimeAvailable = (identity?: string) => {
    if (configuration.type === "http" && isHttpsRuntimeReserved(identity ?? configuration.runtime_device_id, configuration.base_url)) {
      reject("SSH_DEVICE_INSTALL_IN_PROGRESS");
    }
  };
  const assertCurrent = (identity?: string) => { assertEngine(); assertRuntimeAvailable(identity); };
  const fence = async (identity?: string) => { assertCurrent(identity); await assertPrincipal(); assertCurrent(identity); };
  return { owner, scope, context, assertCurrent, fence };
}

interface DeviceRow { id: string; device_id: string; base_url: string | null; headers: string; config: string }
type DeviceDb = ReturnType<typeof getDb>;
function matchingDevice(db: DeviceDb, owner: string, share: DeviceShareConfiguration, observedId?: string) {
  const rows = db.prepare<[string, string], DeviceRow>("SELECT id,device_id,base_url,headers,config FROM devices WHERE owner_user_id=? AND type=?")
    .all(owner, share.type);
  const matches = rows.filter(row => {
    if (share.type === "http") return normalizeSharedHttpsBaseUrl(row.base_url) === share.base_url;
    const { ws } = readWsDeviceConfig(row.config);
    return ws && sameWsDeviceTarget(ws, share.ws);
  });
  if (matches.length > 1) return reject("DEVICE_SHARE_CONFLICT");
  const row = matches[0];
  if (!row) return undefined;
  const vault = new EngineCredentialVault(db, productConfig.dataRoot);
  const binding = { ownerUserId: owner, rowId: row.id };
  let token: string | null;
  let pin: string | undefined;
  if (share.type === "http") {
    let config: Record<string, unknown>, tlsCaPem: string | undefined;
    const endpoint = row.base_url!;
    try {
      config = JSON.parse(row.config);
      if (normalizeDeviceRoot(config.root_path) !== share.root_path) return reject("DEVICE_SHARE_CONFLICT");
      tlsCaPem = normalizeDeviceTlsCa(config.tls_ca_pem, endpoint);
      pin = readHttpsRuntimeDeviceId(config, row.device_id);
    } catch { return reject("DEVICE_SHARE_CONFLICT"); }
    if (tlsCaPem !== share.tls_ca_pem || (pin !== undefined && (
      (share.runtime_device_id !== undefined && pin !== share.runtime_device_id)
      || (observedId !== undefined && pin !== observedId)))) return reject("DEVICE_SHARE_CONFLICT");
    token = isStoredHttpDeviceToken(row.headers) ? vault.openHttpDeviceToken({ ...binding, endpoint, tlsCaPem }, row.headers)
      : httpDeviceToken(JSON.parse(row.headers), row.device_id);
  } else {
    const { root_path: root } = readWsDeviceConfig(row.config);
    try { if (normalizeDeviceRoot(root) !== share.root_path) return reject("DEVICE_SHARE_CONFLICT"); }
    catch { return reject("DEVICE_SHARE_CONFLICT"); }
    token = vault.openWsDeviceToken({ ...binding, target: share.ws }, row.headers);
  }
  if (token !== share.device_token) return reject("DEVICE_SHARE_CONFLICT");
  return { row, pin, receipt: { id: row.id, device_id: row.device_id, created: false } };
}

function httpsRootFailure(error: unknown): never {
  if (error instanceof DeviceV11HttpError && error.status === 401) return reject("CREDENTIAL_INVALID");
  if (error instanceof DeviceContractError) {
    if (isDeviceProtocolMismatch(error.code)) return reject("DEVICE_PROTOCOL_INCOMPATIBLE");
    switch (error.code) {
      case "DEVICE_TLS_VERIFICATION_FAILED": case "DEVICE_PROTOCOL_VIOLATION": case "CREDENTIAL_INVALID":
        return reject(error.code);
    }
  }
  return reject("DEVICE_SHARE_ROOT_UNAVAILABLE");
}

async function verifyDevice(auth: ReturnType<typeof capture>, share: DeviceShareConfiguration, requestId: string,
  deviceId: string, expectedPin?: string): Promise<string | undefined> {
  const token = await sealSecret(share.device_token);
  await auth.fence(expectedPin);
  const root = share.root_path;
  const base = { id: deviceId, root, token };
  const workspace: WorkspaceDefinition = { id: `ws-${deviceId}`, path: root, device: share.type === "http" ? {
    ...base, type: "http", base_url: share.base_url,
    ...(share.tls_ca_pem ? { tls_ca_pem: share.tls_ca_pem } : {}),
    // The Engine checks this pin during anonymous discovery, before sending a bearer.
    ...(expectedPin ? { device_id: expectedPin } : {}),
  } : { ...base, type: "ws", endpoint: share.ws.endpoint } };
  const client = auth.scope.clients.forDirectDevice(auth.context, requestId, { assertDeviceCurrent: () => auth.assertCurrent(expectedPin) });
  let result: ProbeResponse;
  try { result = await client.probeDevice(workspace); }
  finally { await auth.fence(expectedPin); }
  if (result?.reachable === false) {
    if (isDeviceProtocolMismatch(result.error)) return reject("DEVICE_PROTOCOL_INCOMPATIBLE");
    switch (result.error) {
      case "CREDENTIAL_INVALID": case "DEVICE_TLS_VERIFICATION_FAILED": case "DEVICE_PROTOCOL_VIOLATION": case "DEVICE_IDENTITY_MISMATCH":
        return reject(result.error);
      default: return reject(share.type === "http" ? "HTTPS_DEVICE_UNREACHABLE" : "WS_DEVICE_UNREACHABLE");
    }
  }
  if (result?.reachable !== true || result.root !== root) return reject("DEVICE_PROTOCOL_VIOLATION");
  const facts = requireDeviceProbeFacts(result);
  if (share.type === "http") {
    const pin = facts.device_id;
    if (!isHttpsRuntimeDeviceId(pin)) return reject("DEVICE_PROTOCOL_VIOLATION");
    if (expectedPin !== undefined && pin !== expectedPin) return reject("DEVICE_IDENTITY_MISMATCH");
    // HTTPS file browsing runs on the product host using this same SDK and file primitive.
    await auth.fence(pin);
    try {
      const device = await connectDevice({ endpoint: share.base_url, credential: share.device_token, root, stableDeviceId: pin,
        tlsCaPem: share.tls_ca_pem, assertCurrent: () => auth.assertCurrent(pin),
        authContext: { kind: "direct_device", authorization_context_id: requestId } }).catch(httpsRootFailure);
      await auth.fence(pin);
      await device.files.list(root).catch(httpsRootFailure);
    } finally { await auth.fence(pin); }
    return pin;
  }
  await auth.fence();
  try { await client.wsDevice(workspace).files.list(root); }
  catch { return reject("DEVICE_SHARE_ROOT_UNAVAILABLE"); }
  finally { await auth.fence(); }
  return undefined;
}

function shortDeviceId(): string { return randomBytes(9).toString("base64url"); }
function insertDevice(db: DeviceDb, owner: string, share: DeviceShareConfiguration, description: string,
  proposedDeviceId: string, pin?: string): DeviceShareImportResult {
  const id = `dev_${randomUUID()}`;
  const binding = { ownerUserId: owner, rowId: id };
  const baseUrl = share.type === "http" ? share.base_url : null;
  const headers = share.type === "http" ? prepareHttpDeviceToken({ ...binding, endpoint: share.base_url,
    tlsCaPem: share.tls_ca_pem, token: share.device_token })
    : prepareWsDeviceHeaders({ ...binding, target: share.ws, deviceToken: share.device_token });
  const config = JSON.stringify({ root_path: share.root_path, ...(share.type === "http" ? {
    https_runtime_device_id: pin, ...(share.tls_ca_pem ? { tls_ca_pem: share.tls_ca_pem } : {}),
  } : { ws: share.ws }) });
  const now = new Date().toISOString();
  const insert = db.prepare(`INSERT INTO devices (id,owner_user_id,device_id,name,description,type,base_url,headers,config,enabled,sandbox_enabled,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,1,1,?,?) ON CONFLICT(device_id) DO NOTHING`);
  for (let attempt = 0; attempt < 5; attempt++) {
    const deviceId = attempt === 0 ? proposedDeviceId : shortDeviceId();
    if (deploymentDevice(deviceId) || isHttpsRuntimeReserved(deviceId)) continue;
    if (insert.run(id, owner, deviceId, share.name, description, share.type, baseUrl, headers, config, now, now).changes) {
      return { id, device_id: deviceId, created: true };
    }
  }
  return reject("DEVICE_ID_ALLOCATION_FAILED");
}

/** The route owner mounts this after authenticated Engine selection middleware. */
export const importDeviceShareConfiguration: RequestHandler = async (req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    if (Object.keys(req.query).length) return reject("DEVICE_SHARE_INVALID_CONFIGURATION");
    const input = parseInput(req.body);
    const auth = capture(input), { configuration } = input;
    await auth.fence();
    const db = getDb();
    const existing = matchingDevice(db, auth.owner, configuration);
    const expectedPin = configuration.type === "http" ? configuration.runtime_device_id ?? existing?.pin : undefined;
    const proposedDeviceId = existing?.receipt.device_id ?? shortDeviceId();
    auth.assertCurrent(expectedPin);
    let pin: string | undefined;
    try { pin = await verifyDevice(auth, configuration, input.requestId, proposedDeviceId, expectedPin); }
    catch (error) { return reject(probeError(configuration.type, error)); }
    const receipt = db.transaction(() => {
      auth.assertCurrent(pin);
      const current = matchingDevice(db, auth.owner, configuration, pin);
      if (existing && current?.receipt.id !== existing.receipt.id) return reject("DEVICE_SETTINGS_CHANGED");
      if (!current) return insertDevice(db, auth.owner, configuration, input.description, proposedDeviceId, pin);
      if (configuration.type === "http" && current.pin === undefined) {
        // Augment a matching legacy row only after verification. Its settings and credential binding stay intact.
        if (pin === undefined) return reject("DEVICE_PROTOCOL_VIOLATION");
        const { changes } = db.prepare(`UPDATE devices SET config=json_set(config, '$.https_runtime_device_id', ?),updated_at=?
          WHERE id=? AND owner_user_id=? AND type='http' AND config=?`)
          .run(pin, new Date().toISOString(), current.row.id, auth.owner, current.row.config);
        if (!changes) return reject("DEVICE_SETTINGS_CHANGED");
      }
      return current.receipt;
    }).immediate();
    res.json(receipt);
  } catch (error) { sendFailure(res, error); }
};
