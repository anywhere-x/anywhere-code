/**
 * Embedded browser desktop client — bridge call wrapper and session-level state.
 *
 * A module-level singleton (not in Pinia, following the caches/ convention): states are maintained
 * from main-process events and shared by every component.
 *
 * Web deployment: no bridge exists, so every call degrades silently (available=false).
 */
import { onUserScopeReset, onUserScopeChange, userScopeOwner, userScopeKnown, userScopeVersion, assertUserScope } from "../utils/userScope";
import { computed, reactive, shallowRef } from "vue";
import { ElMessage } from "element-plus/es/components/index.mjs";
import { t } from "./useLocale";
import type {
  BrowserCredentialView,
  BrowserTab,
  BrowserGuestIntent,
  BrowserGuestPreviewStartResult,
  BrowserGuestSnapshot,
  BrowserGuestSurfaceLease,
  BrowserGuestSurfaceState,
  BrowserGuestSurfaceStable,
  EmbeddedBrowserEvent,
} from "../types/embeddedBrowser";
import { normalizeBrowserAddress } from "./browserNavigableUrl";
import { browserCallShouldToast } from "./browserTeardown";
import { browserGuestPlacements, browserGuestRetryTokens } from "./browserGuestPlacement";

type FrameHandler = (
  frame: {
    sessionId: string;
    generation: number;
    leaseId: string;
    kind: "preview";
    data: string;
    timestamp: number;
    width: number;
    height: number;
  },
) => void;
const frameHandlers = new Set<FrameHandler>();

/** Session id → the current generation's guest state (the single browser state projection). */
export const browserGuestStates = reactive(new Map<string, BrowserGuestSurfaceState>());
export const browserGuestIntents = reactive(new Map<string, BrowserGuestIntent>());
const guestIntents = browserGuestIntents;

/** Explicit Main focus requests are distinct from passive page/state projection. */
export const browserFocusRequest = shallowRef<{ sessionId: string; tabId: string; revision: number } | null>(null);

/** One flat page list for the outer dock; page projection alone never selects a dock tab. */
export const browserTabs = computed<BrowserTab[]>(() => [...guestIntents.values()].map((intent) => {
  const candidate = browserGuestStates.get(intent.sessionId);
  const state = candidate?.generation === intent.generation ? candidate : undefined;
  const failure = state?.manualDnsFailure;
  return {
    sessionId: intent.productSessionId ?? intent.sessionId,
    tabId: intent.tabId ?? intent.sessionId,
    guestId: intent.guestId ?? intent.sessionId,
    url: failure?.url ?? state?.url ?? "about:blank",
    title: failure ? t("workspace.browser.siteUnreachable") : state?.title ?? "",
    favicon: failure ? null : state?.favicon ?? null,
  };
}));

export function browserTabsForSession(sessionId: string): BrowserTab[] {
  return browserTabs.value.filter((tab) => tab.sessionId === sessionId);
}

export async function createBrowserTab(sessionId: string, url?: string): Promise<BrowserTab | null> {
  const version = userScopeVersion();
  const tab = await call((b) => b.tabNew(sessionId, url));
  if (!tab || version !== userScopeVersion()) return null;
  await refreshBrowserSnapshot();
  if (version !== userScopeVersion() || tab.sessionId !== sessionId) return null;
  // The ACK describes creation, not continued existence: Main may already have closed the page.
  return browserTabs.value.find((current) => current.sessionId === sessionId
    && current.tabId === tab.tabId && current.guestId === tab.guestId) ?? null;
}

export async function closeBrowserTab(sessionId: string, tabId: string): Promise<boolean> {
  const version = userScopeVersion();
  const closed = await call((b) => b.tabClose(sessionId, tabId));
  // A stale UI identity can fail Main's ownership guard. Reconcile the UI while preserving call's
  // actual error reporting and failure result (including permission errors).
  if (version === userScopeVersion()) await refreshBrowserSnapshot();
  return version === userScopeVersion() && closed === true;
}
const intentRequests = new Map<string, Promise<BrowserGuestIntent | null>>();
const pendingGuestNavigation = new Map<string, string>();
const attachedGuestGenerations = new Map<string, number>();
const pendingPreviewStarts = new Map<string, symbol>();
export const browserGuestSurfaceRequests = reactive(
  new Map<string, BrowserGuestSurfaceLease>(),
);

export interface SurfaceStabilitySample {
  generation: number;
  requestId: number;
  width: number;
  height: number;
  viewportKey: string;
}

export interface SurfaceStabilityCoordinator {
  request(generation: number, requestedId?: number): number;
  check(sample: SurfaceStabilitySample): boolean;
  current(): { generation: number; requestId: number };
}

/**
 * The pure state machine behind reveal. Both rAF and the timer only call check; revealing is allowed
 * once the same generation/request, page slot size and logical viewport agree twice in a row.
 */
export function createSurfaceStabilityCoordinator(): SurfaceStabilityCoordinator {
  let generation = 0;
  let requestId = 0;
  let previous = "";
  let stableCount = 0;
  return {
    request(nextGeneration, requestedId) {
      generation = nextGeneration;
      requestId = requestedId ?? requestId + 1;
      previous = "";
      stableCount = 0;
      return requestId;
    },
    check(sample) {
      if (sample.generation !== generation || sample.requestId !== requestId) return false;
      const signature = `${sample.width}x${sample.height}:${sample.viewportKey}`;
      stableCount = signature === previous ? stableCount + 1 : 1;
      previous = signature;
      return stableCount >= 2;
    },
    current: () => ({ generation, requestId }),
  };
}

let subscribed = false;
let activeScopeId: string | null = null;
let scopeRequest: Promise<unknown> = Promise.resolve();
// Main has no wire revision. Fence in-flight reads with renderer-observed facts per guest, so
// unrelated guests from the same snapshot can still heal a renderer that missed their events.
let projectionRevision = 0;
let snapshotSequence = 0;
let mergedSnapshotSequence = 0;
const guestLiveRevisions = new Map<string, number>();
let supersededIntentRequests = new WeakSet<Promise<BrowserGuestIntent | null>>();
const retiredGuestGenerations = new Map<string, number>();

function markGuestLive(sessionId: string): void {
  guestLiveRevisions.set(sessionId, ++projectionRevision);
}

function removeGuestProjection(sessionId: string, generation?: number): void {
  const retired = generation ?? guestIntents.get(sessionId)?.generation;
  if (retired !== undefined) {
    retiredGuestGenerations.set(sessionId, Math.max(retiredGuestGenerations.get(sessionId) ?? 0, retired));
  }
  guestIntents.delete(sessionId);
  browserGuestStates.delete(sessionId);
  browserGuestSurfaceRequests.delete(sessionId);
  browserGuestPlacements.delete(sessionId);
  browserGuestRetryTokens.delete(sessionId);
  pendingGuestNavigation.delete(sessionId);
  attachedGuestGenerations.delete(sessionId);
  pendingPreviewStarts.delete(sessionId);
}

function clearBrowserProjection(): void {
  activeScopeId = null;
  guestIntents.clear(); browserGuestStates.clear(); browserGuestSurfaceRequests.clear();
  intentRequests.clear(); pendingGuestNavigation.clear(); attachedGuestGenerations.clear();
  pendingPreviewStarts.clear();
  guestLiveRevisions.clear(); retiredGuestGenerations.clear();
  supersededIntentRequests = new WeakSet();
  projectionRevision = 0; snapshotSequence = 0; mergedSnapshotSequence = 0;
  browserGuestPlacements.clear(); browserGuestRetryTokens.clear();
  browserFocusRequest.value = null;
}

function syncBrowserScope(): void {
  const bridge = typeof window !== "undefined" ? window.anywhereDesktop : undefined;
  if (!bridge || !userScopeKnown()) return;
  const version = userScopeVersion();
  const userId = userScopeOwner();
  activeScopeId = null;
  scopeRequest = Promise.resolve().then(() => bridge.browser.guestUserScope(userId)).then((scope) => {
    assertUserScope(version);
    if (scope.userId !== userScopeOwner()) throw new DOMException("Account changed", "AbortError");
    activeScopeId = userId ? scope.scopeId : null;
  }).catch((error) => {
    if (version === userScopeVersion() && error?.name !== "AbortError") console.error("[embeddedBrowser] 浏览器账号同步失败");
  });
  void scopeRequest.then(() => { if (version === userScopeVersion() && activeScopeId) void refreshBrowserSnapshot(); });
}

onUserScopeReset(clearBrowserProjection);
onUserScopeChange(() => { if (subscribed) syncBrowserScope(); else subscribe(); });

/**
 * Event projection: merge browser events delivered by Main into local state (intent / state / surface
 * lease / notification). Live events and authoritative snapshots both take this one path, so there
 * is only one set of merge rules for the two sources.
 */
function applyBrowserEvent(ev: EmbeddedBrowserEvent, live = true): void {
  if (!activeScopeId || ev.scopeId !== activeScopeId) return;
  if (ev.type === "tab-focus") {
    browserFocusRequest.value = {
      sessionId: ev.sessionId,
      tabId: ev.tabId,
      revision: (browserFocusRequest.value?.revision ?? 0) + 1,
    };
  } else if (ev.type === "guest-intent") {
    if (ev.intent.scopeId !== activeScopeId || ev.intent.sessionId !== ev.sessionId
      || ev.intent.generation <= (retiredGuestGenerations.get(ev.sessionId) ?? 0)) return;
    const previous = guestIntents.get(ev.sessionId);
    if (!previous || ev.intent.generation >= previous.generation) {
      if (previous && ev.intent.generation !== previous.generation) {
        removeGuestProjection(ev.sessionId, previous.generation);
      }
      guestIntents.set(ev.sessionId, ev.intent);
      if (live) markGuestLive(ev.sessionId);
    }
  } else if (ev.type === "state" && ev.state) {
    const intent = guestIntents.get(ev.sessionId);
    if (!intent || ev.state.generation !== intent.generation) return;
    const previous = browserGuestStates.get(ev.sessionId);
    browserGuestStates.set(ev.sessionId, {
      ...previous,
      ...ev.state,
      favicon: typeof ev.state.favicon === "string" ? ev.state.favicon : null,
      phase: ev.state.crashed ? "crashed" : previous?.phase ?? "preparing",
      requestId: previous?.requestId ?? 0,
    });
    if (live) markGuestLive(ev.sessionId);
  } else if (ev.type === "destroyed") {
    const current = guestIntents.get(ev.sessionId);
    // Record retirement even if the intent ACK has not arrived. A stale destroy must never erase
    // a replacement generation, while a newer destroy supersedes an older projected generation.
    if (ev.generation !== undefined && (ev.generation <= (retiredGuestGenerations.get(ev.sessionId) ?? 0)
      || (current && current.generation > ev.generation))) return;
    removeGuestProjection(ev.sessionId, ev.generation);
    // A new ensure for this key must not share an IPC request for the destroyed identity.
    // That request's finally still uses reference equality before removing its map entry.
    intentRequests.delete(ev.sessionId);
    if (live) markGuestLive(ev.sessionId);
  } else if (ev.type === "download") {
    ElMessage.success(t("composables.embeddedBrowser.downloadDone", { name: ev.filename }));
  } else if (ev.type === "download-intercepted") {
    ElMessage.warning(t("composables.embeddedBrowser.downloadIntercepted", { name: ev.filename }));
  } else if (ev.type === "navigation-blocked") {
    ElMessage.warning(t("composables.embeddedBrowser.navigationBlocked", { url: ev.url }));
  } else if (ev.type === "frame") {
    for (const handler of [...frameHandlers]) {
      try {
        handler({
          sessionId: ev.sessionId,
          generation: ev.generation,
          leaseId: ev.leaseId,
          kind: ev.kind,
          ...ev.frame,
        });
      } catch (err) {
        console.error("[embeddedBrowser] frame handler threw:", err);
      }
    }
  } else if (ev.type === "guest-surface-request") {
    const current = guestIntents.get(ev.sessionId);
    if (
      current
      && current.generation === ev.request.generation
      && ev.request.sessionId === ev.sessionId
    ) {
      browserGuestSurfaceRequests.set(ev.sessionId, ev.request);
      if (live) markGuestLive(ev.sessionId);
    }
  } else if (ev.type === "guest-surface-release") {
    const request = browserGuestSurfaceRequests.get(ev.sessionId);
    if (
      request
      && request.generation === ev.generation
      && request.leaseId === ev.leaseId
      && request.requestId === ev.requestId
    ) {
      browserGuestSurfaceRequests.delete(ev.sessionId);
      if (live) markGuestLive(ev.sessionId);
    } else if (!request && guestIntents.get(ev.sessionId)?.generation === ev.generation) {
      // A release may be the first lease fact observed after subscribing.
      if (live) markGuestLive(ev.sessionId);
    }
  }
}

/** Merge unaffected guests, preserving any live facts observed since this read began. */
function mergeSnapshot(
  snapshot: BrowserGuestSnapshot,
  sequence: number,
  revision: number,
  pendingIntents: Map<string, Promise<BrowserGuestIntent | null>>,
): boolean {
  if (!activeScopeId || snapshot.scopeId !== activeScopeId || sequence < mergedSnapshotSequence) return false;
  mergedSnapshotSequence = sequence;
  const authoritative = new Map(snapshot.intents.map((item) => [item.sessionId, item]));
  const keys = new Set([...guestIntents.keys(), ...intentRequests.keys(), ...authoritative.keys()]);
  const protectedGuests = new Set<string>();
  for (const sessionId of keys) {
    const incoming = authoritative.get(sessionId);
    const current = guestIntents.get(sessionId);
    const newerGeneration = incoming && (!current || incoming.generation > current.generation);
    if ((incoming && current && incoming.generation < current.generation)
      || (!newerGeneration && (guestLiveRevisions.get(sessionId) ?? 0) > revision)) {
      protectedGuests.add(sessionId);
      continue;
    }
    if (!authoritative.has(sessionId)) {
      removeGuestProjection(sessionId);
      // Only this read's already-pending ACK can be disproved by its absence. An ensure started
      // after Main sampled the snapshot may legitimately create a new page.
      const pending = pendingIntents.get(sessionId);
      if (pending) supersededIntentRequests.add(pending);
    } else browserGuestSurfaceRequests.delete(sessionId);
  }
  for (const intent of snapshot.intents) {
    if (!protectedGuests.has(intent.sessionId)) {
      applyBrowserEvent({ scopeId: snapshot.scopeId, type: "guest-intent", sessionId: intent.sessionId, intent }, false);
    }
  }
  for (const state of snapshot.states) {
    if (!protectedGuests.has(state.sessionId)) {
      applyBrowserEvent({ scopeId: snapshot.scopeId, type: "state", sessionId: state.sessionId, state }, false);
    }
  }
  for (const request of snapshot.surfaceRequests) {
    if (!protectedGuests.has(request.sessionId)) {
      applyBrowserEvent({ scopeId: snapshot.scopeId, type: "guest-surface-request", sessionId: request.sessionId, request }, false);
    }
  }
  return protectedGuests.size > 0;
}

/**
 * Refetch Main's authoritative snapshot once.
 *
 * Normally event pushes maintain the projection; but events and panel mounting can be out of step
 * (the agent opens a page first and the panel mounts later, missing a frame), in which case the local
 * projection lacks url/title and will not heal by itself — the panel calls this once when it is
 * "running but has no URL". Failures stay silent: the UI keeps the previous projection.
 */
export async function refreshBrowserSnapshot(): Promise<void> {
  subscribe();
  const bridge = typeof window !== "undefined" ? window.anywhereDesktop : undefined;
  if (!bridge) return;
  const version = userScopeVersion();
  try {
    await scopeRequest;
    assertUserScope(version);
    if (!activeScopeId && userScopeOwner()) {
      syncBrowserScope();
      await scopeRequest;
      assertUserScope(version);
    }
    if (!activeScopeId) return;
    // One follow-up heals state/leases omitted for guests that changed during the first read.
    // Keep this bounded: continuously streaming live events must not create a retry loop.
    for (let attempt = 0; attempt < 2; attempt++) {
      const sequence = ++snapshotSequence;
      const revision = projectionRevision;
      const pendingIntents = new Map(intentRequests);
      const snapshot = await bridge.browser.guestSnapshot();
      assertUserScope(version);
      if (!mergeSnapshot(snapshot, sequence, revision, pendingIntents)) break;
    }
  } catch { /* 身份切换或同步失败时不暴露旧快照。 */ }
}

function subscribe(): void {
  if (subscribed) return;
  const bridge = typeof window !== "undefined" ? window.anywhereDesktop : undefined;
  if (!bridge) return;
  subscribed = true;
  // Attach the live subscription before fetching Main's authoritative snapshot, so no gap is left between a renderer reload and event delivery.
  bridge.browser.onBrowserEvent(applyBrowserEvent);
  syncBrowserScope();
}

/**Only the desktop environment (with an Electron shell) has the embedded browser capability; web deployment is always false. */
export function isEmbeddedBrowserAvailable(): boolean {
  return typeof window !== "undefined" && !!window.anywhereDesktop;
}

/** Subscribe to low-frequency preview frames for explicit consumers. */
export function onBrowserFrame(handler: FrameHandler): () => void {
  subscribe();
  frameHandlers.add(handler);
  return () => {
    frameHandlers.delete(handler);
  };
}

/**Normalize address bar input. Absolute paths get no protocol added; legality is rejected by the main process's navigate. */
export function normalizeBrowserUrl(input: string): string {
  return normalizeBrowserAddress(input);
}

async function call<T>(op: (b: NonNullable<Window["anywhereDesktop"]>["browser"]) => Promise<T>): Promise<T | null> {
  subscribe();
  const bridge = window.anywhereDesktop;
  if (!bridge) return null;
  const version = userScopeVersion();
  try {
    await scopeRequest;
    assertUserScope(version);
    if (!activeScopeId && userScopeOwner()) {
      syncBrowserScope();
      await scopeRequest;
      assertUserScope(version);
    }
    if (!activeScopeId) return null;
    const result = await op(bridge.browser);
    assertUserScope(version);
    return result;
  } catch (err) {
    if (version === userScopeVersion() && browserCallShouldToast(err)) {
      ElMessage.error(err instanceof Error ? err.message : String(err));
    }
    return null;
  }
}

export async function ensureGuestIntent(sessionId: string): Promise<BrowserGuestIntent | null> {
  const current = guestIntents.get(sessionId);
  if (current && current.scopeId === activeScopeId) return current;
  const pending = intentRequests.get(sessionId);
  if (pending) return pending;
  const version = userScopeVersion();
  const revision = guestLiveRevisions.get(sessionId);
  const request = call((b) => b.guestIntent(sessionId)).then((intent) => {
    if (version !== userScopeVersion() || !intent || intent.scopeId !== activeScopeId
      || intent.sessionId !== sessionId) return null;
    // Live replacement/destroy facts supersede the ACK; snapshot retirements are also protected
    // by the same generation tombstone used by applyBrowserEvent.
    if (!supersededIntentRequests.has(request) && revision === guestLiveRevisions.get(sessionId)) {
      applyBrowserEvent({ scopeId: intent.scopeId, type: "guest-intent", sessionId, intent });
    }
    return guestIntents.get(sessionId) ?? null;
  }).finally(() => {
    if (intentRequests.get(sessionId) === request) intentRequests.delete(sessionId);
  });
  intentRequests.set(sessionId, request);
  return request;
}

export function guestIntentFor(sessionId: string): BrowserGuestIntent | null {
  return guestIntents.get(sessionId) ?? null;
}

export function updateGuestSurfaceState(state: BrowserGuestSurfaceState): void {
  const current = guestIntents.get(state.sessionId);
  if (!current || current.generation !== state.generation) return;
  const mainState = browserGuestStates.get(state.sessionId);
  // Main classifies page failures before publishing them. The surface cannot
  // overwrite those results with its independent native observations.
  const authoritative = mainState?.generation === state.generation ? mainState : undefined;
  browserGuestStates.set(state.sessionId, {
    ...state,
    favicon: authoritative?.favicon ?? null,
    loadError: authoritative?.loadError ?? null,
    manualDnsFailure: authoritative?.manualDnsFailure ?? null,
  });
}

/**Dimensions crossing into Electron IPC must be plain numbers. A reactive proxy throws "An object could not be cloned". */
export function plainGuestSurfaceStable(
  stable: BrowserGuestSurfaceStable,
): BrowserGuestSurfaceStable {
  return {
    sessionId: stable.sessionId,
    generation: stable.generation,
    requestId: stable.requestId,
    leaseId: stable.leaseId,
    kind: stable.kind,
    ...(stable.takeover === true ? { takeover: true } : {}),
    viewport: {
      width: stable.viewport.width,
      height: stable.viewport.height,
    },
  };
}

export async function reportGuestSurfaceStable(
  stable: BrowserGuestSurfaceStable,
): Promise<boolean> {
  const current = guestIntents.get(stable.sessionId);
  if (!current || current.generation !== stable.generation) return false;
  const request = browserGuestSurfaceRequests.get(stable.sessionId);
  if (stable.kind !== "panel" && (
    !request
    || request.requestId !== stable.requestId
    || request.leaseId !== stable.leaseId
    || request.kind !== stable.kind
  )) {
    return false;
  }
  const accepted = await call((b) => b.guestSurfaceStable(plainGuestSurfaceStable(stable)));
  return accepted === true;
}

export async function reportGuestPanelActive(
  sessionId: string,
  generation: number,
  active: boolean,
): Promise<void> {
  // Panel visibility describes the generation the renderer is showing. Main can retire or heal that
  // generation at any moment, so a report that arrives after the fact is stale: it must not be sent
  // for an identity Main no longer holds (the same fence `reportGuestSurfaceStable` already applies).
  const current = guestIntents.get(sessionId);
  if (!current || current.generation !== generation) return;
  await call((b) => b.guestPanelActive(sessionId, generation, active));
}

export async function attachGuest(
  intent: BrowserGuestIntent,
  webContentsId: number,
): Promise<boolean> {
  const result = await call((b) => b.guestAttach({ ...intent, webContentsId }));
  const ready = intent.scopeId === activeScopeId && result?.ready === true && result.generation === intent.generation;
  if (ready) attachedGuestGenerations.set(intent.sessionId, intent.generation);
  const pendingUrl = pendingGuestNavigation.get(intent.sessionId);
  if (ready && pendingUrl && guestIntents.get(intent.sessionId)?.generation === intent.generation) {
    pendingGuestNavigation.delete(intent.sessionId);
    await call((b) => b.guestNavigate(intent.sessionId, intent.generation, pendingUrl));
  }
  return ready;
}

export function useEmbeddedBrowser() {
  subscribe();
  return {
    states: browserGuestStates,
    available: isEmbeddedBrowserAvailable(),
    guestStates: browserGuestStates,
    guestIntents,
    /** Idempotently start the session's browser (when it already exists, only sync the state). */
    async start(sessionId: string, url?: string) {
      const intent = await ensureGuestIntent(sessionId);
      if (intent && url) {
        if (attachedGuestGenerations.get(sessionId) === intent.generation) {
          await call((b) => b.guestNavigate(sessionId, intent.generation, url));
        } else {
          pendingGuestNavigation.set(sessionId, url);
        }
      }
      return intent;
    },
    async stop(sessionId: string) {
      const version = userScopeVersion();
      await call((b) => b.destroy(sessionId));
      if (version !== userScopeVersion()) return;
      attachedGuestGenerations.delete(sessionId);
      guestIntents.delete(sessionId);
      browserGuestStates.delete(sessionId);
      browserGuestSurfaceRequests.delete(sessionId);
      browserGuestPlacements.delete(sessionId);
    },
    /** Fetch the current state once (sync the local Map when switching back to a session). */
    async syncState(sessionId: string) {
      await ensureGuestIntent(sessionId);
      return browserGuestStates.get(sessionId) ?? null;
    },
    async navigate(sessionId: string, url: string) {
      const intent = guestIntents.get(sessionId) ?? await ensureGuestIntent(sessionId);
      if (!intent) return null;
      if (attachedGuestGenerations.get(sessionId) !== intent.generation) {
        pendingGuestNavigation.set(sessionId, url);
        return null;
      }
      await call((b) => b.guestNavigate(sessionId, intent.generation, url));
      return browserGuestStates.get(sessionId) ?? null;
    },
    async goBack(sessionId: string) {
      const intent = guestIntents.get(sessionId);
      return intent
        ? call((b) => b.guestControl(sessionId, intent.generation, "back"))
        : null;
    },
    async goForward(sessionId: string) {
      const intent = guestIntents.get(sessionId);
      return intent
        ? call((b) => b.guestControl(sessionId, intent.generation, "forward"))
        : null;
    },
    async reload(sessionId: string) {
      const intent = guestIntents.get(sessionId);
      return intent
        ? call((b) => b.guestControl(sessionId, intent.generation, "reload"))
        : null;
    },
    /** Open/close DevTools for the current instance (detached window). */
    async toggleDevtools(sessionId: string) {
      const intent = guestIntents.get(sessionId);
      return intent
        ? call((b) => b.guestControl(sessionId, intent.generation, "devtools"))
        : null;
    },
    /** Explicit preview capture: cancellation resolves null; actual failures use call's error reporting. */
    async previewStart(sessionId: string, opts?: { maxEdge?: number; quality?: number }): Promise<BrowserGuestPreviewStartResult> {
      const bridge = window.anywhereDesktop;
      const intent = guestIntents.get(sessionId);
      if (!bridge || !intent) return null;
      const request = Symbol();
      pendingPreviewStarts.set(sessionId, request);
      try {
        return await call((b) => pendingPreviewStarts.get(sessionId) === request
          ? b.previewStart(sessionId, intent.generation, opts)
          : Promise.resolve(null));
      } finally {
        if (pendingPreviewStarts.get(sessionId) === request) pendingPreviewStarts.delete(sessionId);
      }
    },
    async previewStop(
      sessionId: string,
      lease?: Pick<BrowserGuestSurfaceLease, "generation" | "leaseId">,
    ) {
      if (!lease) pendingPreviewStarts.delete(sessionId);
      const bridge = window.anywhereDesktop;
      const intent = guestIntents.get(sessionId);
      const generation = lease?.generation ?? intent?.generation;
      if (!bridge || !generation) return;
      try {
        await bridge.browser.previewStop(sessionId, generation, lease?.leaseId);
      } catch {
        /* the instance may already be destroyed */
      }
    },
  };
}

// ── credential vault (shared by the settings page and manual fill in the browser panel) ──

export async function listBrowserCredentials(): Promise<BrowserCredentialView[]> {
  const bridge = window.anywhereDesktop;
  if (!bridge) return [];
  try {
    return (await bridge.browser.credentialList()) ?? [];
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : String(err));
    return [];
  }
}

export async function upsertBrowserCredential(entry: {
  id?: string;
  label: string;
  urlPattern: string;
  username: string;
  password: string;
}): Promise<boolean> {
  const bridge = window.anywhereDesktop;
  if (!bridge) return false;
  try {
    await bridge.browser.credentialUpsert(entry);
    return true;
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : String(err));
    return false;
  }
}

export async function removeBrowserCredential(id: string): Promise<boolean> {
  const bridge = window.anywhereDesktop;
  if (!bridge) return false;
  try {
    return await bridge.browser.credentialRemove(id);
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : String(err));
    return false;
  }
}
