<template>
  <section class="context-distribution" :aria-label="$t('chat.context.distributionAria')" :aria-busy="loading"
    :aria-description="distribution?.complete === false ? $t('chat.context.distributionPartial') : undefined">
    <div class="distribution-heading" :title="distribution?.complete === false ? $t('chat.context.distributionPartial') : undefined">
      <span>{{ $t('chat.context.distributionHeading') }}</span>
      <strong v-if="distribution">≈ {{ formatTokens(distribution.total_estimated) }} tok</strong>
    </div>
    <span v-if="error" class="distribution-state" role="status">{{ error }}</span>
    <template v-if="distribution">
      <div class="distribution-bar" aria-hidden="true">
        <span v-for="part in parts" :key="part.kind" :class="part.kind"
          :style="{ width: `${percent(part.tokens_estimated)}%` }" />
      </div>
      <dl class="distribution-list">
        <div v-for="part in parts" :key="part.kind" class="distribution-row">
          <dt><i :class="part.kind" />{{ distributionPartLabel(part) }}</dt>
          <dd>≈ {{ formatDetailTokens(part.tokens_estimated) }} <span>{{ percentage(part.tokens_estimated) }}%</span></dd>
        </div>
      </dl>
    </template>
    <span v-else-if="!loading && !error" class="distribution-state">{{ $t('chat.context.distributionUnavailable') }}</span>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, watch } from "vue";
import type { ContextTokenDistribution } from "../../api";
import { distributionPartLabel, distributionParts, formatDetailTokens } from "./contextDetailView";
import { formatTokens } from "./contextWindowRing";

const props = defineProps<{ distribution: ContextTokenDistribution | null; loading: boolean; error: string }>();
const emit = defineEmits<{ resize: [] }>();
const parts = computed(() => props.distribution ? distributionParts(props.distribution) : []);
function percent(tokens: number): number {
  return props.distribution?.total_estimated ? tokens / props.distribution.total_estimated * 100 : 0;
}
function percentage(tokens: number): string {
  return Number(percent(tokens).toFixed(1)).toString();
}
watch(() => [props.distribution, props.loading, props.error], async () => { await nextTick(); emit("resize"); }, { flush: "post" });
</script>

<style scoped>
.context-distribution { --dist-system: #7285a8; --dist-builtin: #c3915c; --dist-mcp: #65a091; --dist-skills: #9c83b6; --dist-context: #a49a78; font-size: var(--font-size-xs); }
.distribution-heading { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); color: var(--color-text-secondary); }
.distribution-heading strong { font-weight: 500; font-size: var(--font-size-caption); font-variant-numeric: tabular-nums; }
.distribution-bar { display: flex; height: var(--size-1-75); overflow: hidden; border-radius: var(--radius-xs); margin: var(--space-3) 0; background: var(--color-bg-tertiary); }
.distribution-bar span { flex-shrink: 0; }
.system_prompt { background: var(--dist-system); }
.builtin_tools { background: var(--dist-builtin); }
.mcp_tools { background: var(--dist-mcp); }
.skills { background: var(--dist-skills); }
.context { background: var(--dist-context); }
.distribution-list { margin: 0; }
.distribution-row { display: flex; align-items: center; justify-content: space-between; gap: var(--space-4); margin-top: var(--space-2-25); }
.distribution-row dt { display: flex; align-items: center; gap: var(--space-1-75); color: var(--color-text-secondary); }
.distribution-row i { width: var(--size-1-75); height: var(--size-1-75); border-radius: var(--radius-2xs); flex-shrink: 0; }
.distribution-row dd { margin: 0; color: var(--color-text-primary); font-variant-numeric: tabular-nums; }
.distribution-row dd span { display: inline-block; min-width: var(--size-10-5); text-align: right; color: var(--color-text-tertiary); font-size: var(--font-size-caption); }
.distribution-state { display: block; margin-top: var(--space-2-5); color: var(--color-text-tertiary); font-size: var(--font-size-caption); }
</style>
