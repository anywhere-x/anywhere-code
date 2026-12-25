<template>
  <span
    ref="element"
    class="idle-character"
    :data-state="state"
    :data-shape="shape"
    :data-expression="expression"
    :data-action="action"
    :style="{ width: cssSize, height: cssSize, color }"
    aria-hidden="true"
    v-html="svg"
  />
</template>

<script lang="ts">
export type { CharacterShape, CharacterState, CharacterExpression, CharacterAction, CharacterGesture } from "./character/catalog";

// Skeleton entries mount separate Vue roots, whose useId() sequences overlap.
// SVG masks and href targets need one sequence shared by every root on the page.
let nextCharacterInstanceId = 0;
</script>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { createCharacterAnimator, type CharacterFit } from "./character/characterAnimator";
import type { CharacterAction, CharacterExpression, CharacterGesture, CharacterShape, CharacterState } from "./character/catalog";

const props = withDefaults(defineProps<{
  size?: number | string;
  animated?: boolean;
  color?: string;
  shape?: CharacterShape;
  state?: CharacterState;
  expression?: CharacterExpression;
  action?: CharacterAction;
  fit?: CharacterFit;
}>(), { size: 96, animated: true, color: "currentColor", shape: "blob", state: "idle", fit: "default" });

const cssSize = computed(() => typeof props.size === "number" ? `${props.size}px` : props.size);
const id = `character-${++nextCharacterInstanceId}`;
let animator = createCharacterAnimator(props);
const svg = ref(animator.svg(id));
const element = ref<HTMLElement>();
let mounted = false;
let inViewport = false;
let visibilityObserver: IntersectionObserver | undefined;
let reducedMotion: MediaQueryList | undefined;
let frame: number | null = null;
let lastFrame: number | null = null;

function stop(): void {
  if (frame !== null) cancelAnimationFrame(frame);
  frame = null;
  lastFrame = null;
}

function tick(now: number): void {
  frame = null;
  if (lastFrame === null) lastFrame = now;
  const elapsed = now - lastFrame;
  if (elapsed >= 1000 / 30) {
    animator.advance(Math.min(elapsed / 1000, 0.1));
    svg.value = animator.svg(id);
    lastFrame = now;
  }
  frame = requestAnimationFrame(tick);
}

function synchronize(): void {
  stop();
  animator = createCharacterAnimator(props);
  const still = !props.animated || reducedMotion?.matches;
  // A paused state still shows its expression or morph, rather than its neutral first frame.
  if (still) animator.advance(1.5);
  svg.value = animator.svg(id);
  visibilityChanged();
}

function visibilityChanged(): void {
  if (!mounted || !inViewport || document.hidden || !props.animated || reducedMotion?.matches) stop();
  else if (frame === null) frame = requestAnimationFrame(tick);
}

function gesture(name: CharacterGesture): void {
  if (!props.animated || reducedMotion?.matches) return;
  animator.gesture(name);
}

function blink(): void {
  if (props.animated && !reducedMotion?.matches) animator.blink();
}

watch(() => [props.shape, props.state, props.expression, props.action, props.animated, props.fit], synchronize, { immediate: true });
onMounted(() => {
  mounted = true;
  reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)");
  reducedMotion.addEventListener("change", synchronize);
  document.addEventListener("visibilitychange", visibilityChanged);
  if (typeof IntersectionObserver === "function") {
    visibilityObserver = new IntersectionObserver(([entry]) => {
      inViewport = entry.isIntersecting;
      visibilityChanged();
    });
    visibilityObserver.observe(element.value!);
  } else inViewport = true;
  synchronize();
});
onBeforeUnmount(() => {
  mounted = false;
  stop();
  visibilityObserver?.disconnect();
  reducedMotion?.removeEventListener("change", synchronize);
  document.removeEventListener("visibilitychange", visibilityChanged);
});
defineExpose({ gesture, blink });
</script>

<style scoped>
.idle-character {
  display: inline-block;
  flex-shrink: 0;
  vertical-align: middle;
  line-height: 0;
  pointer-events: none;
}
.idle-character :deep(svg) {
  display: block;
  width: 100%;
  height: 100%;
  overflow: visible;
}
</style>
