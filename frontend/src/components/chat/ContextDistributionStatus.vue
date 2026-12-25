<template>
  <span class="context-distribution-status" :role="loading ? 'status' : undefined" :aria-label="label" :title="label">
    <Loading v-if="loading" class="context-distribution-spinner" />
  </span>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { Loading } from "../../icons/element";
import { t } from "../../composables/useLocale";

const props = defineProps<{ loading: boolean; refreshing: boolean }>();
const label = computed(() => props.loading
  ? t(props.refreshing ? "chat.context.distributionRefreshing" : "chat.context.distributionLoading")
  : undefined);
</script>

<style scoped>
.context-distribution-status {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: var(--size-3);
  height: var(--size-3);
  color: var(--color-text-tertiary);
}
.context-distribution-spinner { animation: context-distribution-spin 1s linear infinite; }
@keyframes context-distribution-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
  .context-distribution-spinner { animation: none; }
}
</style>
