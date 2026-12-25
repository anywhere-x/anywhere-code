<template>
  <button type="button" class="inherited-subagent-row" :class="{ 'is-dispatch': avatarSize === 40 }" :title="`${tooltip} · ${$t('chat.subagent.openOriginal')}`" :aria-label="`${display.label} · ${reference.taskTitle} · ${$t('chat.subagent.openOriginal')}`" @click="$emit('open', reference)">
    <AgentAvatar fit="avatar" :avatar="display.avatar" :size="avatarSize" :animated="false" />
    <span class="inherited-subagent-label" :title="display.label">{{ display.label }}</span>
    <span class="tool-state-sep" aria-hidden="true">·</span>
    <span class="inherited-subagent-title" :title="tooltip">{{ reference.taskTitle }}</span>
    <span v-if="showSourceAction" class="inherited-subagent-action">{{ $t('chat.subagent.openOriginal') }}</span>
  </button>
</template>

<script setup lang="ts">
import { computed } from "vue";
import AgentAvatar from "../common/AgentAvatar.vue";
import { subagentsCache } from "../../caches/resources";
import { subagentDefinitionDisplay } from "../../utils/subagentDisplay";
import type { InheritedSubagentView } from "../../services/timeline/viewTypes";
const props = withDefaults(defineProps<{ reference: InheritedSubagentView; avatarSize?: number; showSourceAction?: boolean }>(), { avatarSize: 18, showSourceAction: false });
defineEmits<{ open: [reference: InheritedSubagentView] }>();
const display = computed(() => subagentDefinitionDisplay(props.reference.name, subagentsCache.items.value));
const tooltip = computed(() => [display.value.label, props.reference.taskTitle].filter(Boolean).join(" · "));
</script>

<style scoped>
.inherited-subagent-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  width: 100%;
  min-width: 0;
  padding: var(--space-1-5) var(--space-2);
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-text-secondary);
  font: inherit;
  font-size: var(--font-size-xs);
  line-height: var(--font-size-xl);
  text-align: left;
  cursor: pointer;
}
.inherited-subagent-row:hover { background: var(--color-bg-hover); }
.inherited-subagent-row:focus-visible { outline: 2px solid var(--color-border-focus); outline-offset: -2px; }
.inherited-subagent-row > :first-child { flex: none; }
.inherited-subagent-row.is-dispatch { min-height: 52px; padding: var(--space-1-5) var(--space-2-5); margin: var(--space-0-75) 0; }
.inherited-subagent-label { flex: 0 0 auto; max-width: min(26%, var(--size-21)); min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-weight: 500; }
.tool-state-sep { flex: none; opacity: 0.6; }
.inherited-subagent-title { flex: 1; min-width: 0; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; color: var(--color-text-tertiary); font-weight: 400; }
.inherited-subagent-action { flex: none; white-space: nowrap; color: var(--color-text-tertiary); }
</style>
