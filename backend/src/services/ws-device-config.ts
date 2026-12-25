import type { WsDeviceConfig } from "../../../contracts/device-catalog";
import { productConfig } from "../config";
import { getDb } from "../db";
import { normalizeDeviceRoot } from "./device-data-root";
import { invalidArgument } from "./engine-errors";
import { hasDeviceConfigControlCharacters as hasControlCharacters, isDeviceConfigRecord as isRecord, normalizeEngineDeviceSource } from "./engine-hosted-device-config";
import { EngineCredentialVault, hasWsDeviceToken, isReverseDeviceEndpoint, type WsDeviceTokenBinding } from "./engine/credential-vault";

function targetError(message: string): never {
  throw invalidArgument(message, "WS_DEVICE_TARGET_INVALID");
}

/** Source identity only. Validation never contacts the declared URL. */
export function normalizeWsDeviceTarget(raw: unknown): WsDeviceConfig {
  if (!isRecord(raw) || Object.keys(raw).some(key => !["engine_url", "product_id", "endpoint"].includes(key))) {
    return targetError("WebSocket device settings require engine_url, product_id and endpoint");
  }
  const endpoint = typeof raw.endpoint === "string" ? raw.endpoint.trim() : raw.endpoint;
  if (!isReverseDeviceEndpoint(endpoint)) return targetError("An engine-issued WebSocket device Endpoint is required");
  return { ...normalizeEngineDeviceSource(raw, targetError), endpoint };
}

export function wsDeviceConfig(raw: unknown, ws: unknown): { root_path: string; ws: WsDeviceConfig } {
  if (!isRecord(raw) || Object.keys(raw).some(key => key !== "root_path")) {
    throw invalidArgument("WebSocket device config only accepts root_path", "DEVICE_ROOT_PATH_INVALID");
  }
  let rootPath: string;
  try { rootPath = normalizeDeviceRoot(raw.root_path); }
  catch { throw invalidArgument("root_path must be an absolute path on the device", "DEVICE_ROOT_PATH_INVALID"); }
  return { root_path: rootPath, ws: normalizeWsDeviceTarget(ws) };
}

export function sameWsDeviceTarget(left: WsDeviceConfig, right: WsDeviceConfig): boolean {
  return left.engine_url === right.engine_url && left.product_id === right.product_id && left.endpoint === right.endpoint;
}

/** Keep the catalogue readable and editable even when a saved WS target is damaged. */
export function readWsDeviceConfig(stored: unknown): { root_path?: string; ws?: WsDeviceConfig } {
  try {
    const parsed: unknown = JSON.parse(String(stored));
    if (!isRecord(parsed)) return {};
    const root = typeof parsed.root_path === "string" ? { root_path: parsed.root_path } : {};
    try { return { ...root, ws: normalizeWsDeviceTarget(parsed.ws) }; }
    catch { return root; }
  } catch { return {}; }
}

/** An omitted token can preserve the previous seal only for exactly the same normalized target. */
export function prepareWsDeviceHeaders(input: WsDeviceTokenBinding & {
  deviceToken?: unknown;
  previous?: { target: WsDeviceConfig; headers: string };
}): string {
  const { deviceToken, previous, ownerUserId, rowId } = input;
  const target = normalizeWsDeviceTarget(input.target);
  if (deviceToken === undefined) {
    if (previous && sameWsDeviceTarget(target, previous.target) && hasWsDeviceToken(previous.headers)) {
      return previous.headers;
    }
    throw invalidArgument("Enter a WebSocket device token for this target", "WS_DEVICE_TOKEN_REQUIRED");
  }
  if (typeof deviceToken !== "string" || !deviceToken.trim() || hasControlCharacters(deviceToken)) {
    throw invalidArgument("The WebSocket device token must be a non-empty single-line string", "WS_DEVICE_TOKEN_INVALID");
  }
  return new EngineCredentialVault(getDb(), productConfig.dataRoot).sealWsDeviceToken({ ownerUserId, rowId, target }, deviceToken);
}
