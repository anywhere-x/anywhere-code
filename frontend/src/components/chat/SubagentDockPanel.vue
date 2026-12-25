<template>
  <div class="sa-panel">
    <!-- Whole panel is one card; the list cards inside use the secondary background so the levels stay readable. -->
    <div class="sa-card-shell">
      <!-- Details view: returning to the list clears the same selection the workbench restores. -->
      <SubagentDetailPanel
        v-if="selected && active"
        :key="selected.childAgentId || selected.id"
        :subagent="selected"
        :child-agent-id="selected.childAgentId || undefined"
        :session-id="sessionId || undefined"
        :current-device-id="currentDeviceId"
        :stop-pending="!!selected.childAgentId && stoppingIds.includes(selected.childAgentId)"
        @back="focus = null"
        @stop="(id) => emit('stop', id)"
        @open-process="(process) => emit('openProcess', process)"
        @open-processes="(agentId) => emit('openProcesses', agentId)"
      />
      <div v-else class="sa-list-view">
      <!-- Both groups are "one card + row entries" with thin dividers between rows.
           An in-progress row has two segments: the first line (identity · task · elapsed · stop) / the second line
           (what it is doing right now).
           Stop and elapsed both belong to "the run state of this entry" and sit on the first line together with the
           task name; the second line keeps only the action copy that changes, animated up/down when the item switches. -->
      <section class="sa-section">
        <header class="sa-section-head">
          <span>{{ $t('chat.subagent.runningSection') }}</span>
          <span class="sa-count">{{ runningItems.length }}</span>
        </header>
        <p v-if="!runningItems.length" class="sa-empty">{{ $t('chat.subagent.noRunning') }}</p>
        <div v-else class="sa-card">
          <div v-for="item in runningItems" :key="item.dispatch_id" class="sa-run-row">
            <button type="button" class="sa-run-main" @click="openRunning(item)">
              <AgentAvatar class="sa-list-avatar" :avatar="runningDisplay(item).avatar" :state="item.awaits_product ? 'waiting' : 'working'" :size="36" />
              <span class="sa-run-head">
                <span class="sa-agent-kind" :class="`is-${item.agent_kind || 'custom'}`" :title="runningDisplay(item).label">{{ runningDisplay(item).label }}</span>
                <span class="sa-run-title" :title="item.task || item.child_agent_id">{{ item.task || item.child_agent_id }}</span>
                <!-- A normal run stays unmarked: the pill appears only when this subagent has a pending item waiting for you. -->
                <span
                  v-if="runningState(item).marker"
                  class="sa-state"
                  :class="runningState(item).cls"
                >{{ runningState(item).label }}</span>
                <span
                  v-if="runningElapsed(item)"
                  class="sa-run-elapsed"
                  :title="$t('chat.subagent.runningForTitle', { elapsed: runningElapsed(item), start: runningStartTitle(item) })"
                >{{ $t('chat.subagent.runningFor', { elapsed: runningElapsed(item) }) }}</span>
              </span>
              <!-- Secondary activity copy: when the todo item switches, the old sentence slides up and out and the new one
                   slides in from below (the same translation language as the exploration group slots). Text only — the
                   state is expressed by the shine, and no status icon is drawn any more. -->
              <span class="sa-act-clip">
                <TransitionGroup tag="span" class="sa-act-track" name="sa-act">
                  <span
                    :key="runningActivity(item)"
                    class="sa-run-activity"
                    :title="runningActivity(item)"
                    v-scan="isWorking(item)"
                  >{{ runningActivity(item) }}</span>
                </TransitionGroup>
              </span>
            </button>
            <!-- Stop sits flush right on the first line (the same line as "elapsed"), not centred across both lines. -->
            <button
              type="button"
              class="sa-run-stop"
              :disabled="stoppingIds.includes(item.child_agent_id)"
              @click="emit('stop', item.child_agent_id)"
            >{{ stoppingIds.includes(item.child_agent_id) ? $t('chat.subagent.stopping') : $t('chat.subagent.stop') }}</button>
          </div>
        </div>
      </section>
      <section class="sa-section">
        <header class="sa-section-head">
          <span>{{ $t('chat.subagent.finishedSection') }}</span>
          <span class="sa-count">{{ finished.length }}</span>
        </header>
        <p v-if="!finished.length" class="sa-empty">{{ $t('chat.subagent.noFinished') }}</p>
        <template v-else>
          <div class="sa-card">
            <button
              v-for="item in visibleFinished"
              :key="item.dispatchId"
              type="button"
              class="sa-fin-row"
              @click="openFinished(item)"
            >
              <AgentAvatar class="sa-list-avatar" :avatar="finishedDisplay(item).avatar" :state="item.state === 'completed' ? 'finished' : item.state === 'failed' ? 'failed' : 'stopped'" :size="36" :animated="false" />
              <span class="sa-fin-head">
                <span class="sa-agent-kind" :class="`is-${item.agentKind}`" :title="finishedDisplay(item).label">{{ finishedDisplay(item).label }}</span>
                <span class="sa-fin-title" :title="item.task || item.childAgentId">{{ item.task || item.childAgentId }}</span>
                <!-- A normal completion stays unmarked (the group already says so); failure/stopped must be recognizable at a glance. -->
                <span
                  v-if="item.state !== 'completed'"
                  class="sa-state"
                  :class="`is-${item.state}`"
                >{{ finishedStatusLabel(item.state) }}</span>
                <!-- Duration/instant both read the engine-sent started_at / finished_at (the most recent execution), and
                     either may be missing (never ran / legacy frame): when missing, the whole segment is hidden — no
                     placeholder row, and no local time borrowed to fill the readout. -->
                <span v-if="finishedMeta(item)" class="sa-fin-meta">{{ finishedMeta(item) }}</span>
              </span>
              <!-- Result summary: the result body (a failure note when failed), single-line ellipsis, overlong content goes to the details. -->
              <span
                v-if="finishedSummary(item)"
                class="sa-fin-summary"
                :class="{ 'is-error': item.state === 'failed' }"
                :title="finishedSummary(item)"
              >{{ finishedSummary(item) }}</span>
            </button>
          </div>
          <button
            v-if="finished.length > visibleFinished.length"
            type="button"
            class="sa-more"
            @click="showAllFinished = true"
          >{{ $t('chat.subagent.showMore', { n: finished.length - visibleFinished.length }) }}</button>
        </template>
        <button
          v-if="hasMoreSubagents && finished.length === visibleFinished.length"
          type="button"
          class="sa-more"
          :disabled="loadingSubagents"
          @click="emit('loadMore')"
        >{{ $t(loadingSubagents ? 'chat.subagent.loadingMore' : 'chat.subagent.loadMore') }}</button>
      </section>
      <section v-if="inheritedSubagents.length" class="sa-section">
        <header class="sa-section-head">
          <span>{{ $t('chat.subagent.inheritedSection') }}</span>
          <span class="sa-count">{{ inheritedSubagents.length }}</span>
        </header>
        <div class="sa-card">
          <InheritedSubagentRow v-for="item in inheritedSubagents" :key="`${item.sourceSessionId}:${item.agentId}`" :reference="item" @open="emit('openInherited', $event)" />
        </div>
      </section>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * The "subagents" panel on the right: list views of the in-progress and finished subagents plus the detail view of a
 * single subagent, with the top-left returning to the list.
 *
 * Fact sources (current engine):
 * - in progress = the active list passed in by the host (the rows of the `docs.subagents` snapshot that are "alive",
 *   see the boundary criterion in `activeSubagentProjection.ts`);
 * - finished = the "idle with an outcome" rows of the same snapshot (`finishedSubagents`, derived by the host and
 *   passed in). The old engine's `/sessions/subagents/finished` endpoint and paging cursor do not exist in the new
 *   engine, so this panel no longer fetches by itself and has no loading/failure states or "load earlier" entry — the
 *   data follows the snapshot, and only the pure presentational batching ("show N more") stays local.
 *
 * The focus model stores only stable child/call identity in the session workbench. Lists and detail metadata
 * are projected afresh from the current directory, while the child timeline owns its runtime state.
 *
 * Pending items carry the child identity for display. An answer identifies the session and the block.
 */
import { subagentsCache } from '../../caches/resources';
import { subagentDefinitionDisplay } from '../../utils/subagentDisplay';
import AgentAvatar from '../common/AgentAvatar.vue';
import InheritedSubagentRow from './InheritedSubagentRow.vue';
import type { InheritedSubagentView } from '../../services/timeline/viewTypes';
import { computed, ref, watch } from "vue";
import "./subagentCardRow.css";
import type { ActiveProcessItem, ActiveSubagentItem } from "../../api";
import SubagentDetailPanel from "./SubagentDetailPanel.vue";
import {
  runningWorkingText,
  previewLine,
  runningActivityLine,
  finishedStatusLabel,
  finishedItemTime,
  resolveSubagentTarget,
  type FinishedSubagentItem,
  type SubagentTarget,
} from "./subagentView";
import { formatElapsed, formatRelativeTime } from "../../utils/relativeTime";
import { useNowTick } from "../../composables/useNowTick";
import { t } from "../../composables/useLocale";

/**Rows shown by default in the finished group; the rest expand via "show N more". */
const FINISHED_PAGE_SIZE = 10;
/**Hard cap of the secondary summary (characters): the secondary line holds one sentence, and overlong content goes to the details. */
const FINISHED_SUMMARY_MAX = 120;

const props = withDefaults(defineProps<{
  sessionId?: string | null;
  /**Panel visible (not collapsed and this tab active): the child timeline in the details is mounted only while visible. */
  active: boolean;
  /**Active subagent list (derived by the host from the snapshot). */
  activeSubagents: ActiveSubagentItem[];
  /**Finished subagent list (derived by the host from the same snapshot). */
  finishedSubagents?: FinishedSubagentItem[];
  hasMoreSubagents?: boolean;
  loadingSubagents?: boolean;
  inheritedSubagents?: InheritedSubagentView[];
  /** Explicit list command, including repeated requests after a row opened details locally. */
  listRequest?: number;
  currentDeviceId?: string;
  /**Subagent identities with a stop in flight (held by the host): their row's stop button shows "stopping" and is disabled. */
  stoppingIds?: string[];
}>(), {
  finishedSubagents: () => [],
  inheritedSubagents: () => [],
  stoppingIds: () => [],
});
const emit = defineEmits<{
  /**Stop one subagent: it only emits an event and the real call lives in the host (ChatView -> useSubagents). */
  stop: [childAgentId: string];
  loadMore: [];
  openProcess: [process: ActiveProcessItem];
  openProcesses: [agentId: string];
  openInherited: [reference: InheritedSubagentView];
}>();

/** The workbench owns durable selection; a standalone panel may still use the same model locally. */
const focus = defineModel<SubagentTarget | null>("focus", { default: null });
const selected = computed(() => focus.value
  ? resolveSubagentTarget(focus.value, props.activeSubagents, props.finishedSubagents) : null);
const showAllFinished = ref(false);
watch(() => props.listRequest, () => { focus.value = null; });

// Avatars receive resolved configs; warm the shared catalogue when this surface is opened.
watch(() => props.active, (active) => {
  if (active) void subagentsCache.get().catch(() => {});
}, { immediate: true });

/** The snapshot projection orders active rows by latest start and finished rows by latest finish. */
const finished = computed(() => props.finishedSubagents);
const runningItems = computed(() => props.activeSubagents);
const visibleFinished = computed(() =>
  showAllFinished.value ? finished.value : finished.value.slice(0, FINISHED_PAGE_SIZE),
);
watch(() => props.sessionId, () => { showAllFinished.value = false; });
watch(focus, () => { showAllFinished.value = false; });

// Bind a provisional parent call once its exact child arrives. No task-text matching or old display
// snapshot is retained, and subsequent runs stay attached to this child identity.
watch(selected, current => {
  if (current?.childAgentId && focus.value && !focus.value.childAgentId) {
    focus.value = { childAgentId: current.childAgentId, toolCallId: focus.value.toolCallId };
  }
}, { immediate: true });

/**Per-second heartbeat while the panel is visible: the running "elapsed" and each row's relative instant advance with
 * it (the clock stops when hidden instead of idling in the background). */
const now = useNowTick(() => props.active);

/**Activity copy of an in-progress row: the current todo item (in progress -> last completed -> first item), or the
 * "working now..." fallback when there is no todo (the subagent is running but wrote no list).
 * Text only — the todo state is expressed by the activity row's shine, and no status icon is drawn twice. */
function runningActivity(item: ActiveSubagentItem): string {
  const line = runningActivityLine(item.todos ?? []);
  return line ? line.text : runningWorkingText();
}

/**Stops the working shine while a product answer is awaited; an internal engine wait is not this marker. */
function isWorking(item: ActiveSubagentItem): boolean {
  return !item.awaits_product;
}

/**Elapsed copy (in-progress row); returns an empty string when the start instant is missing (not running yet / legacy
 * frame) -> the "elapsed" segment does not appear on the row. */
function runningElapsed(item: ActiveSubagentItem): string {
  const startedAt = item.started_at || item.created_at;
  if (!startedAt) return "";
  return formatElapsed(startedAt, undefined, now.value);
}
/**Tail segment of a finished row: duration and relative instant joined into one, either of which may be missing; an
 * empty string when both are missing (the whole segment is hidden, leaving no empty groove). */
function finishedMeta(item: FinishedSubagentItem): string {
  const parts: string[] = [];
  const elapsed = finishedElapsed(item);
  if (elapsed) parts.push(t("chat.subagent.elapsed", { time: elapsed }));
  const when = finishedWhenText(item);
  if (when) parts.push(when);
  return parts.join(" · ");
}
/**Duration copy (for a finished row, the start->finish interval); an empty string when an instant is missing. */
function finishedElapsed(item: FinishedSubagentItem): string {
  if (!item.startedAt) return "";
  return formatElapsed(item.startedAt, item.finishedAt ?? undefined, now.value);
}
/**Relative copy of the completion instant (secondary line of a finished row, advancing with the heartbeat: just now -> 1 minute ago). */
function finishedWhenText(item: FinishedSubagentItem): string {
  const anchor = finishedItemTime(item);
  if (!anchor) return "";
  return formatRelativeTime(anchor, now.value);
}

/**Relative copy of the start of an in-progress row: the same source as "elapsed" (two ways of saying the same fact),
 * given in the title only so the row does not repeat the same number. */
function runningStartTitle(item: ActiveSubagentItem): string {
  const startedAt = item.started_at || item.created_at;
  if (!startedAt) return "";
  const when = formatRelativeTime(startedAt, now.value);
  return when ? t("chat.subagent.startedAt", { when }) : "";
}
/**Bottom summary: a failure row takes the reason the engine wrote (`last_reason`) — a successful row has no displayable
 * body (the engine sends no result summary and those two fields of the old endpoint are gone), so an empty string lets
 * the secondary line be skipped entirely.
 * Markdown markers are stripped, the text is collapsed to one line and **hard-truncated** — the secondary line is a
 * one-line summary and the full reason would inflate it into an essay (the overlong part goes to the details). */
/**Secondary line of a finished row: **done shows the result summary (`result_preview`), failed/stopped show the
 * reason**. When neither exists the whole line is hidden (no placeholder text padding the height). */
function finishedSummary(item: FinishedSubagentItem): string {
  const source = item.state === "completed" ? item.resultPreview : item.lastReason;
  const line = previewLine(source);
  return line.length > FINISHED_SUMMARY_MAX ? `${line.slice(0, FINISHED_SUMMARY_MAX)}…` : line;
}

function openRunning(item: ActiveSubagentItem): void {
  focus.value = { childAgentId: item.child_agent_id, toolCallId: item.tool_call_id || "" };
}
function openFinished(item: FinishedSubagentItem): void {
  focus.value = { childAgentId: item.childAgentId, toolCallId: item.toolCallId };
}

/** Identity of an in-progress row: the subagent's own name (BL-30) reads first, the definition resolves the rest. */
function runningDisplay(item: ActiveSubagentItem) {
  return subagentDefinitionDisplay(item.agent_name, subagentsCache.items.value, item.agent_label, { ownName: item.own_name });
}
/** Identity of a finished row, resolved from the same snapshot. */
function finishedDisplay(item: FinishedSubagentItem) {
  return subagentDefinitionDisplay(item.agentName || '', subagentsCache.items.value, item.agentLabel, { ownName: item.ownName });
}

/** An in-progress row shows a marker only for its pending question or human approval. */
function runningState(
  item: ActiveSubagentItem,
): { cls: string; label: string; marker: boolean } {
  if (item.awaits_product) {
    return { cls: "is-waiting", label: t("chat.subagent.awaitingProduct"), marker: true };
  }
  if (item.state === "running") return { cls: "is-running", label: t("chat.dispatch.statusRunning"), marker: false };
  return { cls: "is-preparing", label: t("chat.dispatch.statusPreparing"), marker: false };
}
</script>

<style scoped>
.sa-card .sa-run-main, .sa-card .sa-fin-row { position: relative; min-height: 42px; }
.sa-card .sa-run-main { padding-left: 46px; }
.sa-card .sa-fin-row { padding-left: 58px; min-height: 60px; }
.sa-run-main .sa-list-avatar, .sa-fin-row .sa-list-avatar { position: absolute; left: 0; top: 50%; transform: translateY(-50%); }
.sa-fin-row .sa-list-avatar { left: 12px; }
.sa-run-head .sa-agent-kind, .sa-fin-head .sa-agent-kind { padding: 0; background: transparent; color: var(--color-text-secondary); font-weight: 500; text-align: left; min-width: 0; }
/* The layout has two levels: group headings are plain text labels (no shell) and entries are the cards.
   Both groups are "one card + single-line row entries" separated by thin dividers — the whole panel has only this one
   level of border, with no shell-in-shell-in-row-line triple nesting. */
.sa-panel {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  height: 100%;
  min-height: 0;
  min-width: 0;
  /* Same rhythm as the terminal panel: a light outer padding plus one card surface. */
  padding: var(--space-2);
  background: var(--color-bg-secondary);
  box-sizing: border-box;
}
/* The whole panel reads as one card; headers sit inside it like section labels. */
.sa-card-shell {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
  overflow: hidden;
  background: var(--color-bg-primary);
  border: 1px solid var(--color-border-lighter);
  border-radius: var(--radius-md);
}
.sa-list-view {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  gap: var(--space-4);
  padding: var(--space-3);
  overflow-y: auto;
}
.sa-section {
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
  gap: var(--space-2-5);
  min-width: 0;
}
.sa-section-head {
  display: flex;
  align-items: center;
  gap: var(--space-1-5);
  padding: 0 var(--space-0-5);
  color: var(--color-text-tertiary);
  font-size: var(--font-size-xs);
  font-weight: 600;
  user-select: none;
}
.sa-count {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-width: var(--size-4);
  height: var(--size-4);
  padding: 0 var(--space-1-25);
  border-radius: var(--radius-full);
  background: var(--color-bg-hover);
  color: var(--color-text-tertiary);
  font-size: var(--font-size-xxs);
  font-weight: 700;
  line-height: 1;
  font-variant-numeric: tabular-nums;
}

/* -- In progress: one card + row entries (first line state / second line activity copy) -- */
.sa-card {
  display: flex;
  flex-direction: column;
  min-width: 0;
  overflow: hidden;
  /* Inside the shell the entries sit on the secondary surface — one step back from the panel card. */
  background: var(--color-bg-secondary);
  border: 1px solid var(--color-border-lighter);
  border-radius: var(--radius-sm);
}
/* The row container lays out horizontally: the main area (two text segments) + the stop button. The stop button thus
   sits at the first line's height, on the same baseline as "elapsed"; it no longer spans both lines vertically
   centred. */
.sa-run-row {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  min-width: 0;
  padding: var(--space-3) var(--space-2-5) var(--space-3) var(--space-3);
  transition: background var(--transition-fast);
}
.sa-run-row + .sa-run-row { border-top: 1px solid var(--color-border-lighter); }
.sa-run-row:hover { background: var(--color-bg-hover); }
.sa-run-main {
  display: flex;
  flex-direction: column;
  /* 7px between the first and second line: the title is bold and the secondary line is small and light, so with the
     baselines too close the two lines read as one paragraph; this gap is where each line stands on its own. */
  gap: var(--space-1-75);
  flex: 1 1 auto;
  min-width: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.sa-run-main:focus-visible {
  outline: 2px solid color-mix(in srgb, var(--color-primary) 50%, transparent);
  outline-offset: 3px;
  border-radius: var(--radius-sm);
}
/* The visuals of the first and second line (identity tag / main title / status pill / elapsed / swap translation) are
   shared in subagentCardRow.css — the same definition as the dispatch card in the conversation. */
/* Stop button: flush right on the row and on the same baseline as the first-line text (top aligned with the row + first
   line height 18px); it is this entry's action and does not centre vertically across both lines. */
.sa-run-stop {
  flex-shrink: 0;
  padding: var(--space-0-25) var(--space-2);
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-xs);
  line-height: var(--font-size-lg);
  cursor: pointer;
  transition: background var(--transition-fast), color var(--transition-fast);
}
.sa-run-stop:hover:not(:disabled),
.sa-run-stop:focus-visible {
  background: color-mix(in srgb, var(--color-danger) 10%, transparent);
  color: var(--color-danger);
}
.sa-run-stop:disabled { cursor: wait; opacity: 0.55; }

/* -- Finished: a compact list in the same card form -- */
.sa-fin-row {
  display: flex;
  flex-direction: column;
  /* The same two-line rhythm as the in-progress rows (gap 7px): the distance between the title and the secondary summary
     is identical across both groups, so switching groups does not jump visually. */
  gap: var(--space-1-75);
  min-width: 0;
  padding: var(--space-3);
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: background var(--transition-fast);
}
.sa-fin-row + .sa-fin-row { border-top: 1px solid var(--color-border-lighter); }
.sa-fin-row:hover { background: var(--color-bg-hover); }
.sa-fin-row:focus-visible {
  outline: 2px solid color-mix(in srgb, var(--color-primary) 50%, transparent);
  outline-offset: -2px;
}
/* First line: identity · task name · failure/stop pill · duration and instant (flush right). */
.sa-fin-head {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
}
.sa-fin-title {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  color: var(--color-text-primary);
  font-size: var(--font-size-sm);
  font-weight: 600;
  line-height: var(--font-size-xl);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sa-fin-meta {
  flex-shrink: 0;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-xs);
  line-height: var(--font-size-xl);
  white-space: nowrap;
  font-variant-numeric: tabular-nums;
}
/* Secondary summary: the result body (the failure note when failed), single-line ellipsis. */
.sa-fin-summary {
  min-width: 0;
  overflow: hidden;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-xs);
  line-height: var(--font-size-xl);
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sa-fin-summary.is-error {
  color: color-mix(in srgb, var(--color-danger) 78%, var(--color-text-secondary));
}

/* Empty/loading state: flush with the first line's left edge inside the card (12px of card padding). */
.sa-empty {
  margin: 0;
  padding: var(--space-3);
  color: var(--color-text-tertiary);
  font-size: var(--font-size-xs);
  line-height: 1.45;
  background: var(--color-bg-secondary);
  border: 1px dashed var(--color-border-lighter);
  border-radius: var(--radius-sm);
}
.sa-error {
  margin: 0;
  padding: var(--space-3);
  color: var(--color-danger);
  font-size: var(--font-size-xs);
  background: var(--color-bg-secondary);
  border: 1px solid color-mix(in srgb, var(--color-danger) 26%, transparent);
  border-radius: var(--radius-sm);
}
.sa-more {
  display: block;
  width: 100%;
  margin-top: var(--space-2);
  padding: var(--space-1-5) var(--space-2);
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-primary);
  font-size: var(--font-size-xs);
  font-weight: 600;
  text-align: center;
  cursor: pointer;
  transition: background var(--transition-fast);
}
.sa-more:hover:not(:disabled) { background: var(--color-bg-hover); }
.sa-more:disabled { cursor: wait; opacity: 0.55; }
</style>
