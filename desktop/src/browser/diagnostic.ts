/** Browser diagnostics keep only fixed actions, permission enums and the origin site; page paths and exception bodies are never concatenated. */
const PERMISSIONS = new Set(["clipboard-read", "clipboard-sanitized-write", "geolocation", "notifications", "media", "mediaKeySystem", "midi", "midiSysex", "hid", "serial", "usb", "display-capture", "fullscreen", "pointerLock", "keyboardLock", "openExternal", "idle-detection", "storage-access", "top-level-storage-access", "speaker-selection", "window-management", "fileSystem"]);
export function browserDiagnostic(action: "permission-request" | "permission-check" | "permission-device" | "window-open-denied" | "window-navigation-denied" | "external-open-failed" | "guest-navigation-denied" | "guest-popup-failed" | "guest-preview-failed" | "guest-recovery-failed", url?: string, permission?: string): string {
  let origin = "unknown";
  try {
    const parsed = new URL(url ?? "");
    origin = parsed.protocol === "http:" || parsed.protocol === "https:" ? parsed.origin : parsed.protocol;
  } catch { /* 非URL不复制到日志。 */ }
  return `[browser] action=${action} origin=${origin}${permission ? ` permission=${PERMISSIONS.has(permission) ? permission : "other"}` : ""}`;
}
