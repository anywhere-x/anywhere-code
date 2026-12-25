import type { DeviceDetail } from "./device-resolver";
import { validateEngineEndpoint } from "./engine/identity";

export function isEngineHostedDevice(detail: DeviceDetail): boolean {
  return detail.type === "ws";
}

export function isDeviceConfigRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function hasDeviceConfigControlCharacters(value: string): boolean {
  return Array.from(value).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127);
}

/** Source metadata is validated offline. It never selects or contacts an Engine. */
export function normalizeEngineDeviceSource(config: Record<string, unknown>, invalid: (message: string) => never): {
  engine_url: string;
  product_id: string;
} {
  const productId = config.product_id;
  if (typeof productId !== "string" || !productId.trim() || hasDeviceConfigControlCharacters(productId)) {
    return invalid("A source Engine product_id is required");
  }
  const engineUrl = typeof config.engine_url === "string" ? config.engine_url.trim() : "";
  const authority = /^https?:\/\/([^/?#]+)/i.exec(engineUrl)?.[1];
  const invalidUrl = "The source Engine address must be HTTP or HTTPS without credentials, query or fragment";
  if (!authority || authority.includes("@") || /[\s\\]/.test(engineUrl) || hasDeviceConfigControlCharacters(engineUrl)) {
    return invalid(invalidUrl);
  }
  try { return { engine_url: validateEngineEndpoint(engineUrl), product_id: productId }; }
  catch { return invalid(invalidUrl); }
}
