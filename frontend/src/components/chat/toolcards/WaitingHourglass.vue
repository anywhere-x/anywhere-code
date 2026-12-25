<template>
  <svg
    ref="element"
    class="wait-hourglass"
    :class="{ 'is-flowing': active && visible && pageVisible }"
    viewBox="0 0 14 14"
    fill="none"
    aria-hidden="true"
    focusable="false"
  >
    <g class="hourglass-turn">
      <!-- Mirror the chambers and sand so the half-turn lines up with the next cycle. -->
      <path
        class="hourglass-sand hourglass-upper"
        d="M5.35 4.15 H8.65 Q9.07 4.15 8.87 4.55 C8.4 5.35 7.87 5.95 7 5.95
           S5.6 5.35 5.13 4.55 Q4.93 4.15 5.35 4.15 Z"
      />
      <path
        class="hourglass-sand hourglass-lower"
        d="M8.65 9.85 H5.35 Q4.93 9.85 5.13 9.45 C5.6 8.65 6.13 8.05 7 8.05
           S8.4 8.65 8.87 9.45 Q9.07 9.85 8.65 9.85 Z"
      />
      <g class="hourglass-grains">
        <circle class="hourglass-grain" cx="7" cy="5.8" r=".45" />
      </g>
      <path
        d="M4.1 2.15 H9.9 Q10.9 2.15 10.9 3.1 C10.9 4.9 8.8 5.4 8.8 7
           S10.9 9.1 10.9 10.9 Q10.9 11.85 9.9 11.85 H4.1 Q3.1 11.85 3.1 10.9
           C3.1 9.1 5.2 8.6 5.2 7 S3.1 4.9 3.1 3.1 Q3.1 2.15 4.1 2.15 Z"
        stroke="currentColor"
        stroke-width="1"
        stroke-linejoin="round"
      />
    </g>
  </svg>
</template>

<script setup lang="ts">
import { onMounted, onUnmounted, ref } from 'vue';
defineProps<{ active: boolean }>();
const element = ref<SVGSVGElement>();
const visible = ref(false);
const pageVisible = ref(true);
let observer: IntersectionObserver | undefined;
function updateVisibility() { pageVisible.value = !document.hidden; }
onMounted(() => {
  updateVisibility();
  document.addEventListener('visibilitychange', updateVisibility);
  observer = new IntersectionObserver(entries => { visible.value = entries.some(entry => entry.isIntersecting); });
  if (element.value) observer.observe(element.value);
});
onUnmounted(() => {
  observer?.disconnect();
  document.removeEventListener('visibilitychange', updateVisibility);
});
</script>

<style scoped>
.wait-hourglass.is-tool-status {
  width: var(--size-4);
  height: var(--size-4);
  flex: none;
  color: var(--color-text-secondary);
}
.hourglass-sand,
.hourglass-grain {
  fill: color-mix(in srgb, currentColor 40%, var(--color-warning, currentColor));
}
.hourglass-turn {
  transform-origin: center;
  animation: hourglass-turn 6s cubic-bezier(.45, 0, .25, 1) infinite;
}
.hourglass-sand { transform-box: fill-box; transform-origin: center bottom; }
.hourglass-upper { animation: hourglass-empty 6s linear infinite; }
.hourglass-lower { animation: hourglass-fill 6s linear infinite; }
.hourglass-grains { animation: hourglass-stream 6s linear infinite; }
.hourglass-grain { animation: hourglass-fall 1s linear infinite; }
.wait-hourglass :is(.hourglass-turn, .hourglass-upper, .hourglass-lower, .hourglass-grains, .hourglass-grain) { animation-play-state: paused; }
.wait-hourglass.is-flowing :is(.hourglass-turn, .hourglass-upper, .hourglass-lower, .hourglass-grains, .hourglass-grain) { animation-play-state: running; }
@keyframes hourglass-turn { 0%, 83% { transform: rotate(0); } 100% { transform: rotate(180deg); } }
@keyframes hourglass-empty { 0% { transform: scale(1); } 78%, 100% { transform: scale(0); } }
@keyframes hourglass-fill { 0% { transform: scaleY(0); } 78%, 100% { transform: scaleY(1); } }
@keyframes hourglass-stream { 0%, 74% { opacity: 1; } 79%, 100% { opacity: 0; } }
@keyframes hourglass-fall {
  0% { transform: translateY(0); opacity: 0; }
  20%, 75% { opacity: 1; }
  100% { transform: translateY(2.4px); opacity: 0; }
}
@media (prefers-reduced-motion: reduce) {
  .wait-hourglass :is(.hourglass-turn, .hourglass-upper, .hourglass-lower, .hourglass-grains, .hourglass-grain) { animation: none; }
  .hourglass-upper { transform: scale(.7); }
  .hourglass-lower { transform: scaleY(.55); }
  .hourglass-grains { display: none; }
}
</style>
