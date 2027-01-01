<template>
  <slot />
  <div class="run-status-strip" role="group" :aria-label="$t('chat.usage.status')">
    <div class="metrics">
      <div class="pair">
        <span class="stat" role="group" :aria-label="$t('chat.usage.ttft')">
          <svg viewBox="0 0 24 24" aria-hidden="true" v-html="hourglass" />
          <span class="caption">TTFT</span>
          <span>{{ metrics?.firstTokenMs == null ? '—' : (Math.round(metrics.firstTokenMs / 100) / 10).toFixed(1) + ' s' }}</span>
        </span>
        <span class="stat speed" role="group" :aria-label="$t('chat.usage.tps')">
          <svg viewBox="0 0 24 24" aria-hidden="true" v-html="zap" />
          <span class="value">{{ metrics?.tps == null ? '—' : formatStripRate(metrics.tps) }}</span> <span>Tok/s</span>
        </span>
      </div>
      <div class="pair">
        <span class="stat" role="group" :aria-label="$t('chat.usage.sessionTotal')">
          <svg viewBox="0 0 24 24" aria-hidden="true" v-html="layers" />
          <span>{{ metrics?.totalTokens == null ? '—' : formatTokens(metrics.totalTokens) }}</span>
          <span class="caption">Tok</span>
        </span>
        <span class="stat cache" role="group" :aria-label="$t('chat.usage.sessionCache')">
          <svg viewBox="0 0 24 24" aria-hidden="true" v-html="database" />
          <span class="caption">{{ $t('chat.context.metric.cacheHit') }}</span>
          <span class="value">{{ formatHitRate(metrics?.cacheHitRate ?? null) }}</span>
        </span>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import hourglass from "../../assets/icons/avatar/hourglass.svg?raw";
import layers from "../../assets/icons/avatar/layers.svg?raw";
import { formatTokens } from "./contextWindowRing";
import database from "../../assets/icons/avatar/database.svg?raw";
import zap from "../../assets/icons/avatar/zap.svg?raw";
import { formatHitRate, type RunningMetrics } from "../../services/timeline/usage";
import { formatStripRate } from "../../utils/contextSize";

defineProps<{ metrics?: RunningMetrics | null }>();
</script>

<style scoped>
.run-status-strip {
  container-type: inline-size;
  box-sizing: border-box;
  width: 100%;
  max-width: var(--run-strip-max, var(--composer-max));
  margin-inline: auto;
}
.metrics, .pair, .stat { display: flex; align-items: center; white-space: nowrap; }
.metrics {
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-1);
  padding: var(--space-1) var(--space-4);
  color: var(--color-text-tertiary);
  font-size: 10px;
  line-height: 1.2;
  font-variant-numeric: tabular-nums;
}
.pair { gap: var(--space-3); }
.pair:last-child { margin-left: auto; }
.stat { gap: var(--space-1); }
.stat svg { width: 11px; height: 11px; stroke: currentColor; stroke-width: 1.9; stroke-linecap: round; stroke-linejoin: round; fill: none; }
@container (max-width: 380px) {
  .cache .caption { display: none; }
  .pair { gap: var(--space-2); }
}
@container (max-width: 320px) {
  .caption { display: none; }
}
@container (max-width: 280px) {
  .metrics { padding-inline: var(--space-2); }
}
</style>
