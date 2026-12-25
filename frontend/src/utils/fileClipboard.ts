/**
 * File clipboard / drag-and-drop unified helper — write a "file reference" into the system
 * clipboard and into drag data in multiple formats, and recognize / restore it on paste / drop.
 *
 * The write side (Ctrl+C / dragstart) carries two meanings at once:
 * - text/plain = file path (pasting into an external app or a plain input = path text)
 * - text/html  = embedded private marker (pasting into a Anywhere input = file link reference)
 *
 * text/html is the carrier: every mainstream browser has solid read/write support for
 * text/html, while a custom `web application/x-...` is poorly compatible (Notion / Google Docs
 * also stuff private markers into text/html). On external paste the browser takes text/plain;
 * the Anywhere input paste handler sniffs the text/html marker.
 */

export interface FileClipboardData {
  deviceId: string;
  path: string;
  name: string;
  type: "file" | "directory";
}

const TEXT_PLAIN = "text/plain";
const TEXT_HTML = "text/html";

/** Custom dataTransfer MIME (used for moving files within the file tree / dropping into the input). */
export const FILE_DRAG_MIME = "application/x-anywhere-file";
/** Name of the private marker attribute inside text/html (used for paste recognition). */
const FILE_HTML_ATTR = "data-anywhere-file";
const HTML_MARKER_RE = new RegExp(`${FILE_HTML_ATTR}="([^"]+)"`);

function isFileClipboardData(v: unknown): v is FileClipboardData {
  if (!v || typeof v !== "object") return false;
  const d = v as Record<string, unknown>;
  return (
    typeof d.deviceId === "string" &&
    typeof d.path === "string" &&
    typeof d.name === "string" &&
    (d.type === "file" || d.type === "directory")
  );
}

// ── text/html carrier (clipboard paste recognition) ──

/** Encode file metadata into an HTML fragment carrying the private marker. */
export function encodeFileHtml(data: FileClipboardData): string {
  const payload = encodeURIComponent(JSON.stringify(data));
  const esc: Record<string, string> = { "<": "&lt;", ">": "&gt;", "&": "&amp;" };
  const safeName = data.name.replace(/[<>&]/g, (c) => esc[c] ?? c);
  return `<meta charset="utf-8"><span ${FILE_HTML_ATTR}="${payload}">${safeName}</span>`;
}

/** Parse file metadata out of an HTML fragment; returns null when the marker is missing or invalid. */
export function decodeFileHtml(html: string): FileClipboardData | null {
  const m = html.match(HTML_MARKER_RE);
  if (!m) return null;
  try {
    const data = JSON.parse(decodeURIComponent(m[1]!));
    return isFileClipboardData(data) ? data : null;
  } catch {
    return null;
  }
}

// ── DataTransfer (drag and drop) read/write ──

/** Write file metadata into drag data: custom MIME plus a text/plain path as fallback. */
export function setDragData(dt: DataTransfer | null, data: FileClipboardData): void {
  if (!dt) return;
  dt.setData(FILE_DRAG_MIME, JSON.stringify(data));
  dt.setData(TEXT_PLAIN, data.path);
}

/** Read file metadata from drag data; null when absent. */
export function getDragData(dt: DataTransfer | null): FileClipboardData | null {
  if (!dt) return null;
  try {
    const raw = dt.getData(FILE_DRAG_MIME);
    if (!raw) return null;
    const data = JSON.parse(raw);
    return isFileClipboardData(data) ? data : null;
  } catch {
    return null;
  }
}

// ── system clipboard (Ctrl+C) multi-format write ──

/**
 * Write file metadata into the system clipboard in multiple formats:
 * - text/plain = path
 * - text/html  = with the private marker (recognized as a file link reference when pasted
 *   into a Anywhere input)
 * Degrades to a plain-text path when clipboard.write fails / is unsupported.
 */
export async function writeFileClipboard(data: FileClipboardData): Promise<void> {
  // Desktop environment + local file: write in the system "file clipboard" format
  // (mac NSFilenamesPboardType / win FileNameW). Pasting into Finder/Explorer = copying the
  // file itself; pasting into a chat app such as DingTalk = sending the file directly; pasting
  // back into a Anywhere input is captured by the paste handler (clipboardData.files) and
  // restored as a file link reference — exactly the behavior of copying a file in Finder and pasting.
  const bridge = typeof window !== "undefined" ? window.anywhereDesktop : undefined;
  if (bridge?.clipboardWriteFiles && data.deviceId === "local") {
    const err = await bridge.clipboardWriteFiles([data.path]);
    if (!err) return;
    // Main-process write failed (invalid path and so on) → degrade to the multi-format text clipboard.
  }
  const textBlob = new Blob([data.path], { type: TEXT_PLAIN });
  const htmlBlob = new Blob([encodeFileHtml(data)], { type: TEXT_HTML });
  try {
    if (navigator.clipboard && typeof ClipboardItem !== "undefined") {
      await navigator.clipboard.write([
        new ClipboardItem({ [TEXT_PLAIN]: textBlob, [TEXT_HTML]: htmlBlob }),
      ]);
      return;
    }
  } catch {
    // Fallback: write unavailable (permission / compatibility) → write the plain-text path only.
  }
  await navigator.clipboard.writeText(data.path);
}

/** Read file metadata from a paste event (sniffing the text/html marker); null when absent. */
export function readPasteFile(e: ClipboardEvent): FileClipboardData | null {
  const html = e.clipboardData?.getData(TEXT_HTML) || "";
  return html ? decodeFileHtml(html) : null;
}

// ── desktop shell (Electron) local file bridge ──

import type {
  BrowserCredentialView,
  BrowserGuestIntent,
  EmbeddedBrowserEvent,
  EmbeddedBrowserInspectHit,
} from "../types/embeddedBrowser";

/** Bridge exposed by the Electron preload; absent in pure web (browsers cannot reach local file paths). */
import type { WindowsSandboxAccountBridge } from "../../../contracts/windows-sandbox-account";

interface AnywhereDesktopBridge extends Partial<WindowsSandboxAccountBridge> {
  /** Host platform (process.platform): top-bar policy branches on darwin/win32. Older shells may lack this field. */
  platform?: string;
  /** New versions return {path,isDir}[]; old ones return string[] (normalized inside readLocalFilePaths). */
  consumeLocalFilePaths(): Array<{ path: string; isDir: boolean } | string>;
  /** Double-click drag region → toggle window maximize/restore (only meaningful on desktop). */
  toggleMaximize(): void;
  /** Custom-drawn window controls → close / minimize / maximize-restore. */
  windowControl(action: "close" | "minimize" | "toggle-maximize"): void;
  /** Sync the Electron/Chromium native theme (nativeTheme.themeSource) with the in-app theme choice; absent in browsers and older shells. */
  setNativeTheme?(value: "dark" | "light" | "system"): void;
  /** Windows: WCO overlay background/symbol color follows the frontend theme. */
  setTitleBarOverlayColors(color: string, symbolColor: string): void;
  /** Open only a declared application menu in the native Windows header. */
  showApplicationMenu?(menu: "file" | "edit" | "view" | "window" | "help", x: number, y: number): void;
  /** Open a page with the system default browser / default app: an http(s) page or a local HTML file. Returns an empty string on success, otherwise the error message. */
  openExternal?(url: string): Promise<string>;
  /** File panel: reveal the file in Finder/Explorer (only meaningful for local paths). Returns an empty string on success. */
  shellReveal?(path: string): Promise<string>;
  /** File panel: open the file/directory with the system-associated app. Returns an empty string on success, otherwise the error message. */
  shellOpen?(path: string): Promise<string>;
  /** File copy: write in the system file-clipboard format (pasting into Finder/DingTalk etc. = copying the file itself). Returns an empty string on success. */
  clipboardWriteFiles?(paths: string[]): Promise<string>;
  /** Query the current fullscreen state (startup initialization flag; older shells may lack this method). */
  getFullscreen?(): Promise<boolean>;
  /** Subscribe to window fullscreen changes (macOS hides the traffic lights in fullscreen, so the control row must collapse to make room). */
  onFullscreenChanged(callback: (fullscreen: boolean) => void): void;
  /** Desktop KV storage (persisted under userData, decoupled from origin/port); absent in browsers. */
  storageGet(key: string): string | null;
  /** Explicit producer receipt distinguishes a missing key from canonical read failure. */
  storageRead?(key: string): import("../../../contracts/desktop-storage").StorageReadResult;
  storageSet(key: string, value: string): import("../../../contracts/desktop-storage").StorageWriteResult;
  storageRemove(key: string): import("../../../contracts/desktop-storage").StorageWriteResult;
  draftMedia: import("../../../contracts/draft-media").DraftMediaBridge;
  /** Embedded browser (desktop only): webview guest governed by the Main generation fence. */
  browser: {
    guestUserScope(userId: string | null): Promise<import("../types/embeddedBrowser").BrowserUserScope>;
    guestSnapshot(): Promise<import("../types/embeddedBrowser").BrowserGuestSnapshot>;
    tabNew(sessionId: string, url?: string): Promise<import("../types/embeddedBrowser").BrowserTab>;
    tabClose(sessionId: string, tabId: string): Promise<boolean>;
    guestIntent(sessionId: string): Promise<BrowserGuestIntent>;
    guestAttach(input: BrowserGuestIntent & { webContentsId: number }): Promise<{
      sessionId: string;
      generation: number;
      webContentsId: number;
      ready: true;
    }>;
    guestNavigate(sessionId: string, generation: number, url: string): Promise<void>;
    guestControl(
      sessionId: string,
      generation: number,
      action: "back" | "forward" | "reload" | "devtools",
    ): Promise<void>;
    guestInspect(
      sessionId: string,
      generation: number,
      x: number,
      y: number,
    ): Promise<EmbeddedBrowserInspectHit | null>;
    guestCapture(sessionId: string, generation: number): Promise<import("../types/embeddedBrowser").BrowserGuestCapture>;
    guestSurfaceStable(input: import("../types/embeddedBrowser").BrowserGuestSurfaceStable): Promise<boolean>;
    guestPanelActive(sessionId: string, generation: number, active: boolean): Promise<void>;
    guestDetach(sessionId: string, generation: number): Promise<{
      sessionId: string;
      generation: number;
      unloadAllowed: true;
    }>;
    destroy(sessionId: string): Promise<boolean>;
    onBrowserEvent(callback: (event: EmbeddedBrowserEvent) => void): void;
    /** Low-frequency thumbnail preview (does not put the panel into streaming state). */
    previewStart(
      sessionId: string,
      generation: number,
      opts?: {
        maxEdge?: number;
        quality?: number;
        viewport?: { width: number; height: number };
      },
    ): Promise<import("../types/embeddedBrowser").BrowserGuestPreviewStartResult>;
    previewStop(sessionId: string, generation: number, leaseId?: string): Promise<void>;
    /** Credential vault (encrypted with safeStorage; the password is passed in only when saving and never handed back). */
    credentialList(): Promise<BrowserCredentialView[]>;
    credentialUpsert(entry: {
      id?: string;
      label: string;
      urlPattern: string;
      username: string;
      password: string;
    }): Promise<BrowserCredentialView>;
    credentialRemove(id: string): Promise<boolean>;
    /** Import passwords from the local Chrome (macOS only; the first run prompts for keychain access). Returns statistics, never any password. */
    credentialImportChrome(): Promise<{
      imported: number;
      skipped: number;
      profiles: string[];
    }>;
    /** Manual fill by the user (no approval; the agent side goes through the bridge and requires HITL approval). */
    autofill(
      sessionId: string,
      credentialId: string,
    ): Promise<{ filled: boolean; label?: string; usernameFilled?: boolean }>;
  };
  /** Desktop system notification (task finished / decision needed etc.); the main process owns the disturbance gate and anti-spam. */
  notify(payload: {
    identity?: string;
    sessionId?: string;
    kind: "done" | "paused";
    title: string;
    body: string;
  }): void;
  /** The user clicks a system notification → push back the session id (for navigation). */
  onNotifyClicked(callback: (sessionId: string | undefined) => void): void;
}

declare global {
  interface Window {
    anywhereDesktop?: AnywhereDesktopBridge;
  }
}

/**
 * Take the absolute path and the is-directory flag of the local OS file from the most recent
 * drop/paste event (Electron desktop only). The preload resolves the path with
 * webUtils.getPathForFile during the capture phase, decides directory-ness with fs.statSync and
 * stashes it; the renderer's event handler then calls this function to take it away (one-shot).
 * Pure web (no bridge) returns an empty array, same behavior as today.
 */
export interface LocalFileEntry {
  path: string;
  isDir: boolean;
}

export function readLocalFilePaths(): LocalFileEntry[] {
  const bridge = typeof window !== "undefined" ? window.anywhereDesktop : undefined;
  if (!bridge) return [];
  try {
    const raw = bridge.consumeLocalFilePaths() ?? [];
    // Compatible with the older preload (returns a bare string[]): treat strings as files so paste does not crash during the upgrade window.
    return raw.map((item) =>
      typeof item === "string" ? { path: item, isDir: false } : item
    );
  } catch {
    return [];
  }
}
