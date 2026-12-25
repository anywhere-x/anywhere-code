<template>
  <div class="sa-detail">
    <header class="sa-detail-header">
      <button
        type="button"
        class="sa-detail-back"
        :title="$t('chat.subagent.backToList')"
        :aria-label="$t('chat.subagent.backToList')"
        @click="emit('back')"
      >
        <ChatIcon class="sa-detail-back-icon" name="arrow-right" />
      </button>
      <div class="sa-detail-heading">
        <AgentAvatar v-if="subagent.status !== 'unknown'" :avatar="agentDisplay.avatar" :state="avatarState" :size="28" />
        <span v-else class="sa-detail-avatar-placeholder" aria-hidden="true" />
        <span class="sa-agent-kind" :class="agentKindClass" :title="agentLabel">{{ agentLabel }}</span>
        <span class="sa-detail-title" :title="taskTitle">
          {{ taskTitle || $t('chat.subagent.taskFallbackLabel') }}
        </span>
        <!-- The waiting marker follows the child timeline's pending questions and human approvals. -->
        <span v-if="awaitsProduct" class="sa-state is-waiting">{{ $t('chat.subagent.awaitingProduct') }}</span>
      </div>
    </header>
    <div class="sa-detail-body">
      <!-- Child session timeline: **the same rendering component as the main conversation is reused** (the skeleton
           streams by the (session, agent) identity pair), not a second subagent timeline of its own. However the main
           conversation renders, the details render the same way. -->
      <ChatSkeletonTimeline
        v-if="sessionId && childAgentId"
        ref="childTimelineRef"
        :key="`sub-${sessionId}:${childAgentId}`"
        :session-id="sessionId"
        :agent-id="childAgentId"
        :pin-height-px="120"
        @stick-change="childStuck = $event"
      />
      <div v-else class="sa-detail-fallback">
        <div v-if="subagent.result" class="detail-card">
          <div class="detail-card-header">{{ isFailed ? $t('chat.subagent.errorSection') : $t('chat.subagent.replySection') }}</div>
          <div class="detail-card-body">
            <pre class="result-pre" :class="{ 'is-error': isFailed }">{{ subagent.result }}</pre>
          </div>
        </div>
        <div v-if="!subagent.result" class="detail-empty">{{ $t('chat.subagent.observationUnavailable') }}</div>
      </div>
      <div v-if="childTasks.length || childProcesses.length" class="sa-detail-footer">
        <!-- Chips wrap from the left; the process entry opens the shared session ProcessesDockPanel. -->
        <div class="sa-detail-footer-chips">
          <TaskStepList
            v-if="childTasks.length"
            :tasks="childTasks"
            :open="subOpenPanel === 'tasks'"
            floating
            @update:open="(v) => (subOpenPanel = v ? 'tasks' : null)"
          />
          <ActiveProcessList
            v-if="childProcesses.length"
            :processes="childProcesses"
            @open="childAgentId && emit('openProcesses', childAgentId)"
          />
        </div>
      </div>
      <div v-if="sessionId && childAgentId" class="sa-detail-footer sa-detail-status-footer">
        <ScrollToBottomButton
          v-if="!childStuck"
          class="sa-scroll-bottom-btn"
          @click="childTimelineRef?.scrollToBottom()"
        />
        <SubagentStatusBar
          :key="JSON.stringify([sessionId, childAgentId])"
          :context-window="contextWindow"
          :model-name="modelName"
          :thinking-label="thinkingLabel"
          :permission="permission"
          :permission-policy="childAgent?.permissionPolicy ?? null"
          :stoppable="childStoppable"
          :stop-pending="stopPending"
          @open-debug="contextOpen = true"
          @stop="requestStop"
        />
      </div>
    </div>
    <ContextPanel
      v-if="sessionId && childAgentId"
      v-model="contextOpen"
      :session-id="sessionId"
      :agent-id="childAgentId"
      :agent="childAgent"
      :agent-loading="childTimelineRef?.loading ?? false"
      :agent-error="childTimelineRef?.error || ''"
      :z-index="3100"
    />
  </div>
</template>

<script setup lang="ts">
/**
 * Subagent details: header (identity + task name) + child session timeline + bottom (todo chips + status bar).
 *
 * The child timeline uses this repo's `ChatSkeletonTimeline` (the skeleton already streams by (session, agent), so the
 * main and subagent sessions show as two independent event streams), and the status bar's model/thinking/permission/
 * context ring no longer read the old engine's session detail slice but read the subagent identity's own
 * `AgentSnapshot` (the `agent` the skeleton exposes, the same view model as the main conversation).
 */
import { thinkingNameLabel } from "../../utils/modelConfig";
import { computed, inject, ref, watch } from "vue";
import ChatIcon from "./ChatIcon.vue";
import ScrollToBottomButton from "./ScrollToBottomButton.vue";
import AgentAvatar from "../common/AgentAvatar.vue";
import ChatSkeletonTimeline from "./ChatSkeletonTimeline.vue";
import ContextPanel from "./ContextPanel.vue";
import SubagentStatusBar from "./SubagentStatusBar.vue";
import TaskStepList, { type TaskItem } from "./TaskStepList.vue";
import ActiveProcessList from "./ActiveProcessList.vue";
import type { ActiveProcessItem, ContextWindowSnapshot } from "../../api";
import { ACTIVE_SESSION_PROCESSES_KEY } from "./sessionProcessContext";
import { availableModelsCache, subagentsCache } from "../../caches/resources";
import { subagentDefinitionDisplay } from "../../utils/subagentDisplay";
import { subagentRuntimeAppearance, type SubagentInfo } from "./subagentView";
import type { AgentStatusView, PendingView } from "../../services/timeline/viewTypes";
import { t } from "../../composables/useLocale";

const props = withDefaults(defineProps<{
  subagent: SubagentInfo;
  sessionId?: string;
  /**Subagent identity (timeline addressing); a synthesized view during an in-flight dispatch may omit it. */
  childAgentId?: string;
  /**Device id bound to the current session — passed down as the file locating context of the nested timeline. */
  currentDeviceId?: string;
  /**Stop in flight (this subagent identity is in the host's in-flight marker set): the status-bar button is disabled and shows stopping. */
  stopPending?: boolean;
}>(), {});
const emit = defineEmits<{
  /**Back at the top left: returns to the subagent list (opening/closing the details belongs to the host panel). */
  back: [];
  /**Stop this subagent: it only emits an event and the real call happens in the host (ChatView -> useSubagents), the
   * same chain as the stop action on a list row — the details panel does not hit the same endpoint a second time. */
  stop: [childAgentId: string];
  openProcess: [process: ActiveProcessItem];
  openProcesses: [agentId: string];
}>();

const contextOpen = ref(false);
const childStuck = ref(true);
/** Nested timeline instance: reads the subagent identity snapshot it exposes (model/permission/usage/todos). */
const childTimelineRef = ref<InstanceType<typeof ChatSkeletonTimeline> | null>(null);
/** Only tasks expand locally; background processes open the shared session dock. */
const subOpenPanel = ref<"tasks" | null>(null);

/** The subagent identity's own engine snapshot (exposed by the skeleton): run state/model/permission/usage all come from
 * it, so the details issue no extra session request and never pass the parent session's configuration off as the
 * subagent's. */
const currentChildTimeline = computed(() => {
  const timeline = childTimelineRef.value;
  // During a keyed replacement, the template ref can still point at the previous child.
  return timeline && timeline.$props.sessionId === props.sessionId && timeline.$props.agentId === props.childAgentId
    ? timeline : null;
});
const childAgent = computed<AgentStatusView | null>(() => currentChildTimeline.value?.agent ?? null);
/** Reuse the host's active process projection; standalone details have no processes or extra polling. */
const sessionProcesses = inject(ACTIVE_SESSION_PROCESSES_KEY, ref<ActiveProcessItem[]>([]));
const childProcesses = computed<ActiveProcessItem[]>(() =>
  props.childAgentId
    ? sessionProcesses.value.filter((process) => process.agent_id === props.childAgentId)
    : [],
);

const childPending = computed<PendingView[]>(() => childTimelineRef.value?.pending ?? []);
const runtimeAppearance = computed(() => subagentRuntimeAppearance(childAgent.value, childPending.value, props.childAgentId));
const isFailed = computed(() => props.subagent.status === "failed" || props.subagent.status === "stopped");
// Until the child read succeeds, no entry snapshot grants a stop action or a running animation.
const childStoppable = computed(() => runtimeAppearance.value.stoppable);
const awaitsProduct = computed(() => runtimeAppearance.value.awaitsProduct);
const avatarState = computed(() => runtimeAppearance.value.avatarState);
const taskTitle = computed(() => childAgent.value ? childAgent.value.lastTitle || "" : props.subagent.task);

// Identity comes from the current session directory, never the click payload or saved layout.
// The subagent's own name (BL-30) rides on the resolved row, so it is the directory's value whenever a row exists.
const agentDisplay = computed(() => subagentDefinitionDisplay(props.subagent.agentName || "", subagentsCache.items.value, props.subagent.agentLabel, { ownName: props.subagent.ownName }));
const agentLabel = computed(() => agentDisplay.value.label || t("chat.subagent.generic"));
const agentKindClass = computed(() => `is-${props.subagent.agentKind || "custom"}`);

/** Context window ring: keeps the engine-known window and a nullable usage instead of substituting zero for unknown. */
const contextWindow = computed<ContextWindowSnapshot | null>(() => {
  const usage = childAgent.value?.contextUsage;
  if (!usage || usage.window <= 0) return null;
  return { used: usage.used, total: usage.window, basis: usage.basis, complete: usage.complete,
    identity: props.sessionId && props.childAgentId ? {
      sessionId: props.sessionId, agentId: props.childAgentId,
      revision: childAgent.value!.rev,
    } : undefined };
});

/** Same as the main agent: the product identity locates the catalogue entry, and the model id stays read-only text already declared by the engine. */
const childModel = computed(() => {
  const id = childAgent.value?.model?.id;
  return id ? availableModelsCache.items.value.find((item) => item.id === id) : undefined;
});
const modelName = computed(() => childModel.value?.model ?? childAgent.value?.model?.name ?? "");
/** The tier name is declared verbatim by the engine; product configuration is never inferred back from the model id or protocol. */
const thinkingLabel = computed(() => {
  const level = childAgent.value?.model?.thinking_level;
  if (!level) return "";
  const option = childModel.value?.thinking_options.find((item) => item.value === level);
  return option ? thinkingNameLabel(option.value) : level === "off" ? thinkingNameLabel(level) : level;
});
/** Subagent permission summary: the preset reference, the permission display name and the effective disposition switches. */
const permission = computed(() => childAgent.value?.permission ?? null);

/** The subagent's todo list (the engine snapshot's `todos`, the same vocabulary as the main conversation's task panel). */
const childTasks = computed<TaskItem[]>(() =>
  (childAgent.value?.todos ?? []).map((todo) => ({
    id: todo.id,
    subject: todo.content,
    state: todo.status,
  })) as TaskItem[],
);

// Clear the task expansion when the subagent identity changes.
watch(
  () => [props.sessionId, props.childAgentId] as const,
  () => {
    subOpenPanel.value = null;
    childStuck.value = true;
  },
);

function requestStop(): void {
  const childAgentId = props.childAgentId;
  if (!props.sessionId || !childAgentId || props.stopPending || !childStoppable.value) return;
  // Failure reporting belongs to the host (all through useSubagents' notifyError); no local error accumulation here.
  emit("stop", childAgentId);
}

</script>

<style scoped>
/* The same card as the other tabs on the right: the panel whitespace comes from the host's .sa-panel and this component brings its own card shell. */
.sa-detail {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  height: 100%;
  min-height: 0;
  min-width: 0;
  overflow: hidden;
  background: var(--color-bg-primary);
  border: 1px solid var(--color-border-lighter);
  border-radius: var(--radius-md);
}
.sa-detail-header {
  display: flex; align-items: center; gap: var(--space-2);
  padding: var(--space-2-5) var(--space-3);
  border-bottom: 1px solid var(--color-border-lighter);
  flex-shrink: 0;
}
.sa-detail-back {
  width: var(--size-6-5); height: var(--size-6-5); flex-shrink: 0;
  display: inline-flex; align-items: center; justify-content: center;
  border: 0; border-radius: var(--radius-sm); background: transparent; cursor: pointer;
  color: var(--color-text-tertiary);
  transition: background var(--transition-fast), color var(--transition-fast);
}
.sa-detail-back:hover { background: var(--color-bg-hover); color: var(--color-text-primary); }
.sa-detail-back:focus-visible { outline: 2px solid color-mix(in srgb, var(--color-primary) 50%, transparent); outline-offset: -2px; }
/* The icon asset only exists as a right arrow: the back semantics are its horizontal mirror. */
.sa-detail-back-icon { width: var(--size-3-25); height: var(--size-3-25); transform: rotate(180deg); }
.sa-detail-heading { display: inline-flex; align-items: center; gap: var(--space-2); min-width: 0; flex: 1; }
.sa-detail-avatar-placeholder { width: 28px; height: 28px; flex-shrink: 0; border-radius: 50%; background: var(--color-bg-secondary); }
.sa-detail-title {
  font-size: var(--font-size-sm); font-weight: 600; color: var(--color-text-primary);
  line-height: var(--line-height-tight);
  overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
}
/* body is a flex column container: the skeleton timeline's root fills it and takes over scrolling.
   body itself must not use overflow-y:auto — that would create double scrolling with the timeline. */
.sa-detail-body { flex: 1; min-height: 0; display: flex; flex-direction: column; gap: var(--space-2-5); padding: var(--space-3) var(--space-3) var(--space-1-5); }
/* The nested skeleton timeline's flex:1 takes effect inside body and drives its internal follow-scrolling. */
.sa-detail-body :deep(> .timeline-shell > .skeleton-timeline) {
  flex: 1;
  min-height: 0;
  /* No floating composer or gradient: share the actual inset with answer pins. */
  --timeline-bottom-inset: var(--space-3);
  --answer-tail-clearance: 0px;
}
/* Bottom panel area: pinned at the very bottom of the details, not subject to flex compression, scrolling internally when it overflows. */
.sa-detail-footer {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  gap: var(--space-2-5);
  max-height: 45%;
  overflow-y: auto;
}
.sa-detail-status-footer { position: relative; min-width: 0; max-height: none; overflow: visible; }
.sa-scroll-bottom-btn { bottom: calc(100% + var(--space-3)); z-index: 2; }
/* Use the same centered width as the status bar, including in wide detail panels. */
.sa-detail-footer-chips {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-start;
  width: 100%;
  max-width: var(--size-215);
  box-sizing: border-box;
  margin: 0 auto;
  min-height: var(--size-8);
  gap: var(--space-2);
  flex-shrink: 0;
}
.sa-detail-footer-chips > :deep(.task-step-list) {
  flex: 0 1 auto;
  min-width: 0;
  max-width: min(100%, var(--composer-max, var(--size-207-5)));
}
.sa-detail-fallback { display: flex; flex-direction: column; gap: var(--space-2-5); overflow-y: auto; }
.sa-agent-kind {
  font-size: var(--font-size-xs); font-weight: 700;
  min-width: var(--size-8-5);
  padding: var(--space-0-75) var(--space-1-75); border-radius: var(--radius-sm); line-height: var(--font-size-lg);
  text-align: center;
  flex-shrink: 0;
  max-width: var(--size-30);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.sa-agent-kind.is-template {
  background: color-mix(in srgb, var(--color-primary, #3d7a6e) 14%, transparent);
  color: var(--color-primary, #3d7a6e);
}
.sa-agent-kind.is-builtin {
  background: color-mix(in srgb, #0f766e 14%, transparent);
  color: #0f766e;
}
.sa-agent-kind.is-fork {
  background: color-mix(in srgb, #8b5cf6 15%, transparent);
  color: #7c3aed;
}
.sa-agent-kind.is-custom {
  background: color-mix(in srgb, var(--color-text-secondary, #6e6860) 12%, transparent);
  color: var(--color-text-secondary, #6e6860);
}
.detail-card { border-radius: var(--radius-sm); background: var(--color-bg-secondary, #f2eee6); overflow: hidden; }
.detail-card-header { padding: var(--space-2-5) var(--space-3); border-bottom: 1px solid var(--color-border-light, #e8e2d8); font-size: var(--font-size-xs); font-weight: 600; color: var(--color-text-secondary, #6e6860); }
.detail-card-body { padding: var(--space-2-5) var(--space-3) var(--space-3); font-size: var(--font-size-sm); line-height: 1.6; color: var(--color-text-primary, #2d2a26); word-break: break-word; }
.result-pre { margin: 0; white-space: pre-wrap; word-break: break-word; font-family: inherit; font-size: var(--font-size-sm); line-height: 1.6; max-height: var(--size-80); overflow-y: auto; color: var(--color-text-primary, #2d2a26); }
.result-pre.is-error { color: var(--color-text-primary, #2d2a26); }
.detail-empty { padding: var(--space-6); text-align: center; color: var(--color-text-tertiary, #9e978d); font-size: var(--font-size-sm); }
</style>
