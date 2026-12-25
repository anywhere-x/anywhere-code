<template>
  <div class="slash-panel" :style="panelStyle" role="dialog" :aria-label="$t('chat.slash.groupCommands')" @keydown.esc.stop.prevent="emit('close')">
    <div class="slash-mobile-header"><span>{{ $t('chat.slash.groupCommands') }}</span><button type="button" :aria-label="$t('workspace.fileTabs.close')" @click="emit('close')">×</button></div>
    <div ref="bodyRef" class="slash-body" role="listbox" :aria-label="$t('chat.slash.groupCommands')">
      <div v-if="loading" class="slash-empty" role="status">{{ $t('chat.context.loading') }}</div>
      <div v-if="loadWarning" class="slash-warning" role="status"><span>{{ loadWarning }}</span><button type="button" :disabled="loading" @mousedown.prevent @click="emit('retry')">{{ $t('common.retry') }}</button></div>
      <div v-if="items.length === 0 && !loading" class="slash-empty">{{ $t('chat.slash.noMatch') }}<span v-if="query">{{ $t('chat.slash.noMatchHint') }}</span></div>
      <template v-for="(group, gi) in grouped" :key="group.label">
        <div class="slash-group-label" role="presentation">{{ group.label }}</div>
        <button v-for="(item, ii) in group.items" :key="`${item.type}:${item.id}`" :ref="el => setItemRef(el, flatIndex(gi, ii))" type="button" class="slash-item" role="option" :aria-label="item.label" :aria-selected="isActive(gi, ii)" :class="{ active: isActive(gi, ii) }" @mousedown.prevent @click="emit('select', item)" @mousemove="emit('hover', flatIndex(gi, ii))">
          <span class="slash-item-glyph" aria-hidden="true" v-html="item.type === 'command' ? commandIcon(item.id, 18) : skillIcon(18)" />
          <span class="slash-item-main"><span class="slash-item-label">{{ displayLabel(item) }}</span><span v-if="item.description" class="slash-item-desc">{{ item.description }}</span></span>
        </button>
      </template>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch, nextTick } from "vue";
import { commandIcon, skillIcon } from "./chatIcons";
import { t } from "../../composables/useLocale";
export interface SlashItem { type: "command" | "skill"; id: string; label: string; description?: string; }
const props = defineProps<{
  query: string; items: SlashItem[]; highlightIndex: number;
  position: { left: number; width: number; top?: number; bottom?: number; maxHeight?: number };
  loading?: boolean; loadWarning?: string;
}>();
const emit = defineEmits<{ select: [item: SlashItem]; close: []; hover: [index: number]; retry: [] }>();
const bodyRef = ref<HTMLElement | null>(null);
const itemRefs = ref<(HTMLElement | null)[]>([]);
const panelStyle = computed(() => {
  const p = props.position;
  const style: Record<string, string> = { left: `${p.left}px`, width: `${p.width}px` };
  if (p.bottom != null) style.bottom = `${p.bottom}px`; else if (p.top != null) style.top = `${p.top}px`;
  if (p.maxHeight != null) style.maxHeight = `${p.maxHeight}px`;
  return style;
});
function setItemRef(el: Element | { $el?: Element } | null, index: number) {
  itemRefs.value[index] = (el instanceof Element ? el : el?.$el ?? null) as HTMLElement | null;
}
const grouped = computed(() => {
  const groups: Array<{ label: string; items: SlashItem[] }> = [];
  const commands = props.items.filter(item => item.type === "command");
  const skills = props.items.filter(item => item.type === "skill");
  if (commands.length) groups.push({ label: t("chat.slash.groupCommands"), items: commands });
  if (skills.length) groups.push({ label: t("chat.slash.groupSkills"), items: skills });
  return groups;
});
function flatIndex(groupIndex: number, itemIndex: number): number {
  return grouped.value.slice(0, groupIndex).reduce((sum, group) => sum + group.items.length, itemIndex);
}
const isActive = (groupIndex: number, itemIndex: number) => flatIndex(groupIndex, itemIndex) === props.highlightIndex;
function displayLabel(item: SlashItem): string {
  if (item.type !== "skill") return item.label.replace(/^\//u, "");
  return item.label.replace(/^\/skill\s+/u, "").split(":").map(part => part.replace(/[-_]+/gu, " ").replace(/\b[a-z]/gu, letter => letter.toUpperCase())).join(": ");
}
watch(() => [props.highlightIndex, props.items] as const, async () => {
  await nextTick();
  itemRefs.value[props.highlightIndex]?.scrollIntoView({ block: "nearest" });
});
</script>

<style scoped>
.slash-panel { position: fixed; z-index: 3000; display: flex; flex-direction: column; box-sizing: border-box; background: var(--color-bg-primary); border: 1px solid var(--color-border); border-radius: 12px; box-shadow: 0 4px 16px rgb(0 0 0 / 5%); padding: 6px; overflow: hidden; animation: slash-panel-in .12s ease-out; }
@keyframes slash-panel-in { from { opacity: 0; transform: translateY(4px); } to { opacity: 1; transform: translateY(0); } }
.slash-body { flex: 1 1 auto; min-height: 0; max-height: min(420px, 60vh); overflow-y: auto; overscroll-behavior: contain; }
.slash-mobile-header { display: none; align-items: center; justify-content: space-between; padding-left: 8px; color: var(--color-text-secondary); font-size: var(--font-size-sm); }
.slash-mobile-header button { min-height: 44px; min-width: 44px; border: 0; background: transparent; color: inherit; font-size: 22px; cursor: pointer; }
.slash-empty { padding: 16px 12px; text-align: center; color: var(--color-text-tertiary); font-size: var(--font-size-xs); }
.slash-warning { display: flex; align-items: center; justify-content: space-between; gap: 10px; padding: 8px 10px; color: var(--color-text-secondary); font-size: var(--font-size-xs); }
.slash-warning button { flex: none; padding: 6px; border: 0; border-radius: 6px; background: transparent; color: inherit; font: inherit; cursor: pointer; }
.slash-group-label { padding: 12px 10px 5px; font-size: var(--font-size-sm); font-weight: 400; color: var(--color-text-tertiary); }
.slash-item { display: flex; align-items: center; gap: 10px; width: 100%; min-height: 38px; padding: 8px 10px; border: 0; border-radius: 6px; background: transparent; color: var(--color-text-primary); font: inherit; cursor: pointer; text-align: left; transition: background .08s ease; }
.slash-item:hover, .slash-item.active { background: var(--color-bg-hover, var(--color-bg-secondary)); }
button:focus-visible { outline: 2px solid var(--color-primary); outline-offset: -2px; }
.slash-item-glyph { flex: 0 0 18px; display: flex; align-items: center; justify-content: center; width: 18px; height: 18px; color: var(--color-text-secondary); }
.slash-item-glyph :deep(svg) { display: block; width: 18px; height: 18px; }
.slash-item-main { display: flex; align-items: baseline; gap: 10px; min-width: 0; flex: 1; white-space: nowrap; font-size: var(--font-size-sm); line-height: 1.5; }
.slash-item-label { flex: 0 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; font-size: inherit; font-weight: 400; line-height: inherit; }
.slash-item-desc { flex: 1 1 0; min-width: 0; overflow: hidden; text-overflow: ellipsis; color: var(--color-text-tertiary); font-size: inherit; line-height: inherit; }
@media (max-width: 520px), (pointer: coarse) { .slash-mobile-header { display: flex; flex: none; } .slash-item, .slash-warning button { min-height: 44px; } .slash-item { gap: 7px; padding-inline: 7px; } .slash-item-main { gap: 6px; } .slash-item-label { max-width: 66%; } }
@media (prefers-reduced-motion: reduce) { .slash-panel { animation: none; } .slash-item { transition: none; } }
</style>
