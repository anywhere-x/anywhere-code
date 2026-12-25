/**
 * Device type → leading icon.
 * A new type must be registered in DEVICE_TYPE_ICON_MAP and given a matching SVG in
 * DeviceTypeIcon. An unregistered type always takes the fallback.
 */
import { t } from "../composables/useLocale";

export type DeviceTypeIconKey = "local" | "cloud" | "fallback";

export const DEVICE_TYPE_ICON_MAP: Record<string, DeviceTypeIconKey> = {
  builtin: "local",
  local: "local",
  http: "cloud",
  cloud: "cloud",
  ssh: "cloud",
};

export function resolveDeviceTypeIconKey(type?: string | null): DeviceTypeIconKey {
  if (!type) return "fallback";
  return DEVICE_TYPE_ICON_MAP[type.trim().toLowerCase()] ?? "fallback";
}

export function deviceTypeIconLabel(type?: string | null): string {
  switch (resolveDeviceTypeIconKey(type)) {
    case "local":
      return t("utils.deviceType.local");
    case "cloud":
      return t("utils.deviceType.cloud");
    default:
      return t("utils.deviceType.fallback");
  }
}
