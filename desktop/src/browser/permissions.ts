import { browserDiagnostic } from "./diagnostic";
import type { Session } from "electron";

/**
 * Electron Web permissions are deny-by-default across the board.
 *
 * By default (with no handler installed) Electron auto-approves sensitive page permissions such as
 * clipboard-read / geolocation / notifications / media — and third-party scripts on an
 * agent-driven browser page (deny-list network policy) could then silently read the clipboard
 * (passwords / API keys) and leak it into the LLM context through browser_snapshot / evaluate.
 * This module installs deny-by-default permission handling on every session (the main window plus
 * each browser partition):
 *
 * - setPermissionRequestHandler: permission requests (navigator.clipboard.read etc.)
 * - setPermissionCheckHandler: permission state queries (navigator.permissions.query)
 * - setDevicePermissionHandler: WebHID/WebSerial/WebUSB requestDevice() (it bypasses the two
 *   handlers above and must be denied separately)
 *
 * The allowlist is only `clipboard-sanitized-write` (needed by the page's "copy to clipboard"
 * button; the system sanitises it and the clipboard contents are not exposed). Everything else is
 * denied, recording only the origin site.
 */

/** The only permission allowed: writing to the clipboard (sanitised by the system, so clipboard contents stay unreadable). */
const ALLOWED_PERMISSIONS = new Set(["clipboard-sanitized-write"]);

/** Permission allowlist check (exact match, case sensitive — no variant may slip through). */
export function isAllowedPermission(permission: string): boolean {
  return ALLOWED_PERMISSIONS.has(permission);
}

/**
 * Dangerous download extensions blocked before hitting disk (lowercase, no dot).
 *
 * The target is anything that runs on double-click / open: Windows executables and scripts
 * (exe/bat/js…), macOS installers and terminal scripts (dmg/pkg/app/command/sh…), Linux installers
 * and desktop entries (deb/rpm/run/desktop) plus shortcut phishing payloads (lnk/url). Ordinary
 * documents, archives and media are not blocked — automated downloads keep working.
 */
export const DANGEROUS_DOWNLOAD_EXTENSIONS: ReadonlySet<string> = new Set([
  // Windows executables / scripts / system payloads
  "exe", "msi", "msp", "mst", "com", "scr", "pif", "cpl", "hta",
  "bat", "cmd", "vbs", "vbe", "js", "jse", "ws", "wsc", "wsf", "wsh",
  "ps1", "ps1xml", "psm1", "psc1", "reg", "msc", "lnk", "url", "jar",
  // macOS installers / apps / terminal scripts
  "dmg", "pkg", "mpkg", "app", "command", "sh", "bash", "zsh", "ksh", "scpt",
  // Linux installers / desktop entries
  "deb", "rpm", "run", "desktop",
  // Remaining double-click payloads (a list-based blocklist is inherently incomplete; known gaps are maintained here)
  "py", "pyw", "appimage", "snap", "flatpak", "msix", "msixbundle", "appxbundle",
  "terminal", "workflow", "chm", "csh", "fish",
]);

/**
 * Dangerous download filename check: take the final extension, case insensitive, ignoring trailing
 * whitespace and dots (variants such as "setup.exe " and "installer.dmg." are caught too).
 */
export function isDangerousDownloadFilename(filename: string): boolean {
  const name = filename.trim().replace(/[. ]+$/, "");
  const dot = name.lastIndexOf(".");
  // No extension (README), dot-prefixed (.bashrc) or dot-terminated → not an executable payload, allow
  if (dot <= 0 || dot === name.length - 1) return false;
  return DANGEROUS_DOWNLOAD_EXTENSIONS.has(name.slice(dot + 1).toLowerCase());
}

/** Denial log (info level into desktop.log, so "why was this page feature refused" is diagnosable). */
function logDenied(
  kind: "request" | "check",
  permission: string,
  url: string,
  _label: string,
): void {
  console.log(browserDiagnostic(kind === "request" ? "permission-request" : "permission-check", url, permission));
}

/**
 * Install deny-by-default permission handling on a session (idempotent: calling again replaces the
 * old handlers).
 *
 * @param ses target session (main window session or browser partition session)
 * @param label session identifier for logs (e.g. "app-main" / "browser:<sessionId>")
 */
export function installPermissionHandlers(ses: Session, label = "session"): void {
  ses.setPermissionRequestHandler((_wc, permission, callback, details) => {
    const allowed = isAllowedPermission(permission);
    if (!allowed) {
      logDenied("request", permission, details?.requestingUrl ?? "", label);
    }
    callback(allowed);
  });
  ses.setPermissionCheckHandler((_wc, permission, requestingOrigin, details) => {
    const allowed = isAllowedPermission(permission);
    if (!allowed) {
      logDenied("check", permission, details?.requestingUrl ?? requestingOrigin, label);
    }
    return allowed;
  });
  // WebHID / WebSerial / WebUSB requestDevice() does not pass through the two handlers above.
  ses.setDevicePermissionHandler((details) => {
    console.log(browserDiagnostic("permission-device", details.origin, details.deviceType));
    return false;
  });
}
