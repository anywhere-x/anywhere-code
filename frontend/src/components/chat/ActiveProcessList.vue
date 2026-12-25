<template>
  <section v-if="processes.length" class="process-list composer-entry-frame" :aria-label="$t('chat.process.listAria')">
    <button
      type="button"
      class="process-header composer-entry-trigger"
      :title="`${$t('chat.process.heading')} (${processes.length})`"
      :aria-label="`${$t('chat.process.heading')} (${processes.length})`"
      @click="emit('open')"
    >
      <ChatIcon class="composer-entry-icon" name="background-process" />
      <span class="composer-entry-count">{{ processes.length }}</span>
    </button>
  </section>
</template>

<script setup lang="ts">
import type { ActiveProcessItem } from "../../api";
import ChatIcon from "./ChatIcon.vue";

defineProps<{ processes: ActiveProcessItem[] }>();
const emit = defineEmits<{ open: [] }>();
</script>

<style scoped src="./composerEntry.css"></style>
