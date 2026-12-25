import type { DeviceShareConfiguration, ManagedDevice, WsDeviceConfig } from "../../api";
import type { EngineConnectionDTO } from "../../../../contracts/engine-connections";
import { currentEngine, engineDirectory } from "../../services/engineSelection";
import { userScopeOwner, userScopeVersion } from "../../utils/userScope";

/** Validate enough of the envelope to preview safely. The server validates and verifies the full configuration. */
export function readDeviceShare(value: unknown): DeviceShareConfiguration | null {
  if (!isRecord(value) || value.format !== "anywhere-device" || value.version !== 1
    || !hasText(value.name) || !hasText(value.root_path) || !hasText(value.device_token)) return null;
  const common = {
    format: value.format,
    version: value.version,
    name: value.name,
    root_path: value.root_path,
    device_token: value.device_token,
  } as const;
  if (value.type === "http") {
    if (!onlyKeys(value, ["base_url", "tls_ca_pem", "runtime_device_id"]) || !hasText(value.base_url)
      || !connectionAddress(value.base_url)?.startsWith("https://")
      || (value.tls_ca_pem !== undefined && typeof value.tls_ca_pem !== "string")
      || (value.runtime_device_id !== undefined && !hasText(value.runtime_device_id))) return null;
    return { ...common, type: "http", base_url: value.base_url,
      ...(value.tls_ca_pem === undefined ? {} : { tls_ca_pem: value.tls_ca_pem }),
      ...(value.runtime_device_id === undefined ? {} : { runtime_device_id: value.runtime_device_id }) };
  }
  if (value.type === "ws") {
    const ws = value.ws;
    if (!onlyKeys(value, ["ws"]) || !isRecord(ws) || Object.keys(ws).length !== 3
      || !hasText(ws.engine_url) || !connectionAddress(ws.engine_url) || !hasText(ws.product_id) || !hasText(ws.endpoint)) return null;
    return { ...common, type: "ws", ws: { engine_url: ws.engine_url, product_id: ws.product_id, endpoint: ws.endpoint } };
  }
  return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function hasText(value: unknown): value is string {
  return typeof value === "string" && !!value.trim();
}

const shareKeys = ["format", "version", "name", "root_path", "device_token", "type"];
function onlyKeys(value: Record<string, unknown>, extraKeys: string[]): boolean {
  return Object.keys(value).every(key => shareKeys.includes(key) || extraKeys.includes(key));
}

export function parseDeviceShare(text: string): DeviceShareConfiguration | null {
  // Accommodates the full CA bundle plus JSON escaping while bounding arbitrary clipboard input.
  if (text.length > 1024 * 1024) return null;
  try { return readDeviceShare(JSON.parse(text.trim())); }
  catch { return null; }
}

export function connectionAddress(value: string): string | undefined {
  const address = value.trim();
  if (!/^https?:\/\/[^/?#@]+/i.test(address) || /[\s\\?#\p{Cc}]/u.test(address)) return;
  try {
    const url = new URL(address);
    if (!url.username && !url.password && !/^https?:\/\/[^/]*@/i.test(address)) return url.href.replace(/\/+$/, "");
  } catch { /* Invalid addresses cannot be previewed or matched. */ }
}

export function matchesDeviceSource(engine: Readonly<EngineConnectionDTO>, ws: Pick<WsDeviceConfig, "engine_url" | "product_id">): boolean {
  const source = connectionAddress(ws.engine_url);
  return !!source && connectionAddress(engine.endpoint) === source && engine.product_id === ws.product_id;
}

export function isAuthorizedShareEngine(engine: Readonly<EngineConnectionDTO> | null | undefined): engine is Readonly<EngineConnectionDTO> {
  return !!engine && engine.owner_user_id === userScopeOwner() && engine.state === "active" && engine.credential_configured
    && (engine.kind === "builtin_local" || engine.configuration_sharing_allowed);
}

export function engineShareRevision(engine?: Readonly<EngineConnectionDTO> | null): string {
  return engine ? JSON.stringify([engine.owner_user_id, engine.connection_id, engine.endpoint, engine.product_id, engine.connection_revision,
    engine.product_auth_version, engine.product_key_version, engine.state, engine.credential_configured, engine.configuration_sharing_allowed]) : "";
}

export const shareSelectionRevision = () => engineDirectory.value?.selectionRevision.value;
export const shareSelectedEngineRevision = () => engineShareRevision(currentEngine.value);

export function captureDeviceShareSelection(): () => boolean {
  const owner = userScopeVersion();
  const directory = engineDirectory.value;
  const selection = shareSelectionRevision();
  const engine = shareSelectedEngineRevision();
  return () => owner === userScopeVersion() && directory === engineDirectory.value
    && selection === shareSelectionRevision() && engine === shareSelectedEngineRevision();
}

export function deviceShareImportErrorKey(code?: string): string {
  switch (code) {
    case "DEVICE_SHARE_INVALID_CONFIGURATION": return "settings.devices.share.invalid";
    case "DEVICE_SHARE_CONFLICT": return "settings.devices.share.conflict";
    case "DEVICE_IDENTITY_MISMATCH": return "settings.devices.share.identityMismatch";
    case "CREDENTIAL_INVALID": return "settings.devices.share.credentialInvalid";
    case "DEVICE_SHARE_ROOT_UNAVAILABLE": return "settings.devices.share.rootUnavailable";
    case "WS_DEVICE_SOURCE_AMBIGUOUS": return "settings.devices.share.ambiguousSource";
    case "WS_DEVICE_ENGINE_MISMATCH": return "settings.devices.share.missingSource";
    case "ENGINE_CONNECTION_NOT_FOUND":
    case "ENGINE_CONNECTION_REMOVED":
    case "ENGINE_OWNER_MISMATCH":
    case "ENGINE_CONTEXT_REQUIRED":
    case "ENGINE_RESOURCE_SHARING_REQUIRED": return "settings.devices.share.selectEngine";
    case "ENGINE_UNREACHABLE": return "settings.devices.status.unreachable";
    case "DEVICE_PROTOCOL_INCOMPATIBLE": return "settings.devices.protocolIncompatible";
    case "DEVICE_TLS_VERIFICATION_FAILED": return "settings.devices.https.tlsFailed";
    case "HTTPS_DEVICE_UNREACHABLE": return "settings.devices.https.unreachable";
    case "WS_DEVICE_UNREACHABLE": return "settings.devices.ws.unreachable";
    default: return "settings.devices.share.importFailed";
  }
}

export function isShareableSavedDevice(row: ManagedDevice): boolean {
  return !row.managed_by && !!row.updated_at && row.device_token_configured === true && (row.type === "ws" && !!row.ws
    || row.type === "http" && /^https:\/\//i.test(row.base_url ?? ""));
}

export class DeviceShareClipboardError extends Error {}

/** Hand the browser the promise during the menu gesture. Some platforms expire activation while the export is in flight. */
export async function writeDeviceShare(load: () => Promise<DeviceShareConfiguration>, current: () => boolean): Promise<void> {
  const clipboard = navigator.clipboard;
  if (!clipboard) throw new DeviceShareClipboardError();
  async function exportedText(): Promise<string> {
    const result = await load();
    if (!current()) throw new DOMException("Device share context changed", "AbortError");
    const configuration = readDeviceShare(result);
    if (!configuration) throw new Error("Invalid device share response");
    return JSON.stringify(configuration, null, 2);
  }
  if (typeof clipboard.write === "function" && typeof ClipboardItem === "function") {
    const text = Promise.resolve().then(exportedText);
    const blob = text.then(value => new Blob([value], { type: "text/plain" }));
    // The promised representation also rejects if the account, selection or row changes.
    // Observe it even when the platform rejects clipboard permission before consuming it.
    void blob.catch(() => undefined);
    const write = async () => {
      try { await clipboard.write([new ClipboardItem({ "text/plain": blob })]); }
      catch { throw new DeviceShareClipboardError(); }
    };
    await Promise.all([text, write()]);
    return;
  }
  if (typeof clipboard.writeText !== "function") throw new DeviceShareClipboardError();
  const text = await exportedText();
  if (!current()) return;
  try { await clipboard.writeText(text); }
  catch { throw new DeviceShareClipboardError(); }
}
