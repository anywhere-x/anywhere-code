<template>
  <!-- SubagentStatus: generic tool row (icon/summary/status are declared in the registry; expand to see inputs/results). -->
  <ToolRowCard v-bind="$attrs" :tool-call="toolCall" :session-id="sessionId" :current-device-id="currentDeviceId" />
</template>

<script setup lang="ts">
import ToolRowCard from "../ToolRowCard.vue";
import type { ToolCall } from "../types";

defineProps<{
  toolCall: ToolCall;
  sessionId?: string;
  currentDeviceId?: string;
}>();
</script>
