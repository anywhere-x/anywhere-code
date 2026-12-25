<template>
  <section v-if="approvals.length" class="decision-panel" :aria-label="$t('chat.decision.panelAria')" :aria-busy="submitting">
    <header class="decision-header">
      <div class="decision-heading">
        <WaitingHourglass class="decision-icon" :active="interactive" />
        <strong>{{ approvals.length > 1 ? $t('chat.decision.confirmCount', { n: approvals.length }) : $t('chat.decision.confirmOne') }}</strong>
      </div>
      <div v-if="nearestDeadlineText || $slots['header-actions']" class="decision-header-end">
        <span v-if="nearestDeadlineText" class="decision-deadline-tag" :class="{ expired: anyExpired }">{{ nearestDeadlineText }}</span>
        <span v-if="$slots['header-actions']" class="decision-header-actions"><slot name="header-actions" /></span>
      </div>
    </header>
    <div class="decision-content">
      <article v-for="item in approvals" :key="item.blockId" class="decision-tool">
        <p class="decision-question">
          <span v-if="ownerLabelOf(item)" class="decision-owner">{{ ownerLabelOf(item) }}</span>
          {{ questionOf(item.request) }}
        </p>
        <button v-if="commandOf(item.request)" type="button" class="decision-command" :aria-label="$t('chat.shell.viewFullCommand')" @click="commandBlockId = item.blockId">
          <span class="decision-command-text">{{ commandOf(item.request).replace(/\s+/g, ' ') }}</span>
          <ChatIcon name="arrow-right" aria-hidden="true" />
        </button>
        <p v-if="whyOf(item.request)" class="decision-why">{{ whyOf(item.request) }}</p>
        <div v-if="approvals.length > 1" class="decision-item-actions">
          <button type="button" class="decision-item-btn reject" :disabled="submitting || acknowledged.has(item.blockId) || isExpired(item)" @click="answerOne(item, false)">{{ $t('chat.decision.deny') }}</button>
          <button type="button" class="decision-item-btn confirm" :disabled="submitting || acknowledged.has(item.blockId) || isExpired(item)" @click="answerOne(item, true)">{{ acknowledged.has(item.blockId) ? $t('chat.question.submitted') : $t('chat.decision.allow') }}</button>
        </div>
      </article>
    </div>
    <p v-if="error" class="decision-error" role="alert">{{ error }}</p>
    <footer class="decision-actions">
      <button type="button" class="decision-reject" :disabled="submitting || anyExpired || allAcknowledged" @click="answer(false)">
        {{ approvals.length > 1 ? $t('chat.decision.denyAll') : $t('chat.decision.deny') }} <kbd>Esc</kbd>
      </button>
      <button type="button" class="decision-confirm" :disabled="submitting || anyExpired || allAcknowledged" @click="answer(true)">
        {{ submitting ? $t('chat.decision.submitting') : allAcknowledged ? $t('chat.question.submitted') : approvals.length > 1 ? $t('chat.decision.allowAll') : $t('chat.decision.allow') }}
      </button>
    </footer>
  </section>
  <ElDialog v-model="commandDialogVisible" :title="$t('chat.shell.command')" width="min(760px, calc(100vw - 32px))" append-to-body destroy-on-close>
    <pre class="decision-command-detail">{{ selectedCommand }}</pre>
  </ElDialog>
</template>

<script setup lang="ts">
/**
 * **what needs deciding** (a one-sentence question phrased from the engine's structured question: a
 * closed kind plus its variables, e.g. "allow writing to xxx?") and **why it needs deciding** (the
 * sentence of the verdict layer's basis code, e.g. "the path is outside the workspace").
 * The verdict model's internal fields (verdict/presence/attitude/redline) are never shown.
 *
 * Data: the `docs.pending` snapshot (PendingView, kind=approval); the engine sends the structured
 * request itself, so the panel no longer correlates the timeline by callId.
 */
import { computed, onMounted, onUnmounted, ref, watch } from "vue";
import { ElDialog } from "element-plus/es/components/index.mjs";

import ChatIcon from "./ChatIcon.vue";
import WaitingHourglass from "./toolcards/WaitingHourglass.vue";
import { commandOf, questionOf, whyOf } from "./decisionCopy";
import { serverNow } from "../../utils/serverClock";

import type { PendingView } from "../../services/timeline/viewTypes";
import { t } from "../../composables/useLocale";

const props = withDefaults(defineProps<{
  /** Snapshot of pending items (the caller already filtered it by observation identity). */
  pending: PendingView[];
  /** The item supplies the block identity for approval and the owning agent for display. */
  onAnswer: (blockId: string, approved: boolean, agentId: string | null) => Promise<void>;
  /** The main agent's own id: a pending item whose agentId differs belongs to a subagent. */
  selfAgentId: string;
  /** Hidden hosts keep this instance mounted but disable its global keyboard shortcut. */
  interactive?: boolean;
}>(), { interactive: true });

const submitting = ref(false);
const error = ref("");
const acknowledged = ref(new Set<string>());
watch(() => props.pending, items => {
  const ids = new Set(items.map(item => item.blockId));
  acknowledged.value = new Set([...acknowledged.value].filter(id => ids.has(id)));
});
const allAcknowledged = computed(() => approvals.value.every(item => acknowledged.value.has(item.blockId)));

/** Show approvals only (wait means waiting for the product to produce a result, which is not answered here). */
const approvals = computed(() => props.pending.filter((item) => item.kind === "approval"));
const commandBlockId = ref<string | null>(null);
const selectedCommand = computed(() => {
  if (!props.interactive) return "";
  return commandOf(approvals.value.find(item => item.blockId === commandBlockId.value)?.request ?? null);
});
const commandDialogVisible = computed({
  get: () => !!selectedCommand.value,
  set: (visible: boolean) => { if (!visible) commandBlockId.value = null; },
});
watch([() => props.interactive, () => props.pending], () => {
  if (!props.interactive || !approvals.value.some(item => item.blockId === commandBlockId.value)) commandBlockId.value = null;
});

function isExpired(item: PendingView): boolean {
  return !!item.deadline && item.deadline <= nowSec.value;
}

/** Per-second ticking: while the panel is present it advances once a second so the countdown updates live
 * (items without a deadline show nothing, and no ticker is started for them — it starts only with an approval
 * item and stops on answer when the component unmounts). */
// Server clock (serverClock): the deadline is an engine/backend timestamp, and local clock drift would
// misalign the countdown — corrected with serverNow() (before the first sample it equals local time, which is
// harmless).
const nowSec = ref(Math.floor(serverNow() / 1000));
let ticker: ReturnType<typeof setInterval> | null = null;
onMounted(() => {
  ticker = setInterval(() => { nowSec.value = Math.floor(serverNow() / 1000); }, 1000);
});
onUnmounted(() => { if (ticker) clearInterval(ticker); });

/** Deadline countdown (the engine deadline, epoch seconds): remaining time before the timeout and "timed out"
 * after it (the engine settles per A-03; buttons are disabled to prevent invalid submissions).
 * It reads nowSec rather than Date.now() — the per-second ref drives the re-render that keeps the countdown
 * moving. */
function remainingOf(item: PendingView): string {
  if (!item.deadline) return "";
  const left = Math.floor(item.deadline - nowSec.value);
  if (left <= 0) return t("chat.decision.timedOut");
  if (left > 3600) {
    const h = Math.floor(left / 3600);
    const m = Math.ceil((left % 3600) / 60);
    return m ? `${h}h ${m}m` : `${h}h`;
  }
  if (left > 60) return `${Math.floor(left / 60)}m ${left % 60}s`;
  return `${left}s`;
}
const anyExpired = computed(() =>
  approvals.value.some((item) => item.deadline && item.deadline <= nowSec.value));

/** Countdown at the right of the big heading: with several items it shows the soonest deadline (that one constrains the overall button). */
const nearestDeadlineText = computed(() => {
  const withDeadline = approvals.value.filter((item) => item.deadline);
  if (!withDeadline.length) return "";
  const nearest = withDeadline.reduce((a, b) =>
    (a.deadline ?? Infinity) <= (b.deadline ?? Infinity) ? a : b);
  return remainingOf(nearest);
});

/** Single answer: routed by this item's own ownership. */
async function answerOne(item: PendingView, approved: boolean): Promise<void> {
  if (submitting.value || acknowledged.value.has(item.blockId) || isExpired(item)) return;
  submitting.value = true;
  error.value = "";
  try {
    await props.onAnswer(item.blockId, approved, item.agentId);
    acknowledged.value.add(item.blockId);
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : t("chat.question.submitFailed");
  } finally {
    submitting.value = false;
  }
}

/** Keep successful acknowledgements disabled until the authoritative pending snapshot removes them. */
async function answer(approved: boolean): Promise<void> {
  if (submitting.value || anyExpired.value) return;
  const items = approvals.value.filter(item => !acknowledged.value.has(item.blockId));
  submitting.value = true;
  error.value = "";
  try {
    for (const item of items) {
      await props.onAnswer(item.blockId, approved, item.agentId);
      acknowledged.value.add(item.blockId);
    }
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : t("chat.question.submitFailed");
  } finally {
    submitting.value = false;
  }
}

/** Identity badge: subagent items show "subagent"; the main agent's own items are unmarked (the default context). */
function ownerLabelOf(item: PendingView): string {
  if (!item.agentId || item.agentId === props.selfAgentId) return "";
  return t("chat.decision.subagent");
}

function onRejectKey(event: KeyboardEvent): void {
  if (props.interactive === false || commandDialogVisible.value || !approvals.value.length || anyExpired.value) return;
  if (event.key !== 'Escape' || event.repeat || event.defaultPrevented || event.isComposing || submitting.value) return;
  const target = event.target instanceof Element ? event.target : document.activeElement;
  if (target?.closest('[role="dialog"], input, textarea, select, [role="textbox"]') || target instanceof HTMLElement && target.isContentEditable) return;
  event.preventDefault();
  void answer(false);
}
onMounted(() => window.addEventListener('keydown', onRejectKey));
onUnmounted(() => window.removeEventListener('keydown', onRejectKey));
</script>

<style scoped>
.decision-panel { display: flex; flex-direction: column; flex: 0 0 auto; min-height: 0; width: 100%; max-width: var(--composer-max, 720px); max-height: max(180px, min(52vh, 520px, var(--pending-group-height, 52vh))); margin: 0 auto var(--space-2); box-sizing: border-box; overflow: hidden; border: 1px solid var(--color-border); border-radius: 22px; background: var(--color-bg-primary); box-shadow: 0 8px 22px rgb(0 0 0 / 6%); font-size: var(--font-size-sm); line-height: 1.6; }
.decision-header { display: flex; flex: none; gap: 8px; align-items: center; padding: 16px 18px 4px; }
.decision-header-end { margin-left: auto; display: inline-flex; align-items: center; gap: 12px; flex: none; }
.decision-header-actions { display: inline-flex; flex: none; }
.decision-heading { display: flex; min-width: 0; align-items: center; gap: var(--space-1); color: var(--color-text-secondary); }
.decision-heading strong { min-width: 0; font-size: var(--font-size-xs); font-weight: 500; line-height: var(--size-4); overflow-wrap: anywhere; }
.decision-icon { width: var(--size-4); height: var(--size-4); flex: none; }
.decision-content { flex: 0 1 auto; min-height: 48px; overflow-y: auto; overscroll-behavior: contain; padding: 8px 18px; }
.decision-tool { margin: 0; padding: 12px 0; border-bottom: 1px solid var(--color-border); }
.decision-tool:first-child { padding-top: 0; }
.decision-tool:last-child { border-bottom: 0; padding-bottom: 0; }
.decision-deadline-tag { flex: none; font-size: var(--font-size-xs); font-variant-numeric: tabular-nums; color: var(--color-text-tertiary); }
.decision-deadline-tag.expired, .decision-error { color: var(--color-error, #c0504d); }
.decision-question { white-space: pre-line; margin: 0; color: var(--color-text-primary); overflow-wrap: anywhere; }
.decision-owner { display: inline-block; margin-right: 6px; padding: 1px 6px; border-radius: 5px; font-size: var(--font-size-xs); color: var(--color-text-secondary); background: var(--color-bg-secondary); }
.decision-command { display: flex; align-items: center; gap: 8px; width: 100%; min-width: 0; margin: 6px 0; padding: 4px 0; border: 0; background: transparent; color: var(--color-text-secondary); text-align: left; cursor: pointer; font: var(--font-size-xs)/1.6 var(--font-mono, monospace); }
.decision-command-text { min-width: 0; flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.decision-command :deep(.chat-icon) { flex: none; width: 14px; height: 14px; }
.decision-command-detail { margin: 0; max-height: 65vh; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--color-text-primary); font: var(--font-size-sm)/1.6 var(--font-mono, monospace); }
.decision-why { margin: 6px 0 0; color: var(--color-text-tertiary); font-size: var(--font-size-xs); overflow-wrap: anywhere; }
.decision-item-actions, .decision-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 8px; }
.decision-item-actions { margin-top: 10px; }
.decision-actions { flex: none; padding: 12px 18px 16px; }
.decision-item-btn, .decision-reject, .decision-confirm { min-height: 32px; padding: 4px 14px; border: 1px solid var(--color-border); border-radius: 999px; background: transparent; color: var(--color-text-primary); font: inherit; font-size: var(--font-size-sm); cursor: pointer; }
.decision-item-btn.confirm, .decision-confirm { border-color: transparent; background: var(--color-text-primary); color: var(--color-bg-primary); }
button:hover:not(:disabled) { filter: brightness(.94); }
button:focus-visible { outline: 2px solid var(--color-primary); outline-offset: 2px; }
button:disabled { opacity: .5; cursor: default; }
.decision-reject kbd { margin-left: 6px; font: var(--font-size-xs)/1 var(--font-mono, monospace); opacity: .5; }
.decision-error { flex: none; margin: 4px 18px; max-height: 4em; overflow: auto; overflow-wrap: anywhere; }
@media (max-width: 520px), (pointer: coarse) { .decision-actions > button { flex: 1; min-height: 44px; } .decision-item-btn { min-height: 44px; } .decision-reject kbd { display: none; } }
</style>
