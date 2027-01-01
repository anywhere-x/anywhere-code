<template>
  <div class="side-dock">
    <div class="sd-header">
      <div ref="tabList" class="sd-tabs" role="tablist" :aria-label="t('chat.dockPanels')">
        <div v-for="panel in panels" :key="panel.id" class="sd-tab-item" :class="{ active: panel.id === modelValue }"
          draggable="true" @mousedown="onTabPointerDown" @contextmenu.prevent.stop="openTabMenu($event, panel.id)"
          @dragstart="startTabDrag($event, panel.id)" @dragover="overTabDrag($event, panel.id)"
          @drop="dropTabDrag($event, panel.id)" @dragend="tabDrag = null">
          <button
            :id="tabDomId(panel.id)" type="button" role="tab" class="sd-tab" :class="{ active: panel.id === modelValue }"
            :title="panel.title" :aria-selected="panel.id === modelValue"
            :aria-controls="panelDomId(panel.id)" :tabindex="panel.id === modelValue ? 0 : -1"
            :aria-haspopup="'menu'" :aria-expanded="tabMenu?.sourceId === panel.id"
            @click="onTabClick($event, panel.id)" @keydown="onTabKey($event, panel.id)"
            @dblclick="emit('rename', panel.id)"
            @auxclick.middle.prevent="emit('close', panel.id)"
          >
            <el-icon v-if="panel.running" class="is-loading" color="var(--color-primary)" role="img"
              :aria-label="t('chat.runNav.running')" :title="t('chat.runNav.running')"><Loading /></el-icon>
            <img v-else-if="panel.iconUrl && !failedIconUrls.has(panel.iconUrl)" class="sd-tab-icon"
              :src="panel.iconUrl" alt="" referrerpolicy="no-referrer" draggable="false"
              @error="markIconFailed(panel.iconUrl)" />
            <el-icon v-else><component :is="iconMap[panel.icon]" /></el-icon>
            <span class="sd-tab-label" :title="t('chat.dockRenameHint')">{{ panel.title }}</span>
          </button>
          <button type="button" class="sd-close" :title="t('chat.dockClosePanel', { title: panel.title })"
            :aria-label="t('chat.dockClosePanel', { title: panel.title })" @click="emit('close', panel.id)">
            <el-icon><Close /></el-icon>
          </button>
        </div>
      </div>
      <button type="button" class="sd-add" :title="t('chat.dockNewTab')" :aria-label="t('chat.dockNewTab')" @click="emit('create', 'new')">
        <el-icon><Plus /></el-icon>
      </button>
      <div class="sd-header-drag" v-drag-region></div>
      <div v-if="$slots['global-actions']" class="sd-global"><slot name="global-actions" /></div>
    </div>
    <div class="sd-body" :class="{ 'is-file-viewer': fileViewerActive }">
      <template v-for="panel in panels" :key="panel.id">
        <div v-if="shouldMountPanel(panel.id)" :id="panelDomId(panel.id)" role="tabpanel"
          :aria-labelledby="tabDomId(panel.id)" class="sd-panel-body"
          :class="{ 'is-active': !suspended && panel.id === modelValue }"
          :hidden="suspended || panel.id !== modelValue"
          :aria-hidden="suspended || panel.id !== modelValue" :inert="suspended || panel.id !== modelValue">
          <slot name="panel" :panel="panel" :active="!suspended && panel.id === modelValue">
            <slot :name="panel.id" />
          </slot>
        </div>
      </template>
    </div>
    <div v-if="tabMenu" ref="menuElement" class="sd-menu" role="menu" :aria-label="t('chat.dockCloseMenu')"
      :aria-labelledby="tabDomId(tabMenu.sourceId)" :style="{ left: `${tabMenu.x}px`, top: `${tabMenu.y}px` }"
      @keydown="onMenuKey" @contextmenu.prevent.stop>
      <button v-for="option in closeOptions" :key="option.mode" type="button" role="menuitem"
        :disabled="closePending || option.disabled" @click="requestTabClose(option.mode)">{{ t(option.label) }}</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, defineComponent, h, nextTick, onBeforeUnmount, onMounted, ref, shallowRef, useId, watch } from "vue";
import { shouldMountDockPanel } from "../../composables/stableMountPolicy";
import { FolderOpened, Compass, Close, Plus, Loading, ChatLineSquare } from "../../icons/element";
import { useLocale } from "../../composables/useLocale";
import ChatIcon from "../chat/ChatIcon.vue";
import type { WorkbenchPanel } from "../../composables/workbenchPanels";

const props = defineProps<{
  panels: Array<WorkbenchPanel & { title: string; icon: string; iconUrl?: string | null; stable?: boolean; running?: boolean }>;
  modelValue: string;
  suspended?: boolean;
  scopeKey?: string | null;
  scopeEpoch?: number;
  closePending?: boolean;
}>();
const emit = defineEmits<{
  'update:modelValue': [id: string]; close: [id: string]; create: [kind: string]; rename: [id: string];
  reorder: [request: { scopeKey: string; sourceId: string; targetId: string }];
  closeRequest: [request: { scopeKey: string; scopeEpoch: number; sourceId: string; mode: 'current' | 'right' | 'others' }];
}>();
const { t } = useLocale();
const prefix = useId();
const tabList = ref<HTMLElement | null>(null);
const iconMap: Record<string, unknown> = {
  new: Plus, files: FolderOpened, browser: Compass, "side-chat": ChatLineSquare,
  agent: defineComponent({ render: () => h(ChatIcon, { name: 'agent' }) }),
  terminal: defineComponent({ render: () => h(ChatIcon, { name: 'terminal' }) }),
  process: defineComponent({ render: () => h(ChatIcon, { name: 'background-process' }) }),
};
// Failed URLs remain failed for this mounted dock so an image error cannot trigger a retry loop.
const failedIconUrls = ref(new Set<string>());
function markIconFailed(url: string | null | undefined): void {
  if (!url || failedIconUrls.value.has(url)) return;
  failedIconUrls.value = new Set(failedIconUrls.value).add(url);
}
const stableIds = computed(() => props.panels.filter(panel => panel.stable).map(panel => panel.id));
const fileViewerActive = computed(() => props.panels.some(panel => panel.id === props.modelValue && panel.kind === "files"));
const dragToken = crypto.randomUUID();
const dragMime = "application/x-anywhere-workbench-tab";
const tabDrag = ref<{ scopeKey: string; sourceId: string } | null>(null);
type CloseMode = 'current' | 'right' | 'others';
const menuElement = ref<HTMLElement | null>(null);
const tabMenu = shallowRef<{ scopeKey: string; scopeEpoch: number; sourceId: string; x: number; y: number } | null>(null);
const closeOptions = computed(() => {
  const index = props.panels.findIndex(panel => panel.id === tabMenu.value?.sourceId);
  return [
    { mode: 'current' as const, label: 'chat.dockCloseCurrent', disabled: index < 0 },
    { mode: 'right' as const, label: 'chat.dockCloseRight', disabled: index < 0 || index === props.panels.length - 1 },
    { mode: 'others' as const, label: 'chat.dockCloseOthers', disabled: index < 0 || props.panels.length < 2 },
  ];
});
function dismissTabMenu(): void { tabMenu.value = null; }
function menuOutside(event: Event): void {
  if (!menuElement.value?.contains(event.target as Node)) dismissTabMenu();
}
function menuEscape(event: KeyboardEvent): void {
  if (event.key !== 'Escape' || !tabMenu.value) return;
  event.preventDefault();
  const source = tabMenu.value.sourceId;
  dismissTabMenu();
  document.getElementById(tabDomId(source))?.focus();
}
watch(tabMenu, (menu, _previous, cleanup) => {
  if (!menu) return;
  document.addEventListener('mousedown', menuOutside, true);
  document.addEventListener('keydown', menuEscape, true);
  document.addEventListener('scroll', dismissTabMenu, true);
  window.addEventListener('resize', dismissTabMenu);
  cleanup(() => {
    document.removeEventListener('mousedown', menuOutside, true);
    document.removeEventListener('keydown', menuEscape, true);
    document.removeEventListener('scroll', dismissTabMenu, true);
    window.removeEventListener('resize', dismissTabMenu);
  });
}, { flush: 'sync' });
// Resource/order changes retire the menu, including a same-tick A → B → A visit.
watch(() => [props.scopeKey, props.scopeEpoch, props.suspended, JSON.stringify(props.panels.map(panel => [panel.id, panel.kind,
  panel.kind === 'browser' ? [panel.tabId, panel.guestId] : null]))], dismissTabMenu, { flush: 'sync' });
watch(() => props.scopeKey, () => { tabDrag.value = null; }, { flush: "sync" });
let contextPointer = false;
function onTabPointerDown(event: MouseEvent): void {
  contextPointer = event.button !== 0 || event.ctrlKey;
  if (contextPointer) tabDrag.value = null;
}
function onTabClick(event: MouseEvent, id: string): void {
  if (event.button !== 0 || event.ctrlKey) return;
  dismissTabMenu();
  select(id);
}
function openTabMenu(event: MouseEvent, sourceId: string): void {
  tabDrag.value = null;
  if (!props.scopeKey || props.suspended || props.closePending || !props.panels.some(panel => panel.id === sourceId)) return;
  const menu = { scopeKey: props.scopeKey, scopeEpoch: props.scopeEpoch ?? 0, sourceId, x: event.clientX, y: event.clientY };
  tabMenu.value = menu;
  void nextTick(() => {
    if (tabMenu.value !== menu || !menuElement.value) return;
    const rect = menuElement.value.getBoundingClientRect();
    menu.x = Math.max(0, Math.min(menu.x, window.innerWidth - rect.width));
    menu.y = Math.max(0, Math.min(menu.y, window.innerHeight - rect.height));
    // Assign through the ref so measured positioning is rendered before keyboard use.
    tabMenu.value = { ...menu };
    menuElement.value.querySelector<HTMLButtonElement>('[role="menuitem"]:not(:disabled)')?.focus();
  });
}
function requestTabClose(mode: CloseMode): void {
  const menu = tabMenu.value;
  if (!menu || props.closePending || menu.scopeKey !== props.scopeKey || menu.scopeEpoch !== (props.scopeEpoch ?? 0)
    || closeOptions.value.find(option => option.mode === mode)?.disabled) return;
  dismissTabMenu();
  emit('closeRequest', { scopeKey: menu.scopeKey, scopeEpoch: menu.scopeEpoch, sourceId: menu.sourceId, mode });
}
function onMenuKey(event: KeyboardEvent): void {
  if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
  const items = Array.from(menuElement.value?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);
  if (!items.length) return;
  event.preventDefault();
  const index = items.indexOf(document.activeElement as HTMLButtonElement);
  const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
    : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length;
  items[next]?.focus();
}
function startTabDrag(event: DragEvent, sourceId: string): void {
  if (contextPointer || tabMenu.value || !props.scopeKey || !event.dataTransfer || !props.panels.some(panel => panel.id === sourceId)) { event.preventDefault(); return; }
  tabDrag.value = { scopeKey: props.scopeKey, sourceId };
  event.dataTransfer.setData(dragMime, JSON.stringify({ token: dragToken, ...tabDrag.value }));
  event.dataTransfer.effectAllowed = "move";
}
function validTabDrop(targetId: string): boolean {
  return !!tabDrag.value && tabDrag.value.scopeKey === props.scopeKey
    && props.panels.some(panel => panel.id === tabDrag.value?.sourceId)
    && props.panels.some(panel => panel.id === targetId);
}
function overTabDrag(event: DragEvent, targetId: string): void {
  if (!validTabDrop(targetId)) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
}
function dropTabDrag(event: DragEvent, targetId: string): void {
  if (!validTabDrop(targetId) || !event.dataTransfer) return;
  try {
    const payload = JSON.parse(event.dataTransfer.getData(dragMime));
    if (payload.token !== dragToken || payload.scopeKey !== props.scopeKey || payload.sourceId !== tabDrag.value?.sourceId) return;
    event.preventDefault();
    emit("reorder", { scopeKey: payload.scopeKey, sourceId: payload.sourceId, targetId });
  } catch { /* External file/text drops are not workbench reorder commands. */ }
  finally { tabDrag.value = null; }
}
const tabDomId = (id: string) => `${prefix}-tab-${id}`;
const panelDomId = (id: string) => `${prefix}-panel-${id}`;
function shouldMountPanel(id: string) {
  return shouldMountDockPanel(id, props.modelValue, stableIds.value, props.suspended === true);
}
function select(id: string) { emit('update:modelValue', id); }
function onTabKey(event: KeyboardEvent, id: string) {
  const index = props.panels.findIndex(panel => panel.id === id);
  if ((event.key === 'F10' && event.shiftKey) || event.key === 'ContextMenu') {
    event.preventDefault();
    const rect = document.getElementById(tabDomId(id))?.getBoundingClientRect();
    if (rect) openTabMenu({ clientX: rect.left, clientY: rect.bottom } as MouseEvent, id);
    return;
  }
  if (event.key === 'F2' && props.panels[index]) {
    event.preventDefault(); emit('rename', id); return;
  }
  if (event.altKey && event.shiftKey && (event.key === 'ArrowLeft' || event.key === 'ArrowRight')) {
    const target = props.panels[index + (event.key === 'ArrowLeft' ? -1 : 1)];
    if (target && props.scopeKey) {
      event.preventDefault(); emit('reorder', { scopeKey: props.scopeKey, sourceId: id, targetId: target.id });
    }
    return;
  }
  let next = index;
  if (event.key === 'ArrowRight') next = (index + 1) % props.panels.length;
  else if (event.key === 'ArrowLeft') next = (index - 1 + props.panels.length) % props.panels.length;
  else if (event.key === 'Home') next = 0;
  else if (event.key === 'End') next = props.panels.length - 1;
  else if (event.key === 'Delete') { event.preventDefault(); emit('close', id); return; }
  else return;
  event.preventDefault();
  const target = props.panels[next];
  if (!target) return;
  select(target.id);
  void nextTick(() => document.getElementById(tabDomId(target.id))?.focus());
}
function revealSelectedTab(): void {
  const element = document.getElementById(tabDomId(props.modelValue));
  // The adjacent close button belongs to the same row and must remain reachable too.
  const row = element?.parentElement;
  const strip = tabList.value;
  if (!row || !strip) return;
  const parent = strip.getBoundingClientRect();
  const rect = row.getBoundingClientRect();
  // Only move this horizontal strip, never scroll the conversation or the page.
  if (rect.left < parent.left) strip.scrollLeft -= parent.left - rect.left;
  else if (rect.right > parent.right) strip.scrollLeft += rect.right - parent.right;
}
watch(() => props.modelValue, () => { void nextTick(revealSelectedTab); });
let tabStripObserver: ResizeObserver | null = null;
onMounted(() => {
  if (typeof ResizeObserver === "undefined" || !tabList.value) return;
  tabStripObserver = new ResizeObserver(revealSelectedTab);
  tabStripObserver.observe(tabList.value);
});
onBeforeUnmount(() => { dismissTabMenu(); tabDrag.value = null; tabStripObserver?.disconnect(); });
</script>

<style scoped>
.side-dock { display: flex; width: 100%; height: 100%; min-width: 0; min-height: 0; flex-direction: column; background: var(--color-bg-secondary); }
.sd-header { display: flex; align-items: center; gap: var(--space-1); padding: 0 calc(var(--space-11) + var(--tb-right, 0px)) 0 var(--space-2); height: var(--size-10); box-sizing: border-box; border-bottom: 1px solid var(--color-border-lighter); flex-shrink: 0; user-select: none; }
/* A native horizontal scrollbar must not increase the strip's cross size inside the 40px header. */
.sd-tabs { display: flex; align-items: center; gap: var(--space-1); flex: 0 1 auto; min-width: 0; min-height: 0; height: 100%; padding-block: var(--space-0-5); box-sizing: border-box; overflow-x: auto; overflow-y: hidden; scrollbar-width: none; }
.sd-tabs::-webkit-scrollbar { display: none; }
.sd-tab-item { display: flex; align-items: center; flex: 0 0 auto; min-width: 0; max-width: 100%; border-radius: var(--radius-sm); color: var(--color-text-tertiary); }
.sd-tab-item:hover { background: var(--color-bg-hover); color: var(--color-text-secondary); }
.sd-tab-item.active { background: var(--color-bg-primary); color: var(--color-text-primary); }
/* Cap the intrinsic width before the strip is sized, reserving the close button and its margin. */
.sd-tab { box-sizing: border-box; max-width: calc(220px - var(--size-6) - var(--space-1)); display: flex; align-items: center; gap: var(--space-1-25); min-width: 0; padding: var(--space-1-5) var(--space-2); border: 0; background: transparent; color: inherit; font: inherit; font-size: var(--font-size-xs); cursor: pointer; white-space: nowrap; }
.sd-tab-icon { width: 16px; height: 16px; flex: 0 0 16px; object-fit: contain; }
.sd-tab-label { overflow: hidden; text-overflow: ellipsis; }
.sd-close, .sd-add { display: inline-flex; align-items: center; justify-content: center; width: var(--size-6); height: var(--size-6); padding: 0; border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--color-text-tertiary); cursor: pointer; flex-shrink: 0; }
.sd-close { margin-right: var(--space-1); }
.sd-close:hover, .sd-add:hover { background: var(--color-bg-hover); color: var(--color-text-primary); }
.sd-tab:focus-visible, .sd-close:focus-visible, .sd-add:focus-visible { outline: 2px solid var(--color-primary); outline-offset: -2px; }
.sd-menu { position: fixed; z-index: 3000; display: flex; flex-direction: column; min-width: min(180px, 100vw); max-width: 100vw; max-height: 100vh; overflow: auto; box-sizing: border-box; padding: var(--space-1); border: 1px solid var(--color-border-lighter); border-radius: var(--radius-md); background: var(--color-bg-primary); box-shadow: 0 4px 16px #0002; }
.sd-menu > button { border: 0; border-radius: var(--radius-sm); padding: var(--space-2); background: transparent; color: var(--color-text-primary); font: inherit; font-size: var(--font-size-xs); text-align: left; cursor: pointer; }
.sd-menu > button:hover:not(:disabled), .sd-menu > button:focus-visible { background: var(--color-bg-hover); outline: 2px solid var(--color-primary); outline-offset: -2px; }
.sd-menu > button:disabled { color: var(--color-text-tertiary); cursor: default; opacity: .5; }
.sd-header-drag { flex: 1 1 auto; min-width: 0; align-self: stretch; }
.sd-global { display: inline-flex; align-items: center; gap: var(--space-1); flex-shrink: 0; }
.sd-body { position: relative; flex: 1 1 auto; min-width: 0; min-height: 0; margin: var(--space-2) var(--space-2) var(--space-2) var(--space-1); overflow: hidden; border: 1px solid var(--color-border-lighter); border-radius: var(--radius-md); background: var(--color-bg-primary); box-shadow: none; }
.sd-body.is-file-viewer { background: transparent; border: 0; border-radius: 0; box-shadow: none; }
.sd-panel-body { position: absolute; inset: 0; display: flex; min-width: 0; min-height: 0; }
.sd-panel-body[hidden] { display: none; }
.sd-panel-body.is-active { z-index: 1; }
/* The dock owns the single outer card; business list rows keep their original spacing. */
.sd-panel-body > :deep(.processes-panel),
.sd-panel-body > :deep(.sa-panel),
.sd-panel-body > :deep(.terminal-panel),
.sd-panel-body > :deep(.file-browser-panel) { padding: 0; background: transparent; }
.sd-panel-body > :deep(.processes-panel > .processes-shell),
.sd-panel-body > :deep(.sa-panel > .sa-card-shell),
.sd-panel-body > :deep(.terminal-panel > .terminal-card),
.sd-panel-body > :deep(.browser-panel > .bp-shell) { border: 0; border-radius: 0; }
/* Retain the browser's measured inner inset so the native guest stays inside the card's corners. */
.sd-panel-body > :deep(.browser-panel) { background: transparent; }
.sd-panel-body > :deep(.workbench-launcher) { overflow-y: auto; }
</style>
