import { assertProductDeviceAccess } from "../services/device-access";
import { normalizeHttpRootConfig, normalizeDeviceRoot } from "../services/device-data-root";
/** Product-owned standard device catalogue, CRUD and engine health. */
import { Router, type RequestHandler, type Response } from "express";
import { randomBytes, randomUUID } from "node:crypto";
import { checkDeviceBaseUrl } from "../services/device-url";
import { deviceHttpHeaders, httpsRuntimeConfigFields, isInstalledHttpsConfig } from "../services/http-device-config";
import { normalizeDeviceTlsCa } from "../services/device-tls-config";
import { getDb } from "../db";
import path from "path";
import os from "os";
import { resolveRequestUserId } from "../middleware/auth";
import { BUILTIN_LOCAL_DEVICE_ID, BUILTIN_LOCAL_DEVICE_ROW_ID, catalogueDevices, deploymentDevice, isEngineHostedDevice, requireDeviceForEngine, type DeviceDetail } from "../services/device-resolver";
import { sendError } from "../i18n/errors";
import { newRequestId } from '@anywhere-x/engine-sdk';
import { DEVICE_PROTOCOL_VERSION } from "@anywhere-x/device-protocol";
import { currentDeviceProbe, currentLocalCapability, engineReachable, probeDevicesChunked, probeEngineHostedDevice, usesEngineDeviceProbe, localDeviceCapability } from "../services/device-probe";
import { currentEngineRequest, withEngineRequest } from "../services/engine/request-context";
import { wsDeviceBoundConnectionId, type AvailabilityConnection } from "../services/device-availability";
import { type EngineContext, type TrustedEnginePrincipal } from "../services/engine/context";
import { engineBackendServices } from "../services/engine/backend-context";
import type { DeviceStatusView } from "../../../contracts/device-status";
import type { HttpsRuntimeUpdate, WsDeviceConfig } from "../../../contracts/device-catalog";
import { sendEngineError, invalidArgument } from "../services/engine-errors";
import { exportLocalDeviceShare, exportStoredDeviceShare } from "./device-share-export";
import { importDeviceShareConfiguration } from "./device-share-import";
import { createHttpsDeviceInstallRouter, isHttpsRuntimeReserved } from "./https-device-install";
import { createHttpsDeviceStartRouter } from "./https-device-start";
import { createWsDeviceCheckRouter } from "./ws-device-check";

import { assertProductProcessSandbox } from "../services/device-sandbox";
import { connectProductDevice, terminalDeviceFacts } from "../services/device-runtime-client";
import { productConfig } from "../config";
import { sshDevicesAvailable } from "../services/ssh-device-host";
import { runtimeUpdateFor } from "../services/https-runtime-update";
import { rejectRetiredSshDevice } from "../services/device-definition";
import { prepareWsDeviceHeaders, readWsDeviceConfig, wsDeviceConfig } from "../services/ws-device-config";
import { enginePrincipalForRequest } from "./engine-connections";
import { loadDeviceDirectoryPermissions, saveDeviceDirectoryPermissions, removeDeviceDirectoryPermissions, normalizeDeviceDirectoryPermissions, normalizeDirectoryChoice, isPresetDirectory } from "../services/device-directory-permissions";

const router = Router();
const now = () => new Date().toISOString();

/** Fields read by device mutations, matching the product database baseline. */
interface StoredDevice {
  id: string;
  device_id: string;
  name: string;
  description: string;
  type: string;
  base_url: string | null;
  headers: string;
  config: string;
  enabled: number;
}

function ownedDevice(id: unknown, owner: string): StoredDevice | undefined {
  return getDb().prepare<[unknown, string], StoredDevice>("SELECT * FROM devices WHERE id = ? AND owner_user_id = ?").get(id, owner);
}

function catalogueForDisplay(owner: string): Array<Record<string, unknown>> {
  return catalogueDevices(owner).map(item => item.type === "ssh" ? { ...item, enabled: false } : item);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function localConfig(raw: unknown): Record<string, unknown> {
  if (!isRecord(raw) || typeof raw.root_path !== "string" || !raw.root_path.trim()
      || Object.keys(raw).some((key) => key !== "root_path")) {
    throw Object.assign(new Error("Local device config only accepts a valid root_path"), { status: 400, code: "DEVICE_ROOT_PATH_INVALID" });
  }
  const root = raw.root_path.startsWith("~/") ? path.join(os.homedir(), raw.root_path.slice(2)) : raw.root_path;
  if (!path.isAbsolute(root)) throw Object.assign(new Error("root_path must be an absolute path"), { status: 400, code: "DEVICE_ROOT_PATH_NOT_ABSOLUTE" });
  return { root_path: path.resolve(root) };
}

function deviceConfig(type: string, raw: unknown): Record<string, unknown> {
  return type === "local" ? localConfig(raw) : normalizeHttpRootConfig(raw);
}

function validateDeviceConfigFields(body: Record<string, unknown>, type: string): void {
  if (httpsRuntimeConfigFields.some(field => Object.hasOwn(body, field))) {
    throw invalidArgument("Installed HTTPS Runtime settings can only be changed through the management routes");
  }
  if (["ssh", "password", "remember_password", "ssh_credential", "engine_ssh"].some(field => Object.hasOwn(body, field))) {
    throw invalidArgument("SSH settings are only accepted by HTTPS Runtime management routes");
  }
  if (Object.hasOwn(body, "ws") && type !== "ws") throw invalidArgument("WS settings only apply to WS devices");
  if (Object.hasOwn(body, "tls_ca_pem") && type !== "http") throw invalidArgument("TLS CA certificates only apply to HTTPS devices");
  if (Object.hasOwn(body, "device_token") && type !== "ws" && type !== "http") {
    throw invalidArgument("device_token requires an HTTP or WS device");
  }
  if (type === "ws" && (Object.hasOwn(body, "headers") || Object.hasOwn(body, "base_url"))) {
    throw invalidArgument("WS devices accept ws and device_token in place of base_url or headers");
  }
}

/**POST /api/devices/list — the engine-side "known devices" list.
 *
  * Trade-off: the old engine's `POST /v1/devices/list` was a table of devices registered with the engine; the new engine
  * **does not track devices** (the definition travels with every request), so this truthfully returns the product
  * catalogue — the only truth about which devices this product can use; returning the engine's old table would surface devices already deleted here. */
router.post("/list", (req, res) => {
  try { res.json({ devices: catalogueForDisplay(resolveRequestUserId(req)) }); }
  catch (err) { sendEngineError(res, err); }
});

router.get("/", async (req, res) => {
  try {
    const owner = resolveRequestUserId(req);
    const items: Array<Record<string, unknown>> = catalogueForDisplay(owner).map((item) => ({ ...item, sandbox_enabled: true }));
    // Whether an installed Runtime needs an update is read from the device, so it is answered by the status
    // read (`POST /status`), which is the one that reaches the device. This list carries only what is recorded.
    res.json({ items, default_device_id: productConfig.defaultDeviceId, ssh_devices_available: sshDevicesAvailable() });
  } catch (err) { sendEngineError(res, err); }
});

router.post("/directory-permissions", async (req, res) => {
  try {
    const owner = resolveRequestUserId(req);
    const body = req.body as Record<string, unknown>;
    const item = catalogueDevices(owner).find(device => device.device_id === body.device_id);
    if (!item) { sendError(req, res, 404, { code: "DEVICE_NOT_FOUND" }); return; }
    if (item.type === "ssh") return rejectRetiredSshDevice();
    if (item.type !== "local" && item.type !== "http" && item.type !== "ws") {
      sendError(req, res, 400, { code: "DEVICE_TYPE_UNKNOWN" }); return;
    }
    const { device_id: deviceId, ...selection } = body;
    const value = normalizeDeviceDirectoryPermissions(selection);
    const saved = loadDeviceDirectoryPermissions(owner, String(deviceId));
    const existing = new Set([...saved.write, ...saved.deny]);
    const fixed = [...new Set([...value.write, ...value.deny])].filter(path => !isPresetDirectory(path) && !existing.has(path));
    if (fixed.length) {
      const detail = requireDeviceForEngine(String(deviceId), owner);
      if (isEngineHostedDevice(detail)) throw invalidArgument("Adding a fixed folder requires direct device access", "DEVICE_UNSUPPORTED");
      if (detail.type === "ssh") return rejectRetiredSshDevice();
      const root = normalizeDeviceRoot(String(detail.endpoints?.root_path || detail.config?.root_path || ""));
      const device = await connectProductDevice(String(deviceId), owner, root, { authorizationContextId: newRequestId() });
      const canonical = new Map<string, string>();
      for (const path of fixed) {
        const stat = await device.files.stat(path);
        if (!stat.exists || stat.type !== "dir") throw invalidArgument("The selected folder does not exist or is not a directory on this device");
        canonical.set(path, normalizeDirectoryChoice(normalizeDeviceRoot(stat.resolved_path)));
      }
      const current = catalogueDevices(owner).find(device => device.device_id === deviceId);
      if (!current || JSON.stringify([current.id, current.type, current.base_url, current.config, current.updated_at]) !== JSON.stringify([item.id, item.type, item.base_url, item.config, item.updated_at])) {
        throw invalidArgument("The device changed while selecting folders; reopen the folder picker");
      }
      value.write = value.write.map(path => canonical.get(path) ?? path);
      value.deny = value.deny.map(path => canonical.get(path) ?? path);
    }
    const permissions = saveDeviceDirectoryPermissions(owner, String(deviceId), value);
    res.json({ device_id: deviceId, directory_permissions: permissions, updated: true });
  } catch (err) { sendEngineError(res, err); }
});

router.post("/create", (req, res) => {
  try {
    const body = req.body as Record<string, unknown>;
    const owner = resolveRequestUserId(req);
    assertProductDeviceAccess(body.agent_access);
    if (Object.hasOwn(body, "timeouts")) throw Object.assign(new Error("Device timeouts are retired and not part of the current engine config"), { status: 400, code: "DEVICE_TIMEOUTS_RETIRED" });
    const { device_id: rawDeviceId, name } = body;
    const requestedId = typeof rawDeviceId === "string" ? rawDeviceId : undefined;
    const type = body.type || "http";
    assertProductProcessSandbox(body.sandbox_enabled);
    if (type === "ssh") throw invalidArgument("Use SSH to install an HTTPS device", "DEVICE_TYPE_UNKNOWN");
    if ((Object.hasOwn(body, "device_id") && !requestedId) || typeof name !== "string" || !name
        || (type !== "local" && type !== "http" && type !== "ws")) {
      sendError(req, res, 400, { code: "DEVICE_FIELDS_REQUIRED" }); return;
    }
    const db = getDb();
    if (requestedId && (isHttpsRuntimeReserved(requestedId) || deploymentDevice(requestedId)
        || db.prepare("SELECT id FROM devices WHERE device_id = ?").get(requestedId))) {
      sendError(req, res, 409, { code: "DEVICE_ID_EXISTS" }); return;
    }
    validateDeviceConfigFields(body, type);
    const wsConfig = type === "ws" ? wsDeviceConfig(body.config, body.ws) : undefined;
    const config: Record<string, unknown> = wsConfig ?? deviceConfig(type, body.config);
    const id = `dev_${randomUUID().slice(0, 12)}`;
    const ts = now();
    const baseUrl = type === "http" && typeof body.base_url === "string" ? body.base_url : null;
    let headers = "{}";
    if (type === "http") {
      const error = checkDeviceBaseUrl(baseUrl ?? "");
      if (error || !baseUrl) { res.status(400).json({ error }); return; }
      if (isHttpsRuntimeReserved(undefined, baseUrl)) {
        res.status(409).json({ code: "SSH_DEVICE_INSTALL_IN_PROGRESS", error: "This HTTPS endpoint has a Runtime operation in progress", retryable: true });
        return;
      }
      const tlsCaPem = normalizeDeviceTlsCa(body.tls_ca_pem, baseUrl);
      if (tlsCaPem) config.tls_ca_pem = tlsCaPem;
      headers = deviceHttpHeaders({ ownerUserId: owner, rowId: id, endpoint: baseUrl, tlsCaPem }, requestedId ?? "(new)", body);
    } else if (wsConfig) {
      headers = prepareWsDeviceHeaders({ ownerUserId: owner, rowId: id, target: wsConfig.ws, deviceToken: body.device_token });
    }
    const configJson = JSON.stringify(config);
    // Only device_id conflicts are retryable here. SQLite enforces uniqueness across all owners.
    const insert = db.prepare(`INSERT INTO devices (id,owner_user_id,device_id,name,description,type,workspace,base_url,headers,config,enabled,sandbox_enabled,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(device_id) DO NOTHING`);
    for (let attempt = 0; attempt < 5; attempt++) {
      const deviceId = requestedId ?? randomBytes(9).toString("base64url");
      if (!requestedId && (isHttpsRuntimeReserved(deviceId) || deploymentDevice(deviceId))) continue;
      const { changes } = insert.run(id, owner, deviceId, name, body.description || "", type, "",
        baseUrl, headers, configJson, 1, 1, ts, ts);
      if (changes) { res.json({ id, device_id: deviceId, created: true }); return; }
      if (requestedId) { sendError(req, res, 409, { code: "DEVICE_ID_EXISTS" }); return; }
    }
    res.status(503).json({ error: "Could not allocate a unique device ID", code: "DEVICE_ID_ALLOCATION_FAILED", retryable: true });
  } catch (err) { sendEngineError(res, err); }
});

router.post("/update", (req, res) => {
  try {
    if (req.body?.id === BUILTIN_LOCAL_DEVICE_ROW_ID) { sendError(req, res, 403, { code: "BUILTIN_DEVICE_READONLY" }); return; }
    const body = req.body as Record<string, unknown>;
    const owner = resolveRequestUserId(req);
    assertProductDeviceAccess(body.agent_access);
    if (Object.hasOwn(body, "timeouts")) throw Object.assign(new Error("Device timeouts are retired and not part of the current engine config"), { status: 400, code: "DEVICE_TIMEOUTS_RETIRED" });
    const row = ownedDevice(body.id, owner);
    if (!row) { sendError(req, res, 404, { code: "DEVICE_NOT_FOUND" }); return; }
    if (row.device_id === BUILTIN_LOCAL_DEVICE_ID) { sendError(req, res, 403, { code: "BUILTIN_DEVICE_READONLY" }); return; }
    if (row.type === "ssh") return rejectRetiredSshDevice();
    if (body.device_id !== undefined && body.device_id !== row.device_id) {
      sendError(req, res, 400, { code: "DEVICE_ID_IMMUTABLE" }); return;
    }
    const type = body.type ?? row.type;
    assertProductProcessSandbox(body.sandbox_enabled);
    if (type !== "local" && type !== "http" && type !== "ws") { sendError(req, res, 400, { code: "DEVICE_TYPE_UNKNOWN" }); return; }
    const deviceId = row.device_id;
    if (deploymentDevice(deviceId)) { sendError(req, res, 409, { code: "DEVICE_ID_EXISTS" }); return; }
    validateDeviceConfigFields(body, type);

    const originalConfig = JSON.parse(row.config);
    const previousConfig = row.type === type && type !== "ws" ? originalConfig : {};
    const installedHttps = row.type === "http" && isInstalledHttpsConfig(originalConfig);
    if (installedHttps && type !== "http") throw invalidArgument("An installed HTTPS device must use its original transport");
    const previousWs = type === "ws" && row.type === "ws" ? readWsDeviceConfig(row.config) : undefined;
    const wsConfig = type === "ws" ? wsDeviceConfig(
      Object.hasOwn(body, "config") ? body.config : { root_path: previousWs?.root_path },
      Object.hasOwn(body, "ws") ? body.ws : previousWs?.ws,
    ) : undefined;
    const config: Record<string, unknown> = wsConfig ?? deviceConfig(type,
      body.config ?? { root_path: previousConfig.root_path });
    if (previousConfig.resources_read_only !== undefined) config.resources_read_only = previousConfig.resources_read_only;
    const baseUrl = type === "http" ? (Object.hasOwn(body, "base_url") ? body.base_url : row.base_url) : null;
    const enabled = body.enabled === undefined ? row.enabled : Number(Boolean(body.enabled));
    let headers = "{}";
    if (wsConfig) {
      headers = prepareWsDeviceHeaders({ ownerUserId: owner, rowId: row.id, target: wsConfig.ws, deviceToken: body.device_token,
        previous: previousWs?.ws ? { target: previousWs.ws, headers: row.headers } : undefined });
    } else if (type === "http") {
      if (typeof baseUrl !== "string") throw invalidArgument("An HTTP(S) device address is required");
      if (row.type === "http" && /^https:\/\//i.test(row.base_url ?? "") && !/^https:\/\//i.test(baseUrl)) {
        throw invalidArgument("Use an HTTPS address for this device", "DEVICE_TLS_HTTPS_REQUIRED");
      }
      if (installedHttps) {
        config.https_installed = true;
        if (previousConfig.https_install_ssh !== undefined) config.https_install_ssh = previousConfig.https_install_ssh;
        // The editable data directory does not relocate the verified Runtime installation.
        for (const field of httpsRuntimeConfigFields) {
          if (Object.hasOwn(previousConfig, field)) config[field] = previousConfig[field];
        }
      }
      // Editing connection settings cannot silently unpin the physical Runtime.
      if (Object.hasOwn(previousConfig, "https_runtime_device_id")) {
        config.https_runtime_device_id = previousConfig.https_runtime_device_id;
      }
      const error = checkDeviceBaseUrl(baseUrl);
      if (error) { res.status(400).json({ error }); return; }
      if (isHttpsRuntimeReserved(deviceId, baseUrl) || isHttpsRuntimeReserved(undefined, row.base_url)) {
        res.status(409).json({ code: "SSH_DEVICE_INSTALL_IN_PROGRESS", error: "This HTTPS endpoint has a Runtime operation in progress", retryable: true });
        return;
      }
      const oldCa = row.type === "http" ? normalizeDeviceTlsCa(previousConfig.tls_ca_pem, row.base_url ?? "") : undefined;
      const tlsCaPem = normalizeDeviceTlsCa(Object.hasOwn(body, "tls_ca_pem") ? body.tls_ca_pem : oldCa, baseUrl);
      if (tlsCaPem) config.tls_ca_pem = tlsCaPem;
      headers = deviceHttpHeaders({ ownerUserId: owner, rowId: row.id, endpoint: baseUrl, tlsCaPem }, deviceId, body,
        row.type === "http" && row.base_url ? { endpoint: row.base_url, tlsCaPem: oldCa, headers: row.headers } : undefined);
      if (baseUrl === row.base_url && tlsCaPem === oldCa && headers === row.headers && config.root_path === previousConfig.root_path) {
        for (const field of ["https_install_request_id", "https_install_connection_id", "https_install_target_hash"]) {
          if (typeof previousConfig[field] === "string") config[field] = previousConfig[field];
        }
      }
    }
    getDb().prepare(`UPDATE devices SET name=?,description=?,type=?,base_url=?,headers=?,config=?,enabled=?,sandbox_enabled=?,updated_at=? WHERE id=? AND owner_user_id=?`)
      .run(body.name ?? row.name, body.description ?? row.description, type, baseUrl, headers,
        JSON.stringify(config), enabled, 1, now(), row.id, owner);
    res.json({ id: body.id, updated: true });
  } catch (err) { sendEngineError(res, err); }
});

router.post("/sandbox", (req, res) => {
  try {
    const { device_id, sandbox_enabled } = req.body;
    const owner = resolveRequestUserId(req);
    if (device_id === BUILTIN_LOCAL_DEVICE_ID) { sendError(req, res, 403, { code: "BUILTIN_DEVICE_READONLY" }); return; }
    if (!device_id || typeof sandbox_enabled !== "boolean") { sendError(req, res, 400, { code: "DEVICE_ID_AND_SANDBOX_REQUIRED" }); return; }
    const detail = requireDeviceForEngine(device_id, owner);
    if (detail.type === "ssh") return rejectRetiredSshDevice();
    assertProductProcessSandbox(sandbox_enabled);
    getDb().prepare("UPDATE devices SET sandbox_enabled=?,updated_at=? WHERE device_id=? AND owner_user_id=?")
      .run(Number(sandbox_enabled), now(), device_id, owner);
    res.json({ device_id, sandbox_enabled, updated: true });
  } catch (err) { sendEngineError(res, err); }
});

router.post("/delete", (req, res) => {
  if (req.body?.id === BUILTIN_LOCAL_DEVICE_ROW_ID) { sendError(req, res, 403, { code: "BUILTIN_DEVICE_NOT_DELETABLE" }); return; }
  const owner = resolveRequestUserId(req);
  const row = ownedDevice(req.body?.id, owner);
  if (!row) { sendError(req, res, 404, { code: "DEVICE_NOT_FOUND" }); return; }
  if (row.device_id === BUILTIN_LOCAL_DEVICE_ID) { sendError(req, res, 403, { code: "BUILTIN_DEVICE_NOT_DELETABLE" }); return; }
  if (isHttpsRuntimeReserved(row.device_id, row.base_url)) {
    res.status(409).json({ code: "SSH_DEVICE_INSTALL_IN_PROGRESS", error: "This HTTPS endpoint has a Runtime operation in progress", retryable: true });
    return;
  }
  getDb().transaction(() => {
    getDb().prepare("DELETE FROM devices WHERE id=? AND owner_user_id=?").run(row.id, owner);
    removeDeviceDirectoryPermissions(owner, row.device_id);
  })();
  res.json({ id: row.id, deleted: true });
});

const engineHostedTestStatus = new Map([
  ["ENGINE_CONTEXT_REQUIRED", 409],
  ["ENGINE_CONTEXT_STALE", 409],
  ["ENGINE_OWNER_MISMATCH", 403],
  ["ENGINE_RESOURCE_SHARING_REQUIRED", 403],
  ["ENGINE_UNREACHABLE", 502],
  ["ENGINE_AUTHENTICATION_FAILED", 502],
  ["WS_DEVICE_TARGET_INVALID", 400],
  ["WS_DEVICE_ENGINE_MISMATCH", 409],
  ["WS_DEVICE_TOKEN_UNAVAILABLE", 503],
  ["WS_DEVICE_CHANGED", 409],
  ["WS_DEVICE_UNREACHABLE", 502],
  ["WS_DEVICE_PROBE_FAILED", 502],
  ["HTTPS_DEVICE_UNREACHABLE", 502],
  ["HTTPS_DEVICE_PROBE_FAILED", 502],
  ["DEVICE_TLS_CA_INVALID", 400],
  ["DEVICE_TLS_VERIFICATION_FAILED", 502],
  ["DEVICE_TOKEN_UNAVAILABLE", 503],
  ["CREDENTIAL_INVALID", 502],
  ["DEVICE_SETTINGS_CHANGED", 409],
  ["DEVICE_IDENTITY_MISMATCH", 409],
  ["DEVICE_PROTOCOL_INCOMPATIBLE", 409],
]);

function sendEngineHostedTestFailure(res: Response, detail: DeviceDetail, code?: string): void {
  const status = code === undefined ? undefined : engineHostedTestStatus.get(code);
  const fallback = detail.type === "ws" ? "WS_DEVICE_PROBE_FAILED" : "HTTPS_DEVICE_PROBE_FAILED";
  const retryable = code === "WS_DEVICE_UNREACHABLE" || code === "HTTPS_DEVICE_UNREACHABLE" || code === "ENGINE_UNREACHABLE";
  res.status(status ?? 502).json({ error: "Device test failed", code: status === undefined ? fallback : code, retryable });
}

async function testEngineHostedDevice(detail: DeviceDetail, res: Response): Promise<void> {
  try {
    const result = currentDeviceProbe(await probeEngineHostedDevice(detail));
    if (result.online) res.json({ ok: true, capabilities: result.capabilities });
    else sendEngineHostedTestFailure(res, detail, result.error_code);
  } catch {
    sendEngineHostedTestFailure(res, detail);
  }
}

/** POST /api/devices/test — probe the saved definition for one owned device. */
function testDevice(engineContext?: RequestHandler): RequestHandler {
  return async (req, res) => {
    try {
      const owner = resolveRequestUserId(req);
      const item = catalogueDevices(owner).find((d) => d.id === req.body?.id);
      if (!item) { sendError(req, res, 404, { code: "DEVICE_NOT_FOUND" }); return; }
      if (item.type === "ssh") return rejectRetiredSshDevice();
      const detail = requireDeviceForEngine(String(item.device_id), owner);
      if (usesEngineDeviceProbe(detail)) {
        if (!engineContext || req.body.connection_id === undefined) { sendEngineHostedTestFailure(res, detail, "ENGINE_CONTEXT_REQUIRED"); return; }
        engineContext(req, res, error => {
          if (error) { sendEngineHostedTestFailure(res, detail); return; }
          void testEngineHostedDevice(detail, res);
        });
        return;
      }
      const root = normalizeDeviceRoot(String(detail.endpoints?.root_path || detail.config?.root_path
        || (detail.type === "local" ? productConfig.localDeviceDataRoot : "/")));
      const device = await connectProductDevice(String(item.device_id), owner, root, { authorizationContextId: newRequestId() });
      // This user-initiated test may verify the Local sandbox; periodic status only reads cached capabilities.
      const facts = await terminalDeviceFacts(device, { probeSandbox: process.platform === "win32" });
      res.json({ ok: true, capabilities: facts });
    } catch (err) { sendEngineError(res, err); }
  };
}

/**
 * The update state of an installed Runtime, for the status read that reached it.
 *
 * It is named from the protocol version the DEVICE reported in this very probe, and from nothing else: not
 * from a package digest, not from a date, not from the product's own copy of what was installed. A device
 * that did not answer cannot say, so for it the answer is `unknown` — the client is told "not known", never
 * "needs an update" and never "is current". Only an installed Runtime that Anywhere manages is asked about;
 * a device added by hand has no Runtime for this product to update.
 */
function runtimeUpdateOf(installedRuntime: boolean, result: { capabilities?: Record<string, unknown> }): { https_runtime_update?: HttpsRuntimeUpdate } {
  if (!installedRuntime) return {};
  return { https_runtime_update: runtimeUpdateFor(result.capabilities?.protocol_version) };
}

/**
 * Read the catalogue from the Engine view the current request captured, and assemble the answer.
 *
 * It works entirely off the request's own Engine scope, so it is one and the same read whether a request asks one
 * Engine or several: every probe, credential and late-receipt fence below it is the ordinary one-Engine one.
 *
 * `only` narrows the answer to those devices. A WebSocket device is answered only by the Engine that issued it;
 * from any other view it is left out — not probed, and not called offline — so a caller that reads several views
 * never has two Engines contradicting each other about one device.
 */
async function readDevicesStatus(owner: string, options: { only?: readonly string[]; warmPlainHttp: boolean; liveness: boolean }): Promise<{
  devices: Array<Record<string, unknown>>; protocol_version: number; engine_reachable: boolean | null;
  engine_error_code?: string; local_devices?: unknown;
}> {
  const context = currentEngineRequest()?.context;
  const only = options.only ? new Set(options.only) : undefined;
  const bulk = options.liveness;
  // Status display never projects the local device onto the Engine (that capture belongs to
  // session-send paths); the catalogue's own type field is authoritative here.
  const details = catalogueDevices(owner).filter((d) => (d.enabled || d.type === "ssh") && (!only || only.has(String(d.device_id))))
    .filter((d) => d.type !== "ws" || (!!context
      && wsDeviceBoundConnectionId(d.ws as WsDeviceConfig | undefined, [context.connection as AvailabilityConnection]) === context.connection.connection_id));
  const definitions = details.filter((d) => d.type !== "local" && d.type !== "ssh")
    .map((d) => requireDeviceForEngine(String(d.device_id), owner));
  // Which of these is a Runtime Anywhere installed, read from the same resolved definition the probe uses.
  const installed = new Set(definitions.filter((d) => d.installedHttps).map((d) => String(d.device_id)));
  const [liveness, probes, localDeclaration] = await Promise.all([
    // A failed liveness read must not discard authenticated capability diagnostics or remote probes.
    bulk ? engineReachable(owner).then(value => ({ reachable: value, error: undefined as string | undefined }),
      () => ({ reachable: null, error: "ENGINE_LIVENESS_READ_FAILED" })) : { reachable: null, error: undefined },
    probeDevicesChunked(definitions, owner, { warmPlainHttp: options.warmPlainHttp }),
    // A bulk read always asks for the Local declaration, even for an empty catalogue: it is the Engine's own
    // statement about this computer and does not depend on there being a Local row to attach it to.
    bulk || details.some(detail => detail.type === "local") ? localDeviceCapability() : undefined,
  ]);
    await currentEngineRequest()?.assertPrincipalCurrent?.();
    // A sibling read can outlast the authority of an already collected result.
    const localCapability = localDeclaration && currentLocalCapability(localDeclaration);
    const byId = new Map(probes.map(currentDeviceProbe).map(d => [d.device_id, d]));
    const devices = details.map((detail) => {
      if (detail.type === "local") {
        return {
          device_id: String(detail.device_id),
          type: "local",
          // Capability declarations do not measure physical device liveness.
          online: null,
          local_capability: localCapability,
        };
      }
      if (detail.type === "ssh") {
        return { device_id: String(detail.device_id), type: "ssh", online: false, error_code: "DEVICE_UNSUPPORTED" };
      }
      const result = byId.get(String(detail.device_id)) || { device_id: String(detail.device_id), online: false };
      const online = result.online === true;
      return { ...result, type: detail.type, online, ...runtimeUpdateOf(installed.has(String(detail.device_id)), result) };
    });
  return { devices, protocol_version: DEVICE_PROTOCOL_VERSION, engine_reachable: liveness.reachable,
    ...(liveness.error ? { engine_error_code: liveness.error } : {}), local_devices: localCapability };
}

/**
 * Read the catalogue through several Engines in one request.
 *
 * WHY PER DEVICE. A WebSocket device is reachable only from the Engine that issued it; every other kind is read
 * from the connection the page is on. A page that shows both used to need one request per Engine and had to merge
 * the answers itself. Here the caller says which Engine answers for which device, and this runs the ordinary
 * one-Engine read once per Engine, each under that Engine's own captured, authorized connection.
 *
 * WHAT IS NOT RELAXED. Each Engine is authorized exactly as a single-Engine request authorizes it: owned by the
 * caller, active and credentialed, and — for a WebSocket device — its own by address and product. An entry whose
 * Engine may not answer for it is refused for that entry alone, with the code the one-Engine read gives, and the
 * other entries still answer.
 */
async function statusByDeviceViews(views: readonly DeviceStatusView[], owner: string, principal: TrustedEnginePrincipal): Promise<{
  devices: Array<Record<string, unknown>>; protocol_version: number; engine_reachable: null; local_devices: undefined;
}> {
  const catalogue = new Map(catalogueDevices(owner).map(item => [String(item.device_id), item]));
  const backend = engineBackendServices();
  // The same shape a one-Engine read gives for a device it could not answer for.
  const refused = (device_id: string, code: string, message: string) => ({ device_id, type: String(catalogue.get(device_id)?.type ?? ""),
    online: false as const, direct: false, error: message, error_code: code });
  const devices: Array<Record<string, unknown>> = [];
  const groups = new Map<string, string[]>();
  const seen = new Set<string>();
  for (const { device_id, connection_id } of views) {
    if (seen.has(device_id)) continue;
    seen.add(device_id);
    const item = catalogue.get(device_id);
    if (!item || !(item.enabled || item.type === "ssh")) { devices.push(refused(device_id, "DEVICE_NOT_FOUND", "The device is not in this account's catalogue")); continue; }
    // A WebSocket device is answered only by the Engine that issued it. Anything else is refused, never re-routed:
    // the caller named a view, and quietly asking a different Engine would hide that the name was wrong.
    if (item.type === "ws") {
      const connection = backend.store.connection(owner, connection_id) as AvailabilityConnection | undefined;
      if (!connection || wsDeviceBoundConnectionId(item.ws as WsDeviceConfig | undefined, [connection]) !== connection_id) {
        devices.push(refused(device_id, "WS_DEVICE_ENGINE_MISMATCH", "WebSocket device requires its source Engine address and product"));
        continue;
      }
    }
    groups.set(connection_id, [...groups.get(connection_id) ?? [], device_id]);
  }
  // One Engine's read at a time, each under its own captured connection. An Engine this request may not use at all
  // refuses exactly the devices that named it; the other Engines' devices still answer.
  for (const [connection_id, device_ids] of groups) {
    let context: EngineContext;
    try {
      context = backend.resolver.resolveForNewSession(principal, { connection_id, window_id: "device-status", selection_revision: "1", request_id: randomUUID() });
    } catch (error) {
      const code = (error as { code?: string }).code ?? "ENGINE_CONNECTION_NOT_FOUND";
      for (const device_id of device_ids) devices.push(refused(device_id, code, "The Engine connection could not be authorized for this read"));
      continue;
    }
    const answer = await withEngineRequest({ principal, context, sessions: new Map(), clients: backend.clients, keys: backend.keys,
      store: backend.store, vault: backend.vault, reverseDevices: backend.reverseDevices, pendingBindings: new Map() }, async () =>
      readDevicesStatus(owner, { only: device_ids, warmPlainHttp: false, liveness: false }));
    await backend.clients.assert(context);
    devices.push(...answer.devices);
  }
  return { devices, protocol_version: DEVICE_PROTOCOL_VERSION, engine_reachable: null, local_devices: undefined };
}

/** Device catalogue health is independent of the authenticated agent-engine reachability reported alongside it. */
router.post("/status", async (req, res) => {
  try {
    const owner = resolveRequestUserId(req);
    if (isRecord(req.body) && req.body.devices !== undefined) {
      res.json(await statusByDeviceViews(req.body.devices as DeviceStatusView[], owner, enginePrincipalForRequest(req)));
      return;
    }
    const selected: unknown = req.body?.device_id;
    if (selected !== undefined && (typeof selected !== "string" || !selected.trim())) {
      throw invalidArgument("device_id must be a non-empty string");
    }
    const bulk = selected === undefined;
    const context = currentEngineRequest()?.context;
    // Require the explicit scope captured by device status middleware. A primary fallback or a
    // bulk catalogue read cannot authorize projecting plain HTTP endpoints to an Engine.
    const warmPlainHttp = !bulk && !!context && (
      (context.target.scope === "new_session" && context.target.window_id === "device-status"
        && req.body?.connection_id === context.connection.connection_id)
      || (context.target.scope === "agent_session" && req.body?.session_id === context.target.product_session_id)
    );
    res.json(await readDevicesStatus(owner, { ...(bulk ? {} : { only: [String(selected)] }), warmPlainHttp, liveness: bulk }));
  } catch (err) { sendEngineError(res, err); }
});

/** Device actions that contact an Engine use the captured, authorized connection. */
export function createDeviceRoutes(deviceContext: RequestHandler): Router {
  return Router()
    .post("/share/export", exportStoredDeviceShare)
    .use((req, res, next) => {
      try { enginePrincipalForRequest(req); }
      catch (error) { sendEngineError(res, error); return; }
      next();
    }).post("/status", deviceContext).post("/test", testDevice(deviceContext))
    .post("/share/export-local", deviceContext, exportLocalDeviceShare)
    .post("/share/import", deviceContext, importDeviceShareConfiguration)
    // Creating the dedicated account is the first step of an installation: same Engine binding as the rest of it.
    .post(["/https-install/check-host", "/https-install", "/https-install/create-account", "/https-start/check-host", "/https-start"], deviceContext)
    .post("/ws-check", deviceContext)
    .use(createHttpsDeviceInstallRouter()).use(createHttpsDeviceStartRouter()).use(createWsDeviceCheckRouter()).use(router);
}

export default Router().post("/test", testDevice()).use(router);
