<template>
  <!-- Only the minimized chip participates in the composer-panels row. -->
  <button
    v-if="minimized && count"
    type="button"
    class="pending-chip"
    :title="t('chat.pendingRequests.countTitle', { n: count })"
    :aria-label="t('chat.pendingRequests.expand')"
    @click="emit('update:minimized', false)"
  >
    <ChatIcon class="pending-chip-icon" name="ask-user" />
    <span class="pending-chip-count">{{ count }}</span>
  </button>

  <Teleport to="body">
    <!-- Keep both child instances alive while pending, including while minimized or unanchored. -->
    <section
      v-if="count"
      v-show="!minimized && cardStyle"
      class="pending-panel"
      :class="{ 'pending-panel-multiple': groupCount > 1 }"
      :aria-label="t('chat.pendingRequests.panelAria')"
      :style="cardStyle ?? undefined"
    >
      <div class="pending-panel-body">
        <DecisionPanel :pending="pending" :on-answer="onAnswerApproval" :self-agent-id="selfAgentId" :interactive="!minimized && Boolean(cardStyle)">
          <template #header-actions>
            <button type="button" class="pending-panel-minimize" :title="t('chat.pendingRequests.minimize')" :aria-label="t('chat.pendingRequests.minimize')" @click="emit('update:minimized', true)"><Minus /></button>
          </template>
        </DecisionPanel>
        <QuestionPanel :pending="pending" :on-environment="onEnvironment" :on-answer="onAnswerQuestion">
          <template v-if="!pending.some(item => item.kind === 'approval')" #header-actions>
            <button type="button" class="pending-panel-minimize" :title="t('chat.pendingRequests.minimize')" :aria-label="t('chat.pendingRequests.minimize')" @click="emit('update:minimized', true)"><Minus /></button>
          </template>
        </QuestionPanel>
      </div>
    </section>
  </Teleport>
</template>

<script setup lang="ts">
/**
 * Floating "pending requests" panel: the approval (DecisionPanel) and question (QuestionPanel)
 * panels merged into one card floating above the composer, minimizable into a small chip in the
 * composer-panels row.
 *
 * Form logic stays inside the two child panels; this component only merges them into one frame
 * and owns the minimized/expanded chrome. The minimized state is the parent's (v-model), so the
 * parent can decide where the chip sits in the layout; when pending empties out and later refills
 * the parent-side state is reset here to expanded.
 */
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { CSSProperties } from "vue";

import ChatIcon from "./ChatIcon.vue";
import { Minus } from "../../icons/element";
import DecisionPanel from "./DecisionPanel.vue";
import QuestionPanel from "./QuestionPanel.vue";
import { t } from "../../composables/useLocale";

import type { PendingView } from "../../services/timeline/viewTypes";

const props = withDefaults(defineProps<{
  /** Snapshot of pending items (already filtered by observation identity). */
  pending: PendingView[];
  /** Approve/deny an approval item (same signature as ChatView's answerApproval). */
  onAnswerApproval: (blockId: string, approved: boolean, agentId: string | null) => Promise<void>;
  /** Answer a question item (same signature as ChatView's answerQuestion). */
  onEnvironment: (blockId: string, values: Record<string, string>) => Promise<void>;
  onAnswerQuestion: (blockId: string, content: string, outcome: "resolved" | "cancelled", agentId: string | null) => Promise<void>;
  /** The main agent's own id (passed through to DecisionPanel for subagent labelling). */
  selfAgentId: string;
  /** Minimized state (v-model): true renders only the chip, false the floating card. */
  minimized?: boolean;
  /**
   * The input-area element the expanded card floats above. Passed by the host so the teleported
   * card can track the input's top edge (it is teleported to body to escape the composer's
   * overflow clip, so it needs an explicit anchor instead of CSS bottom:100%).
   */
  anchorEl?: HTMLElement | null;
  /** Chat content bounds, excluding the title bar and neighboring columns. */
  boundaryEl?: HTMLElement | null;
}>(), {
  minimized: false,
});

const emit = defineEmits<{ "update:minimized": [value: boolean] }>();

/** Total number of actionable items (approvals + questions); drives the badge and empty state. */
const count = computed(() =>
  props.pending.filter((item) =>
    item.kind === "approval" || (item.kind === "wait" && item.blockKind === "question")).length);

/** A mixed card gives each independently scrolling child a share of the available height. */
const groupCount = computed(() =>
  Number(props.pending.some(item => item.kind === "approval"))
  + Number(props.pending.some(item => item.kind === "wait" && item.blockKind === "question")));

watch(count, (value, previous) => {
  if (value > 0 && !previous) emit("update:minimized", false);
}, { immediate: true });

const cardStyle = ref<CSSProperties | null>(null);
let frame: number | null = null;
let stopTracking: (() => void) | null = null;

function syncAnchor(): void {
  const anchor = props.anchorEl;
  if (!anchor?.isConnected || (props.boundaryEl && !props.boundaryEl.isConnected)) {
    cardStyle.value = null;
    return;
  }
  const rect = anchor.getBoundingClientRect();
  const boundary = props.boundaryEl?.getBoundingClientRect();
  const style = window.getComputedStyle(anchor);
  const insetLeft = parseFloat(style.paddingLeft) + parseFloat(style.borderLeftWidth);
  const insetRight = parseFloat(style.paddingRight) + parseFloat(style.borderRightWidth);
  const left = Math.max(8, boundary?.left ?? 0, rect.left + insetLeft);
  const right = Math.min(window.innerWidth - 8, boundary?.right ?? window.innerWidth, rect.right - insetRight);
  const top = Math.max(8, (boundary?.top ?? 0) + 8);
  const bottomEdge = Math.min(rect.top - 8, (boundary?.bottom ?? window.innerHeight) - 8, window.innerHeight - 8);
  const height = Math.min(window.innerHeight * 0.46, bottomEdge - top);
  if (rect.width <= 0 || rect.height <= 0 || right <= left || height <= 0) {
    cardStyle.value = null;
    return;
  }
  // Teleport loses ancestor-scoped custom properties. Carry the composer's width limit with it.
  const composerMax = style.getPropertyValue("--composer-max").trim();
  cardStyle.value = {
    left: `${(left + right) / 2}px`,
    width: `${right - left}px`,
    maxWidth: composerMax || `${right - left}px`,
    bottom: `${window.innerHeight - bottomEdge}px`,
    "--pending-panel-height": `${height}px`,
    // A short host scrolls around usable groups instead of shrinking away their fixed controls.
    "--pending-group-height": `${Math.max(180, (height - 2) / Math.max(1, groupCount.value))}px`,
  };
}

function scheduleAnchor(): void {
  if (frame !== null) return;
  frame = window.requestAnimationFrame(() => {
    frame = null;
    syncAnchor();
  });
}

function trackAnchor(): void {
  stopTracking?.();
  cardStyle.value = null;
  const anchor = props.anchorEl;
  if (!anchor) return;
  const observer = new ResizeObserver(scheduleAnchor);
  observer.observe(anchor);
  if (props.boundaryEl && props.boundaryEl !== anchor) observer.observe(props.boundaryEl);
  window.addEventListener("resize", scheduleAnchor);
  // Capture scroll from every ancestor, including nested scrolling chat containers.
  window.addEventListener("scroll", scheduleAnchor, true);
  stopTracking = () => {
    observer.disconnect();
    window.removeEventListener("resize", scheduleAnchor);
    window.removeEventListener("scroll", scheduleAnchor, true);
    if (frame !== null) window.cancelAnimationFrame(frame);
    frame = null;
    stopTracking = null;
  };
  scheduleAnchor();
}

watch(() => [props.anchorEl, props.boundaryEl], trackAnchor, { flush: "post" });
watch(() => [count.value, groupCount.value, props.minimized], scheduleAnchor, { flush: "post" });
onMounted(trackAnchor);
onBeforeUnmount(() => {
  stopTracking?.();
  if (frame !== null) window.cancelAnimationFrame(frame);
});
</script>

<style scoped>
/* A pending human response deserves a visible, compact marker in the panel row. */
.pending-chip {
  display: flex;
  flex: 0 0 auto;
  align-items: center;
  justify-content: center;
  gap: var(--space-1-25);
  min-width: var(--size-8);
  height: var(--size-8);
  padding: 0 var(--space-2);
  box-sizing: border-box;
  border: 1px solid color-mix(in srgb, var(--color-primary, #3d7a6e) 60%, var(--color-border));
  border-radius: var(--radius-button);
  background: color-mix(in srgb, var(--color-primary, #3d7a6e) 14%, var(--color-bg-primary));
  color: var(--color-primary, #3d7a6e);
  box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--color-primary, #3d7a6e) 8%, transparent);
  cursor: pointer;
  font: inherit;
}
.pending-chip:hover { background: color-mix(in srgb, var(--color-primary, #3d7a6e) 22%, var(--color-bg-primary)); }
.pending-chip:focus-visible { outline: 2px solid var(--color-primary, #3d7a6e); outline-offset: 2px; }
.pending-chip-icon {
  flex-shrink: 0;
  width: var(--size-4-5);
  height: var(--size-4-5);
  color: inherit;
  border-radius: 50%;
  filter: drop-shadow(0 0 2px color-mix(in srgb, currentColor 45%, transparent));
  animation: pending-response-breathe 2.4s ease-in-out infinite;
}
.pending-chip:hover .pending-chip-icon,
.pending-chip:focus-visible .pending-chip-icon { animation: none; }
@keyframes pending-response-breathe {
  0%, 100% {
    opacity: 1;
    filter: drop-shadow(0 0 4px color-mix(in srgb, currentColor 75%, transparent));
  }
  50% {
    opacity: 0.35;
    filter: drop-shadow(0 0 1px color-mix(in srgb, currentColor 20%, transparent));
  }
}
@media (prefers-reduced-motion: reduce) {
  .pending-chip-icon { animation: none; }
}
/* Count badge: primary pill + tabular digits, same as SubagentEntryChip's .subagent-count. */
.pending-chip-count {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: var(--size-4-5);
  height: var(--size-4-5);
  padding: 0 var(--space-1-5);
  border: 1px solid color-mix(in srgb, var(--color-primary, #3d7a6e) 22%, transparent);
  border-radius: var(--radius-full);
  background: color-mix(in srgb, var(--color-primary, #3d7a6e) 12%, transparent);
  color: var(--color-primary, #3d7a6e);
  font-size: var(--font-size-xxs);
  font-weight: 800;
  font-variant-numeric: tabular-nums;
  line-height: 1;
  white-space: nowrap;
}

/* Fixed viewport coordinates escape composer overflow without occupying the panel row. */
.pending-panel {
  position: fixed;
  transform: translateX(-50%);
  z-index: 20;
  display: flex;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  max-height: var(--pending-panel-height);
  margin: 0;
  box-sizing: border-box;
  border: 1px solid var(--color-border);
  border-radius: 22px;
  background: var(--color-bg-primary);
  box-shadow: 0 8px 22px rgba(0, 0, 0, 0.06);
  /* Clip square child backgrounds inside the rounded frame, without clipping the frame's shadow. */
  overflow: hidden;
}
/* The host supplies one minimize action in the first visible group's header flow. */
.pending-panel-minimize {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 28px;
  min-height: 28px;
  padding: 0;
  border: 0;
  border-radius: 6px;
  background: transparent;
  color: var(--color-text-secondary);
  cursor: pointer;
}
.pending-panel-minimize:hover { background: var(--color-bg-hover, var(--color-bg-secondary)); }
.pending-panel-minimize:focus-visible { outline: 2px solid var(--color-primary); outline-offset: 2px; }
.pending-panel-minimize :deep(svg) { width: 16px; height: 16px; }
@media (max-width: 520px), (pointer: coarse) { .pending-panel-minimize { min-width: 44px; min-height: 44px; } }
/* Normally only child fields/content scroll. A short host scrolls whole usable groups as a fallback. */
.pending-panel-body {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  max-height: calc(var(--pending-panel-height) - 2px);
  border-radius: inherit;
  overflow-y: auto;
  overscroll-behavior: contain;
}
.pending-panel-body :deep(.decision-panel),
.pending-panel-body :deep(.question-panel) {
  display: flex;
  flex-direction: column;
  flex: 0 0 auto;
  width: 100%;
  min-width: 0;
  min-height: 0;
  max-width: none;
  max-height: var(--pending-group-height);
  margin: 0;
  border: 0;
  border-radius: inherit;
  box-shadow: none;
}
.pending-panel-body :deep(.decision-panel + .question-panel),
.pending-panel-body :deep(.question-panel + .decision-panel) { border-top: 1px solid var(--color-border); }
</style>
