/**
 * Safe Markdown link rendering: both href and text get HTML attribute/text escaping, and only the
 * http:/https:/mailto: schemes pass (everything else gets an inert void placeholder), preventing
 * injections such as javascript:.
 * The placeholder is `javascript:void 0`, not '#': a hash router treats '#/' — the login-free home
 * route — as a navigation target, so a placeholder click used to kick the app to the home page.
 * `void 0` has no scheme stem, so the sanitizer's allowlist never rewrites it, and the browser
 * computes no URL from it (no navigation, no address-bar change, no history entry).
 */
const SAFE_HREF_PATTERN = /^(https?:|mailto:)/i;
/** Inert placeholder href; exported so every interactive anchor shares one definition. */
export const INERT_HREF = "javascript:void 0";

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function isSafeHref(href: string): boolean {
  return SAFE_HREF_PATTERN.test(href.trim());
}

export function renderSafeLink(href: string, text: string): string {
  const safeHref = isSafeHref(href) ? href.trim() : INERT_HREF;
  return `<a href="${escapeHtml(safeHref)}" target="_blank" rel="noopener noreferrer">${escapeHtml(text)}</a>`;
}
