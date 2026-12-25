<template>
  <div class="ctx-overview">
    <div v-if="loading && !agent" class="ctx-loading">{{ $t('chat.context.loading') }}</div>
    <div v-else-if="error" class="ctx-error">
      <el-icon><CircleCloseFilled /></el-icon><span>{{ error }}</span>
    </div>
    <div v-else class="ctx-content">
      <section class="card">
        <header class="card-head">
          <span class="card-title">{{ $t('chat.context.window') }}<ContextDistributionStatus :loading="distributionLoading" :refreshing="Boolean(distribution)" /></span>
          <span class="card-meta"><strong>{{ contextUsed === null ? $t('chat.context.usageUnknown') : formatTokens(contextUsed) }}</strong> / {{ contextWindow === null ? $t('chat.context.windowUnknown') : formatTokens(contextWindow) }}<template v-if="percent !== null"> · {{ percent }}%</template></span>
        </header>
        <div v-if="percent !== null" class="card-body">
          <span v-if="agent?.contextUsage?.basis" class="card-meta" :title="agent.contextUsage.complete === false ? $t('chat.context.distributionPartial') : undefined">{{ $t(agent.contextUsage.basis === 'estimate' ? 'chat.context.estimateBasis' : 'chat.context.usageBasis') }}</span>
          <div class="context-bar"><div class="context-bar-fill" :style="{ width: `${Math.min(100, percent)}%` }"></div></div>
        </div>
        <div class="card-body">
          <ContextDistribution :distribution="distribution" :loading="distributionLoading" :error="distributionError" />
        </div>
      </section>
      <section class="card">
        <header class="card-head"><span class="card-title">{{ $t('chat.context.model') }}</span></header>
        <div class="card-body"><div class="kv-line">
          <span class="kv-item">{{ agent?.model?.name || $t('chat.context.modelMissing') }}</span>
          <span v-if="agent?.model?.provider" class="kv-item"><em>provider</em>{{ agent.model.provider }}</span>
        </div></div>
      </section>
      <section class="card">
        <header class="card-head"><span class="card-title">{{ $t('chat.context.lastCall') }}</span></header>
        <div class="card-body">
          <div v-if="lastCall" class="kv-line">
            <span class="kv-item"><em>{{ $t('chat.context.outputToken') }}</em>{{ quantity(lastCall.completionTokens) }}</span>
            <span class="kv-item"><em>{{ $t('chat.context.elapsedLabel') }}</em>{{ quantity(lastCall.durationMs, ' ms') }}</span>
            <span class="kv-item"><em>{{ $t('chat.context.firstChunk') }}</em>{{ quantity(lastCall.firstTokenMs, ' ms') }}</span>
            <span class="kv-item"><em>{{ $t('chat.context.firstText') }}</em>{{ quantity(lastCall.textFirstMs, ' ms') }}</span>
            <span class="kv-item"><em>{{ $t('chat.context.outputSpeed') }}</em>{{ quantity(lastCall.tokensPerS, ' tok/s') }}</span>
          </div>
          <span v-else class="card-meta">{{ $t('chat.context.lastCallMissing') }}</span>
        </div>
      </section>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { CircleCloseFilled } from "../../icons/element";
import type { AgentStatusView } from "../../services/timeline/viewTypes";
import { formatTokens } from "./contextWindowRing";
import ContextDistribution from "./ContextDistribution.vue";
import ContextDistributionStatus from "./ContextDistributionStatus.vue";
import type { ContextDistributionIdentity } from "../../api";
import { useContextDistribution } from "../../composables/useContextDistribution";
import { t } from "../../composables/useLocale";

const props = defineProps<{ agent: AgentStatusView | null; loading: boolean; error: string;
  distributionIdentity?: ContextDistributionIdentity | null; distributionActive?: boolean }>();
function knownNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}
function quantity(value: unknown, suffix = ""): string {
  const number = knownNumber(value);
  return number === null ? t("chat.context.notProvidedShort") : `${number}${suffix}`;
}
const { distribution, loading: distributionLoading, error: distributionError } = useContextDistribution(
  () => props.distributionIdentity, () => Boolean(props.distributionActive && !props.error && props.agent),
);
const contextUsed = computed(() => knownNumber(props.agent?.contextUsage?.used));
const contextWindow = computed(() => knownNumber(props.agent?.contextUsage?.window));
const percent = computed(() => contextUsed.value !== null && contextWindow.value !== null && contextWindow.value > 0
  ? Math.round(contextUsed.value / contextWindow.value * 100) : null);
const lastCall = computed(() => props.agent?.lastCall ?? null);
</script>

<style scoped>
/* ===== Layout =====
   Each section is a light card (thin border + rounded corners + white background): clear
   boundaries but a single layer, and cards never nest. The panel answers "how much is used"
   first, and list-type content is collapsed by default. */
.ctx-overview { padding: 0 var(--space-0-5) var(--space-3); }
.ctx-content {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.ctx-loading {
  padding: var(--space-8) 0;
  text-align: center;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-xs);
}
.ctx-error {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-3);
  color: var(--color-danger);
  font-size: var(--font-size-xs);
}

.card {
  border: 1px solid var(--color-border-light);
  border-radius: var(--radius-medium);
  background: var(--color-bg-primary);
  overflow: hidden;
}
.card-head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  width: 100%;
  padding: var(--space-2-5) var(--space-3-5);
  border: 0;
  background: transparent;
  text-align: left;
  font: inherit;
}
.card-title {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  flex: none;
  font-size: var(--font-size-xs);
  font-weight: 600;
  color: var(--color-text-primary);
}
.card-meta {
  margin-left: auto;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-caption);
  font-variant-numeric: tabular-nums;
}
.card-meta strong { color: var(--color-text-primary); font-weight: 600; }
.card-body {
  padding: var(--space-0-5) var(--space-3-5) var(--space-3-5);
}

/* ===== Context window ===== */
.context-bar {
  height: var(--size-1-5);
  border-radius: var(--radius-full);
  overflow: hidden;
  background: var(--color-bg-tertiary);
}
.context-bar-fill {
  height: 100%;
  display: flex;
  border-radius: var(--radius-full);
  overflow: hidden;
  background: var(--color-primary);
  transition: width 0.3s ease;
}

/* Single-line readout of the current facts. */
.kv-line {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--space-2) var(--space-5);
}
.kv-item {
  display: inline-flex;
  align-items: baseline;
  gap: var(--space-1-25);
  color: var(--color-text-primary);
  font-size: var(--font-size-xs);
  font-variant-numeric: tabular-nums;
}
.kv-item em {
  font-style: normal;
  color: var(--color-text-tertiary);
  font-size: 0.65625rem;
}

</style>
