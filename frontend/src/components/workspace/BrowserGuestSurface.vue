<template>
  <div
    ref="rootEl"
    class="browser-guest-surface"
    :class="{ 'is-visible': visible, 'is-input-suspended': inputSuspended }"
    :data-phase="phase"
    :style="surfaceStyle"
  >
    <webview
      v-if="intent"
      :key="`${intent.sessionId}:${intent.generation}`"
      ref="webviewEl"
      class="browser-guest-webview"
      :class="{ 'is-revealed': revealed, 'is-input-suspended': inputSuspended }"
      allowpopups=""
      :src="intent.src"
      :partition="intent.partition"
      :style="webviewStyle"
      :inert="!revealed"
      :aria-hidden="revealed ? 'false' : 'true'"
    />
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { CSSProperties } from "vue";
import type {
  BrowserGuestIntent,
  BrowserGuestSurfacePhase,
  BrowserGuestViewport,
} from "../../types/embeddedBrowser";
import {
  browserGuestPlacements,
  browserGuestRetryTokens,
} from "../../composables/browserGuestPlacement";
import {
  attachGuest,
  browserGuestSurfaceRequests,
  createSurfaceStabilityCoordinator,
  ensureGuestIntent,
  guestIntentFor,
  reportGuestSurfaceStable,
  updateGuestSurfaceState,
} from "../../composables/useEmbeddedBrowser";


const props = defineProps<{
  sessionId: string;
}>();



const intent = ref<BrowserGuestIntent | null>(null);
const rootEl = ref<HTMLDivElement | null>(null);
const webviewEl = ref<ElectronWebviewElement | null>(null);
const phase = ref<BrowserGuestSurfacePhase>("preparing");
const revealed = ref(false);
const attachedReady = ref(false);
const pageUrl = ref("");
const pageTitle = ref("");
const pageLoading = ref(false);
const coordinator = createSurfaceStabilityCoordinator();
// Retained logical dimensions belong to the session, never to its display slot.
const retainedViewport = ref({ width: 1920, height: 1080 });
let handledViewportRevision = 0;
let activeTakeoverRevision = 0;
let takeoverAttempt = 0;
const explicitTakeover = ref(false);
let loadToken = 0;
let requestId = 0;
let reportedStableKey = "";
const acceptedPersistentKey = ref("");
let raf = 0;
let timer: number | null = null;
let checkDeadline = 0;
let panelTakeoverCheck = false;
let checking = false;
let resizeObserver: ResizeObserver | null = null;
let resizeRaf = 0;
  let attachedElement: ElectronWebviewElement | null = null;
  let attachFlight: Promise<void> | null = null;
const listeners: Array<[string, EventListener]> = [];

const placement = computed(() => {
  const current = intent.value;
  const candidate = browserGuestPlacements.get(props.sessionId);
  return current && candidate?.generation === current.generation ? candidate : null;
});
const active = computed(() => placement.value?.active === true);
const viewport = computed<BrowserGuestViewport>(
  () => placement.value?.viewport ?? { kind: "adaptive" },
);

const surfaceRequest = computed(() => {
  const current = intent.value;
  const request = browserGuestSurfaceRequests.get(props.sessionId);
  return current && request?.sessionId === current.sessionId && request.generation === current.generation ? request : null;
});
const leasePreparing = computed(() => {
  const current = intent.value;
  const request = surfaceRequest.value;
  if (!current || !request || explicitTakeover.value || request.generation !== current.generation) return false;
  const key = `${request.generation}:${request.requestId}:${request.leaseId}`;
  return !request.persistent || acceptedPersistentKey.value !== key;
});
const hiddenViewport = computed(() => {
  const request = surfaceRequest.value;
  if (request && !explicitTakeover.value) return { ...request.viewport };
  return retainedViewport.value;
});
const effectiveViewportKey = computed(() =>
  `${hiddenViewport.value.width}x${hiddenViewport.value.height}`);

const webviewStyle = computed(() => {
  const logical = hiddenViewport.value;
  const target = active.value ? placement.value?.rect : null;
  const adaptive = viewport.value.kind === "adaptive" && !surfaceRequest.value && !explicitTakeover.value;
  const scale = target && !adaptive
    ? Math.max(0.01, Math.min(target.width / logical.width, target.height / logical.height))
    : 1;
  return {
    width: `${logical.width}px`,
    height: `${logical.height}px`,
    transform: `scale(${scale})`,
    transformOrigin: "top left",
  };
});
const visible = computed(() => active.value && !leasePreparing.value && revealed.value);
const inputSuspended = computed(() => placement.value?.suspendInput === true);
const surfaceStyle = computed<CSSProperties>(() => {
  if (active.value && !leasePreparing.value && placement.value) {
    const target = placement.value;
    const topInset = Math.max(0, target.clip.y - target.rect.y);
    const rightInset = Math.max(0, target.rect.x + target.rect.width - target.clip.x - target.clip.width);
    const bottomInset = Math.max(0, target.rect.y + target.rect.height - target.clip.y - target.clip.height);
    const leftInset = Math.max(0, target.clip.x - target.rect.x);
    return {
      position: "fixed",
      left: `${target.rect.x}px`,
      top: `${target.rect.y}px`,
      width: `${Math.max(1, target.rect.width)}px`,
      height: `${Math.max(1, target.rect.height)}px`,
      clipPath: `inset(${topInset}px ${rightInset}px ${bottomInset}px ${leftInset}px)`,
    };
  }
  const hidden = {
    x: 0,
    y: 0,
    width: hiddenViewport.value.width,
    height: hiddenViewport.value.height,
  };
  return {
    position: "fixed",
    left: `${hidden.x}px`,
    top: `${hidden.y}px`,
    width: `${Math.max(200, hidden.width)}px`,
    height: `${Math.max(200, hidden.height)}px`,
    right: "auto",
    bottom: "auto",
  };
});

function publish(patch: Partial<{
  url: string;
  title: string;
  loading: boolean;
}> = {}): void {
  const current = intent.value;
  if (!current) return;
  if (patch.url !== undefined) pageUrl.value = patch.url;
  if (patch.title !== undefined) pageTitle.value = patch.title;
  if (patch.loading !== undefined) pageLoading.value = patch.loading;
  const readWebviewFlag = (reader: (element: ElectronWebviewElement) => boolean): boolean => {
    if (!attachedReady.value || !attachedElement) return false;
    try {
      return reader(attachedElement);
    } catch {
      // Guest replacement/destruction and status events may land on the same beat; sync APIs of the old node must silently become no-ops.
      return false;
    }
  };
  updateGuestSurfaceState({
    sessionId: current.sessionId,
    generation: current.generation,
    phase: phase.value,
    requestId,
    url: pageUrl.value,
    title: pageTitle.value,
    loading: pageLoading.value,
    canGoBack: readWebviewFlag((element) => element.canGoBack()),
    canGoForward: readWebviewFlag((element) => element.canGoForward()),
    devtools: readWebviewFlag((element) => element.isDevToolsOpened()),
    crashed: phase.value === "crashed",
    cssSize: { w: hiddenViewport.value.width, h: hiddenViewport.value.height },
  });
}

function cancelChecks(): void {
  checking = false;
  if (raf) cancelAnimationFrame(raf);
  raf = 0;
  if (timer !== null) window.clearTimeout(timer);
  timer = null;
}

function sampleAndMaybeReveal(): void {
  const current = intent.value;
  const root = rootEl.value;
  if (!current || !root || !attachedReady.value) return;
  const request = surfaceRequest.value;
  const leaseMode = !panelTakeoverCheck && !!request && request.generation === current.generation;
  const rect = root.getBoundingClientRect();
  const element = webviewEl.value;
  const logical = hiddenViewport.value;
  // Agent requests must observe the actual logical element dimensions, not the
  // panel's transformed/clipped display rectangle.
  const logicalReady = !!element && Math.round(element.clientWidth) === logical.width
    && Math.round(element.clientHeight) === logical.height;
  const ready = logicalReady && (leaseMode || coordinator.check({
    generation: current.generation,
    requestId,
    width: Math.round(rect.width),
    height: Math.round(rect.height),
    viewportKey: effectiveViewportKey.value,
  }));
  if (ready && rect.width > 0 && rect.height > 0) {
    const logicalViewport = { ...logical };
    const stableKey = `${current.generation}:${requestId}:${request?.leaseId ?? "panel"}`;
    if (stableKey !== reportedStableKey) {
      reportedStableKey = stableKey;
      if (leaseMode && request?.persistent) {
        retainedViewport.value = { ...request.viewport };
        acceptedPersistentKey.value = `${request.generation}:${request.requestId}:${request.leaseId}`;
      }
      const takeoverRevision = explicitTakeover.value ? activeTakeoverRevision : 0;
      const attempt = takeoverAttempt;
      void reportGuestSurfaceStable({
        sessionId: current.sessionId,
        generation: current.generation,
        requestId,
        leaseId: leaseMode ? request?.leaseId ?? null : null,
        kind: leaseMode ? request?.kind ?? "agent" : "panel",
        viewport: logicalViewport,
        ...(takeoverRevision ? { takeover: true } : {}),
      }).then((accepted) => {
        // An Agent/older report can resolve after a new user intent has begun.
        // Only the flight that owns that intent may acknowledge or clear it.
        if (!takeoverRevision || takeoverRevision !== activeTakeoverRevision
          || attempt !== takeoverAttempt || intent.value !== current) return;
        if (accepted) handledViewportRevision = takeoverRevision;
        activeTakeoverRevision = 0;
        explicitTakeover.value = false;
        reportedStableKey = "";
        applyPendingViewportChange();
      });
    }
    if (active.value && !leaseMode) {
      revealed.value = true;
      phase.value = "ready";
    } else if (active.value && request?.persistent) {
      revealed.value = true;
      phase.value = "ready";
    }
    panelTakeoverCheck = false;
    cancelChecks();
    publish();
  }
}

function finishExpiredCheck(): void {
  cancelChecks();
  // Only a panel the user is actually watching shows "surface preparation timed out". A collapsed-screenshot timeout is left to the main
  // process to retry; a visible state must not be turned into a failure.
  if (active.value && !leasePreparing.value) {
    phase.value = "failed";
    panelTakeoverCheck = false;
    publish();
  }
}

function driveChecks(): void {
  cancelChecks();
  checking = true;
  checkDeadline = Date.now() + 2_000;
  const onFrame = () => {
    raf = 0;
    sampleAndMaybeReveal();
    if (!checking) return;
    if (Date.now() >= checkDeadline) {
      finishExpiredCheck();
      return;
    }
    if (active.value || leasePreparing.value) {
      raf = requestAnimationFrame(onFrame);
    }
  };
  raf = requestAnimationFrame(onFrame);
  const onTimer = () => {
    timer = null;
    sampleAndMaybeReveal();
    if (!checking) return;
    if (Date.now() >= checkDeadline) {
      finishExpiredCheck();
      return;
    }
    if (active.value || leasePreparing.value) {
      timer = window.setTimeout(onTimer, 50);
    }
  };
  timer = window.setTimeout(onTimer, 50);
}

function prepare(): void {
  const current = intent.value;
  if (!current || !active.value || leasePreparing.value) return;
  revealed.value = false;
  phase.value = "preparing";
  requestId = coordinator.request(current.generation);
  reportedStableKey = "";
  panelTakeoverCheck = false;
  publish();
  driveChecks();
}

function hide(): void {
  cancelChecks();
  revealed.value = false;
  panelTakeoverCheck = false;
  phase.value = "hidden-preview";
  const current = intent.value;
  const request = surfaceRequest.value;
  if (
    current
    && request
    && request.generation === current.generation
    && request.sessionId === current.sessionId
  ) {
    requestId = coordinator.request(current.generation, request.requestId);
    reportedStableKey = "";
    driveChecks();
  }
  publish();
}

function addWebviewListeners(element: ElectronWebviewElement): void {
  if (attachedElement === element) return;
  removeWebviewListeners();
  attachedElement = element;
  const listenerGeneration = intent.value?.generation ?? 0;
  const on = (name: string, listener: EventListener) => {
    element.addEventListener(name, listener);
    listeners.push([name, listener]);
  };
  // Synchronous APIs such as Electron 44's getWebContentsId may still throw during did-attach;
  // only dom-ready guarantees guestInstanceId is available.
  const attachWhenDomReady = () => {
    const current = intent.value;
    if (
      !current
      || current.generation !== listenerGeneration
      || element !== webviewEl.value
      || attachedReady.value
    ) return;
    if (attachFlight) return;
    let webContentsId: number;
    try {
      webContentsId = element.getWebContentsId();
    } catch {
      return;
    }
    const flight = attachGuest(current, webContentsId).then((ready) => {
      if (ready && current === intent.value) {
        attachedReady.value = true;
        if (active.value) prepare();
        else {
          requestId = coordinator.request(current.generation);
          driveChecks();
        }
      }
    }).finally(() => {
      if (attachFlight === flight) attachFlight = null;
    });
    attachFlight = flight;
  };
  on("dom-ready", attachWhenDomReady as EventListener);
  // The ref watcher may run after about:blank's dom-ready; do one safe probe here — when not ready it is
  // silently rejected by getWebContentsId's try/catch, and the real event still takes over afterwards.
  queueMicrotask(attachWhenDomReady);
  on("did-start-loading", (() => publish({ loading: true })) as EventListener);
  on("did-stop-loading", (() => publish({ loading: false })) as EventListener);
  const onNavigate = ((event: ElectronWebviewEvent) => {
    if (event.url) publish({ url: event.url, loading: false });
  }) as EventListener;
  on("did-navigate", onNavigate);
  on("did-navigate-in-page", onNavigate);
  on("page-title-updated", ((event: ElectronWebviewEvent) => {
    publish({ title: event.title ?? "" });
  }) as EventListener);
  on("did-fail-load", ((event: ElectronWebviewEvent) => {
    if (event.isMainFrame === false || event.errorCode === -3) return;
    publish({ url: event.validatedURL || pageUrl.value, loading: false });
  }) as EventListener);
  on("devtools-opened", (() => publish()) as EventListener);
  on("devtools-closed", (() => publish()) as EventListener);
  on("render-process-gone", (() => {
    revealed.value = false;
    phase.value = "crashed";
    publish();
  }) as EventListener);
}

function removeWebviewListeners(): void {
  attachFlight = null;
  if (attachedElement) {
    for (const [name, listener] of listeners) {
      attachedElement.removeEventListener(name, listener);
    }
  }
  listeners.length = 0;
  attachedElement = null;
}

async function loadSession(sessionId: string): Promise<void> {
  const token = ++loadToken;
  const previous = intent.value;
  if (previous && previous.sessionId !== sessionId) removeWebviewListeners();
  if (!sessionId || token !== loadToken) return;
  const next = await ensureGuestIntent(sessionId);
  if (!next || token !== loadToken) return;
  intent.value = next;
  attachedReady.value = false;
  pageUrl.value = "";
  pageTitle.value = "";
  pageLoading.value = false;
  phase.value = active.value ? "preparing" : "hidden-preview";
  await nextTick();
  if (webviewEl.value) addWebviewListeners(webviewEl.value);
  if (active.value) prepare();
  else hide();
}

watch(() => props.sessionId, (sessionId) => void loadSession(sessionId), { immediate: true });
watch(() => guestIntentFor(props.sessionId), (current) => {
  if (!current && intent.value?.sessionId === props.sessionId) {
    removeWebviewListeners();
    intent.value = null;
    attachedReady.value = false;
    revealed.value = false;
    cancelChecks();
  } else if (current && current.generation !== intent.value?.generation) {
    removeWebviewListeners();
    intent.value = current;
    attachedReady.value = false;
    revealed.value = false;
    phase.value = active.value ? "preparing" : "hidden-preview";
    void nextTick(() => {
      if (webviewEl.value) addWebviewListeners(webviewEl.value);
    });
  }
});
watch(active, (isActive) => {
  if (isActive) {
    if (surfaceRequest.value) hide();
    else prepare();
  } else hide();
});
watch(surfaceRequest, (request) => {
  const current = intent.value;
  if (
    request
    && current
    && request.generation === current.generation
  ) {
    // A new Main Agent request has priority over an in-flight UI intent. Fence
    // that intent's ACK; its unhandled revision will resume after this request.
    explicitTakeover.value = false;
    activeTakeoverRevision = 0;
    acceptedPersistentKey.value = "";
    hide();
    return;
  }
  if (active.value && !revealed.value) prepare();
  applyPendingViewportChange();
});
watch(webviewEl, (element) => {
  if (element) addWebviewListeners(element);
});
function applyPendingViewportChange(): void {
  const targetPlacement = placement.value;
  const revision = targetPlacement?.viewportRevision ?? 0;
  if (!active.value || !targetPlacement || targetPlacement.rect.width <= 0 || targetPlacement.rect.height <= 0
    || !revision || revision === handledViewportRevision || leasePreparing.value || explicitTakeover.value) return;
  const target = viewport.value;
  retainedViewport.value = target.kind === "fixed"
    ? { width: target.width, height: target.height }
    : { width: Math.max(1, Math.round(targetPlacement.rect.width)),
        height: Math.max(1, Math.round(targetPlacement.rect.height)) };
  activeTakeoverRevision = revision;
  takeoverAttempt += 1;
  explicitTakeover.value = true;
  panelTakeoverCheck = true;
  requestId = coordinator.request(intent.value?.generation ?? 0);
  reportedStableKey = "";
  driveChecks();
}

function followAdaptivePlacement(): void {
  const target = placement.value;
  // The panel observes the real content slot; the host surface is only its projection.
  // Passive layout may follow that slot only while the UI owns the logical viewport.
  // Both persistent Agent resizes and temporary capture/restore requests retain priority.
  if (!target?.active || target.viewport.kind !== "adaptive" || surfaceRequest.value || explicitTakeover.value
    || target.rect.width <= 0 || target.rect.height <= 0) return;
  const width = Math.max(1, Math.round(target.rect.width));
  const height = Math.max(1, Math.round(target.rect.height));
  if (retainedViewport.value.width === width && retainedViewport.value.height === height) return;
  retainedViewport.value = { width, height };
  requestId = coordinator.request(intent.value?.generation ?? 0);
  reportedStableKey = "";
  panelTakeoverCheck = false;
  driveChecks();
}
watch([placement, surfaceRequest, explicitTakeover], () => {
  applyPendingViewportChange();
  followAdaptivePlacement();
}, { flush: "post" });
watch(leasePreparing, (preparing) => { if (!preparing) applyPendingViewportChange(); });
watch(
  () => browserGuestRetryTokens.get(props.sessionId) ?? 0,
  () => {
    if (active.value && phase.value === "failed") prepare();
  },
);

onMounted(() => {
  if ("ResizeObserver" in window && rootEl.value) {
    resizeObserver = new ResizeObserver(() => {
      if (resizeRaf) return;
      resizeRaf = requestAnimationFrame(() => {
        resizeRaf = 0;
        if (!active.value) return;
        if (!revealed.value) {
          sampleAndMaybeReveal();
          return;
        }
        // Observe display stability here; logical ownership is resolved from placement/leases.
        requestId = coordinator.request(intent.value?.generation ?? 0);
        reportedStableKey = "";
        driveChecks();
      });
    });
    resizeObserver.observe(rootEl.value);
  }
});

onBeforeUnmount(() => {
  loadToken += 1;
  cancelChecks();
  resizeObserver?.disconnect();
  if (resizeRaf) cancelAnimationFrame(resizeRaf);
  resizeRaf = 0;
  removeWebviewListeners();
});
</script>

<style scoped>
.browser-guest-surface {
  min-width: var(--size-0-25);
  min-height: var(--size-0-25);
  overflow: hidden;
  opacity: 0.001;
  pointer-events: none;
  background: transparent;
}
.browser-guest-surface.is-visible {
  opacity: 1;
  pointer-events: auto;
  background: var(--color-bg-primary);
}
.browser-guest-surface.is-visible.is-input-suspended {
  pointer-events: none;
}
.browser-guest-webview {
  display: flex;
  width: 100%;
  height: 100%;
  pointer-events: none;
}
.browser-guest-webview.is-revealed {
  pointer-events: auto;
}
.browser-guest-webview.is-revealed.is-input-suspended {
  pointer-events: none;
}
</style>
