/**
 * Document addresses the built-in browser can open.
 *
 * http(s), blank pages, and local files with a .html / .htm extension.
 * Programmatic opens judge the target alone; in-page jumps additionally forbid remote web pages
 * from reaching file.
 */
import path from "node:path";
import { pathToFileURL } from "node:url";

export const NAVIGABLE_URL_ERROR = "仅支持 http/https 地址或本地 HTML 文件";

const HTML_EXTENSIONS = new Set([".html", ".htm"]);

/** Host name that stands for "this machine" in file reference form (`file://local/abs/a.html`). */
export const LOCAL_DEVICE_HOST = "local";

function extensionOf(pathname: string): string {
  return path.extname(pathname.split(/[?#]/)[0] ?? "").toLowerCase();
}

export function isLocalHtmlPathname(pathname: string): boolean {
  return HTML_EXTENSIONS.has(extensionOf(pathname));
}

function isAbsoluteLocalPath(input: string): boolean {
  return path.isAbsolute(input) || /^[A-Za-z]:[\\/]/.test(input);
}

function splitPathSuffix(input: string): { bare: string; suffix: string } {
  const cut = input.search(/[?#]/);
  if (cut < 0) return { bare: input, suffix: "" };
  return { bare: input.slice(0, cut), suffix: input.slice(cut) };
}

/** A protocol-less local absolute path with an HTML extension becomes a file URL. Query string and fragment are preserved. */
export function normalizeNavigableInput(input: string): string {
  const trimmed = input.trim();
  const drive = /^[A-Za-z]:[\\/]/.test(trimmed);
  if (!trimmed || (!drive && /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(trimmed))) return trimmed;
  if (!isAbsoluteLocalPath(trimmed) || !isLocalHtmlPathname(trimmed)) return trimmed;
  const { bare, suffix } = splitPathSuffix(trimmed);
  if (path.isAbsolute(bare)) return `${pathToFileURL(bare).href}${suffix}`;
  const normalized = bare.replace(/\\/g, "/");
  return `file:///${normalized}${suffix}`;
}

export function isNavigableUrl(url: string): boolean {
  if (url === "about:blank") return true;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return true;
    if (parsed.protocol === "file:") return isLocalHtmlPathname(decodeURIComponent(parsed.pathname));
    return false;
  } catch {
    return false;
  }
}

/**
 * In-page jump. A remote web page cannot enter file; a local HTML page may open another HTML page
 * or an ordinary URL. An explicit navigate does not come through here.
 */
export function pageMayNavigateTo(currentUrl: string, targetUrl: string): boolean {
  const target = normalizeNavigableInput(targetUrl);
  if (!isNavigableUrl(target)) return false;
  let targetProtocol = "";
  let currentProtocol = "";
  try {
    targetProtocol = new URL(target).protocol;
  } catch {
    return false;
  }
  if (targetProtocol !== "file:") return true;
  try {
    currentProtocol = new URL(currentUrl || "about:blank").protocol;
  } catch {
    return false;
  }
  return currentProtocol !== "http:" && currentProtocol !== "https:";
}

/** Local HTML documents handed to the system default app: disk path + standard file URL carrying query string/fragment. */
export interface LocalHtmlTarget {
  /** Local absolute path (used with shell.openPath). */
  path: string;
  /** Normalised file URL (empty host) that keeps fragments such as `#/act2/2`. */
  url: string;
}

/**
 * Local HTML documents the system default app may open: for a `file:` URL with a .html / .htm
 * extension, returns the local path and the normalised URL, otherwise null.
 *
 * host may be empty (`file:///abs/a.html`), `localhost`, or the device slot `local` of file
 * references (`file://local/abs/a.html`) — the last two are just different spellings of the same
 * machine; any other host (UNC shares and the like) is outside local-disk semantics and always
 * rejected. Query string and fragment play no part in the path decision.
 */
export function localHtmlTarget(url: string): LocalHtmlTarget | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "file:") return null;
  const host = parsed.hostname.toLowerCase();
  if (host && host !== "localhost" && host !== LOCAL_DEVICE_HOST) return null;
  let pathname: string;
  try {
    pathname = decodeURIComponent(parsed.pathname);
  } catch {
    return null;
  }
  if (!isLocalHtmlPathname(pathname)) return null;
  // A Windows drive letter carries a leading `/` in URLs: `file:///C:/pages/a.html` -> `C:/pages/a.html`
  const candidate = /^\/[A-Za-z]:[\\/]/.test(pathname) ? pathname.slice(1) : pathname;
  if (!isAbsoluteLocalPath(candidate)) return null;
  const localPath = path.normalize(candidate);
  return { path: localPath, url: `${pathToFileURL(localPath).href}${parsed.search}${parsed.hash}` };
}
