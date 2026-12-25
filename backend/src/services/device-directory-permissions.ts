/** User-owned directory choices; device paths are resolved only by the execution device. */
import { getDb } from "../db";
import { invalidArgument } from "./engine-errors";
import { normalizeDeviceRoot } from "./device-data-root";

export const DEVICE_DIRECTORY_NAMES = ["desktop", "downloads", "documents"] as const;
export type DeviceDirectoryChoice = typeof DEVICE_DIRECTORY_NAMES[number];
export interface DeviceDirectoryPermissions {
  write: string[];
  deny: string[];
}
export function isPresetDirectory(value: string): value is DeviceDirectoryChoice {
  return DEVICE_DIRECTORY_NAMES.includes(value as DeviceDirectoryChoice);
}

export function normalizeDirectoryChoice(value: unknown): string {
  if (typeof value !== "string" || /[*?{}\0]/.test(value)) throw invalidArgument("Select a preset or a literal folder path");
  return isPresetDirectory(value) ? value : normalizeDeviceRoot(value);
}

const settingKey = (deviceId: string): string => `device_directory_permissions:${deviceId}`;
export const emptyDeviceDirectoryPermissions = (): DeviceDirectoryPermissions => ({ write: [], deny: [] });

export function normalizeDeviceDirectoryPermissions(raw: unknown): DeviceDirectoryPermissions {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw invalidArgument("Directory permissions must be an object");
  const value = raw as Record<string, unknown>;
  if (Object.keys(value).some(key => key !== "write" && key !== "deny")) throw invalidArgument("Directory permissions only accept write and deny");
  const read = (key: "write" | "deny"): string[] => {
    const items = value[key];
    if (!Array.isArray(items)) throw invalidArgument(`${key} must be an array of directory choices`);
    return [...new Set(items.map(normalizeDirectoryChoice))];
  };
  const result = { write: read("write"), deny: read("deny") };
  if (result.write.some(name => result.deny.includes(name))) throw invalidArgument("A directory cannot be writable and denied at the same time");
  return result;
}

export function loadDeviceDirectoryPermissions(owner: string, deviceId: string): DeviceDirectoryPermissions {
  const row = getDb().prepare("SELECT value FROM settings WHERE owner_user_id=? AND key=?").get(owner, settingKey(deviceId)) as { value: string } | undefined;
  if (!row) return emptyDeviceDirectoryPermissions();
  // Invalid stored restrictions must not silently become an unrestricted selection.
  return normalizeDeviceDirectoryPermissions(JSON.parse(row.value));
}

export function saveDeviceDirectoryPermissions(owner: string, deviceId: string, raw: unknown): DeviceDirectoryPermissions {
  const value = normalizeDeviceDirectoryPermissions(raw);
  getDb().prepare("INSERT INTO settings(owner_user_id,key,value,updated_at) VALUES(?,?,?,?) ON CONFLICT(owner_user_id,key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at")
    .run(owner, settingKey(deviceId), JSON.stringify(value), new Date().toISOString());
  return value;
}

export function removeDeviceDirectoryPermissions(owner: string, deviceId: string): void {
  getDb().prepare("DELETE FROM settings WHERE owner_user_id=? AND key=?").run(owner, settingKey(deviceId));
}
