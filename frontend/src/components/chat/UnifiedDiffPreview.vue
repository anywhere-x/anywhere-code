<template>
  <div class="unified-diff-preview">
    <p v-if="truncationMessage" class="diff-truncated">{{ truncationMessage }}</p>
    <div v-for="row in preview.rows" :key="row.key" class="diff-row" :class="row.type">
      <span class="diff-prefix" aria-hidden="true">{{ row.type === 'add' ? '+' : row.type === 'remove' ? '−' : ' ' }}</span>
      <code>{{ row.text || ' ' }}</code>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue';
import { parseUnifiedDiffHunks, tailCanonicalRows, truncationHint } from '../../utils/fileActionView';

const props = defineProps<{ patch: string; truncated?: boolean }>();
const maxRows = 500;
const preview = computed(() => tailCanonicalRows(
  parseUnifiedDiffHunks(props.patch, props.truncated), maxRows, 2_000,
));
const truncationMessage = computed(() => truncationHint(
  Math.max(0, preview.value.totalRows - preview.value.rows.length), maxRows,
));
</script>

<style scoped>
.unified-diff-preview {
  padding: 6px 0;
  font: 0.75rem/1.6 var(--font-mono, 'SF Mono', Menlo, monospace);
  background: var(--color-code-bg);
  color: var(--color-code-text);
}
.diff-row { display: grid; grid-template-columns: 28px minmax(0, 1fr); min-height: 1.6em; }
.diff-row.add { background: color-mix(in srgb, var(--color-success) 13%, transparent); }
.diff-row.remove { background: color-mix(in srgb, var(--color-danger) 13%, transparent); }
.diff-prefix { text-align: center; color: var(--color-text-tertiary); user-select: none; }
.add .diff-prefix { color: var(--color-success); }
.remove .diff-prefix { color: var(--color-danger); }
code { padding-right: 12px; color: inherit; font: inherit; white-space: pre-wrap; overflow-wrap: anywhere; }
.diff-truncated { padding: 4px 12px; margin: 0; color: var(--color-text-secondary); font: 12px/1.5 system-ui, sans-serif; }
</style>
