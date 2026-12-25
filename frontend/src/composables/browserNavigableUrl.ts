/** A scheme-less local absolute path (drive letter included). The address bar must not turn these into https. */

export function isUnschemedAbsolutePath(input: string): boolean {
  const trimmed = input.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("/") || /^[A-Za-z]:[\\/]/.test(trimmed)) return true;
  return false;
}

/** The host name of the local device in a file reference (`file://local/abs/path`). */
const LOCAL_DEVICE_HOST = "local";

/**
 * Normalize the file reference form `file://<device>/absolute/path` into a local file URL:
 * `file://local/Users/x/a.html#/act2/2` → `file:///Users/x/a.html#/act2/2`.
 * This only applies when the host is exactly the local device name — a remote device's path is not on
 * the local disk, and swapping the host would open a nonexistent local file. Any other address is
 * returned as-is.
 */
export function normalizeFileDeviceUrl(input: string): string {
  const match = /^file:\/\/([^/?#]+)(?=[/?#]|$)/i.exec(input);
  if (!match) return input;
  if (match[1].toLowerCase() !== LOCAL_DEVICE_HOST) return input;
  const rest = input.slice(match[0].length);
  if (rest.startsWith("/")) return `file://${rest}`;
  // rest is empty or starts with ? / #: the path defaults to root (`file://local` → `file:///`).
  return `file:///${rest}`;
}

/** Address bar normalization: absolute paths are left as-is, any other scheme-less input gets https://. */
export function normalizeBrowserAddress(input: string): string {
  const trimmed = input.trim();
  if (!trimmed) return trimmed;
  if (isUnschemedAbsolutePath(trimmed)) return trimmed;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed)) return normalizeFileDeviceUrl(trimmed);
  return `https://${trimmed}`;
}
