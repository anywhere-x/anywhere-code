<template>
  <svg class="engine-run-icon" :viewBox="status === undefined ? glyphViewBox : statusViewBox" fill="none" aria-hidden="true"
    :data-engine-kind="kind ?? 'unknown'" :data-run-state="status ?? 'idle'"
    :class="{ 'has-status': status !== undefined, 'is-unread': unread }"
    :style="color ? { '--engine-icon-color': color } : undefined">
    <g :transform="status === undefined ? undefined : statusGlyphTransform">
      <path class="engine-icon-outline" :d="outline" />
      <path v-if="kind === 'builtin_local'" class="engine-icon-detail" d="M12 17v3m-4 0h8" />
    </g>
    <circle v-if="status !== undefined" class="engine-icon-ring" :cx="ringCenter" :cy="ringCenter" :r="ringRadius" />
    <template v-if="status === 'running'">
      <defs>
        <linearGradient :id="sweepGradientId" class="engine-icon-gradient" gradientUnits="userSpaceOnUse"
          :x1="sweepStart" :x2="sweepEnd" y1="0" y2="0">
          <stop offset="0%" stop-opacity="0" />
          <stop offset="45%" stop-opacity="0.32" />
          <stop offset="100%" stop-opacity="0.95" />
        </linearGradient>
      </defs>
      <path class="engine-icon-trace" :d="sweepPath" :stroke="`url(#${sweepGradientId})`" />
    </template>
  </svg>
</template>

<script setup lang="ts">
import { computed, useId } from "vue";
import type { SessionRunIconState } from "../../utils/sessionStatus";

const props = defineProps<{
  kind?: "builtin_local" | "manual_remote";
  color?: string;
  status?: SessionRunIconState;
  unread?: boolean;
}>();

const outlines = {
  builtin_local: "M5 4h14a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z",
  manual_remote: "M17.4 18H7.3a4.3 4.3 0 0 1-.7-8.55 6.23 6.23 0 0 1 12.1.5A4.1 4.1 0 0 1 17.4 18Z",
  unknown: "M9 9a3 3 0 1 1 4.5 2.6c-1.05.6-1.5 1.15-1.5 2.4m0 3.5h.01",
};
const outline = computed(() => outlines[props.kind ?? "unknown"]);
const glyphSize = 24;
const glyphViewBox = `0 0 ${glyphSize} ${glyphSize}`;
// Keep a zero-origin view box so CSS rotation and SVG geometry use the same center.
const statusViewSize = 38;
const statusViewBox = `0 0 ${statusViewSize} ${statusViewSize}`;
const ringCenter = statusViewSize / 2;
const ringRadius = 17.6;
const glyphInset = (statusViewSize - glyphSize) / 2;
const statusGlyphTransform = `translate(${glyphInset}, ${glyphInset})`;
const sweepGradientId = `engine-sweep-${useId()}`;
// The sweep and its gradient run from left to right across the top quarter of the ring.
const diagonal = ringRadius * Math.SQRT1_2;
const sweepStart = ringCenter - diagonal;
const sweepEnd = ringCenter + diagonal;
const sweepPath = `M${sweepStart} ${sweepStart} A${ringRadius} ${ringRadius} 0 0 1 ${sweepEnd} ${sweepStart}`;
</script>

<style scoped>
.engine-run-icon {
  display: block;
  width: 1em;
  height: 1em;
  flex: none;
  color: var(--engine-icon-color, var(--color-text-tertiary));
}
.engine-icon-outline,
.engine-icon-detail {
  stroke: currentColor;
  stroke-width: 1.75;
  stroke-linecap: round;
  stroke-linejoin: round;
}
.has-status :is(.engine-icon-outline, .engine-icon-detail) {
  stroke-width: 2;
}
.engine-icon-ring {
  stroke: var(--color-text-primary);
  stroke-width: 1.65;
  opacity: 0.15;
}
.is-unread .engine-icon-ring {
  stroke: var(--color-primary);
  opacity: 1;
}
.engine-icon-gradient {
  color: var(--color-text-primary);
}
.engine-icon-gradient stop {
  stop-color: currentColor;
}
.is-unread .engine-icon-gradient {
  color: color-mix(in srgb, var(--color-primary) 25%, var(--color-text-primary));
}
.engine-icon-trace {
  stroke-width: 2.15;
  stroke-linecap: round;
  /* The view box is centered on the ring, so the arc keeps its radius as it turns. */
  transform-box: view-box;
  transform-origin: 50% 50%;
  animation: engine-ring-flow 1.6s linear infinite;
}
@keyframes engine-ring-flow {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
@media (prefers-reduced-motion: reduce) {
  .engine-icon-trace {
    display: none;
    animation: none;
  }
  [data-run-state="running"]:not(.is-unread) .engine-icon-ring { opacity: 0.35; }
}
</style>
