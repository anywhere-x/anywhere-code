<template>
  <div class="loading-status" :title="detail || undefined" :tabindex="detail ? 0 : undefined">
    <span class="loading-status-label" v-scan>{{ label }}</span>
  </div>
</template>

<script setup lang="ts">
defineProps<{ label: string; detail?: string }>();
</script>

<style scoped>
.loading-status {
  /* Block-level flex (inline-flex is not usable here): when an inline box joins
     line-box layout, baseline descent adds about 2px below it (the parent
     line-height strut), which pushes "thinking" further from the top of the
     in-slot thinking row than intended. Every use is a full row, so inline is
     unnecessary. */
  display: flex;
  align-items: center;
  gap: var(--space-1-5);
  min-height: var(--size-5-5);
  padding: var(--space-0-5) 0;
  color: var(--color-text-tertiary, #9e978d);
  font-size: var(--font-size-xs);
  line-height: var(--font-size-xl);
}

.loading-status::before {
  content: "";
  display: inline-block;
  width: var(--size-1-5);
  height: var(--size-1-5);
  flex: 0 0 6px;
  border-radius: 50%;
  background: var(--color-text-tertiary, #81858c);
  animation: loading-status-pulse 1.4s ease-in-out infinite;
}

.loading-status-label {
  color: var(--color-text-secondary, #6e6860);
}

@keyframes loading-status-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.4; transform: scale(0.85); }
}
</style>
