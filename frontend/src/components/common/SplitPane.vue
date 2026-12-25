<template>
  <div ref="rootRef" class="split-pane" :class="{ dragging: isDragging }">
    <template v-for="(pane, index) in panes" :key="pane.id">
      <div
        class="sp-pane"
        :class="{
          'sp-flex': pane.flex && !collapsedSet.has(pane.id),
          'sp-fixed': !pane.flex && !collapsedSet.has(pane.id),
          'sp-parked': collapsedSet.has(pane.id) && stablePaneSet.has(pane.id),
        }"
        :style="paneStyle(pane)"
      >
        <slot v-if="shouldMountPane(pane.id)" :name="pane.id" />
      </div>
      <div
        v-if="!collapsedSet.has(pane.id) && hasVisiblePaneAfter(index)"
        class="sp-divider"
        role="separator"
        :aria-label="t('common.splitPane.resizeAria')"
        aria-orientation="vertical"
        @mousedown.prevent="startDrag($event, visiblePaneIndex(pane.id))"
        @dblclick="resetDivider(visiblePaneIndex(pane.id))"
      >
        <span class="sp-divider-grip"></span>
      </div>
    </template>
    <!-- Expand button hugging the edge in collapsed state (hideExpandBtn when an external status bar manages it) -->
    <button
      v-for="btn in expandButtons"
      :key="btn.id"
      type="button"
      class="sp-expand-btn"
      :class="btn.edge === 'left' ? 'edge-left' : 'edge-right'"
      :title="t('common.splitPane.expand')"
      @click="expandPane(btn.id)"
    >
      <el-icon><Expand /></el-icon>
    </button>
  </div>
</template>

<script setup lang="ts">
/**
 * Generic N-pane draggable splitter.
 *
 * - panes order = left to right; each pane has its own default/min/max (px / % / {pct,px}).
 * - at most one pane is flex and takes the remaining space; the others store pixel widths.
 * - widths/collapsed state are persisted by storageKey; a storageKey change (such as a session switch) reloads from the new key.
 */
import { computed, ref, watch, onMounted, onBeforeUnmount } from "vue";
import { Expand } from "../../icons/element";
import { appStorage } from "../../utils/appStorage";
import { useLocale } from "../../composables/useLocale";
import { shouldMountSplitPane } from "../../composables/stableMountPolicy";
import {
  applyDrag,
  clampAllSizes,
  desiredSizes,
  resetDividerDefaults,
  resolveSize,
  type PaneConfig,
} from "./splitPaneSize";

const props = withDefaults(
  defineProps<{
    storageKey: string;
    panes: PaneConfig[];
    /** List of collapsed pane ids (v-model:collapsed). */
    collapsed?: string[];
    hideExpandBtn?: boolean;
    /** Let the owner persist manual preference separately from temporary automatic collapse. */
    persistCollapsedState?: boolean;
    /** Panes that must keep their DOM identity while collapsed; panes not declared here keep the original unmount semantics. */
    stablePaneIds?: string[];
  }>(),
  { collapsed: () => [], hideExpandBtn: false, persistCollapsedState: true },
);

const emit = defineEmits<{
  "update:collapsed": [value: string[]];
  resize: [width: number];
  "state-loaded": [];
  "storage-error": [error: unknown];
}>();

const { t } = useLocale();

const rootRef = ref<HTMLElement | null>(null);
// Desired width (the user's intent: written by stored / drag / double-click reset, and the persisted object) is kept separate
// from the rendered width (derived by clamping against the current container) — shrinking while parked (a stable pane collapsed to 1×1)
// or in a transiently narrow container does not write back to the desired value, so the pane returns to the user's intent when the container
// recovers (without the split, collapsing the dock leaves the file tree permanently at min, and a drag-wider is lost on refresh).
const desired = ref<Record<string, number>>({});
const isDragging = ref(false);
const containerW = ref(0);
const sizes = computed(() =>
  clampAllSizes(props.panes, desired.value, containerW.value, collapsedSet.value),
);

let startX = 0;
let startSizes: Record<string, number> = {};
let dragDividerIndex = 0;
let resizeObserver: ResizeObserver | null = null;
let readableStorageKey: string | null = null;

const collapsedSet = computed(() => new Set(props.collapsed ?? []));
const stablePaneIds = computed(() =>
  props.stablePaneIds ?? props.panes.filter((pane) => pane.stableWhenCollapsed).map((pane) => pane.id),
);
const stablePaneSet = computed(() => new Set(stablePaneIds.value));
function shouldMountPane(paneId: string): boolean {
  return shouldMountSplitPane(
    paneId,
    collapsedSet.value.has(paneId),
    stablePaneIds.value,
  );
}

const layoutPanes = computed(() =>
  props.panes.filter((p) => !collapsedSet.value.has(p.id)),
);

const expandButtons = computed(() => {
  if (props.hideExpandBtn) return [];
  return props.panes
    .map((p, index) => ({ p, index }))
    .filter(({ p }) => p.collapsible && collapsedSet.value.has(p.id))
    .map(({ p, index }) => ({
      id: p.id,
      // Native position is left of centre → hug the left edge; otherwise the right edge.
      edge: index < props.panes.length / 2 ? ("left" as const) : ("right" as const),
    }));
});

function paneStyle(pane: PaneConfig): Record<string, string> | undefined {
  if (collapsedSet.value.has(pane.id)) {
    if (!stablePaneSet.value.has(pane.id)) return { display: "none" };
    // Only explicitly stable panes stay in-window as a 1×1 compositing surface, so an Electron webview keeps its identity.
    return {
      position: "absolute",
      right: "0",
      bottom: "0",
      width: "var(--size-0-25)",
      height: "var(--size-0-25)",
      flex: "0 0 1px",
      opacity: "0.001",
      pointerEvents: "none",
      overflow: "hidden",
    };
  }
  if (pane.flex) return undefined;
  const w = sizes.value[pane.id];
  if (w == null) return undefined;
  return { width: `${w}px`, flexBasis: `${w}px` };
}

function hasVisiblePaneAfter(index: number): boolean {
  return props.panes.slice(index + 1).some((pane) => !collapsedSet.value.has(pane.id));
}

function visiblePaneIndex(id: string): number {
  return layoutPanes.value.findIndex((pane) => pane.id === id);
}

function measureContainer(): number {
  return rootRef.value?.clientWidth || containerW.value || window.innerWidth;
}

function reclamp() {
  const w = measureContainer();
  if (w <= 0) return;
  containerW.value = w;
  emit("resize", w);
}

function loadState() {
  const w = measureContainer();
  containerW.value = w;
  emit("resize", w);
  let sizesRaw: string | null, collapsedRaw: string | null;
  try {
    sizesRaw = appStorage.getItem(`${props.storageKey}.sizes`);
    collapsedRaw = appStorage.getItem(`${props.storageKey}.collapsed`);
  } catch (error) {
    readableStorageKey = null; emit("storage-error", error); return;
  }
  readableStorageKey = props.storageKey;
  let stored: Record<string, number> | null = null;
  if (sizesRaw) {
    try {
      const parsed = JSON.parse(sizesRaw) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        stored = parsed as Record<string, number>;
      }
    } catch {
      /* ignore */
    }
  }
  desired.value = desiredSizes(props.panes, w || window.innerWidth, stored);

  // Restore this key's saved preference; absent or invalid records use the declared defaults.
  // Emit explicitly so switching keys cannot retain another session's collapsed state.
  let collapsedIds = props.panes.filter((pane) => pane.defaultCollapsed).map((pane) => pane.id);
  if (collapsedRaw) {
    try {
      const parsed = JSON.parse(collapsedRaw) as unknown;
      if (Array.isArray(parsed) && parsed.every((x) => typeof x === "string")) {
        collapsedIds = parsed as string[];
      }
    } catch {
      /* Keep declared defaults for an invalid record. */
    }
  }
  emit("update:collapsed", collapsedIds);
  emit("state-loaded");
}

function persistSizes() {
  if (readableStorageKey !== props.storageKey) return;
  try {
    appStorage.setItem(`${props.storageKey}.sizes`, JSON.stringify(desired.value));
  } catch {
    /* ignore */
  }
}

function persistCollapsed(ids: string[]) {
  if (readableStorageKey !== props.storageKey || !props.persistCollapsedState) return;
  try {
    appStorage.setItem(`${props.storageKey}.collapsed`, JSON.stringify(ids));
  } catch {
    /* ignore */
  }
}

function startDrag(e: MouseEvent, dividerIndex: number) {
  isDragging.value = true;
  startX = e.clientX;
  startSizes = { ...sizes.value };
  dragDividerIndex = dividerIndex;
  document.body.style.userSelect = "none";
  document.body.style.cursor = "col-resize";
  document.body.classList.add("sp-dragging");
  document.addEventListener("mousemove", onDrag);
  document.addEventListener("mouseup", endDrag);
}

function onDrag(e: MouseEvent) {
  const w = measureContainer();
  const delta = e.clientX - startX;
  const left = layoutPanes.value[dragDividerIndex];
  if (left?.collapsible && left.collapseOnMin && !left.flex && (startSizes[left.id] ?? 0) + delta <= resolveSize(left.min, w)) {
    emit("update:collapsed", [...(props.collapsed ?? []), left.id]);
    endDrag();
    return;
  }
  desired.value = applyDrag(
    props.panes,
    startSizes,
    w,
    collapsedSet.value,
    dragDividerIndex,
    delta,
  );
}

function endDrag() {
  if (!isDragging.value) return;
  isDragging.value = false;
  document.body.style.userSelect = "";
  document.body.style.cursor = "";
  document.body.classList.remove("sp-dragging");
  document.removeEventListener("mousemove", onDrag);
  document.removeEventListener("mouseup", endDrag);
  persistSizes();
}

function resetDivider(dividerIndex: number) {
  const w = measureContainer();
  desired.value = resetDividerDefaults(
    props.panes,
    sizes.value,
    w,
    collapsedSet.value,
    dividerIndex,
  );
  persistSizes();
}

function expandPane(id: string) {
  emit(
    "update:collapsed",
    (props.collapsed ?? []).filter((x) => x !== id),
  );
}

watch(() => props.collapsed, reclamp);
// A key change may render the owner's default before loadState's saved value is passed back.
// Persist after that v-model update, so the temporary default cannot overwrite the saved preference.
watch(
  () => props.collapsed,
  (val) => persistCollapsed(val ?? []),
  { flush: "post" },
);

watch(
  () => props.panes,
  () => {
    // Dynamic column browsers add fixed panes after mount. Restore only new widths,
    // preserving widths already adjusted in this mounted view.
    if (props.panes.some(pane => !pane.flex && desired.value[pane.id] === undefined)) {
      let stored: Record<string, number> | null = null;
      try {
        const parsed: unknown = JSON.parse(appStorage.getItem(`${props.storageKey}.sizes`) || "null");
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) stored = parsed as Record<string, number>;
      } catch { /* Defaults remain available if storage is invalid. */ }
      const restored = desiredSizes(props.panes, measureContainer(), stored);
      desired.value = { ...restored, ...desired.value };
    }
    reclamp();
  },
  { deep: true },
);

// Storage key switch (session switch) → reload widths and collapsed state from the new key.
// loadState emits the collapsed state, so the parent's v-model updates instead of keeping the previous key's view.
watch(
  () => props.storageKey,
  () => loadState(),
);

defineExpose({ reloadState: loadState });

onMounted(() => {
  loadState();
  if (typeof ResizeObserver !== "undefined" && rootRef.value) {
    resizeObserver = new ResizeObserver(() => {
      reclamp();
    });
    resizeObserver.observe(rootRef.value);
  }
});

onBeforeUnmount(() => {
  endDrag();
  resizeObserver?.disconnect();
  resizeObserver = null;
});
</script>

<style scoped>
.split-pane {
  display: flex;
  width: 100%;
  height: 100%;
  min-height: 0;
  overflow: hidden;
  position: relative;
  background: var(--color-bg-primary);
}
.sp-pane {
  height: 100%;
  /* When the parent is a column flex container (such as the chat splitter inside the middle .chat-pane),
     height:100% resolves against the content height and collapses — stretch on the cross axis is the fallback */
  align-self: stretch;
  min-width: 0;
  overflow: hidden;
}
.sp-flex {
  flex: 1 1 auto;
}
.sp-fixed {
  flex: 0 0 auto;
}
.sp-divider {
  flex: 0 0 5px;
  width: var(--size-1-25);
  height: 100%;
  cursor: col-resize;
  background: transparent;
  display: flex;
  align-items: center;
  justify-content: center;
  position: relative;
  transition: background var(--transition-fast);
}
.sp-divider:hover {
  background: transparent;
}
.split-pane.dragging > .sp-divider {
  background: transparent;
}
.sp-divider-grip {
  width: var(--size-0-75);
  height: var(--size-7);
  border-radius: var(--radius-full);
  background: var(--color-border-dark);
  opacity: 0.5;
  transition: opacity var(--transition-fast);
}
.sp-divider:hover > .sp-divider-grip {
  opacity: 0.9;
}
.split-pane.dragging > .sp-divider > .sp-divider-grip {
  opacity: 0.9;
  background: var(--color-primary);
}
.split-pane.dragging > .sp-pane {
  pointer-events: none;
}
.sp-expand-btn {
  position: absolute;
  top: 12px;
  z-index: 5;
  width: var(--size-5-5);
  height: var(--size-10);
  border: 1px solid var(--color-border-light);
  background: var(--color-bg-primary);
  color: var(--color-text-tertiary);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  transition: all var(--transition-fast);
}
.sp-expand-btn.edge-right {
  right: 0;
  border-right: 0;
  border-radius: var(--radius-sm) 0 0 var(--radius-sm);
}
.sp-expand-btn.edge-left {
  left: 0;
  border-left: 0;
  border-radius: 0 var(--radius-sm) var(--radius-sm) 0;
}
.sp-expand-btn:hover {
  color: var(--color-primary);
  border-color: var(--color-border-focus);
}
</style>

<style>
body.sp-dragging .sp-divider {
  pointer-events: none;
}
</style>
