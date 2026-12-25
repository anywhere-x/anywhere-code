import { contextBridge, webUtils, ipcRenderer } from "electron";
import type { WindowsSandboxAccountBridge } from "../../contracts/windows-sandbox-account";
import type { StorageReadResult, StorageWriteResult } from "../../contracts/desktop-storage";
import type { DraftMediaBridge } from "../../contracts/draft-media";
import type { BrowserGuestSurfaceLease } from "./browser/guest-manager";

/**
 * Local file path bridge.
 *
 * The browser security model does not expose local file disk paths; Electron's webUtils.getPathForFile is
 * only usable inside preload. Under contextIsolation each isolated world holds its own JS wrapper for the
 * same DOM object — attaching a property to the event object is invisible to the renderer, so the path has
 * to live in a preload-side variable that the renderer reads through a contextBridge function.
 *
 * Timing: preload listens on document in the capture phase (ahead of the renderer's handler) and resolves
 * the path of every event into lastEntries; the renderer's drop/paste handler then takes it via
 * consumeLocalFilePaths() (one-shot, cleared after reading, so nothing leaks across events).
 *
 * Directory check: the renderer runs sandboxed and a sandboxed preload may not require Node modules
 * (node:fs would make the whole preload fail to load), so isDir asks the main process for an fs.stat verdict
 * over ipcRenderer.sendSync — the frontend needs it to pick the directory icon for an OS folder that was
 * pasted/dropped (the |dir marker of @file).
 */

interface LocalFileEntry {
  path: string;
  isDir: boolean;
}

let lastEntries: LocalFileEntry[] | null = null;

function collectPaths(event: DragEvent | ClipboardEvent): void {
  const files =
    event instanceof DragEvent
      ? Array.from(event.dataTransfer?.files ?? [])
      : Array.from(event.clipboardData?.files ?? []);
  if (!files.length) return;
  const entries = files
    .map((f): LocalFileEntry | null => {
      try {
        const path = webUtils.getPathForFile(f);
        if (!path) return null;
        let isDir = false;
        try {
          isDir = ipcRenderer.sendSync("anywhere:fs-is-dir", path) === true;
        } catch {
          /* The main-process verdict failed: treat it as a file. */
        }
        return { path, isDir };
      } catch {
        return null;
      }
    })
    .filter((e): e is LocalFileEntry => e !== null);
  if (entries.length) lastEntries = entries;
}

document.addEventListener("drop", (e) => collectPaths(e as DragEvent), true);
document.addEventListener("paste", (e) => collectPaths(e as ClipboardEvent), true);

let browserScopeId: string | null = null;
let browserScopeRequest = 0;
function browserInvoke(channel: string, ...args: unknown[]): Promise<any> {
  return ipcRenderer.invoke(channel, browserScopeId, ...args);
}

function storageRead(key: string): StorageReadResult {
  try {
    const result: unknown = ipcRenderer.sendSync("anywhere:storage:get", key);
    if (result && typeof result === "object" && "status" in result && result.status === "read" && "value" in result && (result.value === null || typeof result.value === "string")) {
      return { status: "read", value: result.value };
    }
  } catch { /* Always return a plain receipt across contextBridge. */ }
  return { status: "failed", code: "READ_FAILED" };
}

const windowsSandboxAccount: WindowsSandboxAccountBridge = {
  getWindowsSandboxAccount: () => ipcRenderer.invoke("anywhere:windows-sandbox-account-status"),
  setupWindowsSandboxAccount: () => ipcRenderer.invoke("anywhere:windows-sandbox-account-setup"),
};

contextBridge.exposeInMainWorld("anywhereDesktop", {
  ...(process.platform === "win32" ? windowsSandboxAccount : {}),
  /**Host platform (process.platform): the frontend branches darwin/win32 title bar policy on it. */
  platform: process.platform,
  /**Take the local files resolved by the most recent drop/paste event (absolute path + is-directory); empty array when none. One-shot: cleared after reading. */
  consumeLocalFilePaths(): LocalFileEntry[] {
    const entries = lastEntries ?? [];
    lastEntries = null;
    return entries;
  },
  /**Sync the Electron/Chromium native theme (nativeTheme.themeSource) with the in-app theme choice, so native scrollbars/controls and prefers-color-scheme follow it. */
  setNativeTheme(value: "dark" | "light" | "system"): void {
    ipcRenderer.send("anywhere:set-native-theme", value);
  },
  /**Windows: background and symbol colours of the WCO overlay (minimise/maximise/close button area) follow the frontend theme. */
  setTitleBarOverlayColors(color: string, symbolColor: string): void {
    ipcRenderer.send("anywhere:set-titlebar-overlay", color, symbolColor);
  },
  showApplicationMenu(menu: "file" | "edit" | "view" | "window" | "help", x: number, y: number): void {
    ipcRenderer.send("anywhere:application-menu", menu, x, y);
  },
  /**Open an http(s) page in the system default browser. An empty string means success, otherwise the value is an error message. */
  openExternal(url: string): Promise<string> {
    return ipcRenderer.invoke("anywhere:open-external", url);
  },
  /**File panel: select and show the file in Finder/Explorer (only meaningful for local paths). */
  shellReveal(path: string): Promise<string> {
    return ipcRenderer.invoke("anywhere:shell-reveal", path);
  },
  /**File panel: open the file/directory with the system's associated app. An empty string means success, otherwise the value is an error message. */
  shellOpen(path: string): Promise<string> {
    return ipcRenderer.invoke("anywhere:shell-open", path);
  },
  /**File copy: write in the system file-clipboard format (pasting into Finder/DingTalk etc. copies the actual file). */
  clipboardWriteFiles(paths: string[]): Promise<string> {
    return ipcRenderer.invoke("anywhere:clipboard-write-files", paths);
  },
  /**Double-click drag region -> toggle window maximise/restore (handled by the main process). */
  toggleMaximize(): void {
    ipcRenderer.send("anywhere:toggle-maximize");
  },
  /**Self-drawn window control dots -> close / minimise / maximise-restore. */
  windowControl(action: "close" | "minimize" | "toggle-maximize"): void {
    ipcRenderer.send("anywhere:window-control", action);
  },
  /**Query the current fullscreen state (for initialising the marker at startup; later changes are pushed via onFullscreenChanged). */
  getFullscreen(): Promise<boolean> {
    return ipcRenderer.invoke("anywhere:get-fullscreen");
  },
  /**Subscribe to window fullscreen changes (macOS hides the traffic lights in fullscreen and the control row must reclaim the offset). */
  onFullscreenChanged(callback: (fullscreen: boolean) => void): void {
    ipcRenderer.on("anywhere:fullscreen-changed", (_e, value: boolean) => callback(value));
  },
  /**
   * Desktop KV storage (persisted in userData, decoupled from source/port — localStorage is keyed by origin,
   * so a port change means "lost data"). sendSync keeps the synchronous semantics of localStorage.
   */
  storageRead,
  storageGet(key: string): string | null {
    const result = storageRead(key);
    if (result.status === "read") return result.value;
    throw new Error("READ_FAILED");
  },
  storageSet(key: string, value: string): StorageWriteResult {
    return ipcRenderer.sendSync("anywhere:storage:set", key, value) as StorageWriteResult;
  },
  storageRemove(key: string): StorageWriteResult {
    return ipcRenderer.sendSync("anywhere:storage:remove", key) as StorageWriteResult;
  },
  draftMedia: {
    scope: (owner) => ipcRenderer.invoke("anywhere:draft-media:scope", owner),
    put: (scopeId, mediaType, data) => ipcRenderer.invoke("anywhere:draft-media:put", scopeId, mediaType, data),
    get: (scopeId, ref) => ipcRenderer.invoke("anywhere:draft-media:get", scopeId, ref),
    remove: (scopeId, ref) => ipcRenderer.invoke("anywhere:draft-media:remove", scopeId, ref),
  } satisfies DraftMediaBridge,
  /**Built-in browser (desktop only): webview guests managed under Main's generation fence. */
  browser: {
    async guestUserScope(userId: string | null): Promise<{ userId: string | null; scopeId: string }> {
      const request = ++browserScopeRequest;
      browserScopeId = null;
      const scope = await ipcRenderer.invoke("anywhere:browser-guest:user-scope", userId);
      if (request === browserScopeRequest) browserScopeId = scope.scopeId;
      return scope;
    },
    guestSnapshot(): Promise<unknown> {
      return browserInvoke("anywhere:browser-guest:snapshot");
    },
    tabNew(sessionId: string, url?: string): Promise<import("./browser/guest-manager").BrowserTab> {
      return browserInvoke("anywhere:browser-tab:new", sessionId, url);
    },
    tabClose(sessionId: string, tabId: string): Promise<boolean> {
      return browserInvoke("anywhere:browser-tab:close", sessionId, tabId);
    },
    guestIntent(sessionId: string): Promise<{
      scopeId: string;
      sessionId: string;
      generation: number;
      partition: string;
      src: "about:blank";
    }> {
      return browserInvoke("anywhere:browser-guest:intent", sessionId);
    },
    guestAttach(input: {
      sessionId: string;
      generation: number;
      partition: string;
      webContentsId: number;
    }): Promise<{
      sessionId: string;
      generation: number;
      webContentsId: number;
      ready: true;
    }> {
      return browserInvoke("anywhere:browser-guest:attach", input);
    },
    guestNavigate(sessionId: string, generation: number, url: string): Promise<void> {
      return browserInvoke(
        "anywhere:browser-guest:navigate",
        sessionId,
        generation,
        url,
      );
    },
    guestControl(
      sessionId: string,
      generation: number,
      action: "back" | "forward" | "reload" | "devtools",
    ): Promise<void> {
      return browserInvoke(
        "anywhere:browser-guest:control",
        sessionId,
        generation,
        action,
      );
    },
    guestInspect(
      sessionId: string,
      generation: number,
      x: number,
      y: number,
    ): Promise<unknown> {
      return browserInvoke(
        "anywhere:browser-guest:inspect",
        sessionId,
        generation,
        x,
        y,
      );
    },
    guestCapture(
      sessionId: string,
      generation: number,
    ): Promise<import("./browser/guest-manager").BrowserGuestCapture> {
      return browserInvoke("anywhere:browser-guest:capture", sessionId, generation);
    },
    guestSurfaceStable(input: {
      sessionId: string;
      generation: number;
      requestId: number;
      leaseId: string | null;
      kind: "panel" | "preview" | "agent";
      takeover?: boolean;
      viewport: { width: number; height: number };
    }): Promise<boolean> {
      return browserInvoke("anywhere:browser-guest:surface-stable", input);
    },
    guestPanelActive(sessionId: string, generation: number, active: boolean): Promise<void> {
      return browserInvoke(
        "anywhere:browser-guest:panel-active",
        sessionId,
        generation,
        active,
      );
    },
    guestDetach(sessionId: string, generation: number): Promise<{
      sessionId: string;
      generation: number;
      unloadAllowed: true;
    }> {
      return browserInvoke("anywhere:browser-guest:detach", sessionId, generation);
    },
    /**Destroy the session's browser instance (page state and in-memory partition are dropped together). */
    destroy(sessionId: string): Promise<boolean> {
      return browserInvoke("anywhere:browser:destroy", sessionId);
    },
    /**Main -> host renderer intent/state/lifecycle/preview events. */
    onBrowserEvent(callback: (event: unknown) => void): void {
      ipcRenderer.on("anywhere:browser:event", (_e, ev) => callback(ev));
    },
    /**Low-frequency thumbnail preview (does not prevent idle reclaim). */
    previewStart(
      sessionId: string,
      generation: number,
      opts?: {
        maxEdge?: number;
        quality?: number;
      },
    ): Promise<BrowserGuestSurfaceLease | null> {
      return browserInvoke("anywhere:browser:preview-start", sessionId, generation, opts);
    },
    previewStop(sessionId: string, generation: number, leaseId?: string): Promise<void> {
      return browserInvoke(
        "anywhere:browser:preview-stop",
        sessionId,
        generation,
        leaseId,
      );
    },
    /**Credential management (autofill): listings come back redacted, passwords are only passed in when saving (encrypted to disk with safeStorage). */
    credentialList(): Promise<unknown> {
      return ipcRenderer.invoke("anywhere:browser-cred:list");
    },
    credentialUpsert(entry: {
      id?: string;
      label: string;
      urlPattern: string;
      username: string;
      password: string;
    }): Promise<unknown> {
      return ipcRenderer.invoke("anywhere:browser-cred:upsert", entry);
    },
    credentialRemove(id: string): Promise<boolean> {
      return ipcRenderer.invoke("anywhere:browser-cred:remove", id);
    },
    /**Import passwords from the local Chrome (macOS only; the first run triggers a keychain prompt). Returns counts, never any password. */
    credentialImportChrome(): Promise<unknown> {
      return ipcRenderer.invoke("anywhere:browser-cred:import-chrome");
    },
    /**User-initiated manual fill (no approval needed; the agent side goes through the bridge and requires HITL approval). */
    autofill(sessionId: string, credentialId: string): Promise<unknown> {
      return ipcRenderer.invoke("anywhere:browser:autofill", sessionId, credentialId);
    },
  },
  /**Desktop system notifications (task done / decision needed etc.); the main process owns the interruption gate and anti-flood limits. */
  notify(payload: {
    identity?: string;
    sessionId?: string;
    kind: "done" | "paused";
    title: string;
    body: string;
  }): void {
    ipcRenderer.send("anywhere:notify", payload);
  },
  /**User clicks a system notification -> the main process restores the window and sends the session id back (for navigation). */
  onNotifyClicked(callback: (sessionId: string | undefined) => void): void {
    ipcRenderer.on("anywhere:notify:clicked", (_e, sessionId) => callback(sessionId));
  },
});
