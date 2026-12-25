<template>
  <DispatchSummaryRow
    v-if="inherited && inheritedDisplay"
    :avatar="inheritedDisplay.avatar"
    :agent-label="inheritedDisplay.label"
    :task="inherited.taskTitle"
    :can-open="true"
    :open-hint="t('chat.subagent.openOriginal')"
    @open="openInherited"
  />
  <DispatchSubagentCard v-else :tool-call="toolCall" :session-id="sessionId" :current-device-id="currentDeviceId" @open-subagent="$emit('open-subagent', $event)" />
</template>
<script setup lang="ts">
import { computed, inject } from "vue";
import DispatchSubagentCard from "./DispatchSubagentCard.vue";
import DispatchSummaryRow from "./DispatchSummaryRow.vue";
import { subagentsCache } from "../../../../caches/resources";
import { t } from "../../../../composables/useLocale";
import { subagentDefinitionDisplay } from "../../../../utils/subagentDisplay";
import { INHERITED_SUBAGENT_CONTEXT_KEY, inheritedSubagentFor } from "../../inheritedSubagentContext";
import { subagentDispatchView, type SubagentDispatchView } from "../../toolCallView";
import type { ToolCall } from "../types";
const props = defineProps<{ toolCall: ToolCall; sessionId?: string; currentDeviceId?: string }>();
defineEmits<{ 'open-subagent': [view: SubagentDispatchView] }>();
const history = inject(INHERITED_SUBAGENT_CONTEXT_KEY, null);
const inherited = computed(() => {
  const view = subagentDispatchView(props.toolCall.name || "", props.toolCall.args || "", props.toolCall.result || "", props.toolCall.childAgentId, props.toolCall.status === "interrupted", props.toolCall.id);
  return inheritedSubagentFor(view?.childAgentId, history?.references.value ?? [], history?.current.value ?? []);
});
const inheritedDisplay = computed(() => inherited.value
  ? subagentDefinitionDisplay(inherited.value.name, subagentsCache.items.value)
  : null);

function openInherited() {
  if (inherited.value) history?.open(inherited.value);
}
</script>
