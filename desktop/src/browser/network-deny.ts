import type { WebContents } from "electron";

/** Document security boundary for in-page navigation: dangerous schemes, non-HTML files and remote pages reaching file are all rejected. */
export interface NavigationDenyGuardOptions {
  onBlocked: (info: { url: string; pattern: string; cause: "document" }) => void;
  /** Window-open requests that are allowed are redirected to the current page; creating a new Electron window is always refused. */
  openInPage?: (url: string) => void;
  mayNavigate: (currentUrl: string, targetUrl: string) => boolean;
  getCurrentUrl: () => string;
}

function blockDocumentNavigation(
  opts: NavigationDenyGuardOptions,
  url: string,
  prevent: () => void,
): boolean {
  if (opts.mayNavigate(opts.getCurrentUrl(), url)) return false;
  prevent();
  opts.onBlocked({ url, pattern: "document", cause: "document" });
  return true;
}

/** Covers document navigation for top level, 3xx redirects, sub-frames and popups. */
export function installNavigationDenyGuard(wc: WebContents, opts: NavigationDenyGuardOptions): void {
  wc.on("will-navigate", (event, url) => {
    blockDocumentNavigation(opts, url, () => event.preventDefault());
  });
  wc.on("will-redirect", (details) => {
    blockDocumentNavigation(opts, details.url, () => details.preventDefault());
  });
  wc.on("will-frame-navigate", (details) => {
    if (details.isMainFrame) return;
    blockDocumentNavigation(opts, details.url, () => details.preventDefault());
  });
  wc.setWindowOpenHandler(({ url }) => {
    if (!blockDocumentNavigation(opts, url, () => {})) opts.openInPage?.(url);
    return { action: "deny" };
  });
}
