import type { DeviceShareConfiguration } from "../../../contracts/device-catalog";
import { normalizeDeviceRoot } from "./device-data-root";
import { normalizeDeviceTlsCa } from "./device-tls-config";
import { checkDeviceBaseUrl } from "./device-url";
import { engineFailure } from "./engine/context";
import { isHttpsRuntimeDeviceId } from "./http-device-config";
import { normalizeWsDeviceTarget } from "./ws-device-config";

const commonFields = ["format", "version", "type", "name", "root_path", "device_token"];
const maxUrlBytes = 4096;
const unsafeText = /[\p{Cc}\p{Cs}]/u;

function invalid(): never {
  return engineFailure("DEVICE_SHARE_INVALID_CONFIGURATION", "Enter a valid Anywhere device share configuration", 400);
}

function ownsFields(value: unknown, required: readonly string[], optional: readonly string[] = []): value is Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return (prototype === Object.prototype || prototype === null)
    && required.every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => required.includes(key) || optional.includes(key));
}

function boundedText(value: unknown, maxBytes: number): value is string {
  return typeof value === "string" && value.length <= maxBytes && Buffer.byteLength(value) <= maxBytes
    && Boolean(value.trim()) && !unsafeText.test(value);
}

/** Normalize the effective base URL for share/duplicate matching. Legacy vault bindings keep their exact saved URL. */
export function normalizeSharedHttpsBaseUrl(value: unknown): string | undefined {
  if (!boundedText(value, maxUrlBytes) || !/^https:\/\//i.test(value) || checkDeviceBaseUrl(value)) return undefined;
  const url = new URL(value).href.replace(/\/+$/, "");
  return url.length <= maxUrlBytes ? url : undefined;
}

/** Validate and construct a portable share without copying extra fields. Errors never include input. */
export function normalizeDeviceShareConfiguration(value: unknown): DeviceShareConfiguration {
  if (!ownsFields(value, commonFields, ["base_url", "tls_ca_pem", "runtime_device_id", "ws"])
      || value.format !== "anywhere-device" || value.version !== 1 || !boundedText(value.name, 256)
      || !boundedText(value.root_path, 4096) || !boundedText(value.device_token, 8192)) return invalid();
  let rootPath: string;
  try { rootPath = normalizeDeviceRoot(value.root_path); }
  catch { return invalid(); }
  const common = { format: "anywhere-device", version: 1, name: value.name.trim(), root_path: rootPath,
    device_token: value.device_token } as const;
  if (value.type === "http") {
    if (Object.hasOwn(value, "ws") || /[^!-~]/.test(value.device_token)) return invalid();
    const baseUrl = normalizeSharedHttpsBaseUrl(value.base_url);
    if (!baseUrl) return engineFailure("DEVICE_TLS_HTTPS_REQUIRED", "The shared Runtime requires a valid HTTPS address", 400);
    const runtimeId = value.runtime_device_id;
    if (Object.hasOwn(value, "runtime_device_id") && !isHttpsRuntimeDeviceId(runtimeId)) return invalid();
    let ca: string | undefined;
    if (Object.hasOwn(value, "tls_ca_pem")) {
      if (typeof value.tls_ca_pem !== "string") return invalid();
      ca = normalizeDeviceTlsCa(value.tls_ca_pem, baseUrl);
    }
    return { ...common, type: "http", base_url: baseUrl, ...(ca ? { tls_ca_pem: ca } : {}),
      ...(typeof runtimeId === "string" ? { runtime_device_id: runtimeId } : {}) };
  }
  if (value.type !== "ws" || !ownsFields(value, [...commonFields, "ws"])
      || !ownsFields(value.ws, ["engine_url", "product_id", "endpoint"])
      || !boundedText(value.ws.engine_url, maxUrlBytes) || !boundedText(value.ws.product_id, 256)
      || !boundedText(value.ws.endpoint, 132)) return invalid();
  const ws = normalizeWsDeviceTarget(value.ws);
  if (ws.engine_url.length > maxUrlBytes) return invalid();
  return { ...common, type: "ws", ws };
}
