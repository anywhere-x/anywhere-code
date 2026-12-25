import { parseDeviceFileUri } from "@anywhere-x/engine-sdk/browser";
/**
 * File reference Markdown link:
 * `[filename](file://deviceId/absolute/path[/][:line])` — deviceId occupies the host slot of a
 * standard file URL (RFC 8089), directories end the path with a slash (URL convention) and the
 * line number is optional.
 * One format spans four places: model replies (engine prompt render_extensions.md), the input
 * editor storage, the text sent upstream (enters the journal as-is, so the model reads it
 * directly) and user message card parsing.
 * The legacy `@file[deviceId:filename|dir:path]` marker is kept on the parse side only (old
 * drafts / messages).
 *
 * Link rendering classifies by href:
 *   - file URL (or a lenient bare absolute path, where an undeclared device falls back to the
 *     current device) → file link: file type icon plus bold blue text, carrying data-* locator
 *     attributes, with clicks delegated by the render layer (HTML documents through the embedded
 *     browser, everything else through the session bus openFile);
 *   - relative path (only when the render context supplies basePath, i.e. the file panel
 *     preview) → resolved to an absolute path against the current file's directory and then
 *     treated as a file link;
 *   - http(s) → web link: HTTP icon plus regular link styling;
 *   - everything else (mailto and so on) → the safeLink allowlist fallback (dangerous schemes
 *     become #).
 *
 * Output is an HTML string (the marked link renderer exit point); every interpolation goes
 * through escapeHtml.
 */
import type { AgentStatusView } from "../services/timeline/viewTypes";
import { t } from "../composables/useLocale";
import { escapeHtml, renderSafeLink } from "./safeLink";
import {
  parseFileHref as parseFileHrefCore,
  type FileLinkTarget as CoreFileLinkTarget,
} from "@anywhere-x/markdown-renderer";
import { resolveFileIconUrl } from "./fileIcon";
import { fileExt } from "./fileType";

/** The current space number is only used to match engine inventory entries; file addressing uses the device the matched entry declares explicitly. */
export function markdownWorkspaceDevice(workspace: AgentStatusView["workspace"] | undefined): string | undefined {
  if (!workspace?.id) return undefined;
  return workspace.spaces.find((space) => space.id === workspace.id)?.device || undefined;
}

/** HTTP icon (globe): an inline SVG constant — a ?raw asset import is unavailable in the node test environment. */
const GLOBE_ICON_SVG =
  '<svg class="md-inline-link-icon" viewBox="0 0 16 16" width="14" height="14" fill="none"'
  + ' stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'
  + '<circle cx="8" cy="8" r="6.4"/><path d="M1.6 8h12.8"/>'
  + '<path d="M8 1.6c-2.1 1.8-3.2 4-3.2 6.4s1.1 4.6 3.2 6.4c2.1-1.8 3.2-4 3.2-6.4S10.1 3.4 8 1.6z"/>'
  + "</svg>";

/**
 * 设备文件定位信息。结构与渲染器库的 `FileLinkTarget` 一致，直接复用其类型，
 * 避免两处维护（语法唯一定义在库侧 `parseFileHref`）。
 */
export type FileLinkTarget = CoreFileLinkTarget;

const LINE_SUFFIX_PATTERN = /:(\d+)$/;
/** Boundary between the path and the query string/fragment (URL semantics: neither belongs to the file path itself). */
/** scheme form (mailto:, http: and so on; the dot is a legal scheme character too, so main.rs:
 * would be misread — hence this check runs after the line-number suffix is stripped:
 * main.rs:120 minus :120 is a plain relative path). */
const SCHEME_LIKE_PATTERN = /^[a-zA-Z][a-zA-Z0-9+.-]+:/;

/** Decode URL percent escapes; keep the original on an invalid sequence. */
function decodeMaybe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Whether the link target is a file reference: `file://deviceId/absolute/path[/][?query][#fragment]`, or a lenient bare absolute path. */
/**
 * 解析设备文件链接（`file://deviceId/abs/path[:line]`）。
 * 实现委托给渲染器库，保证与库内 link 渲染/挂载器的解析完全一致。
 */
export function parseFileHref(href: string): FileLinkTarget | null {
  const file = parseFileHrefCore(href);
  if (!file) return null;
  const hashAt = file.suffix.indexOf('#');
  const query = hashAt < 0 ? file.suffix : file.suffix.slice(0, hashAt);
  const hash = hashAt < 0 ? '' : file.suffix.slice(hashAt);
  const params = new URLSearchParams(query.startsWith('?') ? query.slice(1) : '');
  const markers = params.getAll('anywhere_path');
  if (!markers.length) return file;
  if (markers.length !== 1 || markers[0] !== 'windows' || !/^file:\/\//i.test(href.trim())) return null;
  // The device is always the URL host. An extra path slash preserves the UNC server.
  const windowsPath = /^\/[A-Za-z]:\//.test(file.path) ? file.path.slice(1) : file.path;
  if (!/^[A-Za-z]:\//.test(windowsPath) && !/^\/\/[^/]+\/[^/]+(?:\/|$)/.test(windowsPath)) return null;
  if (windowsPath.includes('\\') || Array.from(windowsPath).some(character => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)) return null;
  const kept = query.slice(1).split('&').filter(part => {
    const key = part.split('=', 1)[0];
    try { return decodeURIComponent(key.replace(/\+/g, ' ')) !== 'anywhere_path'; } catch { return true; }
  }).join('&');
  return { ...file, path: windowsPath, suffix: `${kept ? '?' + kept : ''}${hash}` };
}

export const FILE_LINK_LABEL_LIMIT = 4096;
export const FILE_LINK_HREF_LIMIT = 65536;
/** One boundary shared by editor extraction, messages and the Markdown renderer. */
const FILE_LINK_RE = /\[([^\]\r\n]{0,4096})\]\((file:\/\/[^)\s]{1,65536})\)/g;

export interface FileLinkRef {
  deviceId: string | null;
  filename: string;
  path: string;
  isDir: boolean;
  from: number;
  to: number;
  raw: string;
}

/** Extract all file links from the body (with positions, shared by editor decorations and user message card splitting). */
export function extractFileLinks(text: string): FileLinkRef[] {
  const refs: FileLinkRef[] = [];
  FILE_LINK_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FILE_LINK_RE.exec(text)) !== null) {
    const target = parseFileHref(m[2]!);
    if (!target) continue;
    const label = m[1]!.trim();
    const filename = label
      || target.path.split("/").pop()
      || target.path;
    refs.push({
      deviceId: target.deviceId,
      filename,
      path: target.path,
      isDir: target.isDir,
      from: m.index,
      to: m.index + m[0].length,
      raw: m[0],
    });
  }
  FILE_LINK_RE.lastIndex = 0;
  return refs;
}

/** Percent-encode whole path segments (keeping the / separators); encodeURIComponent does not
 * escape parentheses, which must be added (a parenthesis would terminate the Markdown link target
 * early). Spaces, CJK and so on likewise do not break the link syntax. */
function encodePath(path: string): string {
  return path
    .split("/")
    .map((seg) => encodeURIComponent(seg).replace(/[()]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`))
    .join("/");
}

/** Encode a file reference into link form (the inverse of extractFileLinks; shared by insertFile and withdraw refill). */
export function encodeFileLink(deviceId: string, path: string, filename?: string, isDir = false): string {
  const windows = /^[A-Za-z]:[\\/]/.test(path) || /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/.test(path);
  const normalized = windows ? path.replace(/\\/g, '/') : path;
  const trimmed = normalized.replace(/\/+$/, '');
  const rawName = filename || trimmed.split('/').pop() || 'file';
  const name = rawName.replace(/[[\]\r\n]/g, '').trim() || 'file';
  const device = encodeURIComponent((deviceId || 'local').split('/')[0] || 'local');
  const urlPath = windows && trimmed.startsWith('//') ? trimmed : '/' + trimmed.replace(/^\//, '');
  const href = `file://${device}${encodePath(urlPath)}${isDir ? '/' : ''}${windows ? '?anywhere_path=windows' : ''}`;
  if (rawName.length > FILE_LINK_LABEL_LIMIT || name.length > FILE_LINK_LABEL_LIMIT || href.length > FILE_LINK_HREF_LIMIT || !/^[\x21-\x7e]+$/.test(href)) throw new Error(t('chat.fileMention.linkTooLong'));
  return `[${name}](${href})`;
}

/** Render only an Engine-declared Device file URI as a clickable Markdown reference. */
export function resourceFileLink(uri: unknown): string {
  const location = typeof uri === "string" ? parseDeviceFileUri(uri) : null;
  return location ? encodeFileLink(location.device, location.path) : "";
}

/** For title/label cleanup: strip the file link forms out of the body (leaving the rest of the text intact). */
export function stripFileLinks(text: string): string {
  return text.replace(FILE_LINK_RE, " ");
}

/** Whether the path is an HTML document (openable as a web page instead of being edited as text). */
export function isHtmlDocPath(path: string): boolean {
  const name = path.split("/").pop() || "";
  return fileExt(name) === "html" || fileExt(name) === "htm";
}

/** Absolute path + URL suffix → a local file URL (the empty-host `file:///…` form).
 * Lets the embedded/system browser open local HTML: fragments such as `#/act2/2` are kept as-is. */
export function fileUrlOf(path: string, suffix = ""): string {
  if (/^[A-Za-z]:\//.test(path)) return `file:///${path.slice(0, 2)}${encodePath(path.slice(2))}${suffix}`;
  if (/^\/\/[^/]+\/[^/]+/.test(path)) return `file://${encodePath(path.slice(2))}${suffix}`;
  return `file://${encodePath(path.startsWith("/") ? path : `/${path}`)}${suffix}`;
}

export interface MarkdownLinkRenderOptions {
  /** Whether the file link is interactive: when false (plain mode inside thinking content) it
   * carries no data-* attributes, cannot be opened and renders as a static span — thinking blocks
   * do not fetch files (the same rule as the show/files callbacks being disabled). */
  interactiveFileLinks?: boolean;
  /** Fallback device when the target declares none (bare absolute path / resolved relative path). */
  fallbackDeviceId?: string;
  /** Second-chance fallback when the target declares none and no context device exists, but the
   * product device catalog holds exactly one device — the reference is unambiguous there, so the
   * link stays clickable instead of degrading to the disabled state. The caller owns the "exactly
   * one" judgement (an unloaded catalog must not be mistaken for a single-device setup). */
  soleDeviceId?: string;
  /** Base path for resolving relative links: the directory of the file currently being previewed
   * (a POSIX absolute path). When supplied, scheme-less relative links such as `06-design.md` or
   * `../design/01-blueprint.md` are resolved against that directory into absolute paths and
   * handled as file links (relative links inside the file panel's Markdown preview navigate
   * relative to the current file); when absent the web/safeLink branch stays in charge. */
  basePath?: string;
}

/** Resolve a relative href into an absolute file path under basePath (the current file's
 * directory). ./ and ../ normalization plus percent unescaping are delegated to URL; the query
 * string/fragment is split off the path and kept as-is in suffix.
 * Returns null for non-relative file targets (anchor / scheme / non-absolute base / resolution
 * failure / root escape). */
function resolveRelativeFileHref(
  href: string,
  basePath: string,
): { path: string; line: number | null; isDir: boolean; suffix: string } | null {
  const raw = href.trim();
  if (!raw || raw.startsWith("#")) return null;
  const base = basePath.trim();
  if (!base.startsWith("/")) return null;
  let rest = raw;
  let line: number | null = null;
  const lineMatch = rest.match(LINE_SUFFIX_PATTERN);
  if (lineMatch) {
    line = Number(lineMatch[1]);
    rest = rest.slice(0, -lineMatch[0].length);
  }
  // Still carrying a scheme after stripping the line number (mailto: and so on), or empty, means it is not a relative file path.
  if (!rest || SCHEME_LIKE_PATTERN.test(rest)) return null;
  let url: URL;
  try {
    url = new URL(rest, `file://${base.endsWith("/") ? base : `${base}/`}`);
  } catch {
    return null;
  }
  const decoded = decodeMaybe(url.pathname);
  const isDir = decoded.length > 1 && decoded.endsWith("/");
  const path = isDir ? decoded.slice(0, -1) : decoded;
  if (!path.startsWith("/") || !path.slice(1)) return null;
  return { path, line, isDir, suffix: `${url.search}${url.hash}` };
}

export function renderMarkdownLink(
  href: string,
  text: string,
  options: MarkdownLinkRenderOptions = {},
): string {
  let file = parseFileHref(href);
  if (!file && /^file:\/\//i.test(href.trim())) {
    return `<span class="md-inline-file-link is-unavailable" aria-disabled="true" title="${escapeHtml(t('chat.fileMention.invalidLink'))}">${escapeHtml(text)}</span>`;
  }
  if (!file && options.basePath) {
    const rel = resolveRelativeFileHref(href, options.basePath);
    if (rel) file = { deviceId: null, ...rel };
  }
  if (!file) return renderWebLink(href, text);
  const deviceId = file.deviceId || options.fallbackDeviceId || options.soleDeviceId || undefined;
  const title = deviceId
    ? (file.line != null
      ? t("utils.markdownLinks.fileTitleWithLine", { device: deviceId, path: file.path, line: file.line })
      : t("utils.markdownLinks.fileTitle", { device: deviceId, path: file.path }))
    : t("utils.markdownLinks.fileDeviceUnavailable", { path: file.path });
  const icon = `<img class="md-inline-link-icon" src="${escapeHtml(resolveFileIconUrl(file.path, file.isDir))}" alt="" draggable="false">`;
  const label = `<span class="md-inline-link-text">${escapeHtml(text)}</span>`;
  if (options.interactiveFileLinks === false) {
    return `<span class="md-inline-file-link is-static" title="${escapeHtml(title)}">${icon}${label}</span>`;
  }
  const context = file.deviceId ? "" : ` data-context-file-link="1" data-source-href="${escapeHtml(href)}"`;
  if (!deviceId) {
    return `<span class="md-inline-file-link is-unavailable" role="link" aria-disabled="true"${context} title="${escapeHtml(title)}" aria-label="${escapeHtml(t("utils.markdownLinks.deviceUnavailableLabel", { text }))}">${icon}${label}</span>`;
  }
  return (
    `<a class="md-inline-file-link" role="link" tabindex="0" data-device-id="${escapeHtml(deviceId)}"${context}`
    + ` data-path="${escapeHtml(file.path)}"`
    + ` data-is-dir="${file.isDir ? "1" : "0"}"`
    + (file.suffix ? ` data-suffix="${escapeHtml(file.suffix)}"` : "")
    + (file.line != null ? ` data-line="${file.line}"` : "")
    + ` title="${escapeHtml(title)}">${icon}${label}</a>`
  );
}

/** http(s) gets the HTTP icon; mailto and the rest go through safeLink (scheme allowlist + escaping). */
function renderWebLink(href: string, text: string): string {
  if (!/^https?:/i.test(href.trim())) return renderSafeLink(href, text);
  return (
    `<a class="md-inline-web-link" href="${escapeHtml(href.trim())}" target="_blank" rel="noopener noreferrer">`
    + `${GLOBE_ICON_SVG}<span class="md-inline-link-text">${escapeHtml(text)}</span></a>`
  );
}
