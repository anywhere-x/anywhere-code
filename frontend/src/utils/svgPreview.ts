/**
 * Safe SVG preview rendering: the SVG is loaded through a blob URL in an <img>.
 * Inside an img context an SVG is a non-interactive document, so scripts (<script>, onload and so
 * on) never execute — safer than regex filtering (a regex is bypassed by things like
 * <svg onload=...>).
 */
export function createSvgObjectUrl(raw: string): string {
  return URL.createObjectURL(new Blob([raw], { type: "image/svg+xml" }));
}
