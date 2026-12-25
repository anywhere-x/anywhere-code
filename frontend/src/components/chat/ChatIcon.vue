<template>
  <component :is="icon" :class="['chat-icon', `chat-icon-${name}`]" />
</template>

<script setup lang="ts">
import { computed } from "vue";
import { chatIconComponents, type ChatIconName } from "../../icons/chat";

export type { ChatIconName } from "../../icons/chat";

const props = defineProps<{ name: ChatIconName }>();
const icon = computed(() => chatIconComponents[props.name] ?? chatIconComponents.tool);
</script>

<style scoped>
.chat-icon {
  display: inline-block;
  width: 1em;
  height: 1em;
  vertical-align: middle;
  flex-shrink: 0;
}
</style>
