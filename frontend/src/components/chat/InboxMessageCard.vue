<template>
  <!-- Inbox message card (engine `inbox.message`): the **machine-delivered letters** such as
       subagent results / subagent messages / background process outcomes. Row metrics match the tool
       cards (ToolCallItem) — a 12px muted single line with no border and no background, so the two
       read as one family at a glance; clicking the row expands the body in place (markdown rendered
       as-is), with no popover and no teleport. -->
  <div class="inbox-msg">
    <button
      type="button"
      class="inbox-msg-row"
      :class="{ 'is-expandable': view.canExpand }"
      :disabled="!view.canExpand"
      :aria-expanded="view.canExpand ? expanded : undefined"
      :aria-label="ariaLabel"
      @click="toggle"
    >
      <span class="inbox-msg-title tool-row-title">
        <span class="tool-row-agent-action">
          <ChatIcon class="inbox-msg-icon tool-row-tool-icon" :class="{ 'is-subagent': view.icon === 'agent-inbox', 'is-process-notification': view.kind === 'background_process' }" :name="view.icon" />
          <span class="inbox-msg-lead tool-row-state">{{ lead }}</span>
        </span>
        <template v-if="senderLabel">
          <span class="inbox-msg-sep tool-state-sep" aria-hidden="true">·</span>
          <span class="tool-row-agent-identity">
            <InlineSubagentAvatar v-if="sourceAgentId" class="tool-row-agent-avatar" :agent-id="sourceAgentId" compact />
            <span class="inbox-msg-sender tool-row-agent-label" :title="senderLabel">{{ senderLabel }}</span>
          </span>
        </template>
        <!-- Title: the same slot as a tool card's "name" (after the lead-in). A delivery without a
             title shows only the lead-in and no empty segment (`hasTitle` separates "the engine
             really gave a title" from "degraded to the kind label"). -->
        <template v-if="view.hasTitle">
          <span class="inbox-msg-sep tool-state-sep" aria-hidden="true">·</span>
          <span class="inbox-msg-name tool-row-name" :title="view.title">{{ view.title }}</span>
        </template>
      </span>
      <ChatIcon v-if="view.canExpand" class="inbox-msg-arrow" :class="{ expanded }" name="arrow-right" />
    </button>

    <div v-if="expanded && view.canExpand" class="inbox-msg-body">
      <!-- Two render targets, decided by the view model: subagent words go through the shared
           MarkdownRenderer; a background process's raw terminal output skips Markdown entirely —
           plain <pre> in the ShellCard result-block look (dark terminal, monospace, whitespace
           preserved). -->
      <MarkdownRenderer v-if="view.presentation === 'markdown'" class="inbox-msg-detail" :content="view.detail" />
      <pre v-else class="inbox-msg-shell">{{ view.detail }}</pre>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch, type Ref } from "vue";
import type { SubagentView } from "../../services/timeline/viewTypes";
import ChatIcon from "./ChatIcon.vue";
import InlineSubagentAvatar from "./InlineSubagentAvatar.vue";
import { useSubagentLabels } from "./useSubagentLabels";
import MarkdownRenderer from "./MarkdownRenderer.vue";
import { inboxLead, inboxMessageView, isInboxNotice } from "./inboxMessageView";
import "./toolcards/toolRow.css";

const props = defineProps<{
  /** Engine entry category, e.g. `inbox.subagent_result`. */
  noticeKind: string;
  sourceAgentId?: string;
  /** Keep the ref so labels arriving after the timeline update existing cards. */
  subagents?: Readonly<Ref<SubagentView[]>>;
  /** Title from the engine; the row falls back to the kind label when absent. */
  title?: string;
  /** Delivery body (may be multi-line text / Markdown); the row is not expandable when empty. */
  detail?: string;
}>();

const view = computed(() => inboxMessageView({
  noticeKind: props.noticeKind,
  title: props.title,
  detail: props.detail,
}));

const lead = computed(() => inboxLead(view.value.kind));
const senders = useSubagentLabels(
  () => view.value.icon === "agent-inbox" && props.sourceAgentId ? [props.sourceAgentId] : [],
  () => props.subagents?.value,
);
const senderLabel = computed(() => senders.value[0]?.label ?? "");
const expanded = ref(false);

/** Expanding comes only from a user click; when the body becomes empty (the delivery was rewritten) it also collapses, avoiding an empty tray. */
function toggle(): void {
  if (!view.value.canExpand) return;
  expanded.value = !expanded.value;
}
watch(() => view.value.canExpand, (canExpand) => {
  if (!canExpand) expanded.value = false;
});

/** When collapsed, screen readers must get what the row does not show: the kind (the row only has an icon) and the title. */
const ariaLabel = computed(() => {
  const kind = isInboxNotice(props.noticeKind) ? `${lead.value} · ${view.value.label}` : view.value.label;
  return [kind, senderLabel.value, view.value.hasTitle ? view.value.title : ""].filter(Boolean).join(" · ");
});
</script>

<style scoped>
/* Row metrics copy ToolCallItem's `.tool-call-row` / `.tool-call-title` / `.tool-call-name` /
   `.tool-state-sep` / `.tool-call-arrow` values, so the cards read as one family; but they are
   **defined scoped inside this component** rather than promoting the tool-card styles to global
   (which would drag every tool card along). */
.inbox-msg-row {
  box-sizing: border-box;
  font-family: inherit;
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
/* Not expandable (empty body): only neutralizes the browser's greying of a disabled button and
   leaves the row colour untouched — otherwise this message would suddenly be one shade brighter
   than the other cards (the same handling as tool cards). */
.inbox-msg-row:disabled { color: var(--color-text-tertiary, #9e978d); opacity: 1; }
.inbox-msg-row.is-expandable { cursor: pointer; }
.inbox-msg-row.is-expandable:hover { color: var(--color-text-secondary, #6e6860); }

.inbox-msg-icon { width: var(--size-3-5); height: var(--size-3-5); font-size: var(--font-size-md); flex-shrink: 0; color: var(--color-text-secondary, #6e6860); }
.inbox-msg-icon.is-process-notification { width: var(--size-4); height: var(--size-4); }
/* The subagent lifecycle's one purple (declared per theme as --color-subagent): the dispatch row's magic wand and these
   inbox rows share it, so "a worker is sent out" and "the worker's words come back" read as the same story. */
.inbox-msg-icon.is-subagent { color: var(--color-subagent, #8b5cf6); }
/* Reuse the tool-row colours while keeping the inbox typography. */
.inbox-msg-lead { flex: none; }
.inbox-msg-sender {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 12em;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.inbox-msg-sep { flex: none; opacity: 0.6; }
.inbox-msg-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.inbox-msg-arrow {
  font-size: var(--font-size-xs);
  opacity: 0.6;
  flex-shrink: 0;
  transition: transform 0.25s cubic-bezier(0.4, 0, 0.2, 1), opacity 0.2s;
}
.inbox-msg-arrow.expanded { transform: rotate(90deg); }
.inbox-msg-row:hover .inbox-msg-arrow { opacity: 1; }

/* Expanded area: the same tray basis as a tool card's `.tool-call-body` (thin border, no
   background, so the body sits directly on the item background and layers by position).
   Content cap (same token as the tool / compaction trays): a long delivery body scrolls inside
   instead of stretching the whole screen. */
.inbox-msg-body {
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
/* Body typography follows `.tool-call-report` (markdown laid out directly inside the tray). */
.inbox-msg-detail {
  padding: var(--space-0-5) var(--space-1);
  color: var(--color-text-primary, #2d2a26);
  font-size: var(--font-size-xs);
  line-height: 1.6;
  overflow-wrap: break-word;
}
/* Shell-result body of a background process: raw text, no Markdown pass. Same face as ShellCard's
   `.shell-output` — dark terminal block, monospace, whitespace preserved, long lines wrapped. */
.inbox-msg-shell {
  margin: 0;
  padding: var(--space-2-5) var(--space-3);
  border-radius: var(--radius-sm);
  background: var(--color-code-block-bg, #0d1117);
  color: var(--color-code-block-text, #e6edf3);
  font-family: var(--font-mono, "SF Mono", "Fira Code", Menlo, Consolas, monospace);
  font-size: var(--font-size-xs);
  line-height: 1.5;
  white-space: pre-wrap;
  word-break: break-all;
}
</style>
