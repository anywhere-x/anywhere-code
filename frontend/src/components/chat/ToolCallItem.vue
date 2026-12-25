<template>
  <div class="product-tool-card">
    <QuestionCard v-if="isQuestion" :tool-call="toolCall" />
    <ToolRowCard v-else :tool-call="toolCall" :session-id="sessionId" :current-device-id="currentDeviceId" v-bind="$attrs" />
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import ToolRowCard from "./toolcards/ToolRowCard.vue";
import QuestionCard from "./QuestionCard.vue";
import { environmentForm } from "./questionPayload";
import { anywhereOperation } from "./toolcards/anywherePresentation";
import { isQuestionTool } from "./questionTool";
import type { ToolCall } from "./toolcards/types";
const props = defineProps<{
  toolCall: ToolCall;
  currentDeviceId?: string;
  sessionId?: string;
}>();
const isQuestion = computed(() => isQuestionTool(props.toolCall.name)
  || anywhereOperation(props.toolCall.name, props.toolCall.args)?.command === "ask_user_question"
  || (props.toolCall.waitRequest?.block?.kind === "question" && !environmentForm(props.toolCall.waitRequest.block.payload)));
</script>
