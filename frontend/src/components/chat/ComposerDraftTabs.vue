<template>
  <div class="draft-bar">
    <div class="draft-bar-caption" aria-hidden="true">
      <span>{{ t('chat.input.drafts') }}</span><span class="draft-count">{{ tabs.length }}</span>
    </div>
    <div ref="list" class="draft-strip" role="tablist" :aria-label="t('chat.input.draftAria')">
      <div v-for="tab in tabs" :key="tab.id" class="draft-item" :class="{ 'is-active': tab.id === activeId }" role="presentation">
        <button
          :id="`${idPrefix}-tab-${tab.id}`"
          class="draft-select"
          type="button"
          role="tab"
          :aria-selected="tab.id === activeId"
          :aria-controls="`${idPrefix}-panel`"
          :tabindex="tab.id === activeId ? 0 : -1"
          :disabled="disabled"
          :title="tab.label"
          @click="emit('select', tab.id)"
          @keydown="onKey($event, tab.id)"
        >
          <el-icon class="draft-icon" aria-hidden="true"><WithdrawIcon v-if="tab.origin === 'withdrawn'" /><EditPen v-else /></el-icon>
          <span class="draft-label">{{ tab.label }}</span>
          <span v-if="tab.origin === 'withdrawn'" class="draft-origin">{{ t('chat.input.withdrawnDraft') }}</span>
          <span v-if="tab.imageCount" class="draft-images" :aria-label="t('chat.input.draftImages', { n: tab.imageCount })"><el-icon aria-hidden="true"><Picture /></el-icon>{{ tab.imageCount }}</span>
        </button>
        <button class="draft-close" type="button" :disabled="disabled" :aria-label="`${t('chat.input.closeDraft')}：${tab.label}`" :title="t('chat.input.closeDraft')" @click="close(tab.id)"><el-icon aria-hidden="true"><Close /></el-icon></button>
      </div>
    </div>
    <button class="draft-add" type="button" :disabled="disabled" :aria-label="t('chat.input.newDraft')" :title="t('chat.input.newDraft')" @click="emit('new')"><el-icon aria-hidden="true"><Plus /></el-icon></button>
  </div>
</template>

<script setup lang="ts">
import { nextTick, ref, watch } from "vue";
import { Close, EditPen, Picture, Plus } from "../../icons/element";
import WithdrawIcon from "./WithdrawIcon.vue";
import { t } from "../../composables/useLocale";

const props = defineProps<{
  tabs: Array<{ id: string; label: string; origin?: "withdrawn"; imageCount?: number }>;
  activeId: string;
  idPrefix: string;
  disabled?: boolean;
}>();
const emit = defineEmits<{ select: [id: string]; close: [id: string]; new: [] }>();
const list = ref<HTMLElement>();
function tabButton(id: string): HTMLElement | undefined {
  return Array.from(list.value?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [])
    .find(button => button.id === `${props.idPrefix}-tab-${id}`);
}
function onKey(event: KeyboardEvent, id: string): void {
  if (props.disabled) return;
  const index = props.tabs.findIndex(tab => tab.id === id);
  let target: number;
  if (event.key === "ArrowRight") target = (index + 1) % props.tabs.length;
  else if (event.key === "ArrowLeft") target = (index - 1 + props.tabs.length) % props.tabs.length;
  else if (event.key === "Home") target = 0;
  else if (event.key === "End") target = props.tabs.length - 1;
  else if (event.key === "Delete") { event.preventDefault(); close(id); return; }
  else return;
  event.preventDefault();
  const next = props.tabs[target];
  emit("select", next.id);
  tabButton(next.id)?.focus();
}
async function close(id: string): Promise<void> {
  const hadFocus = list.value?.contains(document.activeElement);
  emit("close", id);
  await nextTick();
  if (hadFocus) tabButton(props.activeId)?.focus();
}
watch(() => props.activeId, async id => {
  await nextTick();
  tabButton(id)?.scrollIntoView({ block: "nearest", inline: "nearest", behavior: "auto" });
});
</script>

<style scoped>
.draft-bar { --draft-surface:var(--color-composer-bg,var(--color-bg-primary)); --draft-hover:color-mix(in srgb,var(--color-text-primary) 7%,var(--draft-surface)); display:flex; align-items:center; gap:10px; min-width:0; }
.draft-bar-caption { display:flex; flex:none; align-items:center; gap:5px; color:var(--color-text-tertiary); font-size:var(--font-size-caption,11px); user-select:none; }
.draft-count { min-width:16px; height:16px; display:grid; place-items:center; padding:0 3px; border-radius:5px; background:var(--color-bg-tertiary); color:var(--color-text-secondary); font-size:10px; font-variant-numeric:tabular-nums; }
.draft-strip { display:flex; flex:1; gap:6px; min-width:0; overflow-x:auto; padding:3px 2px 5px; scrollbar-width:thin; scrollbar-color:var(--color-border-dark) transparent; scroll-padding-inline:2px; }
.draft-item { display:flex; flex:none; align-items:center; max-width:260px; min-width:80px; border:1px solid var(--color-border-lighter); border-radius:9px; background:color-mix(in srgb,var(--color-text-primary) 3%,var(--draft-surface)); color:var(--color-text-secondary); transition:background .16s,border-color .16s,box-shadow .16s; }
.draft-item:hover { background:var(--draft-hover); border-color:var(--color-border-light); }
.draft-item.is-active { background:color-mix(in srgb,var(--color-primary) 11%,var(--draft-surface)); border-color:color-mix(in srgb,var(--color-primary) 38%,transparent); box-shadow:0 1px 2px color-mix(in srgb,var(--color-primary) 6%,transparent); color:var(--color-text-primary); }
.draft-select { display:flex; align-items:center; gap:6px; min-width:0; padding:7px 3px 7px 9px; border:0; background:transparent; color:inherit; font:inherit; font-size:var(--font-size-xs,12px); cursor:pointer; border-radius:8px; line-height:16px; }
.draft-icon { flex:none; font-size:12px; color:var(--color-text-tertiary); }
.is-active .draft-icon { color:var(--color-primary); }
.draft-label { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; max-width:138px; font-weight:550; }
.draft-origin { flex:none; color:var(--color-primary); font-size:10px; font-weight:500; padding:0 4px; border-radius:4px; background:color-mix(in srgb,var(--color-primary) 8%,transparent); line-height:17px; }
.draft-images { flex:none; display:inline-flex; align-items:center; gap:3px; color:var(--color-text-tertiary); font-size:10px; }
.draft-close,.draft-add { display:grid; place-items:center; flex:none; padding:0; border:0; background:transparent; color:var(--color-text-tertiary); cursor:pointer; transition:background .16s,color .16s; }
.draft-close { width:22px; height:22px; margin:0 4px 0 1px; border-radius:6px; font-size:11px; }
.draft-close:hover:not(:disabled) { background:var(--color-bg-hover); color:var(--color-text-primary); }
.draft-add { width:28px; height:28px; border-radius:8px; border:1px dashed var(--color-border-dark); font-size:14px; }
.draft-add:hover:not(:disabled) { color:var(--color-primary); background:var(--color-primary-bg); border-color:var(--color-primary); }
button:focus-visible { outline:2px solid var(--color-border-focus,var(--color-primary)); outline-offset:2px; }
button:disabled { opacity:.45; cursor:not-allowed; }
@container (max-width:440px) { .draft-bar { gap:6px; } .draft-bar-caption>span:first-child { display:none; } .draft-item { max-width:215px; } .draft-label { max-width:110px; } }
@media (prefers-reduced-motion:reduce) { .draft-item,.draft-close,.draft-add { transition:none; } }
</style>
