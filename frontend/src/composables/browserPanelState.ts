import type {
  BrowserGuestIntent,
  BrowserGuestSurfaceState,
  EmbeddedBrowserInspectHit,
} from "../types/embeddedBrowser";
import { appendElementDescriptorSource, type ElementDescriptorSource } from "../utils/elementDescriptor";

export const BROWSER_VIEWPORT_PREF_KEY = "anywhere.browser.viewport";
export const BROWSER_SIZE_PRESETS = [
  { w: 1280, h: 800 },
  { w: 1440, h: 900 },
  { w: 1920, h: 1080 },
] as const;
export const BROWSER_ZOOM_STEPS = [50, 75, 100, 125, 150] as const;

export interface BrowserViewportPrefs {
  sizeSel: string;
  lastFixedSize: string;
  customW: number;
  customH: number;
  zoomSel: string;
}

function clampInt(value: unknown, min: number, max: number, fallback: number): number {
  const number = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : NaN;
  return Number.isSafeInteger(number) && number >= min && number <= max ? number : fallback;
}

export function parseBrowserViewportPrefs(raw: string | null): BrowserViewportPrefs {
  let value: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(raw || "{}");
    if (parsed && typeof parsed === "object") value = parsed as Record<string, unknown>;
  } catch {
    /* a corrupted preference falls back to the default. */
  }
  const validSizes = new Set(["adaptive", "custom", ...BROWSER_SIZE_PRESETS.map((p) => `${p.w}x${p.h}`)]);
  const validZooms = new Set(["fit", ...BROWSER_ZOOM_STEPS.map(String)]);
  const sizeSel = typeof value.sizeSel === "string" && validSizes.has(value.sizeSel)
    ? value.sizeSel
    : "adaptive";
  const lastFixedSize = typeof value.lastFixedSize === "string"
    && value.lastFixedSize !== "adaptive"
    && validSizes.has(value.lastFixedSize)
    ? value.lastFixedSize
    : "1280x800";
  return {
    sizeSel,
    lastFixedSize,
    customW: clampInt(value.customW, 200, 7680, 1280),
    customH: clampInt(value.customH, 200, 4320, 800),
    zoomSel: typeof value.zoomSel === "string" && validZooms.has(value.zoomSel)
      ? value.zoomSel
      : "fit",
  };
}

export function nextBrowserLayoutSize(
  sizeSel: string,
  lastFixedSize: string,
): { sizeSel: string; lastFixedSize: string } {
  return sizeSel === "adaptive"
    ? { sizeSel: lastFixedSize, lastFixedSize }
    : { sizeSel: "adaptive", lastFixedSize: sizeSel };
}

export const MAX_ELEMENT_DESCRIPTOR_LENGTH = 4096;

export function buildBrowserElementDescriptor(
  hit: EmbeddedBrowserInspectHit,
  source?: ElementDescriptorSource,
): string {
  const clean = (value: string, max: number) => value
    .replace(/[\],"\n]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, max);
  const parts = [hit.tag.trim().toLowerCase() || "element"];
  const id = clean(hit.id, 80);
  if (id) parts.push(`#${id}`);
  for (const className of hit.classes.split(/\s+/).filter(Boolean).slice(0, 3)) {
    const name = clean(className, 60);
    if (name) parts.push(`.${name}`);
  }
  const text = clean(hit.text, 120);
  if (text) parts.push(`"${text}"`);
  if (hit.frame) parts.push(`@iframe ${clean(hit.frame, 100)}`);
  const descriptor = parts.join(" ");
  if (!source) return descriptor;
  const withSource = appendElementDescriptorSource(descriptor, source);
  // The locator body is deliberately compact, so this only protects against an unexpectedly
  // long URL or a future source field. Keep the complete source suffix whenever it fits.
  return withSource.length <= MAX_ELEMENT_DESCRIPTOR_LENGTH
    ? withSource
    : `${descriptor.slice(0, Math.max(1, MAX_ELEMENT_DESCRIPTOR_LENGTH - (withSource.length - descriptor.length) - 1)).trimEnd()}…${withSource.slice(descriptor.length)}`;
}

export function currentBrowserGuestState(
  intent: BrowserGuestIntent | null,
  candidate: BrowserGuestSurfaceState | undefined,
): BrowserGuestSurfaceState | null {
  return intent && candidate?.generation === intent.generation ? candidate : null;
}

export function shouldShowBrowserPreparing(
  running: boolean,
  active: boolean,
  state: BrowserGuestSurfaceState | null,
): boolean {
  return running && active && (!state || state.phase === "preparing");
}

/**
 * Address bar display value.
 *
 * A blank page (`about:blank`, the guest was just created and has not navigated) and the no-page case
 * are left empty — showing `about:blank` in the address bar makes it look like the URL was not
 * obtained. Everything else restores percent escapes into readable text
 * (`file:///Users/…/%E8%AE%BE%E8%AE%A1` → `file:///Users/…/design`).
 * Only non-reserved characters are restored; `%23` and the like stay as-is so the semantics are
 * unchanged when handed back to the browser.
 */
export function browserAddressDisplay(url: string | null | undefined): string {
  const raw = (url || "").trim();
  if (!raw || raw === "about:blank") return "";
  try {
    return decodeURI(raw);
  } catch {
    return raw;
  }
}
