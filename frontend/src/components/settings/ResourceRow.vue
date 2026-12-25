<template>
  <article class="resource-row" :class="{ 'is-disabled': disabled }">
    <span class="resource-leading">
      <slot v-if="$slots.leading" name="leading" />
      <span v-else class="resource-icon" aria-hidden="true" @click="$emit('open')"><slot name="icon">{{ name.slice(0, 1).toUpperCase() }}</slot></span>
    </span>
    <button type="button" class="resource-open" :title="sourcePath || undefined" :aria-label="t('settings.resourceOpenAria', { name })" @click="$emit('open')">
      <span class="resource-copy">
        <span class="resource-title">{{ name }}</span>
        <span class="resource-description">{{ description }}</span>
      </span>
    </button>
    <div v-if="$slots.badges" class="resource-badges"><slot name="badges" /></div>
    <div v-if="$slots.controls" class="resource-controls"><slot name="controls" /></div>
    <div v-if="$slots.actions" class="resource-actions"><slot name="actions" /></div>
  </article>
</template>

<script setup lang="ts">
import { useLocale } from "../../composables/useLocale";

const { t } = useLocale();
defineProps<{ name: string; description?: string; sourcePath?: string; disabled?: boolean }>()
defineEmits<{ open: [] }>()
</script>

<style scoped>
.resource-row {
  display: grid;
  grid-template-columns: 36px minmax(0, 1fr) auto auto 64px;
  align-items: center;
  column-gap: var(--space-3);
  min-width: 0;
  min-height: 88px;
  padding: var(--space-3) var(--space-4);
  color: var(--color-text-primary);
  transition: background 0.15s ease;
}
.resource-row + .resource-row { border-top: 1px solid var(--color-border-lighter); }
.resource-row:hover { background: var(--color-bg-hover); }
.resource-leading {
  grid-column: 1;
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
}
.resource-icon {
  display: grid;
  place-items: center;
  width: 36px;
  height: 36px;
  border: 1px solid var(--color-border-lighter);
  border-radius: var(--radius-button);
  background: var(--color-bg-primary);
  color: var(--color-text-secondary);
  font-size: var(--font-size-lg);
  font-weight: 600;
  box-sizing: border-box;
}
.resource-icon :deep(svg) { width: 20px; height: 20px; }
.resource-open {
  grid-column: 2;
  display: flex;
  align-items: center;
  min-width: 0;
  min-height: 60px;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  text-align: left;
  font: inherit;
  cursor: pointer;
}
.resource-open:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 3px;
  border-radius: var(--radius-compact);
}
.resource-copy { display: flex; flex-direction: column; gap: 4px; min-width: 0; width: 100%; }
.resource-title {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: var(--font-size-md);
  font-weight: 600;
  line-height: 20px;
}
.resource-description {
  display: -webkit-box;
  overflow: hidden;
  min-height: 36px;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-xs);
  line-height: 18px;
  overflow-wrap: anywhere;
}
.is-disabled .resource-title { color: var(--color-text-secondary); }
.resource-badges, .resource-controls, .resource-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--space-2);
  min-width: 0;
}
.resource-badges { grid-column: 3; color: var(--color-text-tertiary); font-size: var(--font-size-xs); }
.resource-controls { grid-column: 4; }
.resource-actions { grid-column: 5; width: 64px; gap: var(--space-0-5); }
.resource-actions :deep(.el-button) { padding: var(--space-1-75); margin: 0; color: var(--color-text-tertiary); }
.resource-actions :deep(.el-button:hover) { color: var(--color-text-primary); }
.resource-actions :deep(.el-button--danger:hover) { color: var(--color-danger); }
.resource-controls :deep(.el-switch) { --el-switch-on-color: var(--color-primary); flex-shrink: 0; }
.resource-controls :deep(.subagent-model-select) { min-width: 0; }
@container resource-list (max-width: 600px) {
  .resource-row { grid-template-columns: 36px minmax(0, 1fr) 64px; grid-template-rows: 60px minmax(32px, auto); row-gap: var(--space-2); padding: var(--space-3); }
  .resource-open { grid-column: 2; grid-row: 1; }
  .resource-leading { grid-row: 1; }
  .resource-controls { grid-column: 2; grid-row: 2; }
  .resource-actions { grid-column: 3; grid-row: 2; }
  .resource-badges { grid-column: 3; grid-row: 1; max-width: 64px; overflow-wrap: anywhere; }
  .resource-badges :deep(.resource-tag) { max-width: 100%; white-space: normal; }
  .resource-controls :deep(.subagent-model-select) { flex: 1; max-width: 100%; }
}
@media (prefers-reduced-motion: reduce) { .resource-row { transition: none; } }
</style>
