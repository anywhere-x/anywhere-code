/** Normalize a device path independently of the backend host platform. */
import path from "node:path";
import type { DeviceDetail } from "./device-resolver";
import { sshDeviceError } from "./ssh-device-config";

export function normalizeDeviceRoot(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.includes("\0")) {
    throw Object.assign(new Error("root_path must be an absolute path on the device"), { status: 400 });
  }
  if (value.startsWith("/")) return path.posix.normalize(value);
  if (path.win32.isAbsolute(value) && /^(?:[A-Za-z]:|\\\\)/.test(value)) return path.win32.normalize(value);
  throw Object.assign(new Error("root_path must be an absolute path on the device"), { status: 400 });
}

export function normalizeHttpRootConfig(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object" || Array.isArray(raw) || Object.keys(raw).some((key) => key !== "root_path")) {
    throw Object.assign(new Error("HTTP device config only accepts root_path"), { status: 400 });
  }
  const root = (raw as Record<string, unknown>).root_path;
  return { root_path: normalizeDeviceRoot(root) };
}

/** A tilde expression is configuration, not a usable path on the backend host. */
export function normalizeSshRootConfig(value: unknown): string {
  if (typeof value === "string" && !value.includes("\0")) {
    if (value.startsWith("/")) return path.posix.normalize(value);
    if (value.startsWith("~/")) {
      const suffix = path.posix.normalize(`.${value.slice(1)}`).replace(/\/$/, "");
      if (suffix !== "." && suffix !== ".." && !suffix.startsWith("../")) return value;
    }
  }
  return sshDeviceError("INVALID_ARGUMENT", "Enter an absolute Linux path or a home subdirectory such as ~/.anywhere-code", 400);
}

function configuredDeviceRoot(detail: DeviceDetail): string {
  const root = detail.config?.root_path ?? detail.endpoints?.root_path;
  if (typeof root !== "string" || !root.trim()) {
    const expectedRoot = detail.type === "ssh" ? "data root path" : "absolute data root path";
    throw Object.assign(new Error(`Device ${detail.device_id} has no root_path: fill in the ${expectedRoot} on that device`), {
      status: 400, code: "DEVICE_UNSUPPORTED", retryable: false,
    });
  }
  return root;
}

/** Resolve the product-owned data root independently of the backend filesystem. */
export function requireDeviceDataRoot(detail: DeviceDetail): string {
  if (detail.type === "ssh") {
    return sshDeviceError("DEVICE_UNSUPPORTED", "SSH device execution is retired. Add a Rust HTTPS device in Device Settings.", 409);
  }
  return normalizeDeviceRoot(configuredDeviceRoot(detail));
}
