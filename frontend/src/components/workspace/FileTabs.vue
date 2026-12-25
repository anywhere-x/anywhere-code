<template>
  <div class="file-tabs-host">
    <slot name="leading" />
    <div class="file-tabs" @contextmenu.prevent>
    <div
      v-for="(f, idx) in files"
      :key="fileTabKey(f)"
      :ref="(el) => setTabRef(el as HTMLElement | null, fileTabKey(f))"
      class="ft-tab"
      :class="{ active: fileTabKey(f) === activeKey }"
      :title="`${deviceName(f.deviceId)}：${f.path}`"
      draggable="true"
      @click="$emit('select', locationOf(f))"
      @contextmenu.prevent.stop="openMenu($event, locationOf(f), idx)"
      @dragstart="onDragStart(idx)"
      @dragover.prevent
      @drop.prevent="onDrop(idx, $event)"
    >
      <FileTypeIcon :name="f.name" :size="13" class="ft-tab-icon" />
      <span class="ft-tab-name">{{ f.name }}</span>
      <!-- Fixed placeholder: dot (status colour) + close button (shown on hover), same spot so nothing jitters -->
      <span class="ft-slot">
        <!-- Dot: transparent placeholder when unchanged, yellow when unsaved -->
        <span
          class="ft-dot"
          :class="dotClass(f)"
          :title="dotTitle(f)"
        ></span>
        <button
          type="button"
          class="ft-close"
          :title="t('workspace.fileTabs.close')"
          @click.stop="$emit('close', locationOf(f))"
        >
          <el-icon><Close /></el-icon>
        </button>
      </span>
    </div>
    <div v-if="!files.length" class="ft-empty">{{ t("workspace.fileTabs.empty") }}</div>
    </div>
    <teleport to="body">
    <div
      v-if="menu.show"
      class="ft-ctx-menu"
      :style="{ left: menu.x + 'px', top: menu.y + 'px' }"
      @click.stop
    >
      <button type="button" @click="run('revealInTree')">{{ t("workspace.fileTabs.revealInTree") }}</button>
      <div class="ft-ctx-sep"></div>
      <button type="button" @click="run('close')">{{ t("workspace.fileTabs.closeCurrent") }}</button>
      <button type="button" :disabled="!canCloseRight" @click="run('closeRight')">{{ t("workspace.fileTabs.closeRight") }}</button>
      <button type="button" :disabled="!canCloseLeft" @click="run('closeLeft')">{{ t("workspace.fileTabs.closeLeft") }}</button>
      <button type="button" :disabled="!canCloseOthers" @click="run('closeOthers')">{{ t("workspace.fileTabs.closeOthers") }}</button>
      <div class="ft-ctx-sep"></div>
      <button type="button" @click="run('closeAll')">{{ t("workspace.fileTabs.closeAll") }}</button>
    </div>
  </teleport>
  </div>
</template>

<script setup lang="ts">
/**
 * File tab row — multi-file tabs with selection, close, drag reordering and right-click batch close.
 *
 * `dirty` is marked with a dot on the left (when the content differs from originalContent). Scrolls horizontally.
 */
import { Close } from "../../icons/element";
import { computed, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue";
import FileTypeIcon from "../common/FileTypeIcon.vue";
import { useLocale } from "../../composables/useLocale";
import type { FileLocation } from "../../api";
import { fileTabKey } from "../../utils/openTabsCache";
import type { OpenFile } from "../../composables/useFileTabs";

const props = withDefaults(
  defineProps<{
    files: OpenFile[];
    active?: boolean;
    activeLocation: FileLocation | null;
    isDirty: (location: FileLocation) => boolean;
    /**Device id → display name; falls back to the device id itself when absent. */
    deviceNameOf?: (deviceId: string) => string;
  }>(),
  {
    active: true,
    deviceNameOf: (deviceId: string) => deviceId,
  },
);
const emit = defineEmits<{
  select: [location: FileLocation];
  close: [location: FileLocation];
  closeOthers: [location: FileLocation];
  closeLeft: [location: FileLocation];
  closeRight: [location: FileLocation];
  closeAll: [];
  reorder: [fromIdx: number, toIdx: number];
  revealInTree: [location: FileLocation];
}>();

const { t } = useLocale();

const activeKey = computed(() => props.activeLocation ? fileTabKey(props.activeLocation) : "");
function locationOf(f: FileLocation): FileLocation {
  return { deviceId: f.deviceId, path: f.path };
}

/* Active tab scrolls into view: with many tabs, clicking/opening a new file makes the active one visible. */
const tabRefs = new Map<string, HTMLElement>();
function setTabRef(el: HTMLElement | null, path: string) {
  if (el) tabRefs.set(path, el);
  else tabRefs.delete(path);
}
function scrollActiveIntoView() {
  const el = tabRefs.get(activeKey.value);
  if (!props.active || !el) return;
  const parent = el.parentElement;
  if (!parent) return;
  // Computed from getBoundingClientRect relative to the viewport, unaffected by offsetParent — the most robust way.
  const elRect = el.getBoundingClientRect();
  const parentRect = parent.getBoundingClientRect();
  const margin = 8;
  if (elRect.left < parentRect.left + margin) {
    parent.scrollTo({
      left: parent.scrollLeft - (parentRect.left + margin - elRect.left),
      behavior: "smooth",
    });
  } else if (elRect.right > parentRect.right - margin) {
    parent.scrollTo({
      left: parent.scrollLeft + (elRect.right - (parentRect.right - margin)),
      behavior: "smooth",
    });
  }
}
watch(
  () => activeKey.value,
  () => nextTick(scrollActiveIntoView),
);
watch(
  () => props.files.length,
  () => nextTick(scrollActiveIntoView),
);

/** Device ID → device name (for the tooltip). */
function deviceName(deviceId: string): string {
  return props.deviceNameOf(deviceId);
}

/** Dot state: clean = transparent (no dot), unsaved changes = yellow dot. */
function dotClass(f: OpenFile): string {
  return props.isDirty(f)
    ? "ft-dot-unsaved"
    : "ft-dot-none";
}
function dotTitle(f: OpenFile): string {
  return props.isDirty(f) ? t("workspace.fileTabs.unsavedChanges") : "";
}

let dragIdx = -1;
function onDragStart(idx: number) {
  dragIdx = idx;
}
function onDrop(targetIdx: number, e: DragEvent) {
  e.stopPropagation();
  if (dragIdx >= 0 && dragIdx !== targetIdx) {
    emit("reorder", dragIdx, targetIdx);
  }
  dragIdx = -1;
}

const menu = reactive({ show: false, x: 0, y: 0, location: null as FileLocation | null, idx: -1 });
const canCloseLeft = computed(() => menu.idx > 0);
const canCloseRight = computed(() => menu.idx >= 0 && menu.idx < props.files.length - 1);
const canCloseOthers = computed(() => props.files.length > 1);

function openMenu(e: MouseEvent, location: FileLocation, idx: number) {
  menu.location = location;
  menu.idx = idx;
  menu.x = e.clientX;
  menu.y = e.clientY;
  menu.show = true;
}
function closeMenu() {
  menu.show = false;
}
function run(
  action: "close" | "closeOthers" | "closeLeft" | "closeRight" | "closeAll" | "revealInTree",
) {
  if (!menu.location) return;
  if (action === "revealInTree") {
    emit("revealInTree", menu.location);
    closeMenu();
    return;
  }
  if (action === "closeLeft" && !canCloseLeft.value) return;
  if (action === "closeRight" && !canCloseRight.value) return;
  if (action === "closeOthers" && !canCloseOthers.value) return;
  if (action === "closeAll") emit("closeAll");
  else if (action === "close") emit("close", menu.location);
  else if (action === "closeOthers") emit("closeOthers", menu.location);
  else if (action === "closeLeft") emit("closeLeft", menu.location);
  else emit("closeRight", menu.location);
  closeMenu();
}

const mounted = ref(false);
onMounted(() => { mounted.value = true; });
watch(() => mounted.value && props.active, (active, _old, cleanup) => {
  if (!active) return;
  document.addEventListener("click", closeMenu);
  void nextTick(scrollActiveIntoView);
  cleanup(() => { document.removeEventListener("click", closeMenu); closeMenu(); });
}, { flush: "sync" });
onBeforeUnmount(() => { mounted.value = false; });
</script>

<style scoped>
.file-tabs-host {
  display: flex;
  align-items: center;
  min-width: 0;
}
.file-tabs { flex: 1 1 auto; min-width: 0; }
.file-tabs {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  padding: 0;
  overflow-x: auto;
  min-height: var(--size-7);
  flex-shrink: 0;
  position: relative;
}
.ft-tab {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1-25);
  padding: var(--space-1) var(--space-2);
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-text-secondary);
  font-size: var(--font-size-xs);
  cursor: pointer;
  white-space: nowrap;
  flex-shrink: 0;
  position: relative;
  transition: background var(--transition-fast), color var(--transition-fast);
}
.ft-tab:hover {
  background: var(--color-bg-hover);
  color: var(--color-text-primary);
}
.ft-tab.active {
  color: var(--color-text-primary);
  background: var(--color-bg-selected);
}
.ft-tab-icon {
  flex-shrink: 0;
}
.ft-tab-name {
  max-width: var(--size-30);
  overflow: hidden;
  text-overflow: ellipsis;
}
.ft-slot {
  position: relative;
  width: var(--size-4-5);
  height: var(--size-4-5);
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.ft-dot {
  width: var(--size-1-75);
  height: var(--size-1-75);
  border-radius: 50%;
  transition: opacity var(--transition-fast);
}
.ft-dot-none { background: transparent; }
.ft-dot-unsaved { background: var(--color-warning); }
.ft-tab:hover .ft-dot,
.ft-tab.active .ft-dot { opacity: 0; }
.ft-close {
  position: absolute;
  inset: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  width: var(--size-4-5);
  height: var(--size-4-5);
  border: 0;
  background: transparent;
  color: var(--color-text-secondary);
  border-radius: var(--radius-sm);
  cursor: pointer;
  font-size: var(--font-size-sm);
  padding: 0;
  opacity: 0;
  transition:
    opacity var(--transition-fast),
    background var(--transition-fast),
    color var(--transition-fast);
}
.ft-close .el-icon {
  font-size: var(--font-size-sm);
}
.ft-tab:hover .ft-close,
.ft-tab.active .ft-close {
  opacity: 1;
}
.ft-close:hover {
  background: var(--color-bg-hover);
  color: var(--color-text-primary);
}
.ft-tab.active .ft-close:hover {
  background: var(--color-bg-active);
  color: var(--color-text-primary);
}
.ft-empty {
  color: var(--color-text-placeholder);
  font-size: var(--font-size-xs);
  padding: var(--space-1) var(--space-1-5);
}
.ft-ctx-menu {
  position: fixed;
  z-index: 9999;
  min-width: var(--size-42);
  padding: var(--space-1);
  background: var(--color-bg-primary);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-md);
  display: flex;
  flex-direction: column;
  gap: var(--space-0-25);
}
.ft-ctx-menu button {
  display: flex;
  align-items: center;
  padding: var(--space-1-5) var(--space-2-5);
  border: 0;
  background: transparent;
  color: var(--color-text-primary);
  font-size: var(--font-size-sm);
  cursor: pointer;
  border-radius: var(--radius-sm);
  text-align: left;
}
.ft-ctx-menu button:hover:not(:disabled) {
  background: var(--color-bg-hover);
}
.ft-ctx-menu button:disabled {
  color: var(--color-text-placeholder);
  cursor: default;
}
.ft-ctx-sep {
  height: var(--size-0-25);
  background: var(--color-border-lighter);
  margin: var(--space-0-75) var(--space-1-5);
}
</style>
