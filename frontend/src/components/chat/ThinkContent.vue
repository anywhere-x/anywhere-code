<template>
  <!--
    Scroll state mirror: this scroll container reports its overflow through the scroll-state
    event ({overflowing, atTop, atBottom}); ThinkingBlock renders the fade masks from it. The
    state is also mirrored as [data-at-*] attributes for CSS/tests without locking class names.
  -->
  <div ref="root" class="think-content" :class="{ streaming }" :data-at-top="atTop" :data-at-bottom="atBottom">
    <slot />
  </div>
</template>

<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref, watch } from "vue";
import { createThinkPinScheduler } from "../../composables/thinkPinSchedule";

const props = defineProps<{
  /** Pin to the bottom only for the expanded thinking body; the collapsed preview is unaffected. */
  active: boolean;
  streaming?: boolean;
}>();

const emit = defineEmits<{
  /** Reported after every pin/scroll geometry sync; the parent renders the fade masks from it. */
  (e: "scroll-state", state: { overflowing: boolean; atTop: boolean; atBottom: boolean }): void;
}>();

const root = ref<HTMLElement | null>(null);
const atTop = ref(true);
const atBottom = ref(true);
let observer: MutationObserver | null = null;

/** Overflow-aware scroll state: drives the pin marker, the data attributes and the parent's fades. */
function syncScrollState(el: HTMLElement): void {
  const overflowing = el.scrollHeight - el.clientHeight > 2;
  const atBottomNow = el.scrollHeight - el.scrollTop - el.clientHeight <= 2;
  const atTopNow = el.scrollTop <= 2;
  el.classList.toggle("at-bottom", atBottomNow);
  atTop.value = atTopNow;
  atBottom.value = atBottomNow;
  emit("scroll-state", { overflowing, atTop: atTopNow, atBottom: atBottomNow });
}

const scheduler = createThinkPinScheduler(() => {
  const el = root.value;
  if (!el || !props.active) return;
  el.scrollTop = el.scrollHeight;
  syncScrollState(el);
});

/** User scrolling inside the body also moves the edge state (streaming pins it back on append). */
const onScroll = (): void => {
  const el = root.value;
  if (el) syncScrollState(el);
};

function unbind(): void {
  observer?.disconnect();
  observer = null;
  root.value?.removeEventListener("scroll", onScroll);
  scheduler.clear();
}

function bind(): void {
  unbind();
  const el = root.value;
  if (!el || !props.active) return;
  observer = new MutationObserver(() => scheduler.schedule());
  observer.observe(el, { childList: true, subtree: true, characterData: true });
  el.addEventListener("scroll", onScroll, { passive: true });
  scheduler.schedule();
}

onMounted(bind);
watch(() => props.active, (active) => {
  if (active) bind();
  else unbind();
});
onBeforeUnmount(unbind);
</script>

<style scoped>
.think-content {
  max-height: var(--size-50);
  padding: 0;
  overflow-y: auto;
  scroll-behavior: auto;
  font-size: 0.78125rem;
  line-height: 1.6;
  color: var(--color-text-tertiary, #9e978d);
  opacity: 0.55;
}
.think-content :deep(p) { margin: 0 0 var(--space-1); }
.think-content :deep(.markdown-body) { color: inherit; font-size: inherit; line-height: inherit; }
.think-content::-webkit-scrollbar { width: var(--size-0-75); }
.think-content::-webkit-scrollbar-thumb { background: rgba(148, 163, 184, 0.35); border-radius: var(--radius-2xs); }
</style>
