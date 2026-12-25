<template>
  <section v-if="notes?.length" class="engine-reminders" :aria-label="$t('chat.reminder.aria')">
    <div v-for="(note, index) in notes" :key="`${note.kind}:${index}`">
      <span class="reminder-title">{{ note.title || $t('chat.reminder.title') }}</span>
      <pre>{{ note.content }}</pre>
      <MarkdownRenderer
        v-if="note.kind === 'tool_result_offloaded' && resourceFileLink(note.payload?.uri)"
        :content="resourceFileLink(note.payload?.uri)"
      />
    </div>
  </section>
</template>

<script setup lang="ts">
import type { EngineReminder } from "@anywhere-x/engine-sdk";
import { resourceFileLink } from "../../utils/markdownLinks";
import MarkdownRenderer from "./MarkdownRenderer.vue";
defineProps<{ notes?: EngineReminder[] }>();
</script>

<style scoped>
.engine-reminders { padding: var(--space-2-5) var(--space-3); border-left: 2px solid var(--color-border); color: var(--color-text-secondary); }
.reminder-title { font-size: var(--font-size-caption); color: var(--color-text-tertiary); }
pre { margin: var(--space-1) 0 0; white-space: pre-wrap; overflow-wrap: anywhere; font: inherit; font-size: var(--font-size-xs); }
</style>
