<template>
  <div class="run-status-strip" role="group" :aria-label="$t('chat.usage.status')">
    <div class="runline">
      <svg class="mark" width="22" height="16" viewBox="-20 -14 40 28" fill="none" aria-hidden="true">
        <g stroke="currentColor" stroke-linejoin="miter" stroke-miterlimit="3" stroke-width="3.25">
          <path ref="stroke" d="M-10 10L0 -9L10 10" />
          <path ref="cross" d="M-7 4H7" />
          <path ref="tips" fill="currentColor" stroke="none" />
        </g>
      </svg>
      <span class="motto" v-scan="running">{{ $t("home.brandSubtitle") }}</span>
      <span class="stat cache" role="group" :aria-label="$t('chat.usage.sessionCache')">
        <svg viewBox="0 0 24 24" aria-hidden="true" v-html="database" />
        <span class="caption">{{ $t('chat.context.metric.cacheHit') }}</span>
        <span class="value">{{ formatHitRate(metrics?.cacheHitRate ?? null) }}</span>
      </span>
      <span class="stat speed" role="group" :aria-label="$t('chat.usage.tps')">
        <svg viewBox="0 0 24 24" aria-hidden="true" v-html="zap" />
        <span class="value">{{ metrics?.tps == null ? '—' : formatStripRate(metrics.tps) }}</span> <span>Tok/s</span>
      </span>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import database from "../../assets/icons/avatar/database.svg?raw";
import zap from "../../assets/icons/avatar/zap.svg?raw";
import { formatHitRate, type RunningMetrics } from "../../services/timeline/usage";
import { formatStripRate } from "../../utils/contextSize";
import { drawMark } from "./runMark";

const props = defineProps<{ metrics?: RunningMetrics | null }>();
const running = computed(() => props.metrics?.running === true);
const stroke = ref<SVGPathElement>();
const cross = ref<SVGPathElement>();
const tips = ref<SVGPathElement>();

watch([running, stroke, cross, tips], ([active, body, bar, ends], _, onCleanup) => {
  if (!body || !bar || !ends) return;
  if (!active) {
    drawMark(2, body, bar, ends);
    return;
  }
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)");
  let frame = 0;
  const start = performance.now();
  const draw = (now: number) => {
    const phase = reduced.matches ? 2 : (Math.max(0, now - start) % 4800) / 1600;
    drawMark(phase, body, bar, ends);
    if (!reduced.matches) frame = requestAnimationFrame(draw);
  };
  function restart() {
    cancelAnimationFrame(frame);
    draw(performance.now());
  }
  reduced.addEventListener("change", restart);
  restart();
  onCleanup(() => {
    reduced.removeEventListener("change", restart);
    cancelAnimationFrame(frame);
  });
}, { flush: "post" });
</script>

<style scoped>
.run-status-strip { container-type: inline-size; width: 100%; max-width: var(--composer-max); margin-inline: auto; }
.runline, .stat { display: flex; align-items: center; }
.runline {
  color: var(--color-text-secondary);
  padding: 0 var(--space-5) var(--space-2-5);
  gap: var(--space-2);
  font-size: 13px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.mark, .stat { flex: none; }
.motto { letter-spacing: .025em; overflow: hidden; text-overflow: ellipsis; }
.stat { gap: 5px; font-size: 12px; color: var(--color-text-tertiary); }
.stat svg { width: 14px; height: 14px; stroke: currentColor; stroke-width: 1.9; stroke-linecap: round; stroke-linejoin: round; fill: none; }
.cache { margin-left: auto; }
/* The speed group grows as needed. Spare space goes between groups, never inside an icon/value pair. */
.speed { gap: 4px; justify-content: flex-end; min-inline-size: calc(22px + 5.5em); }
.value { font-size: 13px; color: var(--color-text-secondary); }
@container (max-width: 400px) {
  .caption { display: none; }
  .runline { padding-inline: var(--space-2-5); gap: 5px; }
}
@container (max-width: 300px) {
  .runline, .stat, .value { font-size: 11px; gap: 3px; }
}
</style>
