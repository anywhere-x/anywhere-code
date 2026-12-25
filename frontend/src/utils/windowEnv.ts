/**
 * Window environment (multi-platform entry): web browser / macOS desktop / Windows desktop.
 *
 * Top-bar policy branches by environment (common.css consumes data-window-env):
 *   web   —— no window chrome: the control row sits 8px in from the top-left, nothing reserved at
 *            the top-right;
 *   darwin —— traffic lights at the top-left: the control row yields 84px (8px when fullscreen);
 *   win32  —— native WCO at the top-right: the control row is 8px in from the top-left and the
 *            titlebar-area width is reserved at the top-right.
 *
 * The environment never changes at runtime, so evaluating it once at module load is enough.
 */

export type WindowEnv = "web" | "darwin" | "win32";

/**Resolve the window environment from bridge presence and the bridge's platform (exported so unit tests can inject a window stub). */
export function resolveEnv(): WindowEnv {
  // DEV debug override: in a browser, ?window-env=win32 previews the Windows top-bar layout
  // (WCO's env(titlebar-area-*) does not exist there; the CSS side has a 140px fallback).
  // import.meta.env exists only in a Vite build (undefined in the node test environment), hence
  // the optional-chaining fallback.
  if (import.meta.env?.DEV && typeof window !== "undefined") {
    const override = new URLSearchParams(window.location.search).get("window-env");
    if (override === "win32" || override === "darwin" || override === "web") return override;
  }
  const bridge = typeof window !== "undefined" ? window.anywhereDesktop : undefined;
  if (!bridge) return "web";
  // An old shell without the platform field can only be a mac build (the win shell shipped this
  // field at the same time) → fall back to darwin so an old shell on mac is not misjudged as the
  // win layout and the control row does not sit flush against the traffic lights.
  // Other non-darwin platforms (a future linux, say) use the win32 WCO layout policy.
  if (typeof bridge.platform === "string" && bridge.platform !== "darwin") return "win32";
  return "darwin";
}

export const windowEnv: WindowEnv = resolveEnv();

/**Whether this is the Electron desktop environment (the preload bridge exists). */
export const isDesktopEnv: boolean = windowEnv !== "web";

/**
 * Write the environment to <html data-window-env="…"> for the global CSS variables to branch on.
 * A data attribute rather than a class: the theme logic (applyTheme) overwrites
 * documentElement.className wholesale.
 */
export function applyWindowEnvToRoot(): void {
  document.documentElement.dataset.windowEnv = windowEnv;
  if (import.meta.env.DEV && windowEnv === "win32" && !window.anywhereDesktop) {
    // Browser preview of the win layout: WCO width fallback (on real win it comes from env(titlebar-area-*)).
    document.documentElement.style.setProperty("--window-controls-right", "140px");
  }
}
