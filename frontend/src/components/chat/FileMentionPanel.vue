<template>
  <div class="file-mention-panel" :style="panelStyle" role="dialog" :aria-label="$t(mode === 'categories' ? 'chat.mention.add' : 'chat.fileMention.title')" @keydown.esc.stop.prevent="emit('close')">
    <div class="mention-body">
      <template v-if="mode === 'categories'">
        <div class="mention-heading" role="presentation">{{ $t('chat.mention.add') }}</div>
        <div class="mention-list" role="listbox" :aria-label="$t('chat.mention.add')">
          <button type="button" class="mention-item active" role="option" :aria-label="$t('chat.mention.files')" aria-selected="true" @mousedown.prevent @click="emit('browse-files')">
            <span class="mention-glyph" aria-hidden="true" v-html="iconSvg('paperclip_attach', 18)" />
            <span class="mention-name">{{ $t('chat.mention.files') }}</span>
          </button>
        </div>
      </template>
      <template v-else>
        <div class="mention-heading" role="presentation">{{ $t('chat.mention.files') }}</div>
        <div v-if="loading" class="mention-status" role="status">{{ $t('chat.context.loading') }}</div>
        <div v-else-if="error" class="mention-status" role="status">{{ error }}<button v-if="retryable" ref="retryRef" type="button" @mousedown.prevent @click="emit('retry')">{{ $t('common.retry') }}</button></div>
        <div v-if="incomplete" class="mention-status" role="status">{{ $t(hasDirectoryErrors ? 'chat.fileMention.partialErrors' : 'chat.fileMention.partial') }}<button ref="retryRef" type="button" @mousedown.prevent @click="emit('retry')">{{ $t('common.retry') }}</button></div>
        <div v-if="!loading && !error && !incomplete && !items.length" class="mention-empty">{{ $t('chat.fileMention.empty') }}</div>
        <div class="mention-list" role="listbox" :aria-label="$t('chat.fileMention.title')">
          <button v-for="(item, i) in items" :key="item.path" :ref="el => setItemRef(el, i)" type="button" class="mention-item" role="option" :aria-label="item.relativePath" :aria-selected="i === highlightIndex" :class="{ active: i === highlightIndex }" :title="item.path" @mousedown.prevent @click="emit('select', item)" @mousemove="emit('hover', i)">
            <img class="mention-glyph" :src="resolveFileIconUrl(item.name, item.type === 'directory')" alt="" draggable="false">
            <span class="mention-item-text"><span class="mention-name">{{ item.name }}</span><TailPath class="mention-path" :path="parentDirectory(item)" /></span>
          </button>
        </div>
      </template>
    </div>
  </div>
</template>
<script setup lang="ts">
import { computed, nextTick, ref, watch } from 'vue';
import type { FileSearchItem } from '../../../../contracts/file-search';
import { resolveFileIconUrl } from '../../utils/fileIcon';
import { iconSvg } from '../../icons/svg';
import TailPath from '../common/TailPath.vue';
const props = defineProps<{
  mode: 'categories' | 'files';
  workspace: string;
  items: FileSearchItem[]; highlightIndex: number; loading: boolean; error: string; retryable: boolean; incomplete: boolean; hasDirectoryErrors: boolean;
  position: { left: number; width: number; top?: number; bottom?: number; maxHeight?: number };
}>();
const emit = defineEmits<{ select: [item: FileSearchItem]; 'browse-files': []; hover: [index: number]; retry: []; close: [] }>();
const itemRefs = ref<(HTMLElement | null)[]>([]);
const retryRef = ref<HTMLButtonElement | null>(null);
defineExpose({ focusRetry: () => retryRef.value?.focus() });
function parentDirectory(item: FileSearchItem): string {
  const workspaceName = props.workspace.replace(/[\\/]+$/u, '').split(/[\\/]/u).pop() || '.';
  // Search paths use '/' on every device. Show the containing directory beside the name,
  // so root entries do not simply repeat their own filename in the secondary column.
  const separator = item.relativePath.lastIndexOf('/');
  return separator < 0 ? workspaceName : `${workspaceName}/${item.relativePath.slice(0, separator)}`;
}
function setItemRef(el: Element | { $el?: Element } | null, index: number) { itemRefs.value[index] = (el instanceof Element ? el : el?.$el ?? null) as HTMLElement | null; }
const panelStyle = computed(() => {
  const p = props.position;
  return { left: `${p.left}px`, width: `${p.width}px`, top: p.top == null ? undefined : `${p.top}px`, bottom: p.bottom == null ? undefined : `${p.bottom}px`, maxHeight: p.maxHeight == null ? undefined : `${p.maxHeight}px` };
});
watch(() => [props.items, props.highlightIndex], async () => { await nextTick(); itemRefs.value[props.highlightIndex]?.scrollIntoView({ block: 'nearest' }); });
</script>
<style scoped>
.file-mention-panel { position: fixed; z-index: 3000; box-sizing: border-box; display: flex; flex-direction: column; overflow: hidden; padding: 6px; border: 1px solid var(--color-border); border-radius: 12px; background: var(--color-bg-primary); box-shadow: 0 4px 16px rgb(0 0 0 / 5%); animation: mention-panel-in .12s ease-out; }
@keyframes mention-panel-in { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: translateY(0); } }
.mention-body { flex: 1 1 auto; min-height: 0; max-height: min(420px, 60vh); overflow-y: auto; overscroll-behavior: contain; }
.mention-heading { padding: 12px 10px 5px; color: var(--color-text-tertiary); font-size: var(--font-size-sm); font-weight: 400; }
button { border: 0; border-radius: 6px; background: transparent; color: var(--color-text-primary); font: inherit; cursor: pointer; }
button:focus-visible { outline: 2px solid var(--color-primary); outline-offset: -2px; }
.mention-item { display: flex; align-items: center; gap: 10px; width: 100%; min-height: 38px; padding: 8px 10px; text-align: left; font-size: var(--font-size-sm); line-height: 1.5; transition: background .08s ease; }
.mention-item:hover, .mention-item.active { background: var(--color-bg-hover, var(--color-bg-secondary)); }
.mention-glyph { display: flex; align-items: center; justify-content: center; width: 18px; height: 18px; flex: 0 0 18px; color: var(--color-text-secondary); }
.mention-glyph :deep(svg) { display: block; width: 18px; height: 18px; }
.mention-item-text { display: flex; align-items: baseline; gap: 10px; min-width: 0; flex: 1; white-space: nowrap; }
.mention-name { flex: 0 1 auto; min-width: 0; max-width: 66%; }
.mention-name, .mention-path { overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.mention-path { flex: 1 1 0; min-width: 0; color: var(--color-text-tertiary); }
.mention-status { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding: 8px 10px; color: var(--color-text-secondary); font-size: var(--font-size-xs); }
.mention-status button { flex: none; padding: 6px; }
.mention-empty { padding: 16px 12px; text-align: center; color: var(--color-text-tertiary); font-size: var(--font-size-xs); }
@media (max-width: 520px), (pointer: coarse) { .mention-item, .mention-status button { min-height: 44px; } .mention-item { gap: 7px; padding-inline: 7px; } .mention-item-text { gap: 6px; } }
@media (prefers-reduced-motion: reduce) { .file-mention-panel { animation: none; } .mention-item { transition: none; } }
</style>
