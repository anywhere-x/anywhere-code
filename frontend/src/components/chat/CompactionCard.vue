<template>
  <!-- The summary, when present, expands in place. -->
  <div class="compaction-card">
    <button
      type="button"
      class="compaction-row"
      :class="{ 'is-expandable': canExpand }"
      :disabled="!canExpand"
      :aria-expanded="canExpand ? expanded : undefined"
      :aria-label="title"
      @click="toggle"
    >
      <span class="compaction-title">
        <ChatIcon class="compaction-icon" name="compaction" />
        <span class="compaction-lead">{{ title }}</span>
      </span>
      <ChatIcon v-if="canExpand" class="compaction-arrow" :class="{ expanded }" name="arrow-right" />
    </button>

    <div v-if="expanded && canExpand" class="compaction-body">
      <MarkdownRenderer class="compaction-summary" :content="summary ?? ''" />
      <MarkdownRenderer v-if="archiveLink" :content="archiveLink" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import ChatIcon from "./ChatIcon.vue";
import MarkdownRenderer from "./MarkdownRenderer.vue";
import { resourceFileLink } from "../../utils/markdownLinks";
import { compactionNoticeTitle } from "../../view/entryViews";

const props = defineProps<{
  outcome: string;
  reason?: string;
  /** Summary body (Markdown). */
  summary?: string;
  archiveUri?: string;
}>();

const title = computed(() => compactionNoticeTitle(props.outcome, props.reason));

const archiveLink = computed(() => resourceFileLink(props.archiveUri));
const canExpand = computed(() => !!props.summary?.trim() || !!archiveLink.value);
const expanded = ref(false);

/** Expanding comes only from a user click; when the summary becomes empty the card also collapses, avoiding an empty tray. */
function toggle(): void {
  if (!canExpand.value) return;
  expanded.value = !expanded.value;
}
watch(canExpand, (canExpand) => {
  if (!canExpand) expanded.value = false;
});

</script>

<style scoped>
/* Row metrics copy InboxMessageCard's `.inbox-msg-*` (which in turn copy ToolCallItem), defined scoped
   here rather than promoting shared styles to global. */
.compaction-row {
  position: relative;
  display: flex;
  align-items: center;
  gap: var(--space-1-5);
  min-height: var(--size-5-5);
  padding: var(--space-0-5) 0;
  border: 0;
  background: transparent;
  color: var(--color-text-tertiary, #9e978d);
  font-size: var(--font-size-xs);
  line-height: var(--font-size-xl);
  cursor: default;
  user-select: none;
  transition: color 0.2s;
  width: 100%;
  text-align: left;
}
/* Not expandable (no summary): only neutralizes the browser's greying of a disabled button, so this
   row stays the same shade as the other cards. */
.compaction-row:disabled { color: var(--color-text-tertiary, #9e978d); opacity: 1; }
.compaction-row.is-expandable { cursor: pointer; }
.compaction-row.is-expandable:hover { color: var(--color-text-secondary, #6e6860); }

.compaction-title {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  position: relative;
  min-width: 0;
}
.compaction-icon { width: var(--size-3-5); height: var(--size-3-5); font-size: var(--font-size-md); flex-shrink: 0; color: var(--color-text-secondary, #6e6860); }
.compaction-lead { flex: none; color: var(--color-text-secondary, #6e6860); }
.compaction-arrow {
  font-size: var(--font-size-xs);
  opacity: 0.6;
  flex-shrink: 0;
  transition: transform 0.25s cubic-bezier(0.4, 0, 0.2, 1), opacity 0.2s;
}
.compaction-arrow.expanded { transform: rotate(90deg); }
.compaction-row:hover .compaction-arrow { opacity: 1; }

/* Expanded tray: the same basis as the inbox card's `.inbox-msg-body` / tool card's `.tool-call-body`.
   Content cap (same token as the tool / inbox trays): a long summary scrolls inside instead of
   stretching the whole screen. */
.compaction-body {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  margin-top: var(--space-1-5);
  padding: var(--space-2);
  max-height: var(--size-87-5, 350px);
  overflow-y: auto;
  border: 1px solid var(--color-border-light, #e8e2d8);
  border-radius: var(--radius-sm);
  background: transparent;
}
.compaction-summary {
  padding: var(--space-0-5) var(--space-1);
  color: var(--color-text-primary, #2d2a26);
  font-size: var(--font-size-xs);
  line-height: 1.6;
  overflow-wrap: break-word;
}
</style>
