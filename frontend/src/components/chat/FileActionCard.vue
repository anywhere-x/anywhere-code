<template>
  <!-- Every state is the same "summary + expandable content" panel; the failure state keeps the planned diff too, for post-mortems. -->
  <section
    class="file-action-card"
    :class="[statusClass, { 'is-transitional': isTransitionalPatch }]"
  >
    <header
      class="file-action-header"
      :class="{ 'is-expandable': canExpand }"
      @click="toggleExpanded"
    >
      <ChatIcon
        :name="operation === 'add' ? 'create-file' : 'edit-file'"
        class="file-operation-icon"
      />
      <span class="file-operation-label" v-scan="!isTerminal">{{ operationLabel }}</span>
      <template v-if="displayFileName">
        <span class="file-operation-separator">·</span>
        <FileTypeIcon :name="displayFileName" :size="14" class="file-action-icon" />
        <span class="file-path" :title="headerTooltip">{{ displayFileName }}</span>
      </template>
      <span v-if="stats.added || stats.removed" class="file-stats-separator">·</span>
      <span
        v-if="stats.added || stats.removed"
        class="diff-stats"
        :class="{ 'is-planned': stats.planned }"
      >
        <span v-if="stats.removed" class="diff-stat removed">−{{ stats.removed }}</span>
        <span v-if="stats.removed && stats.added" class="diff-stat-sep">/</span>
        <span v-if="stats.added" class="diff-stat added">+{{ stats.added }}</span>
      </span>
      <span v-if="file.status === 'skipped'">{{ t("chat.file.skipped") }}</span>
      <span v-if="file.status === 'blocked' || isFailed" class="file-state-status" role="img" :aria-label="statusLabel" :title="statusLabel">
        <WaitingHourglass v-if="file.status === 'blocked' && file.approval" class="is-tool-status" :active="true" />
        <ChatIcon v-else-if="file.status === 'blocked'" class="file-state-warn" name="warning" />
        <ChatIcon v-else class="file-state-err" :name="file.status === 'interrupted' ? 'interrupted' : 'close'" />
      </span>
      <!-- No right-end symbol while in flight: the execution state is expressed by the breathing lamp on the
           leading action icon, so no 13px empty placeholder anchor is needed. -->
      <ChatIcon v-if="canExpand" name="arrow-right" class="expand-icon" :class="{ expanded }" />
      <slot name="header-trailing"><ToolHeaderTrailing /></slot>
    </header>

    <div
      v-if="showBody"
      ref="bodyRef"
      class="file-action-body"
      :class="{ 'has-path': showFullPath }"
    >
      <!-- The second-level content card only shows the full path and the edited content; it does not fold. -->
      <TailPath v-if="showFullPath" class="body-full-path" :path="file.filePath" />
      <template v-if="visibleRows.length">
        <div v-if="expanded && truncationMessage" class="diff-truncated">{{ truncationMessage }}</div>
        <template v-for="row in visibleRows" :key="row.key">
          <div v-if="row.type === 'separator'" class="diff-hunk-separator">
            <span>{{ row.text }}</span>
          </div>
          <div v-else class="diff-row" :class="row.type">
            <span class="diff-gutter">
              <span class="diff-prefix">{{ row.type === "add" ? "+" : row.type === "remove" ? "−" : " " }}</span>
              <span class="diff-number">{{ row.lineNumber }}</span>
            </span>
            <code class="diff-text" v-html="row.html" />
          </div>
        </template>
      </template>
      <!-- When only a failure reason is available (no patch), the "no changes" placeholder is not rendered. -->
      <div v-else-if="!showFailureReason && !file.systemReminders?.length" class="diff-empty">
        {{ file.phase === 'generating' ? $t('chat.file.generating') : $t('chat.file.noChanges') }}
      </div>
      <div v-if="showFailureReason" class="file-result-error">{{ file.result }}</div>
      <EngineReminders :notes="file.systemReminders" />
    </div>
  </section>
</template>

<script setup lang="ts">
import EngineReminders from "./EngineReminders.vue";
import ToolHeaderTrailing from "./ToolHeaderTrailing.vue";
import WaitingHourglass from "./toolcards/WaitingHourglass.vue";
import { computed, nextTick, ref, watch } from "vue";
import hljs from "highlight.js/lib/core";
import bash from "highlight.js/lib/languages/bash";
import cpp from "highlight.js/lib/languages/cpp";
import css from "highlight.js/lib/languages/css";
import go from "highlight.js/lib/languages/go";
import java from "highlight.js/lib/languages/java";
import javascript from "highlight.js/lib/languages/javascript";
import json from "highlight.js/lib/languages/json";
import markdown from "highlight.js/lib/languages/markdown";
import python from "highlight.js/lib/languages/python";
import rust from "highlight.js/lib/languages/rust";
import scss from "highlight.js/lib/languages/scss";
import sql from "highlight.js/lib/languages/sql";
import typescript from "highlight.js/lib/languages/typescript";
import xml from "highlight.js/lib/languages/xml";
import yaml from "highlight.js/lib/languages/yaml";
import {
  tailCanonicalRows,
  truncationHint,
  isFailedStatus,
  type FileAction,
  type FilePatchFile,
} from "@/utils/fileActionView";
import ChatIcon from "./ChatIcon.vue";
import FileTypeIcon from "../common/FileTypeIcon.vue";
import TailPath from "../common/TailPath.vue";
import { t } from "../../composables/useLocale";
import { displayNameOf } from "./toolcards/registry";

hljs.registerLanguage("bash", bash);
hljs.registerLanguage("cpp", cpp);
hljs.registerLanguage("css", css);
hljs.registerLanguage("go", go);
hljs.registerLanguage("java", java);
hljs.registerLanguage("javascript", javascript);
hljs.registerLanguage("json", json);
hljs.registerLanguage("markdown", markdown);
hljs.registerLanguage("python", python);
hljs.registerLanguage("rust", rust);
hljs.registerLanguage("scss", scss);
hljs.registerLanguage("sql", sql);
hljs.registerLanguage("typescript", typescript);
hljs.registerLanguage("xml", xml);
hljs.registerLanguage("yaml", yaml);

// The type source of the card arguments lives in utils/fileActionView (the same source as
// fileActionFromTool); this only re-exports it for callers that still take the types through the component path.
export type { FileAction, FilePatchFile };

const props = defineProps<{ file: FileAction }>();
const emit = defineEmits<{
  "expand-change": [expanded: boolean];
}>();
// Cap on rendered diff preview lines: the collapsed state renders only a 2-line summary and the full set only on
// expand, so expanding within 500 lines is acceptable and the rest is folded behind a truncation hint.
const maxPreviewLines = 500;
// Line budget while streaming: when the model is still emitting arguments, only render/highlight this tail batch of
// lines — the whole text grows every frame, and re-laying out hundreds of lines per frame would stall the main thread;
// once the arguments stop (phase becomes empty) the cap opens up to maxPreviewLines.
const streamingRowBudget = 50;
const maxRenderedLineChars = 2_000;
const highlightCache = new Map<string, string>();
// Collapsed by default — the preparing state does not auto-expand; expanding only comes from a user click.
const expanded = ref(false);
watch(expanded, (value) => emit("expand-change", value));
const patchFile = computed(() => props.file.patch?.files?.[0]);
// The failure/interruption state keeps the planned diff; this flag only drives the warning icon in the summary bar and the error text display.
const isFailed = computed(() => isFailedStatus(props.file.status));
const isTerminal = computed(() => (
  props.file.status === "done"
  || props.file.status === "error"
  || props.file.status === "interrupted"
  || props.file.status === "skipped"
));
// While Edit/Write is unsettled the card shows the planned old/new text, not the file's real difference; the planned
// state and the real diff share one row renderer, distinguished only by lower red/green contrast (see
// is-transitional).
const isTransitionalPatch = computed(() => Boolean(patchFile.value?.planned));
const showFailureReason = computed(() => (
  Boolean(props.file.result)
  && (
    props.file.status === "error"
    || props.file.status === "interrupted"
    || props.file.applicationState === "unknown"
    || props.file.applicationState === "failed"
  )
));
// The card body shows diff rows, a failure reason, or reminders.
const canExpand = computed(() => (
  Boolean(patchFile.value?.hunks?.length)
  || showFailureReason.value
  || Boolean(props.file.systemReminders?.length)
));
// Expanded and a path exists: a sticky path bar sits at the top of the content panel and the panel's top padding is cleared so no gap shows through while scrolling.
const showFullPath = computed(() => expanded.value && Boolean(props.file.filePath));
// The collapsed state hides the second-level content entirely; only when expanded does the real file content card appear.
const showBody = computed(() => canExpand.value && expanded.value);
const operation = computed(() => patchFile.value?.operation || props.file.operation || "update");
const isPatch = computed(() => props.file.toolName.toLowerCase() === "apply_patch");
const operationLabel = computed(() => operation.value === "delete" ? t("Delete File") : displayNameOf(props.file.toolName, props.file.toolTitle));
// The header row shows only the filename; the full path is available in the hover title and stays pinned at the top of the content panel when expanded.
const displayFileName = computed(() => {
  const full = props.file.filePath || "";
  const name = props.file.fileName || (full ? full.slice(Math.max(full.lastIndexOf("/"), full.lastIndexOf("\\")) + 1) : "");
  return name || (props.file.status === "preparing" ? "" : t("chat.file.unnamed"));
});
const stats = computed(() => {
  const added = patchFile.value?.addedLines || 0;
  const removed = patchFile.value?.removedLines || 0;
  // Planned state (live output / awaiting approval / failure before dispatch): the line counts are "how many lines are
  // intended to be added/removed", read with the same numbers as a real diff but at lower contrast, so argument counts
  // are not mistaken for confirmed changes.
  return { added, removed, planned: Boolean(patchFile.value?.planned) };
});
/**Header hover: tool name (Write/Edit — merged from the tool card) + full path. */
const headerTooltip = computed(() => {
  if (props.file.fromPath) return `${props.file.fromPath} → ${props.file.filePath}`;
  if (isPatch.value) return `${operationLabel.value} · ${props.file.filePath}`;
  const lead = props.file.toolName;
  return lead ? `${lead} · ${props.file.filePath}` : props.file.filePath;
});
// canonical rows are only clipped within bounds; LCS is never re-run from the old/new text in the frontend.
const previewLimit = computed(() => (
  props.file.phase === "generating" ? streamingRowBudget : maxPreviewLines
));
const diffPreview = computed(() => tailCanonicalRows(
  patchFile.value?.hunks || [],
  previewLimit.value,
  maxRenderedLineChars,
  false,
));
const renderedCanonicalRowCount = computed(() => (
  diffPreview.value.rows.filter((row) => row.type !== "separator").length
));
const hiddenLineCount = computed(() => Math.max(
  0,
  diffPreview.value.totalRows - renderedCanonicalRowCount.value,
));
// No truncation hint while streaming output: the line count changes every frame, so the hint would only flicker into a stream of readout noise.
const truncationMessage = computed(() => (
  props.file.phase === "generating"
    ? null
    : truncationHint(hiddenLineCount.value, previewLimit.value)
));
const rows = computed(() => {
  const rawRows = diffPreview.value.rows;
  const language = languageForPath(patchFile.value?.path || props.file.filePath);
  const streaming = props.file.phase === "generating";
  const highlightFrom = streaming
    ? Math.max(0, rawRows.length - streamingRowBudget)
    : 0;
  return rawRows.map((row, index) => (
    row.type === "separator"
      ? { ...row, html: "" }
      : {
          ...row,
          html: highlightCode(
            row.text,
            language,
            index >= highlightFrom && !row.partial,
          ),
        }
  ));
});
const visibleRows = computed(() => rows.value);
// While editing or streaming generation the content is fully re-rendered every time, then pinned to the bottom so the newest code stays visible.
const bodyRef = ref<HTMLElement | null>(null);
function scrollBodyToBottom(): void {
  const el = bodyRef.value;
  if (el) el.scrollTop = el.scrollHeight;
}
watch(
  () => [props.file.phase, props.file.status, visibleRows.value],
  () => {
    // Always pinned to the bottom during the dynamic phase; scrolling is no longer forced after done, so reading is not interrupted.
    if (props.file.phase === "generating" || props.file.status === "running") {
      nextTick(scrollBodyToBottom);
    }
  },
);
function toggleExpanded(): void {
  if (!canExpand.value) return;
  expanded.value = !expanded.value;
}
const statusLabel = computed(() => {
  if (props.file.status === "blocked") return t("chat.tool.statusAwaitingConfirm");
  if (props.file.status === "running") return t("chat.tool.cardPrefixRunning");
  if (props.file.status === "done") return t("chat.file.written");
  if (props.file.status === "interrupted") return t("chat.file.interrupted");
  if (props.file.applicationState === "unknown") return t("chat.file.resultUnknown");
  return props.file.phase === "rejected" ? t("chat.file.rejected") : t("chat.tool.statusFailed");
});
const statusClass = computed(() => ({
  blocked: props.file.status === "blocked",
  running: props.file.status === "running" || props.file.status === "preparing",
  success: props.file.status === "done",
  error: props.file.status === "error" || props.file.status === "interrupted",
}));

function languageForPath(path: string): string | null {
  const extension = path.toLowerCase().split(".").pop() || "";
  const languages: Record<string, string> = {
    c: "c", cpp: "cpp", cs: "csharp", css: "css", go: "go", html: "xml",
    java: "java", js: "javascript", json: "json", jsx: "javascript",
    kt: "kotlin", md: "markdown", php: "php", py: "python", rb: "ruby",
    rs: "rust", scss: "scss", sh: "bash", sql: "sql", ts: "typescript",
    tsx: "typescript", vue: "xml", xml: "xml", yaml: "yaml", yml: "yaml",
  };
  const language = languages[extension];
  return language && hljs.getLanguage(language) ? language : null;
}

function highlightCode(text: string, language: string | null, enabled: boolean): string {
  if (!enabled || !language) return escapeHtml(text || " ");
  const key = `${language}:${text}`;
  const cached = highlightCache.get(key);
  if (cached) return cached;
  const html = hljs.highlight(text || " ", { language, ignoreIllegals: true }).value;
  highlightCache.set(key, html);
  if (highlightCache.size > 500) {
    const oldest = highlightCache.keys().next().value;
    if (typeof oldest === "string") highlightCache.delete(oldest);
  }
  return html;
}

function escapeHtml(text: string): string {
  return (text || " ")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}
</script>

<style scoped>
/* The summary row matches ToolCallItem exactly: same font, size, spacing, colour and hover. */
.file-action-card {
  margin: 0;
}
.file-action-header {
  position: relative;
  display: flex;
  align-items: center;
  gap: var(--space-1);
  width: 100%;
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
}
.file-action-header:hover {
  color: var(--color-text-secondary, #6e6860);
}
.file-action-header.is-expandable { cursor: pointer; }
.file-action-card.error .file-action-header {
  color: var(--color-text-tertiary, #9e978d);
  opacity: 1;
}
.file-action-card.error .file-state-err { color: var(--color-danger); }
.file-operation-icon {
  color: var(--color-text-secondary, #6e6860);
  width: var(--size-3-5);
  height: var(--size-3-5);
  flex: none;
}
/* Write/Edit retain their square SVG proportions without the old artwork's shrink. */
.file-operation-icon.chat-icon-read-file { transform: scale(0.82); }
.file-operation-label,
.file-path {
  color: var(--color-text-tertiary, #9e978d);
  font-family: var(--font-mono, "SF Mono", Menlo, monospace);
  font-size: var(--font-size-xs);
  font-weight: 400;
}
.file-operation-label,
.file-action-header:hover .file-operation-label {
  color: var(--color-text-secondary, #6e6860);
}
.file-action-header:hover .file-path {
  color: var(--color-text-tertiary, #9e978d);
}
.file-operation-label,
.file-operation-separator,
.file-stats-separator,
.file-action-icon { flex: none; }
.file-operation-separator,
.file-stats-separator { opacity: 0.6; }
.file-path {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.diff-stats {
  flex: none;
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  white-space: nowrap;
  font-family: var(--font-mono, "SF Mono", Menlo, monospace); /* 与文件名同字体：跨字体基线差会让数字观感浮高约 1px */
  font-size: var(--font-size-xs);
  font-weight: 400;
  line-height: 1;
}
.diff-stat.added { color: var(--color-success); }
.diff-stat.removed { color: var(--color-danger); }
/* Planned state (the real diff has not arrived: the card is not terminal): the line counts use lower contrast — the
   same rule as the planned-state row background — so argument line counts are not misread as confirmed changes. */
.diff-stats.is-planned .diff-stat.added {
  color: color-mix(in srgb, var(--color-success) 45%, var(--color-text-tertiary));
}
.diff-stats.is-planned .diff-stat.removed {
  color: color-mix(in srgb, var(--color-danger) 45%, var(--color-text-tertiary));
}
.diff-stat-sep { color: var(--color-text-tertiary); font-weight: 400; }
/* The action icon does not breathe/pulse while in flight (the same rule as the generic tool row and the terminal card:
 * "breathing" is reserved for dot-style breathing lamps). The in-flight state is expressed by the text shine on the row. */
/* Waiting for confirmation, other blocks and failures use an icon-only right end:
   error = cross / interrupted = broken link, with the status word in the hover title — matching ToolCallItem's icon language.
   The status cluster mirrors ToolCallItem's tool-call-status: a "·" prefix (2px right margin + 4px cluster gap = 6px
   from dot to symbol), cluster opacity 0.8, mount spacing 6px (header gap 4px + margin 2px). */
.file-state-status {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  margin-left: var(--space-0-5);
  flex: none;
  opacity: 0.8;
}
.file-state-status::before { content: '·'; margin-right: var(--space-0-5); opacity: 0.6; }
.file-state-warn {
  width: var(--size-3-25);
  height: var(--size-3-25);
  flex: none;
  color: var(--color-warning, #b8863c);
}
/* Cross on the right of the failure state: matches the close-icon semantics of ToolCallItem/ShellCard (the status word goes in the hover title). */
.file-state-err {
  width: var(--size-3-25);
  height: var(--size-3-25);
  flex: none;
  color: var(--color-danger);
}
.expand-icon {
  flex: none;
  width: var(--size-3);
  height: var(--size-3);
  margin-left: var(--space-0-5); /* 行尾箭头同样走 6px 挂载节奏（4px gap + 2px margin），对齐 ToolCallItem 行 gap */
  opacity: 0.6;
  transition: transform .16s ease, opacity 0.2s;
}
.expand-icon.expanded { transform: rotate(90deg); }
.file-action-header:hover .expand-icon { opacity: 1; }
.file-action-body {
  position: relative;
  max-height: var(--size-62-5);
  margin: var(--space-2) 0 0;
  overflow-y: auto;
  padding: 0 0 var(--space-1-5);
  border: 1px solid var(--color-border-light, #e8e2d8);
  border-radius: var(--radius-sm);
  background: var(--color-code-bg, #f7f5f0);
  font: 0.75rem/1.5 var(--font-mono, "SF Mono", Menlo, monospace);
}
/* Full path bar at the top of the expanded state: sticky, so the current file position stays visible while scrolling a
   long diff. With has-path the panel's padding-top is cleared so the path bar hugs the scroll container's clipping edge
   and diff rows cannot leak through the gap. */
.file-action-body.has-path { padding-top: 0; }
.body-full-path {
  position: sticky;
  top: 0;
  z-index: 1;
  padding: var(--space-2) var(--space-3);
  border-bottom: 1px solid var(--color-border-light, #e8e2d8);
  background: var(--color-code-bg, #f7f5f0);
  color: var(--color-text-tertiary, #9e978d);
  font: 0.65625rem/1.5 var(--font-mono, "SF Mono", Menlo, monospace);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.file-action-body.collapsed-preview {
  max-height: var(--size-12);
  overflow: hidden;
  padding: var(--space-0-75) 0;
  cursor: pointer;
}
.file-action-body.collapsed-preview::after {
  position: absolute;
  right: 0;
  bottom: 0;
  left: 0;
  height: var(--size-8-5);
  pointer-events: none;
  content: "";
  background: linear-gradient(
    to bottom,
    transparent,
    color-mix(in srgb, var(--color-code-bg) 94%, transparent)
  );
}
.diff-row {
  display: grid;
  grid-template-columns: var(--size-10-5) minmax(0, 1fr);
  min-height: var(--size-4-5);
  line-height: 1.5;
}
.diff-row.add { background: color-mix(in srgb, var(--color-success) 13%, transparent); }
.diff-row.remove { background: color-mix(in srgb, var(--color-danger) 13%, transparent); }
/* While Edit is unfinished this is the planned state, shown at lower contrast to distinguish it from the final diff. */
.file-action-card.is-transitional .diff-row.add {
  background: color-mix(in srgb, var(--color-success) 5%, transparent);
}
.file-action-card.is-transitional .diff-row.remove {
  background: color-mix(in srgb, var(--color-danger) 5%, transparent);
}
.file-action-card.is-transitional .diff-row.add .diff-prefix {
  color: color-mix(in srgb, var(--color-success) 62%, var(--color-code-text));
}
.file-action-card.is-transitional .diff-row.remove .diff-prefix {
  color: color-mix(in srgb, var(--color-danger) 62%, var(--color-code-text));
}
.diff-gutter {
  display: grid;
  grid-template-columns: var(--size-3) var(--size-7-5);
  align-items: baseline;
  color: var(--color-text-tertiary);
  user-select: none;
}
.diff-prefix { padding-left: var(--space-0-75); text-align: center; }
.diff-row.add .diff-prefix { color: var(--color-success); }
.diff-row.remove .diff-prefix { color: var(--color-danger); }
.diff-number { padding-right: var(--space-1); text-align: right; }
.diff-text { overflow-wrap: anywhere; color: var(--color-code-text); white-space: pre-wrap; }
.diff-hunk-separator {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: var(--size-6);
  padding: var(--space-0-5) var(--space-3) var(--space-0-5) var(--space-10-5);
  color: var(--color-text-tertiary);
  font: 0.625rem/1.5 system-ui, sans-serif;
}
.diff-hunk-separator::before,
.diff-hunk-separator::after {
  height: var(--size-0-25);
  flex: 1;
  content: "";
  background: var(--color-code-block-border);
}
.diff-hunk-separator span { flex: none; max-width: 55%; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.diff-text :deep(.hljs-comment), .diff-text :deep(.hljs-quote) { color: var(--color-code-comment); }
.diff-text :deep(.hljs-keyword), .diff-text :deep(.hljs-selector-tag), .diff-text :deep(.hljs-literal) { color: var(--color-code-keyword); }
.diff-text :deep(.hljs-string), .diff-text :deep(.hljs-regexp), .diff-text :deep(.hljs-attribute) { color: var(--color-code-string); }
.diff-text :deep(.hljs-number), .diff-text :deep(.hljs-symbol), .diff-text :deep(.hljs-bullet) { color: var(--color-code-number); }
.diff-text :deep(.hljs-title), .diff-text :deep(.hljs-section), .diff-text :deep(.hljs-function) { color: var(--color-code-function); }
.diff-text :deep(.hljs-variable), .diff-text :deep(.hljs-template-variable), .diff-text :deep(.hljs-params) { color: var(--color-warning); }
.diff-truncated {
  padding: var(--space-1-25) var(--space-2-5);
  border-bottom: 1px solid var(--color-code-block-border);
  color: var(--color-code-comment);
  background: var(--color-code-block-head);
  font: 0.6875rem/1.4 system-ui, sans-serif;
  text-align: center;
}
.diff-empty { padding: var(--space-3-5); color: var(--color-text-tertiary); text-align: center; }
.file-result-error {
  padding: var(--space-2) var(--space-2-5);
  border-top: 1px solid var(--color-border-light);
  color: var(--color-text-secondary);
  background: var(--color-code-bg);
  font: 0.6875rem/1.5 system-ui, sans-serif;
  overflow-wrap: anywhere;
}
.is-loading { animation: spin 1s linear infinite; }
@keyframes spin { to { transform: rotate(360deg); } }
</style>
