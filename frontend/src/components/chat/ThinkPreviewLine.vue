<template>
  <!--
    Collapsed thinking preview: **one line**. Two kinds of change take two paths:

    - more characters on the same line -> per-character interpolation (16ms, see streamUpdate);
    - switch to the last line (the model wrapped) -> **scene change + keep writing**: the old line
      slides up and out while the new one slides in from below, and the new line keeps emitting at
      the usual interpolation cadence. Same rhythm as the dispatch card swapping todos
      (`.sa-act-*`). Neither extreme is acceptable: landing the whole line at once looks like "the
      card rewrote itself", while starting from the empty string looks like "a flash cut, then
      growth".
  -->
  <span v-show="visible" class="think-preview-clip">
    <TransitionGroup tag="span" class="think-preview-track" name="think-line">
      <span :key="lineKey" :ref="setLineEl" class="think-preview">{{ displayed }}</span>
    </TransitionGroup>
  </span>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { pinThinkPreviewEnd } from "../../composables/useThinkPinScroll";
import { SMOOTH_RENDER_INTERVAL_MS } from "./streamUpdate";
import { planThinkPreviewUpdate, thinkPreviewTarget } from "./thinkPreview";

const props = defineProps<{
  text: string;
  /**Same as MarkdownRenderer: 16ms / 10% interpolation. */
  smooth?: boolean;
}>();

const el = ref<HTMLElement | null>(null);
const displayed = ref("");
/** Line-switch generation: incremented only on "switched to the last line" and used as the key of
 *  the scene-change animation. Characters on the same line leave it untouched — otherwise every
 *  16ms would trigger one leave/enter pair. */
const lineKey = ref(0);
let waitContent = "";
let interval: ReturnType<typeof setInterval> | null = null;

/** Function ref: the callback receives null when a leaving element unmounts, which is ignored here
 *  — `el` must always point at the **current line** so the horizontal tail follow
 *  (pinThinkPreviewEnd) tracks the new one. */
function setLineEl(node: unknown): void {
  if (node instanceof HTMLElement) el.value = node;
}

const target = computed(() => thinkPreviewTarget(props.text));
const visible = computed(() => Boolean(displayed.value || (props.smooth && target.value)));

function clearIntervalIfNeeded() {
  if (!interval) return;
  clearInterval(interval);
  interval = null;
}

function pinEnd() {
  pinThinkPreviewEnd(el.value);
}

function tick() {
  if (!waitContent) {
    clearIntervalIfNeeded();
    return;
  }
  const chars = Array.from(waitContent);
  const n = Math.ceil(chars.length * 0.1);
  displayed.value += chars.slice(0, n).join("");
  waitContent = chars.slice(n).join("");
  pinEnd();
}

function startTicks() {
  if (interval === null) interval = setInterval(tick, SMOOTH_RENDER_INTERVAL_MS);
}

function apply() {
  const next = target.value;
  if (!props.smooth) {
    clearIntervalIfNeeded();
    const prev = displayed.value;
    displayed.value = next;
    waitContent = "";
    // Whole-line replacement (not an extension of the same line) = a line switch, so it goes through the scene change too.
    if (prev && !next.startsWith(prev)) lineKey.value += 1;
    pinEnd();
    return;
  }
  const plan = planThinkPreviewUpdate(displayed.value, next);
  if (plan.kind === "restart") {
    // Line switch: scene-change animation + **keep writing while sliding**.
    // The whole line must not land at once — the new line would appear complete instantly and read
    // as "the card rewrote itself"; nor may it start from the empty string — an empty line enters,
    // which reads as a flash cut followed by growth.
    // Compromise: seed one frame of starting characters on entry, then emit the rest at the usual
    // interpolation cadence (about 200ms, in sync with the 0.24s slide).
    const chars = Array.from(plan.waitContent);
    const seedCount = Math.min(chars.length, Math.ceil(chars.length * 0.1) + 1);
    displayed.value = chars.slice(0, seedCount).join("");
    waitContent = chars.slice(seedCount).join("");
    lineKey.value += 1;
    if (waitContent) startTicks();
    else clearIntervalIfNeeded();
    pinEnd();
    return;
  }
  if (plan.flushNow != null) {
    displayed.value += plan.flushNow;
    waitContent = "";
    clearIntervalIfNeeded();
    pinEnd();
    return;
  }
  waitContent = plan.waitContent;
  if (waitContent) startTicks();
  else clearIntervalIfNeeded();
  pinEnd();
}

watch(() => [props.text, props.smooth] as const, apply);
onMounted(apply);
onBeforeUnmount(clearIntervalIfNeeded);
</script>

<style scoped>
/* Clipping box: one line tall with no horizontal scrolling (the horizontal tail follow happens per line), so the old line does not increase the height during a scene change. */
.think-preview-clip {
  display: block;
  flex: 1 1 auto;
  min-width: 0;
  height: var(--size-4-5);
  overflow: hidden;
}
/* Scene-change frame of reference: the leaving line is absolutely positioned here and takes no part in layout. */
.think-preview-track {
  display: block;
  position: relative;
  height: var(--size-4-5);
}
.think-preview {
  display: block;
  width: 100%;
  min-width: 0;
  height: var(--size-4-5);
  overflow-x: auto;
  overflow-y: hidden;
  white-space: nowrap;
  font-size: var(--font-size-xs);
  line-height: var(--font-size-xl);
  opacity: 0.7;
  scrollbar-width: none;
}
.think-preview::-webkit-scrollbar { display: none; }

/* Line-switch scene change: the old line moves up while the new one pushes in from below (0.24s each, the same curves as the dispatch card's secondary line). */
.think-line-enter-active,
.think-line-leave-active {
  transition:
    transform 0.24s cubic-bezier(0.33, 1, 0.68, 1),
    opacity 0.24s cubic-bezier(0.33, 1, 0.68, 1);
}
.think-line-enter-from {
  opacity: 0;
  transform: translateY(100%);
}
.think-line-leave-active {
  position: absolute;
  inset: 0;
}
.think-line-leave-to {
  opacity: 0;
  transform: translateY(-100%);
}
.think-line-move { transition: none; }
</style>
