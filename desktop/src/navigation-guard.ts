import { browserDiagnostic } from "./browser/diagnostic";
import type { WebContents } from "electron";
import { fileURLToPath } from "node:url";
import path from "node:path";

/**
 * Main-window navigation guard: once the window and its webContents are navigated to a remote
 * origin, the preload bridge (window.anywhereDesktop, including the credential vault and
 * browser control) is fully exposed to that page.
 *
 * Two gates:
 *   1. setWindowOpenHandler — target=_blank/window.open never opens a new Electron window (the
 *      default behaviour would let the new window inherit webPreferences, i.e. preload). http(s) is
 *      handed to the system browser; everything else (javascript:/file:/data: …) is rejected.
 *   2. will-navigate / will-redirect — page-initiated top-level navigation is pinned to the product
 *      backend origin (http://127.0.0.1:<backendPort>); the only file:// exception is the loading
 *      transition page (userData/loading.html, see loading-page.ts). Note that programmatic
 *      main-process navigation such as loadURL/loadFile does not fire will-navigate and is
 *      unaffected.
 *
 * The decision logic is split into pure functions for unit tests; installMainWindowGuards only wires it up.
 */

/** The only top-level navigation origin allowed for the main window: this app's own product backend. */
export function mainAppOrigin(backendPort: number): string {
  return `http://127.0.0.1:${backendPort}`;
}

/** Only http/https may be handed to the system browser; every other scheme is refused. */
export function isExternalBrowserUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

/** file:// URL -> local absolute path (null when parsing fails, e.g. a file URL carrying a remote host). */
function fileUrlPath(url: string): string | null {
  try {
    return path.normalize(fileURLToPath(url));
  } catch {
    return null;
  }
}

/**
 * Top-level navigation allowlist: the product backend origin (any path, SPA routing is free) or the
 * loading transition page (and only that file). Everything else (remote http, arbitrary file://,
 * javascript:, …) is rejected.
 */
export function isAllowedMainFrameNavigation(
  url: string,
  opts: { backendPort: number; loadingPagePath: string },
): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.origin === mainAppOrigin(opts.backendPort)) return true;
  if (u.protocol === "file:") {
    const target = fileUrlPath(url);
    return target !== null && target === path.normalize(opts.loadingPagePath);
  }
  return false;
}

/**
 * Install the two navigation guards on the main window's webContents (idempotency comes from
 * Electron — a handler attached later replaces the earlier one).
 *
 * openExternal is an injection point for tests; by default it hands off to the system browser
 * through shell.
 */
export function installMainWindowGuards(
  wc: WebContents,
  opts: { backendPort: number; loadingPagePath: string; openExternal?: (url: string) => void },
): void {
  const openExternal =
    opts.openExternal ??
    ((url: string) => {
      const { shell } = require("electron") as typeof import("electron");
      return shell.openExternal(url);
    });
  wc.setWindowOpenHandler(({ url }) => {
    if (isExternalBrowserUrl(url)) {
      try {
        void Promise.resolve(openExternal(url)).catch(() => { console.error(browserDiagnostic("external-open-failed", url)); });
      } catch { console.error(browserDiagnostic("external-open-failed", url)); }
    } else {
      console.warn(browserDiagnostic("window-open-denied", url));
    }
    // No URL ever opens a new Electron window inside this app.
    return { action: "deny" };
  });
  const guardNavigation = (event: { preventDefault(): void }, url: string) => {
    if (isAllowedMainFrameNavigation(url, opts)) return;
    event.preventDefault();
    console.warn(browserDiagnostic("window-navigation-denied", url));
  };
  wc.on("will-navigate", guardNavigation);
  wc.on("will-redirect", (event, url, _isInPlace, isMainFrame) => {
    if (isMainFrame) guardNavigation(event, url);
  });
}
