<template>
  <nav v-if="items.length" ref="railEl" class="run-nav-rail" :aria-label="t('chat.runNav.label')" @mouseleave="hoverIndex = null">
    <ElTooltip v-for="(item, index) in items" :key="item.key" placement="right" effect="light" popper-class="run-nav-popper" :show-after="120" :hide-after="0" :enterable="false">
      <template #content>
        <div class="run-nav-preview">
          <header>
            <span class="run-nav-tag" :class="item.status">{{ t(`chat.runNav.${item.status}`) }}</span>
            <span class="run-nav-tag">{{ t(item.triggerKind === 'user_message' ? 'chat.runNav.user' : 'chat.runNav.trigger') }}</span>
          </header>
          <div v-if="item.startedAt != null || duration(item)" class="run-nav-meta">
            <div v-if="item.startedAt != null"><small>{{ t('chat.runNav.startedAt') }}</small><span>{{ startedAt(item) }}</span></div>
            <div v-if="duration(item)"><small>{{ t(item.status === 'running' ? 'chat.runNav.elapsed' : 'chat.runNav.duration') }}</small><span>{{ duration(item) }}</span></div>
          </div>
          <section v-if="item.question || item.title"><small>{{ t(item.triggerKind === 'user_message' ? 'chat.runNav.question' : 'chat.runNav.triggerContent') }}</small><p>{{ item.question || item.title }}</p></section>
          <section v-if="item.response"><small>{{ t('chat.runNav.result') }}</small><p>{{ item.response }}</p></section>
          <section v-if="item.status === 'failed' && item.stopReason"><small>{{ t('chat.runNav.reason') }}</small><p>{{ item.stopReason }}</p></section>
          <p v-if="!item.question && !item.title && !item.response">{{ t('chat.runNav.noSummary') }}</p>
        </div>
      </template>
      <button type="button" class="run-nav-item" :class="item.status"
        :aria-label="`${t('chat.runNav.round', { number: index + 1 })}：${t(`chat.runNav.${item.status}`)}，${item.title || t('chat.runNav.noSummary')}`"
        :aria-current="activeKey === item.key ? 'true' : undefined" :style="tickStyle(index)"
        @mouseenter="hoverIndex = index" @focus="hoverIndex = index" @blur="hoverIndex = null" @click="navigate(item)"
      ><span class="run-nav-tick" aria-hidden="true" /></button>
    </ElTooltip>
  </nav>
</template>

<script setup lang="ts">
import { nextTick, onBeforeUnmount, ref, shallowRef, watch } from "vue";
import { ElTooltip } from "element-plus/es/components/index.mjs";
import type { ConversationStore } from "@anywhere-x/conversation-skeleton";
import { useLocale } from "../../composables/useLocale";
import { formatElapsed, runElapsedMs } from "../../view/panelViews";
import { runNavigationItems, type RunNavigationItem } from "./runNavigation";

const props = defineProps<{ store: ConversationStore; container: HTMLElement | null; hasMore?: boolean; loadOlder?: () => Promise<void> }>();
const emit = defineEmits<{ navigate: [key: string] }>();
const { t, locale } = useLocale();
const items = shallowRef<RunNavigationItem[]>([]);
const activeKey = ref<string | null>(null);
const hoverIndex = ref<number | null>(null);
const railEl = ref<HTMLElement | null>(null);
const now = ref(Date.now());
let frame = 0;
let cursorKey: string | null = null;
let loadingPrevious = false;

function navigate(item: RunNavigationItem): void {
  cursorKey = item.key;
  emit('navigate', item.targetKey);
}
function updateActive(): void {
  frame = 0;
  const container = props.container;
  if (!container) return;
  const targets = new Map(Array.from(container.querySelectorAll<HTMLElement>('[data-hv-key]'), (el) => [el.dataset.hvKey, el]));
  const readingLine = container.getBoundingClientRect().top + 48;
  let current = items.value[0]?.key ?? null;
  for (const item of items.value) {
    const target = targets.get(item.targetKey) ?? targets.get(item.key);
    if (target && target.getBoundingClientRect().top <= readingLine) current = item.key;
  }
  if (container.scrollHeight - container.scrollTop - container.clientHeight <= 1) current = items.value.at(-1)?.key ?? current;
  activeKey.value = current;
}
function scheduleMeasure(): void {
  if (!frame) frame = requestAnimationFrame(updateActive);
}
function resetCursor(): void { cursorKey = null; }

async function stepRun(direction: -1 | 1): Promise<void> {
  if (loadingPrevious || !items.value.length) return;
  const currentKey = cursorKey ?? activeKey.value;
  let index = items.value.findIndex(item => item.key === currentKey);
  if (index < 0) index = items.value.length - 1;
  if (index === 0 && direction === -1 && props.hasMore && props.loadOlder) {
    const firstKey = items.value[0]!.key;
    loadingPrevious = true;
    try { await props.loadOlder(); await nextTick(); }
    finally { loadingPrevious = false; }
    index = items.value.findIndex(item => item.key === firstKey);
    if (index < 0) return;
  }
  const target = items.value[index + direction];
  if (target) navigate(target);
}
function handleKey(event: KeyboardEvent): void {
  if (['Home', 'End', 'ArrowUp', 'ArrowDown', ' '].includes(event.key)) resetCursor();
  if (event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey || !['PageUp', 'PageDown'].includes(event.key)) return;
  const container = props.container;
  const target = event.target;
  if (!container || !(target instanceof Element)) return;
  const scope = container.closest('.chat-pane') ?? container.parentElement;
  if (target !== document.body && target !== document.documentElement && !scope?.contains(target)) return;
  if (target.closest('input, textarea, select, [contenteditable]:not([contenteditable="false"]), .cm-editor, [role="dialog"], [role="listbox"], [role="scrollbar"]')) return;
  // A scrollable code/thinking pane retains its native page keys.
  for (let node = target; node && node !== container && node !== scope; node = node.parentElement!) {
    if (node !== railEl.value && node instanceof HTMLElement && node.scrollHeight > node.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(node).overflowY)) return;
  }
  if (!items.value.length) return;
  event.preventDefault();
  event.stopPropagation();
  void stepRun(event.key === 'PageUp' ? -1 : 1);
}

watch(() => props.store, (store, _, onCleanup) => {
  function sync(): void {
    items.value = runNavigationItems(store.state.nodes);
    if (cursorKey && !items.value.some(item => item.key === cursorKey)) resetCursor();
    if (hoverIndex.value != null && hoverIndex.value >= items.value.length) hoverIndex.value = null;
    scheduleMeasure();
  }
  sync();
  onCleanup(store.subscribe(sync));
}, { immediate: true });

watch(() => props.container, (container, _, onCleanup) => {
  if (!container) return;
  container.addEventListener('scroll', scheduleMeasure, { passive: true });
  container.addEventListener('wheel', resetCursor, { passive: true });
  container.addEventListener('touchstart', resetCursor, { passive: true });
  document.addEventListener('pointerdown', resetCursor, true);
  document.addEventListener('keydown', handleKey, true);
  const resizeObserver = new ResizeObserver(scheduleMeasure);
  resizeObserver.observe(container);
  const observeContent = () => {
    const content = container.querySelector<HTMLElement>('[data-hv="conversation"]');
    if (content) resizeObserver.observe(content);
    scheduleMeasure();
  };
  const mutations = new MutationObserver(observeContent);
  mutations.observe(container, { childList: true });
  observeContent();
  onCleanup(() => {
    document.removeEventListener('keydown', handleKey, true);
    container.removeEventListener('scroll', scheduleMeasure);
    document.removeEventListener('pointerdown', resetCursor, true);
    container.removeEventListener('wheel', resetCursor);
    container.removeEventListener('touchstart', resetCursor);
    mutations.disconnect();
    resizeObserver.disconnect();
  });
}, { immediate: true, flush: 'post' });

watch(activeKey, async () => {
  await nextTick();
  const rail = railEl.value;
  if (!rail || hoverIndex.value != null || rail.contains(document.activeElement)) return;
  const button = rail.querySelector<HTMLElement>('[aria-current="true"]');
  if (!button) return;
  if (button.offsetTop < rail.scrollTop) rail.scrollTop = button.offsetTop;
  else if (button.offsetTop + button.offsetHeight > rail.scrollTop + rail.clientHeight) rail.scrollTop = button.offsetTop + button.offsetHeight - rail.clientHeight;
});
watch(() => hoverIndex.value != null && items.value[hoverIndex.value]?.status === 'running', (running, _, onCleanup) => {
  if (!running) return;
  now.value = Date.now();
  const timer = setInterval(() => { now.value = Date.now(); }, 1000);
  onCleanup(() => clearInterval(timer));
});
function startedAt(item: RunNavigationItem): string {
  return item.startedAt == null ? '' : new Date(item.startedAt * 1000).toLocaleString(locale.value, { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' });
}
function duration(item: RunNavigationItem): string {
  const ms = runElapsedMs(item.startedAt, item.status === 'running' ? now.value / 1000 : item.endedAt);
  return ms == null ? '' : formatElapsed(ms);
}
function tickStyle(index: number): Record<string, string> {
  const distance = hoverIndex.value == null ? null : Math.abs(index - hoverIndex.value);
  const active = items.value[index]?.key === activeKey.value;
  return {
    '--tick-width': `${distance === 0 ? 24 : distance === 1 ? 13 : active ? 15 : 8}px`,
    '--tick-opacity': String(distance === 0 || active ? .95 : distance === 1 ? .6 : .32),
  };
}
onBeforeUnmount(() => cancelAnimationFrame(frame));
</script>

<style scoped>
.run-nav-rail { position: absolute; z-index: 3; left: 0; top: 50%; transform: translateY(-50%); display: flex; flex-direction: column; width: 32px; max-height: 100%; overflow: auto; overscroll-behavior-y: contain; scrollbar-width: none; padding: 8px 0; box-sizing: border-box; }
.run-nav-rail::-webkit-scrollbar { display: none; }
.run-nav-item { display: flex; align-items: center; flex-shrink: 0; height: 14px; width: 32px; padding: 0 0 0 4px; border: 0; background: transparent; cursor: pointer; color: var(--color-text-tertiary); }
.run-nav-item[aria-current] { color: var(--color-text-secondary); }
.run-nav-item.running { color: var(--color-primary); }
.run-nav-item.failed { color: var(--color-danger); }
.run-nav-item.interrupted { color: var(--color-warning); }
.run-nav-item:focus-visible { outline: none; color: var(--color-primary); }
.run-nav-tick { display: block; width: var(--tick-width); height: 2px; border-radius: 1px; opacity: var(--tick-opacity); background: currentColor; transition: width 200ms cubic-bezier(.22, 1, .36, 1), opacity 200ms ease; }
.run-nav-item.running .run-nav-tick { animation: run-nav-pulse 1.4s ease-in-out infinite; }
@keyframes run-nav-pulse { 50% { filter: brightness(1.4); } }
.run-nav-preview { width: min(300px, 60vw); max-height: min(560px, 75vh); overflow: hidden; font-size: 12px; line-height: 1.5; color: var(--color-text-primary); }
.run-nav-preview header { display: flex; gap: 6px; margin-bottom: 10px; }
.run-nav-tag { border-radius: var(--radius-sm); padding: 2px 7px; color: var(--color-text-secondary); background: var(--color-bg-secondary); }
.run-nav-tag.running { color: var(--color-primary); background: color-mix(in srgb, var(--color-primary) 12%, transparent); }
.run-nav-tag.failed { color: var(--color-danger); }
.run-nav-tag.interrupted { color: var(--color-warning); }
.run-nav-meta { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; padding: 8px 10px; border-radius: var(--radius-sm); background: var(--color-bg-secondary); margin-bottom: 10px; }
.run-nav-meta > div { display: flex; flex-direction: column; font-variant-numeric: tabular-nums; }
.run-nav-preview small { font-size: 10px; color: var(--color-text-tertiary); }
.run-nav-preview section { padding-top: 8px; margin-top: 8px; border-top: 1px solid var(--color-border-light); }
.run-nav-preview p { margin: 4px 0 0; white-space: pre-wrap; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; overflow-wrap: anywhere; }
@media (prefers-reduced-motion: reduce) { .run-nav-tick { transition: none; animation: none !important; } }
</style>
<style>
.el-popper.run-nav-popper { padding: 12px 14px; border-radius: var(--radius-md); border: 1px solid var(--color-border-light); background: var(--color-bg-primary); color: var(--color-text-primary); box-shadow: 0 10px 28px rgb(0 0 0 / 14%); }
.el-popper.run-nav-popper .el-popper__arrow::before { background: var(--color-bg-primary); border-color: var(--color-border-light); }
</style>
