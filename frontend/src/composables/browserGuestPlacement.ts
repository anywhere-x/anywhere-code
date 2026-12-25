import { reactive } from "vue";
import type {
  BrowserGuestIntent,
  BrowserGuestViewport,
} from "../types/embeddedBrowser";

export interface BrowserGuestRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** Page slot facts published by BrowserPanel; the webview itself is always held by the global host. */
export interface BrowserGuestPlacement {
  sessionId: string;
  generation: number;
  active: boolean;
  preparing: boolean;
  /** During element picking the page yields clicks, so events land on the picking layer in the panel. */
  suspendInput?: boolean;
  rect: BrowserGuestRect;
  clip: BrowserGuestRect;
  viewport: BrowserGuestViewport;
  /** Changes only on a user's viewport size control action, never on layout/zoom. */
  viewportRevision?: number;
}

export interface BrowserGuestSurfaceEntry {
  key: string;
  sessionId: string;
  generation: number;
}

export const browserGuestPlacements = reactive(new Map<string, BrowserGuestPlacement>());
export const browserGuestRetryTokens = reactive(new Map<string, number>());
const viewportRevisions = new Map<string, number>();
let nextViewportRevision = 0;

export function markBrowserGuestViewportChange(sessionId: string): number {
  const revision = ++nextViewportRevision;
  viewportRevisions.set(sessionId, revision);
  return revision;
}

export function browserGuestViewportRevision(sessionId: string): number {
  return viewportRevisions.get(sessionId) ?? 0;
}

export function guestHostShouldYield(
  placements: Iterable<BrowserGuestPlacement>,
): boolean {
  for (const placement of placements) {
    if (placement.active && placement.suspendInput) return true;
  }
  return false;
}

/** An async layout callback from an old generation must not overwrite the new guest's placement. */
export function publishBrowserGuestPlacement(
  placement: BrowserGuestPlacement,
  currentGeneration: number,
): boolean {
  if (placement.generation !== currentGeneration) return false;
  browserGuestPlacements.set(placement.sessionId, placement);
  return true;
}

export function deactivateBrowserGuestPlacement(
  sessionId: string,
  generation: number,
): boolean {
  const current = browserGuestPlacements.get(sessionId);
  if (!current || current.generation !== generation) return false;
  browserGuestPlacements.set(sessionId, { ...current, active: false });
  return true;
}

export function requestBrowserGuestSurfaceRetry(
  sessionId: string,
  generation: number,
): boolean {
  const current = browserGuestPlacements.get(sessionId);
  if (!current || current.generation !== generation || !current.active) return false;
  browserGuestRetryTokens.set(sessionId, (browserGuestRetryTokens.get(sessionId) ?? 0) + 1);
  return true;
}

/** Each session always maps to the same Vue key; switching the current session does not rebuild the surface. */
export function browserGuestSurfaceEntries(
  intents: ReadonlyMap<string, BrowserGuestIntent>,
): BrowserGuestSurfaceEntry[] {
  return [...intents.values()].map((intent) => ({
    key: intent.sessionId,
    sessionId: intent.sessionId,
    generation: intent.generation,
  }));
}
