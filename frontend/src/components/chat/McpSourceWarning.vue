<template>
  <div class="mcp-source-warning">
    <button
      type="button"
      class="tool-row is-expandable mcp-source-warning-row"
      :aria-expanded="expanded"
      @click="expanded = !expanded"
    >
      <ChatIcon class="tool-row-tool-icon mcp-source-warning-icon" name="warning" aria-hidden="true" />
      <span class="mcp-source-warning-title">{{ title }}</span>
      <span class="mcp-source-warning-count">{{ t("view.notice.mcpSourceCount", { count: sources.length }) }}</span>
      <ChatIcon class="tool-row-arrow" :class="{ expanded }" name="arrow-right" aria-hidden="true" />
    </button>
    <div class="mcp-source-warning-body" :aria-hidden="!expanded" :inert="!expanded">
      <div class="mcp-source-warning-clip">
        <dl class="mcp-source-warning-list">
          <div v-for="source in sources" :key="source.name" class="mcp-source-warning-source">
            <dt>{{ source.name }}</dt>
            <dd>{{ source.reason }}</dd>
          </div>
        </dl>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref } from "vue";
import ChatIcon from "./ChatIcon.vue";
import { t } from "../../composables/useLocale";
import "./toolcards/toolRow.css";

defineProps<{
  title: string;
  sources: readonly { name: string; reason: string }[];
}>();

const expanded = ref(false);
</script>

<style scoped>
.mcp-source-warning-row {
  border-radius: var(--radius-sm);
  text-decoration: none;
}

.mcp-source-warning-row:focus-visible {
  color: var(--color-text-secondary);
}

.mcp-source-warning-title {
  min-width: 0;
  overflow-wrap: anywhere;
}

.mcp-source-warning-icon {
  color: var(--color-warning);
}

.mcp-source-warning-count {
  flex: none;
}

.mcp-source-warning-row:is(:focus-visible, [aria-expanded="true"]) .tool-row-arrow {
  opacity: 1;
}

.mcp-source-warning-body {
  display: grid;
  grid-template-rows: 1fr;
  opacity: 1;
  transition: grid-template-rows 0.25s ease, opacity 0.2s ease, visibility 0.25s;
}

.mcp-source-warning-body[aria-hidden="true"] {
  grid-template-rows: 0fr;
  opacity: 0;
  visibility: hidden;
}

.mcp-source-warning-clip {
  min-height: 0;
  min-width: 0;
  overflow: hidden;
}

.mcp-source-warning-list {
  display: grid;
  gap: var(--space-2);
  margin: var(--space-1-5) 0 0;
  padding: var(--space-2-5) var(--space-3);
  border-radius: var(--radius-md);
  background-color: var(--color-code-block-bg);
  font-size: var(--font-size-xs);
}

.mcp-source-warning-source {
  display: flex;
  flex-wrap: wrap;
  justify-content: space-between;
  gap: var(--space-0-5) var(--space-3);
  overflow-wrap: anywhere;
}

.mcp-source-warning-source dt {
  color: var(--color-text-primary);
  font-weight: 500;
}

.mcp-source-warning-source dd {
  margin: 0;
  color: var(--color-text-secondary);
}

@media (prefers-reduced-motion: reduce) {
  .mcp-source-warning-row,
  .mcp-source-warning-row .tool-row-arrow,
  .mcp-source-warning-body {
    transition: none;
  }
}
</style>
