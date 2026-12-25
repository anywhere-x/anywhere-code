export const SIDEBAR_DEFAULT_WIDTH = 280;
export const SIDEBAR_MIN_WIDTH = 220;
export const SIDEBAR_MAX_WIDTH = 420;
export const SIDEBAR_COLLAPSE_WIDTH = 180;
export const SIDEBAR_NARROW_WINDOW = 760;

export function sidebarIsOpen(manuallyCollapsed: boolean, viewportWidth: number): boolean {
  return !manuallyCollapsed && viewportWidth >= SIDEBAR_NARROW_WINDOW;
}

/** A narrow drag collapses without replacing the last usable expanded width. */
export function sidebarResizeResult(width: number): { collapsed: boolean; width: number } {
  return {
    collapsed: width < SIDEBAR_COLLAPSE_WIDTH,
    width: Math.round(Math.min(SIDEBAR_MAX_WIDTH, Math.max(SIDEBAR_MIN_WIDTH, Number.isFinite(width) ? width : SIDEBAR_DEFAULT_WIDTH))),
  };
}
