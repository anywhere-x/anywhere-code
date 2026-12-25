<template>
  <!-- Shell command: a Test Agent style terminal card (the only element that deliberately keeps its card
       form — it should look like a terminal). With a border + header (purpose/command/timeout/status);
       collapsed by default, and clicking the title toggles expansion both while running and after it
       ends. -->
  <div class="shell-action" :class="statusClass">
    <div class="shell-header" @click="toggleExpand">
      <ChatIcon class="shell-icon" name="terminal" />
      <span class="shell-action-label" v-scan="!done">{{ shell.title }}</span>
      <span v-if="headerDetail" class="shell-separator">·</span>
      <span
        v-if="headerDetail"
        class="shell-command-preview"
        :class="{ 'is-purpose': headerIsPurpose }"
      >{{ headerDetail }}</span>
      <span v-if="isBackgrounded" class="shell-state-label">{{ $t('chat.shell.background') }}</span>
      <span class="shell-controls">
        <!-- Long-duration readout: only cards whose final duration exceeds the threshold get a duration at the right end (short calls are not disturbed). -->
        <span v-if="longDurationLabel" class="shell-duration">{{ longDurationLabel }}</span>
        <!-- Status symbols appear only on genuine exceptions (waiting-for-confirmation hourglass /
             failure-interruption icon); a normal in-flight run renders nothing (the in-flight state is
             expressed by the text shine on the row; icons do not pulse, and no empty placeholder anchor is
             reserved — an empty placeholder would push the normal-state chevron meaninglessly far away).
             The exit code is execution-result information, not a failure verdict, so it is not marked at
             the row start. -->
        <span v-if="hasStatusSymbol" class="shell-status">
          <span v-if="isBlocked && shell.approval" class="shell-approval-hourglass" role="img"
            :aria-label="$t('chat.tool.statusAwaitingConfirm')" :title="$t('chat.tool.statusAwaitingConfirm')">
            <WaitingHourglass class="is-tool-status" :active="true" />
          </span>
          <ChatIcon v-else-if="isBlocked" class="status-warn" name="warning" :title="$t('chat.tool.statusAwaitingConfirm')" />
          <ChatIcon
            v-else-if="shell.status === 'error' || shell.status === 'interrupted'"
            class="status-err"
            :name="shell.status === 'interrupted' ? 'interrupted' : 'close'"
            :title="shell.status === 'interrupted' ? $t('chat.tool.statusInterrupted') : $t('chat.tool.statusFailed')"
          />
        </span>
        <ChatIcon
          class="expand-arrow"
          :class="{ expanded }"
          name="arrow-right"
        />
        <slot name="header-trailing"><ToolHeaderTrailing /></slot>
      </span>
    </div>
    <div v-if="expanded" ref="bodyRef" class="shell-body">
      <div v-if="cwd || command" class="shell-facts">
        <!-- No "directory" label: the device tag already says what this row is. -->
        <DeviceDirTag v-if="cwd" class="shell-fact" :cwd="cwd" :devices="devices" :device-id="deviceId" />
        <div v-if="command" class="shell-fact">
          <span class="shell-detail-label">{{ $t('chat.shell.command') }}</span>
          <code class="shell-fact-value shell-command-text">{{ command }}</code>
        </div>
        <button
          v-if="command && shell.status !== 'preparing'"
          type="button"
          class="shell-copy-btn command-copy-btn"
          :class="{ 'is-copied': isCopied('command') }"
          @click.stop="copyCommand"
        >
          <ChatIcon :name="isCopied('command') ? 'check' : 'copy'" />
          {{ isCopied('command') ? $t('chat.shell.commandCopied') : $t('chat.shell.copyCommand') }}
        </button>
      </div>
      <div v-if="output" class="output-wrap shell-result-section">
        <button
          type="button"
          class="shell-copy-btn output-copy-btn"
          :class="{ 'is-copied': isCopied('output') }"
          @click.stop="copyOutput"
        >
          <ChatIcon :name="isCopied('output') ? 'check' : 'copy'" />
          {{ isCopied('output') ? $t('chat.shell.outputCopied') : $t('chat.shell.copyOutput') }}
        </button>
        <pre class="shell-output">{{ output }}</pre>
      </div>
      <div v-else-if="done && !isBackgrounded && !shell.systemReminders?.length" class="shell-empty">
        <template v-if="isSuccess">
          <ChatIcon class="status-ok" name="check" /> {{ $t('chat.shell.successNoOutput') }}
        </template>
        <template v-else-if="shell.status === 'interrupted'">
          <ChatIcon class="status-err" name="interrupted" /> {{ $t('chat.tool.statusInterrupted') }}
        </template>
        <template v-else>
          <ChatIcon class="status-err" name="close" /> {{ $t('chat.shell.failureNoOutput') }}
        </template>
      </div>
      <MarkdownRenderer v-if="logLink" :content="logLink" />
      <EngineReminders :notes="shell.systemReminders" />
    </div>
  </div>
</template>

<script setup lang="ts">
import EngineReminders from "./EngineReminders.vue";
import MarkdownRenderer from "./MarkdownRenderer.vue";
import { resourceFileLink } from "../../utils/markdownLinks";
import ToolHeaderTrailing from "./ToolHeaderTrailing.vue";
import WaitingHourglass from "./toolcards/WaitingHourglass.vue";
import type { EngineReminder } from "@anywhere-x/engine-sdk";
import { computed, nextTick, ref, watch } from "vue";
import DeviceDirTag from "./DeviceDirTag.vue";
import { useAppStore } from "../../stores/app";
import { useCopyFeedback } from "../../composables/useCopyFeedback";
import ChatIcon from "./ChatIcon.vue";
import { longToolDurationLabel } from "./toolCallView";

export interface ShellCall {
  id: string;
  name: string;
  title: string;
  command: string;
  /** Working directory the command runs in (the tool's own `cwd` argument); empty when the default
   * workspace directory applies. */
  cwd: string;
  purpose: string;
  output: string;
  systemReminders?: EngineReminder[];
  backgrounded: boolean;
  logUri?: string;
  status: "preparing" | "running" | "background" | "done" | "error" | "blocked" | "interrupted";
  /** Outstanding human approval for this tool call. */
  approval?: { blockId: string; reason: string } | null;
  /**Measured execution duration once settled (engine message.execution_time_ms; only present after
   * tool.ended). Long runs (>3 minutes) get a readout at the right end of the row. */
  executionTimeMs?: number;
}

const props = withDefaults(defineProps<{ shell: ShellCall; currentDeviceId?: string }>(), { currentDeviceId: "" });
const emit = defineEmits<{
  "expand-change": [expanded: boolean];
}>();
const { copy, isCopied } = useCopyFeedback();
const logLink = computed(() => resourceFileLink(props.shell.logUri));

// Collapsed by default — execution never auto-expands; expanding is available from the first live frame.
const expanded = ref(false);
watch(expanded, (value) => emit("expand-change", value));
function toggleExpand() {
  // A live tool call already has useful partial command/output data. Let the user open it
  // before the model finishes emitting the JSON arguments.
  expanded.value = !expanded.value;
}

const isBlocked = computed(() => props.shell.status === "blocked");
const isBackgrounded = computed(() => props.shell.backgrounded || props.shell.status === "background");
const done = computed(
  () => isBackgrounded.value || ["done", "error", "interrupted"].includes(props.shell.status),
);
const isSuccess = computed(() => props.shell.status === "done");
/** Long-duration readout: cards whose final duration exceeds the threshold get a duration at the right end
 * of the row (short calls are not disturbed). The value only appears after tool.ended settles (running cards
 * have no executionTimeMs). */
const longDurationLabel = computed(() => longToolDurationLabel(props.shell.executionTimeMs));
/** Right-end symbols to render (waiting-for-confirmation hourglass / failure-interruption icon) — the symbol
 * cluster and its "·" prefix appear only together with a symbol; a successful final state renders no empty
 * cluster. */
const hasStatusSymbol = computed(
  () => isBlocked.value || ["error", "interrupted"].includes(props.shell.status),
);
const command = computed(() => props.shell.command);
const cwd = computed(() => (props.shell.cwd || "").trim());
const store = useAppStore();
const devices = computed(() => store.availableDevices);
const deviceId = computed(() => props.currentDeviceId || store.currentDeviceId || "local");
const purpose = computed(() => (props.shell.purpose || "").trim());
const headerIsPurpose = computed(() => Boolean(purpose.value));
/**Header secondary text = the command's **intent** (the description declared by the model): that is what this
 * row "is going to do", while the command body is only visible when expanded.
 *
 * In the active state (not yet settled) **only the intent is shown**, and nothing at all when there is no
 * intent: the command body is the "how" detail, and while streaming it is still half-finished pipes and
 * quotes — putting it in the header is unreadable and squeezes out the status slot; only a settled card falls
 * back to the command, when it is the fact of "what actually ran" and worth a line.
 *
 * The settled basis matches `done` (backgrounding also counts as settled: the tool has returned and the
 * command is a fait accompli). */
const headerDetail = computed(() => {
  // The fallback does not use the title: the title already shows on the label, so falling back to it again
  // would produce "run command · run command" — while the arguments have not streamed in, only the title is
  // shown.
  if (!done.value) return purpose.value;
  return (purpose.value || command.value || "").trim();
});
const output = computed(() => props.shell.output);
const bodyRef = ref<HTMLElement | null>(null);

function scrollBodyToBottom(): void {
  const el = bodyRef.value;
  if (el) el.scrollTop = el.scrollHeight;
}

watch(
  () => [output.value, props.shell.status, expanded.value] as const,
  () => {
    // The execution/output stage expanded by the user is pinned to the bottom, aligning with the File Action streaming preview.
    if (expanded.value && !done.value && !isBlocked.value) {
      nextTick(scrollBodyToBottom);
    }
  },
);
const statusClass = computed(() => ({
  running: !isBackgrounded.value && (props.shell.status === "running" || props.shell.status === "preparing"),
  blocked: isBlocked.value,
  background: isBackgrounded.value,
  success: isSuccess.value,
  error: props.shell.status === "error" || props.shell.status === "interrupted",
}));

async function copyOutput() {
  await copy(props.shell.output || "", "output");
}

async function copyCommand() {
  await copy(props.shell.command || "", "command");
}
</script>

<style scoped>
/* Terminal card: the border/background are kept on purpose — a shell should look like a terminal */
.shell-action {
  margin: 0;
  overflow: hidden;
  font-size: var(--font-size-xs);
}

.shell-header {
  position: relative;
  display: flex; align-items: center; gap: var(--space-1); /* 对齐 FileActionCard/ToolCallItem title 的 4px 分隔节奏——6px 时中间「·」每侧远 2px */
  min-height: var(--size-5-5); padding: var(--space-0-5) 0;
  cursor: pointer; user-select: none;
  color: var(--color-text-tertiary, #9e978d);
  line-height: var(--font-size-xl);
  transition: color 0.2s;
}
.shell-header:hover { color: var(--color-text-secondary, #6e6860); }
.shell-icon { width: var(--size-3-5); height: var(--size-3-5); font-size: var(--font-size-md); flex-shrink: 0; color: var(--color-text-secondary, #6e6860); }
/* The terminal icon does not breathe/pulse while in flight (the same rule as the generic tool row and the
 * file action card: "breathing" is reserved for dot-style breathing lamps). The in-flight state is expressed
 * by the text shine on the row. */
.shell-action-label,
.shell-separator { flex: none; }
.shell-action-label { white-space: nowrap; color: var(--color-text-secondary, #6e6860); }
.shell-separator { opacity: 0.6; }
.shell-command-preview {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-weight: 400;
  font-size: var(--font-size-xs);
  font-family: var(--font-mono, "SF Mono", Menlo, Consolas, monospace);
  color: var(--color-text-tertiary, #9e978d);
}
/* Purpose and command previews share the secondary role; the action label carries emphasis. */
.shell-command-preview.is-purpose {
  font-family: inherit;
  color: var(--color-text-tertiary, #9e978d);
}
.shell-header:hover .shell-command-preview.is-purpose {
  color: var(--color-text-tertiary, #9e978d);
}
.shell-controls { display: inline-flex; align-items: center; gap: var(--space-1-5); margin-left: 0; flex-shrink: 0; }
/* Long-duration readout (>3 minutes): orange hint — a slow call deserves to be seen at a glance.
   The leading "·" uses the same separator convention as the command preview. */
.shell-duration { color: var(--color-warning, #b8863c); font-size: var(--font-size-caption); font-variant-numeric: tabular-nums; white-space: nowrap; }
.shell-duration::before { content: '·'; margin-right: var(--space-0-75); opacity: 0.6; }
.copy-command-btn {
  display: inline-flex; align-items: center; justify-content: center;
  height: var(--size-5-5); padding: 0 var(--space-1-25); gap: var(--space-0-75);
  border: none; border-radius: var(--radius-subtle);
  background: transparent; color: var(--color-text-tertiary, #9e978d);
  cursor: pointer; opacity: 0; transition: opacity .15s ease, background .15s ease, color .15s ease;
}
.shell-header:hover .copy-command-btn { opacity: 1; }
.copy-command-btn.is-copied { opacity: 1; }
.copy-command-btn:hover {
  background: var(--color-bg-primary, #faf8f4);
  color: var(--color-primary, #3d7a6e);
}
/* The symbol cluster mirrors ToolCallItem's tool-call-status: a "·" prefix (12px font size, 2px right margin
   + 4px cluster gap = 6px from dot to symbol), cluster opacity 0.8, symbol size 13px, mount spacing 6px
   (header gap 4px + margin 2px). */
.shell-status {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  margin-left: var(--space-0-5);
  flex-shrink: 0;
  font-size: var(--font-size-sm);
  opacity: 0.8;
}
.shell-status::before { content: '·'; margin-right: var(--space-0-5); opacity: 0.6; font-size: var(--font-size-xs); }
.shell-state-label { color: var(--color-warning, #b8863c); font-size: var(--font-size-xs); white-space: nowrap; }
.shell-approval-hourglass { display: inline-flex; flex: none; }
.status-warn { color: var(--color-warning, #b8863c); display: inline-flex; }
.status-ok { color: var(--color-success, #22c55e); display: inline-flex; }
.status-err { color: var(--color-danger); display: inline-flex; }
.shell-status .is-loading { animation: shell-spin 1s linear infinite; }
@keyframes shell-spin { to { transform: rotate(360deg); } }

.expand-arrow {
  font-size: var(--font-size-xs); color: var(--color-text-tertiary, #9e978d); flex-shrink: 0;
  opacity: 0.6; /* 行尾箭头与 ToolCallItem 同透明度档（hover 亮起） */
  transition: transform 0.25s cubic-bezier(0.4, 0, 0.2, 1), opacity 0.2s;
}
.shell-header:hover .expand-arrow { opacity: 1; }
.expand-arrow.expanded { transform: rotate(90deg); }

.shell-body {
  position: relative;
  margin-top: var(--space-2);
  max-height: var(--size-62-5);
  overflow-y: auto;
  border: 1px solid var(--color-border-light, #e8e2d8);
  border-radius: var(--radius-sm);
  background: var(--color-code-bg, #f7f5f0);
}
/* Facts (cwd / command) are running text, one paragraph per fact — the same rule as the process
   detail: the value starts right after its label when it fits on that line, and as soon as it
   has to wrap, every wrapped line starts from the beginning of the row and uses the whole width.
   The card is the size container: the strip reserved for the hover copy action follows the card's
   own width instead of a fixed 96px that would eat a third of a narrow card. */
.shell-body {
  container: shell-card / inline-size;
}
.shell-facts {
  position: relative;
  padding: var(--space-2) var(--space-3);
  background: var(--color-code-bg, #f7f5f0);
  color: var(--color-text-secondary, #6e6860);
  font-size: var(--font-size-xs);
  line-height: 18px;
}
/* The directory fact is the tag component's own root (which styles itself inline); the host
   rule is a two-class selector so it wins regardless of stylesheet order. */
.shell-facts .shell-fact { display: block; min-width: 0; }
.shell-fact + .shell-fact { margin-top: var(--space-0-5); }
/* Wide card: a permanent strip keeps the hover copy action from covering the command text.
   Narrow card (below 460px): a reserved strip would eat a third of the width, so the action
   leaves the top-right corner and joins the flow as its own right-aligned row under the facts —
   it can never cover the path or the command. */
@container shell-card (min-width: 460px) {
  .shell-facts:has(.command-copy-btn) { padding-right: var(--space-24); }
}
@container shell-card (width < 460px) {
  .shell-facts .command-copy-btn {
    position: static;
    display: flex;
    width: max-content;
    margin-top: var(--space-0-5);
    margin-left: auto;
  }
}
/* Same hierarchy as the process detail: the label is the primary text colour, the value under it
   is one clear step quieter (the theme's secondary and tertiary greys are too close to read as a
   hierarchy). */
.shell-detail-label { margin-right: var(--space-2); color: var(--color-text-primary, var(--color-code-text, #2d2a26)); white-space: nowrap; }
.shell-fact-value { color: var(--color-text-tertiary, #9e978d); }
.shell-command-text {
  color: var(--color-code-text, #2d2a26);
  font-family: var(--font-mono, "SF Mono", Menlo, Consolas, monospace);
  /* A command has spaces, so it breaks at natural points; `anywhere` is only the fallback for a
     single token wider than the row (a long path argument), so the command never overflows. */
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  word-break: normal;
}
.shell-copy-btn {
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-1);
  height: var(--size-6-5);
  padding: 0 var(--space-2);
  border: 1px solid var(--color-border-light, #e8e2d8);
  border-radius: var(--radius-subtle);
  color: var(--color-text-secondary, #6e6860);
  background: var(--color-bg-primary, #faf8f4);
  cursor: pointer; font-size: var(--font-size-caption); line-height: 1;
  opacity: 0;
  transition: opacity .15s ease, color .15s ease, border-color .15s ease, background .15s ease;
}
.shell-copy-btn:hover,
.shell-copy-btn.is-copied {
  color: var(--color-primary, #3d7a6e);
  border-color: var(--color-primary, #3d7a6e);
}
.shell-copy-btn :deep(svg) { width: var(--size-3); height: var(--size-3); }
.shell-facts:hover .command-copy-btn,
.shell-result-section:hover .output-copy-btn,
.shell-copy-btn.is-copied { opacity: 1; }
.command-copy-btn {
  position: absolute;
  top: 6px;
  right: 8px;
  z-index: 1;
}
.output-wrap { position: relative; }
.shell-result-section {
  margin-top: 0;
  padding-top: var(--space-2);
  border-top: 1px solid var(--color-border-light, #e8e2d8);
}
.shell-output {
  margin: 0; padding: var(--space-2-5) var(--space-3);
  background: var(--color-code-block-bg, #0d1117);
  color: var(--color-code-block-text, #e6edf3);
  font-family: var(--font-mono, "SF Mono", "Fira Code", Menlo, Consolas, monospace);
  font-size: var(--font-size-xs); line-height: 1.5;
  white-space: pre-wrap; word-break: break-all;
}
.output-copy-btn {
  position: absolute;
  top: 8px;
  right: 8px;
  z-index: 1;
}
.shell-empty { padding: var(--space-2-5) var(--space-3); color: var(--color-text-tertiary, #9e978d); font-size: var(--font-size-xs); display: inline-flex; align-items: center; gap: var(--space-1); }
.shell-empty .el-icon { color: var(--color-success, #22c55e); }

</style>
