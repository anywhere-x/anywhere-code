import type { Request, RequestHandler } from "express";
import type { DeviceShareConfiguration } from "../../../contracts/device-catalog";
import { productConfig } from "../config";
import { getDb } from "../db";
import { isAllowedHostHeader } from "../middleware/origin-guard";
import { requireDeviceDataRoot } from "../services/device-data-root";
import { BUILTIN_LOCAL_DEVICE_ID, resolveDeviceForEngine } from "../services/device-resolver";
import { normalizeDeviceShareConfiguration } from "../services/device-share-config";
import { normalizeDeviceTlsCa } from "../services/device-tls-config";
import { EngineContextError, engineFailure } from "../services/engine/context";
import { EngineCredentialVault } from "../services/engine/credential-vault";
import { currentEngineRequest } from "../services/engine/request-context";
import { isStoredHttpDeviceToken, readHttpsRuntimeDeviceId } from "../services/http-device-config";
import { readWsDeviceConfig } from "../services/ws-device-config";
import { enginePrincipalForRequest } from "./engine-connections";

const loopback = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);
const unavailable = () => engineFailure("DEVICE_SHARE_UNAVAILABLE", "These device settings cannot be copied");

interface DeviceRow {
  id: string;
  device_id: string;
  name: string;
  type: string;
  base_url: string | null;
  config: string;
  headers: string;
  updated_at: string;
}

function readInput(body: unknown, keys: readonly string[]): Record<string, string> {
  if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== keys.length
      || keys.some(key => !Object.hasOwn(body, key) || typeof (body as Record<string, unknown>)[key] !== "string")) {
    engineFailure("INVALID_ARGUMENT", "Select a device to copy", 400);
  }
  const input = body as Record<string, string>;
  if (keys.some(key => !/^[!-~]{1,128}$/.test(input[key]))) engineFailure("INVALID_ARGUMENT", "Select a device to copy", 400);
  return input;
}

function normalizeShare(value: unknown): DeviceShareConfiguration {
  try { return normalizeDeviceShareConfiguration(value); }
  catch { return unavailable(); }
}

function readStoredShare(req: Request, owner: string): DeviceShareConfiguration {
  const { id, expected_updated_at } = readInput(req.body, ["id", "expected_updated_at"]);
  const db = getDb();
  return db.transaction(() => {
    const row = db.prepare<[string, string], DeviceRow>(`SELECT id,device_id,name,type,base_url,config,headers,updated_at
      FROM devices WHERE id=? AND owner_user_id=?`).get(id, owner);
    if (!row) engineFailure("DEVICE_NOT_FOUND", "Device not found", 404);
    if (row.updated_at !== expected_updated_at) engineFailure("DEVICE_SETTINGS_CHANGED", "The saved device settings changed");
    const vault = new EngineCredentialVault(db, productConfig.dataRoot);
    const common = { format: "anywhere-device", version: 1, name: row.name };
    if (row.type === "ws") {
      const { ws, root_path } = readWsDeviceConfig(row.config);
      if (!ws || !root_path) return unavailable();
      const device_token = vault.openWsDeviceToken({ ownerUserId: owner, rowId: row.id, target: ws }, row.headers);
      return normalizeShare({ ...common, type: "ws", ws, root_path, device_token });
    }
    if (row.type !== "http" || !row.base_url || !/^https:\/\//i.test(row.base_url) || !isStoredHttpDeviceToken(row.headers)) return unavailable();
    let config: Record<string, unknown>, tls_ca_pem: string | undefined, runtime_device_id: string | undefined;
    try {
      config = JSON.parse(row.config);
      tls_ca_pem = normalizeDeviceTlsCa(config.tls_ca_pem, row.base_url);
      runtime_device_id = readHttpsRuntimeDeviceId(config, row.device_id);
    } catch { return unavailable(); }
    const device_token = vault.openHttpDeviceToken({ ownerUserId: owner, rowId: row.id, endpoint: row.base_url, tlsCaPem: tls_ca_pem }, row.headers);
    return normalizeShare({ ...common, type: "http", base_url: row.base_url, root_path: config.root_path,
      ...(tls_ca_pem === undefined ? {} : { tls_ca_pem }), ...(runtime_device_id === undefined ? {} : { runtime_device_id }), device_token });
  })();
}

interface ShareRead { configuration: DeviceShareConfiguration; assertCurrent?: () => void }

async function readLocalShare(req: Request, owner: string): Promise<ShareRead> {
  const { connection_id } = readInput(req.body, ["connection_id"]);
  const scope = currentEngineRequest();
  const context = scope?.context;
  // The copy is addressed to the request's connection. It does not depend on a window selecting that Engine:
  // this computer's channel follows the connection's own device grant.
  if (!context || context.connection.connection_id !== connection_id
    || context.connection.kind !== "manual_remote" || context.principal.owner_user_id !== owner || context.connection.owner_user_id !== owner) {
    engineFailure("ENGINE_CONNECTION_INVALID", "Name the remote Engine that receives this local device", 400);
  }
  if (!scope?.reverseDevices?.readSelectedLocalShare || !scope.assertPrincipalCurrent) {
    engineFailure("ENGINE_DEVICE_NOT_READY", "The local device is not connected to the selected Engine");
  }
  const detail = resolveDeviceForEngine(BUILTIN_LOCAL_DEVICE_ID, owner);
  if (!detail) return unavailable();
  const projection = await scope.reverseDevices.readSelectedLocalShare(context, detail, scope.assertPrincipalCurrent);
  const configuration = normalizeShare({ format: "anywhere-device", version: 1, type: "ws", name: detail.name,
    root_path: requireDeviceDataRoot(detail), device_token: projection.credential,
    ws: { engine_url: context.connection.endpoint, product_id: context.connection.product_id, endpoint: projection.endpoint } });
  return { configuration, assertCurrent: () => { scope.clients.assert(context); projection.assertCurrent?.(); } };
}

function shareExport(read: (req: Request, owner: string) => ShareRead | Promise<ShareRead>): RequestHandler {
  return async (req, res) => {
    res.set("Cache-Control", "no-store").type("json");
    try {
      const principal = enginePrincipalForRequest(req);
      if (principal.authentication_mode === "trusted_local_single_user"
        && (!loopback.has(req.socket.remoteAddress ?? "") || !isAllowedHostHeader(req.headers.host))) {
        engineFailure("DEVICE_SHARE_LOCAL_ONLY", "Sign in or copy the device from the local computer", 403);
      }
      const { configuration, assertCurrent } = await read(req, principal.owner_user_id);
      assertCurrent?.();
      // An explicit clipboard response is never cached or used to derive an ETag.
      res.end(JSON.stringify(configuration));
    } catch (error) {
      const status = error instanceof EngineContextError ? error.status : 500;
      const code = error instanceof EngineContextError ? error.code : "DEVICE_SHARE_EXPORT_FAILED";
      res.status(status).end(JSON.stringify({ code, error: "Could not copy the device settings", retryable: code === "DEVICE_SETTINGS_CHANGED" }));
    }
  };
}

export const exportStoredDeviceShare = shareExport((req, owner) => ({ configuration: readStoredShare(req, owner) }));
export const exportLocalDeviceShare = shareExport(readLocalShare);
