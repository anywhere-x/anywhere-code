<template>
  <!-- Switch workspace (SwitchWorkspace): the row reads "switch workspace · {workspace id}";
       expanding shows the resulting workspace facts rather than raw JSON — the current workspace
       highlighted plus each workspace's directory start (the engine's workspaces declaration on
       tool.ended, single source). -->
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
        <span class="tool-row-state" v-scan="isRunning || isBlocked">{{ $t('chat.tool.switchWorkspace') }}</span>
        <template v-if="targetLabel">
          <span class="tool-state-sep" aria-hidden="true">·</span>
          <span class="tool-row-name" :title="targetTitle">{{ targetLabel }}</span>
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
      <div v-if="isError" class="tc-empty">{{ toolCall.result || $t('chat.tool.switchFailed') }}</div>
      <template v-else-if="workspaceList.length">
        <!-- Workspace list after the switch: the current workspace is highlighted (declared by the
             engine, not guessed by the frontend). Names are shown localized (product catalogue: an
             empty name falls back to the last path segment, then to the id). -->
        <div class="ws-list">
          <div
            v-for="item in workspaceList"
            :key="item.id"
            class="ws-row"
            :class="{ 'is-current': item.id === currentWorkspaceId }"
          >
            <span class="ws-id" :title="workspaceTitleOf(item.id || '')">{{ workspaceLabelOf(item.id || '') }}</span>
            <ToolPathLabel v-if="item.cwd" class="ws-cwd" :path="item.cwd" is-dir />
            <span v-else class="ws-cwd">{{ $t('chat.tool.noDirectoryDeclared') }}</span>
            <span v-if="item.id === currentWorkspaceId" class="ws-current-mark">{{ $t('chat.tool.currentMark') }}</span>
          </div>
        </div>
        <div v-if="!settled" class="tc-empty">{{ $t('chat.tool.switching') }}</div>
      </template>
      <!-- No declaration (old data / not settled): fall back to the result body. -->
      <div v-else class="tc-empty">
        {{ isRunning ? $t('chat.tool.waitingSwitchResult') : (toolCall.result || $t('chat.tool.resultEmpty')) }}
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import ChatIcon from "../../ChatIcon.vue";
import WaitingHourglass from "../WaitingHourglass.vue";
import ToolPathLabel from "../ToolPathLabel.vue";
import { useAppStore } from "../../../../stores/app";
import type { ToolCall, WorkspacesDeclaration } from "../types";
import "../toolRow.css";
import { t } from "../../../../composables/useLocale";

const props = withDefaults(defineProps<{
  toolCall: ToolCall;
  sessionId?: string;
  currentDeviceId?: string;
}>(), { currentDeviceId: "local" });

const appStore = useAppStore();
const expanded = ref(false);
const isRunning = computed(() => props.toolCall.status === "running" || props.toolCall.status === "preparing");
const isBlocked = computed(() => props.toolCall.status === "blocked");
const isError = computed(() => props.toolCall.status === "error" || props.toolCall.status === "interrupted");
const settled = computed(() => ["done", "error", "interrupted"].includes(props.toolCall.status));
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

/**Target workspace id: the `workspace_id` argument (the engine schema's parameter name). */
const targetId = computed(() => {
  try {
    const parsed = JSON.parse(props.toolCall.args || "{}") as Record<string, unknown>;
    return typeof parsed.workspace_id === "string" ? parsed.workspace_id : "";
  } catch {
    return "";
  }
});

/**Display-name resolution (handled on the product side): the session's workspace binding
 * (appStore) looks up `name` by id; an empty alias falls back to the last path segment (the same
 * basis as elsewhere in the product), then to the id itself.
 * Historical cards whose directory is not ready or whose workspace was removed fall back to the
 * id — the row always points at exactly one workspace. */
function workspaceLabelOf(workspaceId: string): string {
  if (!workspaceId) return "";
  const entry = appStore.currentWorkspaceBinding?.workspaces.find((item) => item.id === workspaceId);
  if (!entry) return workspaceId;
  const name = (entry.name || "").trim();
  if (name) return name;
  const path = (entry.path || "").trim();
  if (path) {
    const idx = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
    return idx >= 0 ? path.slice(idx + 1) : path;
  }
  return workspaceId;
}

/**Hover full text: display name + full path (the title carries everything; the row only shows the short name). */
function workspaceTitleOf(workspaceId: string): string {
  const entry = appStore.currentWorkspaceBinding?.workspaces.find((item) => item.id === workspaceId);
  const label = workspaceLabelOf(workspaceId);
  const path = (entry?.path || "").trim();
  return path && path !== label ? `${label}（${path}）` : label;
}

/**Row target: the display name (falls back to the id when not found). */
const targetLabel = computed(() => (targetId.value ? workspaceLabelOf(targetId.value) : ""));
const targetTitle = computed(() => (targetId.value ? workspaceTitleOf(targetId.value) : ""));

/**Workspace facts after the switch (the `workspaces` declaration of the engine's tool.ended). */
const workspaces = computed<WorkspacesDeclaration | null>(() => props.toolCall.workspaces ?? null);
const currentWorkspaceId = computed(() => workspaces.value?.current_workspace_id || "");
const workspaceList = computed(() => workspaces.value?.list ?? []);
</script>

<style scoped>
/* Workspace list: one workspace per row, monospaced id, directory takes the remaining width, current workspace highlighted. */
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
  border-radius: var(--radius-sm);
}
.ws-row.is-current {
  background: color-mix(in srgb, var(--color-primary, #3d7a6e) 8%, transparent);
}
.ws-id {
  flex: none;
  max-width: var(--size-40);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--font-size-xs);
  color: var(--color-text-secondary, #6e6860);
}
.ws-row.is-current .ws-id { color: var(--color-primary, #3d7a6e); font-weight: 600; }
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
.ws-current-mark {
  flex: none;
  padding: 0 var(--space-1-5);
  border-radius: var(--radius-full);
  background: color-mix(in srgb, var(--color-primary, #3d7a6e) 13%, transparent);
  color: var(--color-primary, #3d7a6e);
  font-size: var(--font-size-xxs);
  font-weight: 700;
  line-height: var(--font-size-body);
}
</style>
