<template>
  <div class="tool-row-wrap">
    <DispatchSummaryRow
      :avatar="dispatchDisplay.avatar"
      :agent-label="dispatchDisplay.label"
      :task="dispatchTask"
      :task-tooltip="subagentView?.taskBody"
      :can-open="opensSubagent"
      :open-hint="opensSubagent ? t('chat.subagent.openDetail') : undefined"
      :sweeping="props.toolCall.status === 'preparing'"
      @open="openDetail"
    />
    <EngineReminders :notes="toolCall.systemReminders" />
  </div>
</template>

<script setup lang="ts">
import { computed, inject, watch } from "vue";
import DispatchSummaryRow from "./DispatchSummaryRow.vue";
import EngineReminders from "../../EngineReminders.vue";
import { subagentsCache } from "../../../../caches/resources";
import { subagentDefinitionDisplay } from "../../../../utils/subagentDisplay";
import { t } from "../../../../composables/useLocale";
import { dispatchCanOpen, subagentDispatchView, type SubagentDispatchView } from "../../toolCallView";
import { SUBAGENT_FACTS_KEY, dispatchCardStatus, lookupDispatchFact } from "../../dispatchCardView";
import type { ToolCall } from "../types";

const props = defineProps<{
  toolCall: ToolCall;
  sessionId?: string;
  currentDeviceId?: string;
}>();

const emit = defineEmits<{
  "open-subagent": [view: SubagentDispatchView];
}>();

const subagentView = computed(() => subagentDispatchView(
  props.toolCall.name || "",
  props.toolCall.args || "",
  props.toolCall.result || "",
  props.toolCall.childAgentId,
  props.toolCall.status === "interrupted",
  props.toolCall.id,
));
const dispatchFacts = inject(SUBAGENT_FACTS_KEY, null);
const dispatchFact = computed(() => lookupDispatchFact(dispatchFacts?.value, props.toolCall.id));
const opensSubagent = computed(() => dispatchCanOpen(subagentView.value, props.toolCall.status));

function openDetail() {
  if (!opensSubagent.value || !subagentView.value) return;
  const status = dispatchCardStatus(dispatchFact.value);
  const settled = status === "done" || status === "failed" || status === "stopped";
  emit("open-subagent", {
    ...subagentView.value,
    task: dispatchTask.value,
    status: settled ? status : subagentView.value.status,
  });
}

const dispatchAgentName = computed(() => dispatchFact.value?.agentName || subagentView.value?.agentName || "");
/** The subagent's own name (BL-30): the directory row is authoritative, the dispatch argument `name` stands in before it. */
const dispatchOwnName = computed(() => dispatchFact.value?.ownName ?? subagentView.value?.ownName ?? null);
const dispatchDisplay = computed(() => subagentDefinitionDisplay(
  dispatchAgentName.value,
  subagentsCache.items.value,
  dispatchFact.value?.agentLabel || subagentView.value?.agentLabel || "",
  { ownName: dispatchOwnName.value },
));
const dispatchTask = computed(() => subagentView.value?.task || t(
  props.toolCall.status === "preparing" ? "chat.subagent.taskPreparing" : "chat.subagent.taskFallback",
));

// A missing definition may arrive later. Both the name and avatar then update together.
watch(
  [dispatchAgentName, subagentsCache.items],
  () => {
    const name = dispatchAgentName.value;
    if (!name) return;
    const hit = subagentsCache.items.value.some(item => item.state_key === name || item.name === name);
    if (!hit) void subagentsCache.get().catch(() => {});
  },
  { immediate: true },
);
</script>
