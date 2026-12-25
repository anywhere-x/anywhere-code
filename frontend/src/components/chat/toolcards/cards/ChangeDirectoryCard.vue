<template>
  <!-- Set directory (ChangeDirectory): resets the working directory start of the current
       workspace. The row reads "set directory · {path}"; expanding shows the resulting directory
       facts (the cwd of the current workspace in the engine's workspaces declaration) plus the full
       workspace list. -->
  <div class="tool-row-wrap">
    <button
      type="button"
      class="tool-row"
      :class="[statusClass, { 'is-expandable': true }]"
      :aria-expanded="expanded"
      @click="expanded = !expanded"
    >
      <span class="tool-row-title">
        <ChatIcon class="tool-row-tool-icon" name="switch" />
        <span class="tool-row-state" v-scan="isRunning || isBlocked">{{ $t('chat.tool.setDirectory') }}</span>
        <template v-if="targetPath">
          <span class="tool-state-sep" aria-hidden="true">·</span>
          <ToolPathLabel :path="targetPath" is-dir />
        </template>
      </span>
      <span
        v-if="statusIcon"
        class="tool-row-status"
        :aria-label="statusText"
        :title="statusText"
      >
        <WaitingHourglass v-if="isBlocked && toolCall.approval" class="is-tool-status" :active="true" />
        <ChatIcon v-else class="tool-row-status-icon" :class="{ 'is-loading': statusIcon === 'loading' }" :name="statusIcon" />
      </span>
      <ChatIcon class="tool-row-arrow" :class="{ expanded }" name="arrow-right" />
    </button>

    <div v-if="expanded" class="tool-row-body">
      <!-- Failure/interruption: the error reason is visible directly (engine result body). -->
      <div v-if="isError" class="tc-empty">{{ toolCall.result || $t('chat.tool.setFailed') }}</div>
      <template v-else-if="currentCwd">
        <!-- The current directory after the change (declared by the engine, single source): one prominent row. -->
        <div class="ws-cwd-now">
          <span class="ws-cwd-label">{{ $t('chat.deviceBar.currentDirectory') }}</span>
          <ToolPathLabel class="ws-cwd-value" :path="currentCwd" is-dir />
        </div>
        <!-- The other (non-current) workspaces are listed dimmed, so "which workspace changed" is obvious at a glance. -->
        <div v-if="otherWorkspaces.length" class="ws-list">
          <div v-for="item in otherWorkspaces" :key="item.id" class="ws-row">
            <span class="ws-id" :title="item.id">{{ item.id }}</span>
            <ToolPathLabel v-if="item.cwd" class="ws-cwd" :path="item.cwd" is-dir />
            <span v-else class="ws-cwd">{{ $t('chat.tool.noDirectoryDeclared') }}</span>
          </div>
        </div>
      </template>
      <!-- No declaration (old data / not settled): fall back to the result body. -->
      <div v-else class="tc-empty">
        {{ isRunning ? $t('chat.tool.waitingSetResult') : (toolCall.result || $t('chat.tool.resultEmpty')) }}
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import ChatIcon from "../../ChatIcon.vue";
import WaitingHourglass from "../WaitingHourglass.vue";
import ToolPathLabel from "../ToolPathLabel.vue";
import type { ToolCall, WorkspacesDeclaration } from "../types";
import "../toolRow.css";
import { t } from "../../../../composables/useLocale";

const props = withDefaults(defineProps<{
  toolCall: ToolCall;
  sessionId?: string;
  currentDeviceId?: string;
}>(), { currentDeviceId: "local" });

const expanded = ref(false);
const isRunning = computed(() => props.toolCall.status === "running" || props.toolCall.status === "preparing");
const isBlocked = computed(() => props.toolCall.status === "blocked");
const isError = computed(() => props.toolCall.status === "error" || props.toolCall.status === "interrupted");
const statusClass = computed(() => ({
  "is-running": isRunning.value,
  "is-problem": isError.value,
  "is-blocked": isBlocked.value,
  "is-complete": props.toolCall.status === "done",
}));
const statusIcon = computed(() => {
  if (isRunning.value || isBlocked.value) return "loading";
  if (props.toolCall.status === "interrupted") return "interrupted";
  if (isError.value) return "close";
  return null;
});
const statusText = computed(() => {
  if (isBlocked.value) return t("chat.tool.statusAwaitingConfirm");
  if (isRunning.value) return t("chat.tool.statusRunning");
  if (isError.value) return props.toolCall.status === "interrupted" ? t("chat.tool.statusInterrupted") : t("chat.tool.statusFailed");
  return t("chat.tool.statusDone");
});

/**Target directory: the `path` argument (the engine schema's parameter name). */
const targetPath = computed(() => {
  try {
    const parsed = JSON.parse(props.toolCall.args || "{}") as Record<string, unknown>;
    return typeof parsed.path === "string" ? parsed.path : "";
  } catch {
    return "";
  }
});

/**Workspace facts after the change (the `workspaces` declaration of the engine's tool.ended). */
const workspaces = computed<WorkspacesDeclaration | null>(() => props.toolCall.workspaces ?? null);
const currentWorkspaceId = computed(() => workspaces.value?.current_workspace_id || "");
/**Directory start of the current workspace (where this change landed). */
const currentCwd = computed(() => {
  const current = (workspaces.value?.list ?? []).find((item) => item.id === currentWorkspaceId.value);
  return current?.cwd || "";
});
/**Non-current workspaces: listed dimmed. */
const otherWorkspaces = computed(() =>
  (workspaces.value?.list ?? []).filter((item) => item.id !== currentWorkspaceId.value),
);
</script>

<style scoped>
/* Current directory after the change: one prominent row (label + value). */
.ws-cwd-now {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-1) var(--space-1-5);
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--color-primary, #3d7a6e) 8%, transparent);
}
.ws-cwd-label {
  flex: none;
  padding: 0 var(--space-1-5);
  border-radius: var(--radius-full);
  background: color-mix(in srgb, var(--color-primary, #3d7a6e) 13%, transparent);
  color: var(--color-primary, #3d7a6e);
  font-size: var(--font-size-xxs);
  font-weight: 700;
  line-height: var(--font-size-body);
}
.ws-cwd-value {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono, "SF Mono", Menlo, monospace);
  font-size: var(--font-size-xs);
  color: var(--color-text-primary, #2d2a26);
}
/* Other workspaces: dimmed list. */
.ws-list {
  display: flex;
  flex-direction: column;
  gap: var(--space-0-5);
}
.ws-row {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: var(--size-6);
  padding: var(--space-0-5) var(--space-1-5);
}
.ws-id {
  flex: none;
  max-width: var(--size-30);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono, "SF Mono", Menlo, monospace);
  font-size: var(--font-size-xs);
  color: var(--color-text-secondary, #6e6860);
}
.ws-cwd {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-family: var(--font-mono, "SF Mono", Menlo, monospace);
  font-size: var(--font-size-xs);
  color: var(--color-text-tertiary, #9e978d);
}
</style>
