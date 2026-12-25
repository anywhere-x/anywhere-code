<template>
  <section v-if="subagents.length" class="subagent-entry composer-entry-frame" :aria-label="$t('chat.subagent.entryAria')">
    <button
      type="button"
      class="subagent-entry-btn composer-entry-trigger"
      :title="$t('chat.subagent.workingCountTitle', { n: subagents.length })"
      :aria-label="$t('chat.subagent.workingCountTitle', { n: subagents.length })"
      @click="emit('open')"
    >
      <ChatIcon class="composer-entry-icon" name="agent" />
      <span class="composer-entry-count">{{ subagents.length }}</span>
    </button>
  </section>
</template>

<script setup lang="ts">
/** Subagent entry above the composer; opens the panel containing the list and details. */
import { type ActiveSubagentItem } from "../../api";
import ChatIcon from './ChatIcon.vue';

defineProps<{ subagents: ActiveSubagentItem[] }>();
const emit = defineEmits<{ open: [] }>();
</script>

<style scoped src="./composerEntry.css"></style>
