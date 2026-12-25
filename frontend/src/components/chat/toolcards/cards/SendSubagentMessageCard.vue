<template>
  <div class="tool-row-wrap">
    <button
      type="button"
      class="tool-row"
      :class="[statusClass, { 'is-expandable': canOpen }]"
      :disabled="!canOpen"
      :title="openHint"
      :aria-description="openHint"
      @click="openSendTarget"
    >
      <span class="tool-row-title">
        <ChatIcon class="tool-row-tool-icon is-dispatch" name="send-message" />
        <span class="tool-row-state" v-scan="isRunning || isBlocked">{{ $t('chat.tool.sendMessage') }}</span>
        <template v-if="sendLabel">
          <span class="tool-state-sep" aria-hidden="true">·</span>
          <span class="tool-row-agent-identity">
            <InlineSubagentAvatar v-if="sendView?.agentId" class="tool-row-agent-avatar" :agent-id="sendView.agentId" />
            <span class="tool-row-agent-label" :title="sendLabel">{{ sendLabel }}</span>
          </span>
        </template>
        <template v-if="sendView?.title">
          <span class="tool-state-sep" aria-hidden="true">·</span>
          <span class="tool-row-name" :title="sendView.body || sendView.title">{{ sendView.title }}</span>
        </template>
      </span>
      <ChatIcon v-if="canOpen" class="tool-row-arrow" name="arrow-right" aria-hidden="true" />
    </button>
    <EngineReminders :notes="toolCall.systemReminders" />
  </div>
</template>

<script setup lang="ts">
import EngineReminders from "../../EngineReminders.vue";
import { computed, inject, watch } from "vue";
import ChatIcon from "../../ChatIcon.vue";
import InlineSubagentAvatar from "../../InlineSubagentAvatar.vue";
import {
  isToolCallIssued,
  subagentSendToDispatchView,
  subagentSendView,
} from "../../toolCallView";
import { INHERITED_SUBAGENT_CONTEXT_KEY, inheritedSubagentFor } from "../../inheritedSubagentContext";
import { SUBAGENT_DIRECTORY_KEY } from "../../subagentDirectory";
import type { SubagentDispatchView } from "../../toolCallView";
import { t } from "../../../../composables/useLocale";
import { subagentDefinitionDisplay } from "../../../../utils/subagentDisplay";
import { subagentsCache } from "../../../../caches/resources";
import type { ToolCall } from "../types";
import "../toolRow.css";

const props = defineProps<{
  toolCall: ToolCall;
  sessionId?: string;
  currentDeviceId?: string;
}>();

const emit = defineEmits<{
  "open-subagent": [view: SubagentDispatchView];
}>();

/** The existing session snapshot includes idle and finished recipients; it is passed across the card's mount root. */
const subagentDirectory = inject(SUBAGENT_DIRECTORY_KEY, null);
const sendView = computed(() =>
  subagentSendView(
    props.toolCall.name || "",
    props.toolCall.args || "",
    props.toolCall.result || "",
    props.toolCall.status === "interrupted",
    props.toolCall.id,
    subagentDirectory?.value,
  ),
);

const isRunning = computed(() => props.toolCall.status === "running" || props.toolCall.status === "preparing");
const isBlocked = computed(() => props.toolCall.status === "blocked");
const statusClass = computed(() => ({
  "is-running": isRunning.value,
  "is-problem": props.toolCall.status === "error" || props.toolCall.status === "interrupted",
  "is-blocked": isBlocked.value,
  "is-complete": props.toolCall.status === "done",
}));

/** Receipt identity wins, followed by this session's directory and finally the actual recipient id. */
const history = inject(INHERITED_SUBAGENT_CONTEXT_KEY, null);
const inherited = computed(() => inheritedSubagentFor(sendView.value?.agentId, history?.references.value ?? [], history?.current.value ?? []));
const sendAgentName = computed(() => inherited.value ? "" : sendView.value?.agentName ?? "");
/** The recipient's own name (BL-30) from this session's directory; null before the directory has the row. */
const sendOwnName = computed(() => inherited.value ? null
  : subagentDirectory?.value.find(item => item.agentId === sendView.value?.agentId)?.ownName ?? null);
const sendLabel = computed(() => {
  if (inherited.value) return subagentDefinitionDisplay(inherited.value.name, subagentsCache.items.value).label;
  const recordedLabel = sendView.value?.agentLabel ?? "";
  if (!sendAgentName.value) return sendOwnName.value?.trim() || recordedLabel;
  return subagentDefinitionDisplay(sendAgentName.value, subagentsCache.items.value, recordedLabel, {
    preferRecordedLabel: true,
    ownName: sendOwnName.value,
  }).label;
});

// A send card may be the first visible reference to this recipient when reopening history.
watch([sendAgentName, subagentsCache.items], ([name, catalog]) => {
  if (name && !catalog.some(item => item.state_key === name || item.name === name)) {
    void subagentsCache.get().catch(() => {});
  }
}, { immediate: true });
const canOpen = computed(() => isToolCallIssued(props.toolCall.status) && Boolean(sendView.value?.agentId));
const openHint = computed(() => canOpen.value
  ? t(inherited.value ? "chat.subagent.openOriginal" : "chat.subagent.openDetail")
  : undefined);

function openSendTarget() {
  if (!canOpen.value || !sendView.value) return;
  if (inherited.value) {
    history?.open(inherited.value);
    return;
  }
  emit("open-subagent", subagentSendToDispatchView(sendView.value));
}
</script>
