/** Project the product catalogue into request-owned Engine device definitions. */
import type { DeviceDefinition, WorkspaceDefinition } from "@anywhere-x/engine-sdk";
import { productConfig } from "../config";
import { getDb } from "../db";
import { requireDeviceDataRoot } from "./device-data-root";
import type { DeviceDetail } from "./device-resolver";
import { normalizeDeviceTlsCa } from "./device-tls-config";
import { assertHttpDeviceCurrent, httpCredentialForDevice } from "./http-device-config";
import { engineFailure, type EngineContext } from "./engine/context";
import { EngineCredentialVault } from "./engine/credential-vault";
import { validateEngineEndpoint } from "./engine/identity";
import { sealSecret } from "./engine/seal";
import { assertEngineConfigurationSharing, assertLocalDeviceAllowed, currentEngineRequest, guardDeviceProjection } from "./engine/request-context";
import { readWsDeviceConfig, sameWsDeviceTarget } from "./ws-device-config";

export function rejectRetiredSshDevice(): never {
  return engineFailure("DEVICE_UNSUPPORTED", "Legacy SSH devices are retired. Add a new Rust HTTPS device in Device Settings.", 409);
}

function unsupported(message: string): never {
  return engineFailure("DEVICE_UNSUPPORTED", message, 400);
}

async function projectWsDevice(detail: DeviceDetail): Promise<DeviceDefinition & { root: string }> {
  const request = currentEngineRequest();
  const context = request?.context;
  if (!context) engineFailure("ENGINE_CONTEXT_REQUIRED", "Device use requires an authorized Engine connection");
  const ownerUserId = request.principal.owner_user_id;
  if (detail.wsOwner !== ownerUserId || context.principal.owner_user_id !== ownerUserId || context.connection.owner_user_id !== ownerUserId) {
    engineFailure("ENGINE_OWNER_MISMATCH", "WebSocket device does not belong to the current product user", 403);
  }
  const rowId = detail.wsRowId;
  if (!detail.ws || !rowId) engineFailure("WS_DEVICE_TARGET_INVALID", "The saved WebSocket device target is invalid", 400);
  const target = { ...detail.ws };
  if (target.engine_url !== validateEngineEndpoint(context.connection.endpoint) || target.product_id !== context.connection.product_id) {
    engineFailure("WS_DEVICE_ENGINE_MISMATCH", "WebSocket device requires its source Engine address and product");
  }
  assertEngineConfigurationSharing();
  const deviceId = detail.device_id;
  const root = requireDeviceDataRoot(detail);
  const configuredRoot = detail.config?.root_path;
  const binding = context.target;
  if (binding.scope === "direct_device" && (!("device_endpoint" in binding) || binding.device_endpoint !== target.endpoint
    || binding.device_ref !== deviceId || binding.root !== root)) {
    engineFailure("ENGINE_DEVICE_AUTHORIZATION_MISMATCH", "The authorized device selection does not match the saved device", 403);
  }

  await request.assertPrincipalCurrent?.();
  request.clients.assert(context);
  const db = getDb();
  const query = db.prepare<[string, string, string], { headers: string; config: string }>(`SELECT headers, config FROM devices
    WHERE owner_user_id=? AND id=? AND device_id=? AND type='ws' AND enabled=1`);
  const read = () => query.get(ownerUserId, rowId, deviceId);
  const changed = () => engineFailure("WS_DEVICE_CHANGED", "The WebSocket device settings changed or the device was removed");
  const snapshot = read() ?? changed();
  const config = readWsDeviceConfig(snapshot.config);
  if (!config.ws || !sameWsDeviceTarget(target, config.ws) || config.root_path !== configuredRoot) changed();
  const vault = new EngineCredentialVault(db, productConfig.dataRoot);
  const token = await sealSecret(vault.openWsDeviceToken({ ownerUserId, rowId, target }, snapshot.headers));
  await request.assertPrincipalCurrent?.();
  const definition = { id: deviceId, type: "ws", root, endpoint: target.endpoint, token } as const;
  guardDeviceProjection(definition, (destination?: EngineContext) => {
    if (destination !== context) engineFailure("ENGINE_CONTEXT_STALE", "Device definition belongs to a different Engine request");
    request.clients.assert(context);
    const current = read();
    if (!current || current.config !== snapshot.config || current.headers !== snapshot.headers) changed();
  });
  return definition;
}

/** Validate the HTTP definition before any Engine call. Workspaces prepare every HTTP device before sealing tokens. */
export function prepareHttpDeviceDefinition(detail: DeviceDetail, requireCredential = false) {
  const baseUrl = detail.endpoints?.base_url;
  if (typeof baseUrl !== "string" || !baseUrl.trim()) return unsupported(`HTTP device ${detail.device_id} is missing base_url`);
  const root = requireDeviceDataRoot(detail);
  const ca = normalizeDeviceTlsCa(detail.endpoints?.tls_ca_pem, baseUrl);
  const request = currentEngineRequest(), context = request?.context;
  if (detail.httpRow && context && detail.httpRow.ownerUserId !== context.principal.owner_user_id) {
    engineFailure("ENGINE_OWNER_MISMATCH", "HTTP device does not belong to the current product user", 403);
  }
  assertHttpDeviceCurrent(detail);
  const credential = httpCredentialForDevice(detail);
  if (requireCredential && !credential) return unsupported(`HTTP device ${detail.device_id} is missing its access token`);

  const assertCurrent = (destination?: EngineContext) => {
    if (destination !== context) engineFailure("ENGINE_CONTEXT_STALE", "Device definition belongs to a different Engine request");
    assertHttpDeviceCurrent(detail);
  };
  return async () => {
    assertCurrent(currentEngineRequest()?.context);
    const definition = {
      id: detail.device_id, type: "http" as const, root, base_url: baseUrl,
      ...(detail.httpsRuntimeDeviceId ? { device_id: detail.httpsRuntimeDeviceId } : {}),
      ...(ca ? { tls_ca_pem: ca } : {}),
      ...(credential ? { token: await sealSecret(credential) } : {}),
    };
    if (detail.httpRow) {
      await request?.assertPrincipalCurrent?.();
      guardDeviceProjection(definition, assertCurrent);
    }
    return definition;
  };
}

/** Seal Device Runtime credentials with the captured Engine's transport key. */
export async function toDeviceDefinition(detail: DeviceDetail): Promise<DeviceDefinition & { root: string }> {
  if (detail.type === "ws") return projectWsDevice(detail);
  if (detail.type === "local") {
    const root = requireDeviceDataRoot(detail);
    const request = currentEngineRequest(), context = request?.context;
    if (!context) engineFailure("ENGINE_CONTEXT_REQUIRED", "Local device use requires an authorized Engine connection");
    if (context.connection.kind === "builtin_local") return { id: detail.device_id, type: "local", root };
    assertLocalDeviceAllowed();
    if (!request.reverseDevices) engineFailure("DEVICE_UNAVAILABLE", "The product device connector is unavailable", 503);
    const reverse = await request.reverseDevices.lookupSelected(context, detail, request.assertPrincipalCurrent);
    return { id: detail.device_id, type: "ws", root, endpoint: reverse.endpoint, token: await sealSecret(reverse.credential) };
  }

  if (detail.type === "http") return prepareHttpDeviceDefinition(detail)();

  if (detail.type === "ssh") {
    const request = currentEngineRequest();
    if (request && detail.sshOwner !== undefined && detail.sshOwner !== request.principal.owner_user_id) {
      engineFailure("ENGINE_OWNER_MISMATCH", "SSH device does not belong to the current product user", 403);
    }
    if (request?.context?.connection.kind === "manual_remote") assertLocalDeviceAllowed();
    return rejectRetiredSshDevice();
  }

  return unsupported(`Device ${detail.device_id} has type ${detail.type}, which is unsupported by engine device passthrough`);
}

/** A standalone Engine operation carries the full Device definition. */
export async function toWorkspaceDefinition(detail: DeviceDetail, workspacePath?: string): Promise<WorkspaceDefinition> {
  const device = await toDeviceDefinition(detail);
  return { id: `ws-${detail.device_id}`, path: workspacePath?.trim() ? workspacePath : device.root, device };
}
