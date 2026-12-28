<template>
  <!-- Generic tool row skeleton: a minimal single row (icon + status prefix + name + summary + status + chevron);
       clicking folds the full input/result open, with the interaction aligned to ShellCard/FileActionCard.
       The expanded panel has two levels: an outer tray plus inner "input/result" section cards, each scrolling
       independently; Read image attachments are loaded by device path when expanded.
       This is the common base of every "row-shaped" built-in tool card; custom cards (dispatch/todo/wait/send/report)
       do not use it and implement their own row. -->
  <div class="tool-row-wrap">
    <div class="tool-row-header">
    <button
      type="button"
      class="tool-row"
      :class="[statusClass, { 'is-expandable': canExpand }]"
      :disabled="!canExpand"
      :aria-expanded="canExpand ? expanded : undefined"
      @click="toggleExpand"
    >      <span class="tool-row-title">
        <ChatIcon
          class="tool-row-tool-icon"
          :class="{
            'is-hourglass-waiting': isWaitToolActive,
            'is-dispatch': isReport,
          }"
          :name="sessionAction ? 'send-message' : rowView.headerIcon"
        />
        <!-- Report up (sendParentMessage custom row): the communication moment when a subagent messages its parent; the row
             reads "report up · {title}"; expanding shows the report body and the delivery receipt. -->
        <template v-if="isReport">
          <span class="tool-row-state" v-scan="isRunning || isBlocked">{{ $t('chat.tool.reportUp') }}</span>
          <template v-if="reportTitleText">
            <span class="tool-state-sep" aria-hidden="true">·</span>
            <span class="tool-row-name" :title="reportTitleText">{{ reportTitleText }}</span>
          </template>
        </template>
        <template v-else>
          <span v-if="toolStatePrefix" class="tool-row-state" v-scan="isRunning || isBlocked">{{ toolStatePrefix }}</span>
          <span v-if="toolStatePrefix" class="tool-state-sep" aria-hidden="true">·</span>
          <span
            class="tool-row-name"
            :class="{ 'is-fixed': nameIsFixed }"
            :title="displayName"
            v-scan="!toolStatePrefix && (isRunning || isBlocked)"
          >{{ displayName }}</span>
          <template v-for="(item, index) in inlinePaths" :key="index">
            <span class="tool-state-sep" :aria-hidden="item.separator ? undefined : true">{{ item.separator || "·" }}</span>
            <ToolPathLabel
              :path="item.path"
              :is-dir="item.isDir"
              :class="{ 'tool-row-search-scope': isSearch }"
              :title="item.title || item.path"
              :aria-label="isSearch ? $t('chat.tool.searchScope', { path: item.path }) : undefined"
            />
          </template>
          <span
            v-if="displayInlineDetail"
            class="tool-row-detail"
            :title="displayInlineDetail"
          >{{ displayInlineDetail }}</span>
          <span v-if="waitCountdown" class="tool-state-sep" aria-hidden="true">·</span>
          <span v-if="waitCountdown" class="tool-wait-countdown">{{ waitCountdown }}</span>
          <!-- Tool progress (SV-13): the plain share the executing tool reported, shown verbatim while it is executing and never on a
               settled card. The number is all the product shows; the tool's own label, if any, is kept for the tooltip. -->
          <template v-if="progressText">
            <span class="tool-state-sep" aria-hidden="true">·</span>
            <span class="tool-row-progress" :aria-label="progressAriaLabel" :title="progressTitle">{{ progressText }}</span>
          </template>
        </template>
      </span>
      <!-- Long-duration readout (>3 minutes): an amber hint — a slow call deserves to be seen at a glance. -->
      <span v-if="longDurationLabel" class="tool-row-duration">{{ longDurationLabel }}</span>
      <span
        v-if="!sessionAction && (awaitingApproval || (rowView.statusIcon && rowView.statusIcon !== 'loading'))"
        class="tool-row-status"
        :aria-label="rowView.statusText"
        :title="rowView.statusText"
      >
        <WaitingHourglass v-if="awaitingApproval" class="is-tool-status" :active="true" />
        <ChatIcon
          v-else-if="rowView.statusIcon"
          class="tool-row-status-icon"
          :name="rowView.statusIcon"
        />
      </span>
      <ChatIcon
        v-if="canExpand"
        class="tool-row-arrow"
        :class="{ expanded }"
        name="arrow-right"
      />
    </button>
    <slot name="header-trailing"><ToolHeaderTrailing /></slot>
    </div>

    <!-- Detail panel that folds out downward: tray container + two section cards (input/result), each scrolling on its own.
         Exception for report-up: it expands to the report body (raw markdown rendered directly) and shows neither the raw
         input nor the result. -->
    <div v-if="expanded" class="tool-row-body" :class="{ 'app-session-body': sessionAction }">
      <!-- Report up (sendParentMessage): expanding shows the report body — raw markdown rendered directly, without laying out
           the raw input and the delivery receipt JSON (the row already carries the title and the icon carries the status). -->
      <MarkdownRenderer
        v-if="isReport && reportBody"
        class="tool-row-report"
        :content="reportBody"
        :device-id="props.currentDeviceId"
        :session-id="props.sessionId"
        :file-handlers="fileHandlers"
      />
      <div v-else-if="isReport" class="tc-empty">
        {{ isRunning ? $t('chat.tool.reportPending') : $t('chat.tool.reportEmpty') }}
      </div>
      <template v-else-if="sessionAction">
        <div class="app-session-detail-header">
          <strong class="app-session-detail-title">{{ displayInlineDetail }}</strong>
          <div class="app-session-header-meta">
            <div v-for="item in sessionMeta" :key="item.label" class="app-session-fact">
              <ChatIcon :name="item.icon" />
              <strong>{{ item.label }}</strong>
            </div>
            <button
              v-if="sessionAction.sessionId"
              type="button"
              class="app-session-open"
              @click="appStore.selectSession(sessionAction.sessionId)"
            >
              {{ $t('chat.appTools.openSession') }} <ChatIcon name="arrow-right" />
            </button>
          </div>
        </div>
        <div class="app-session-content">
          <pre v-if="sessionAction.message" class="app-session-message">{{ sessionAction.message }}</pre>
        </div>
        <p v-if="sessionAction.unconfirmed" class="app-session-hint">{{ $t('chat.appTools.deliveryUnconfirmed') }}</p>
        <CodeView
          v-if="!sessionAction.sessionId && toolCall.result"
          :code="toolCall.result"
          :title="resultTitle"
          max-height="240px"
        />
      </template>
      <template v-else>
        <div v-if="serverName" class="tool-row-meta">
          <span class="tool-row-server">{{ serverName }}</span>
        </div>

        <!-- Input: the renderCode card brings its own "input" heading and copy button, so no outer section header is nested. -->
        <CodeView
          v-if="toolCall.args"
          :code="formatJson(toolCall.args)"
          language="json"
          :title="$t('chat.tool.args')"
          max-height="240px"
        />
        <div v-else class="tc-empty">{{ $t('chat.tool.noArgs') }}</div>

        <!-- Result section: the slot is always reserved; media images load by path when expanded, followed by the text result.
             The result uses the renderCode card's own heading (failure is noted in the heading), with no outer section header
             nested. -->
        <figure v-for="img in imageBlocks" :key="img.key" class="tc-image">
          <img
            v-if="img.src && !failedImages.has(img.key)"
            :src="img.src"
            :alt="img.path"
            loading="lazy"
            @error="failedImages.add(img.key)"
          />
          <div v-if="failedImages.has(img.key)" class="tc-image-fallback">
            <ChatIcon name="read-file" />
            {{ $t('chat.tool.imageLoadFailed') }}
          </div>
        </figure>
        <CodeView
          v-if="toolCall.result"
          :code="formatJson(toolCall.result)"
          language="json"
          :title="resultTitle"
          max-height="240px"
        />
        <div v-if="!toolCall.result && !imageBlocks.length && !toolCall.systemReminders?.length" class="tc-empty">
          {{ isRunning ? $t('chat.tool.resultPending') : $t('chat.tool.resultEmpty') }}
        </div>
      </template>
      <EngineReminders :notes="toolCall.systemReminders" />
    </div>
  </div>
</template>

<script setup lang="ts">
import { parseDeviceFileUri } from "@anywhere-x/engine-sdk/browser";
import EngineReminders from "../EngineReminders.vue";
import ToolHeaderTrailing from "../ToolHeaderTrailing.vue";
import WaitingHourglass from "./WaitingHourglass.vue";
import { computed, inject, nextTick, onUnmounted, ref, watch } from "vue";
import { authedFetch, files as filesApi } from "../../../api";
import { useAppStore } from "../../../stores/app";
import CodeView from "../../common/CodeView.vue";
import ChatIcon from "../ChatIcon.vue";
import MarkdownRenderer from "../MarkdownRenderer.vue";
import ToolPathLabel from "./ToolPathLabel.vue";
import { useMarkdownFileHandlers } from "../../../composables/useMarkdownFileHandlers";
import {
  isWaitToolName,
  longToolDurationLabel,
  parentSendView,
  toolCallCanExpand,
  toolCallDisplayName,
  toolCallInlineDetail,
  toolRowStatePrefix,
  toolCallRowView,
} from "../toolCallView";
import { waitToolCountdownLabel } from "../waitCountdown";
import { serverNow } from "../../../utils/serverClock";
import type { ToolCall } from "./types";
import { parseArgs } from "./registry";
import { appSessionActionView } from "./appSessionAction";
import { anywhereOperationTitle } from "./anywherePresentation";
import { availableModelsCache, sessionsCache } from "../../../caches/resources";
import { thinkingNameLabel } from "../../../utils/modelConfig";
import { permissionPresetByName } from "../../../utils/permissionGroup";
import "./toolRow.css";
import { t } from "../../../composables/useLocale";
import { deviceDisplayName } from "../../../utils/deviceDisplay";

const props = withDefaults(defineProps<{
  toolCall: ToolCall;
  /** Device id bound to the current session — the file-location context for the markdown of a report-up body. */
  currentDeviceId?: string;
  /** Current session id — the desktop app navigates links in the body to the built-in browser. */
  sessionId?: string;
}>(), {});

const expanded = ref(false);
const appStore = useAppStore();
const sessionAction = computed(() => appSessionActionView(props.toolCall));
const operationTitle = computed(() => anywhereOperationTitle(props.toolCall.name, props.toolCall.args));

watch(() => sessionAction.value?.model, model => {
  if (model) void availableModelsCache.get().catch(() => undefined);
}, { immediate: true });
watch(() => sessionAction.value?.targetId, targetId => {
  if (targetId) void sessionsCache.get().catch(() => undefined);
}, { immediate: true });

const sessionMeta = computed(() => {
  const action = sessionAction.value;
  if (!action) return [];
  const items: Array<{ icon: "full-access" | "agent" | "rules" | "model"; label: string }> = [];
  const preset = action.permission && permissionPresetByName(action.permission);
  if (preset) {
    const icon = preset.name === "full_access" ? "full-access" : preset.name === "ai_review" ? "agent" : "rules";
    items.push({ icon, label: preset.label });
  }
  if (action.model) {
    const models = availableModelsCache.items.value;
    const separator = action.model.lastIndexOf(":");
    const exact = models.find(item => item.id === action.model);
    const model = exact ?? models.find(item => separator > 0 && item.id === action.model.slice(0, separator));
    if (model) {
      const tier = !exact && separator > 0 ? action.model.slice(separator + 1) : "";
      const level = model.thinking_options.find(option => option.value === tier);
      items.push({ icon: "model", label: level ? `${model.model} · ${thinkingNameLabel(level.value)}` : model.model });
    }
  }
  return items;
});
const fileHandlers = useMarkdownFileHandlers();
/** Blocks whose image failed to load (blockId / path key): the caption is kept and the image slot is replaced by a failure notice. */
const failedImages = ref(new Set<string>());

const isError = computed(() => props.toolCall.status === "error" || props.toolCall.status === "interrupted");
/** Result card heading (renderCode): failure/interruption is noted in the heading, replacing the old section header's failure tag. */
const resultTitle = computed(() => props.toolCall.status === "interrupted"
  ? t("chat.tool.resultInterrupted")
  : isError.value
    ? t("chat.tool.resultFailed")
    : t("chat.tool.result"));
const isRunning = computed(() => props.toolCall.status === "running" || props.toolCall.status === "preparing");
const isWaitTool = computed(() => isWaitToolName(props.toolCall.name || ""));
/** Long-duration readout: a card whose final duration exceeds the threshold gets the duration appended at the right of the row
 *  (short calls are not disturbed). The value appears only after tool.ended closes the card (a running card has no
 *  executionTimeMs). */
const longDurationLabel = computed(() => longToolDurationLabel(props.toolCall.executionTimeMs));

/** The wait tool (engine-managed external wait) is waiting (including BLOCKED=external suspended, waiting for the inbox): the
 *  hourglass plays a flip-pause loop. */
const isWaitToolActive = computed(
  () => (isRunning.value || isBlocked.value) && isWaitTool.value,
);
const isBlocked = computed(() => props.toolCall.status === "blocked");
const awaitingApproval = computed(() => isBlocked.value && Boolean(props.toolCall.approval));
const canExpand = computed(() =>
  toolCallCanExpand(props.toolCall.name || "", props.toolCall.status),
);

/** Row state class (same policy as the former ToolCallItem: four-state coloring for in-flight / error / suspended / done). */
const statusClass = computed(() => ({
  "is-running": isRunning.value,
  "is-problem": isError.value,
  "is-blocked": isBlocked.value,
  "is-complete": props.toolCall.status === "done",
}));

/** Server badge for MCP tools (always an empty string for built-in tools, where it is not rendered). */
const serverName = computed(() => props.toolCall.serverName || "");

const rowView = computed(() => toolCallRowView(props.toolCall));

/** Report-up row (sendParentMessage): the communication moment when a subagent messages its parent — the row reads
 *  "report up · {title}", and clicking still expands the input/result (report body and delivery receipt). */
const reportView = computed(() =>
  parentSendView(props.toolCall.name || "", props.toolCall.args || ""),
);
const isReport = computed(() => reportView.value !== null);
const reportTitleText = computed(() => reportView.value?.title || "");
const reportBody = computed(() => reportView.value?.body || "");

// While running, an already-ready input may also be expanded to inspect; wait tools and blocked rows keep a static summary.
// Everything is collapsed by default — no automatic expansion of any kind; expansion only ever comes from a user click.
function toggleExpand() {
  if (!canExpand.value) return;
  expanded.value = !expanded.value;
}

/** Device labels come from the product catalog; only display text is localized.
 * Historical cards retain the raw id when catalog metadata is unavailable. */
function resolveDeviceName(deviceId: string): string {
  const hit =
    appStore.deviceCatalog.find((d) => d.device_id === deviceId)
    || appStore.managedDevices.find((d) => d.device_id === deviceId);
  return deviceDisplayName(hit);
}

/** Inline summary under the final-state policy (valid only when the argument JSON parses completely). */
const settledInlineDetail = computed(() =>
  toolCallInlineDetail(props.toolCall.name || "", props.toolCall.args || "", resolveDeviceName),
);

const isSearch = computed(() => ["grep", "glob"].includes(props.toolCall.name.toLowerCase()));
const inlinePaths = computed<Array<{ path: string; isDir: boolean; title?: string; separator?: string }>>(() => {
  const args = parseArgs(props.toolCall.args);
  if (!args || typeof args !== "object" || Array.isArray(args)) return [];
  const field = (key: string) => typeof args[key] === "string" ? args[key] as string : "";
  const name = props.toolCall.name.toLowerCase();
  if (isSearch.value || name === "list") {
    const path = field("path");
    // An omitted path means the current directory only once the arguments are final.
    if (!path && props.toolCall.status === "preparing") return [];
    return [{ path: path || t("chat.tool.currentWorkingDirectory"), isDir: true }];
  }
  if (["read", "write", "edit"].includes(name)) {
    const path = field("file_path") || field("path");
    return path ? [{ path, isDir: false }] : [];
  }
  if (name === "copyfile") {
    const source = field("source_path");
    const target = field("target_path");
    const paths: Array<{ path: string; isDir: boolean; title?: string; separator?: string }> = [];
    if (source) paths.push({ path: source, isDir: false });
    if (target) paths.push({
      path: target.replace(/[^/\\]*$/, "") || t("chat.tool.currentWorkingDirectory"),
      isDir: true,
      title: target,
      separator: t("chat.tool.rangeSeparator"),
    });
    return paths;
  }
  return [];
});
const displayName = computed(() =>
  operationTitle.value ?? toolCallDisplayName(
    props.toolCall.name || "", props.toolCall.title || "", props.toolCall.args || "",
  ),
);
/** Status prefix: routed by tool name — self-describing families (read file / write file / todo list…) and the wait tool never
 *  show a status word; only the generic "name only" rows use the two-state copy. It is rendered in its own column from the
 *  name, with the separator as an independent · element (aligned with the other tools). */
const toolStatePrefix = computed(() =>
  operationTitle.value ? "" : toolRowStatePrefix(props.toolCall.name || "", props.toolCall.status),
);

const displayInlineDetail = computed(() =>
  sessionAction.value
    ? sessionAction.value.title
      || sessionsCache.items.value.find(row => row.id === sessionAction.value?.targetId)?.title
      || sessionAction.value.message
      || ""
    : (isWaitTool.value || (inlinePaths.value.length && !isSearch.value) ? "" : settledInlineDetail.value),
);

/** Whether the inline "name" is a fixed action word or the variable content itself.
 *
 * The criterion = whether an independent variable summary follows: when there is one (read file · file name / search content ·
 * pattern…), the name is a constant, tagged `.is-fixed` so flex cannot shrink it — otherwise a long summary would flatten short
 * words like "todo list" or "list directory" proportionally by max-content (the 48px → 7px case). Names without a summary (an MCP
 * tool name, the wait tool's intent) are themselves the variable content and use `.tool-row-name`'s ellipsis form. */
const nameIsFixed = computed(() => Boolean(displayInlineDetail.value || inlinePaths.value.length));

const nowMs = ref(serverNow());
let countdownTimer: ReturnType<typeof setInterval> | null = null;

function stopCountdown(): void {
  if (countdownTimer != null) {
    clearInterval(countdownTimer);
    countdownTimer = null;
  }
}

watch(
  isWaitToolActive,
  (active) => {
    stopCountdown();
    if (!active) return;
    nowMs.value = serverNow();
    countdownTimer = setInterval(() => {
      nowMs.value = serverNow();
    }, 1000);
  },
  { immediate: true },
);
onUnmounted(stopCountdown);

const waitCountdown = computed(() => {
  if (!isWaitToolActive.value) return "";
  return waitToolCountdownLabel(
    props.toolCall.args || "",
    props.toolCall.startedAt,
    props.toolCall.deadline,
    nowMs.value,
  );
});

/**
 * Tool progress (SV-13): the whole share the executing tool reported, as text (`42%`). It is read off the card, which
 * carries it only while executing, so this adds no state of its own: a settled card has none and shows none.
 */
const progressText = computed(() => {
  const percent = props.toolCall.progressPercent;
  return typeof percent === "number" && isRunning.value ? `${percent}%` : "";
});
/** Accessible wording for the share (localized); the visible text stays the bare number. */
const progressAriaLabel = computed(() => progressText.value
  ? t("chat.tool.progressAria", { percent: props.toolCall.progressPercent })
  : undefined);
/** The tool's own label, if it supplied one, for the tooltip; the percentage alone otherwise. */
const progressTitle = computed(() => {
  const label = props.toolCall.progressLabel?.trim();
  return label ? t("chat.tool.progressTitle", { percent: props.toolCall.progressPercent, label }) : progressText.value || undefined;
});

/** Attachment images are read only when expanded. Every update/collapse/unmount cancels the request and releases this round's blob URLs. */
const imageAttachments = computed(() => (props.toolCall.attachments || []).flatMap(attachment => {
  if (!attachment?.mime_type?.startsWith("image/")) return [];
  const location = attachment.uri === undefined
    ? (attachment.device_id && attachment.path ? { device: attachment.device_id, path: attachment.path } : null)
    : parseDeviceFileUri(attachment.uri);
  return location ? [location] : [];
}));
const imageBlocks = ref<Array<{ key: string; src: string; path: string }>>([]);
watch([expanded, imageAttachments], ([open, attachments], _, onCleanup) => {
  const controller = new AbortController();
  const urls: string[] = [];
  imageBlocks.value = [];
  failedImages.value = new Set();
  onCleanup(() => {
    controller.abort();
    for (const url of urls) URL.revokeObjectURL(url);
  });
  if (!open) return;
  imageBlocks.value = attachments.map((attachment, index) => ({
    key: `${attachment.device}:${attachment.path}:${index}`, src: "", path: attachment.path,
  }));
  for (const [index, attachment] of attachments.entries()) {
    const image = imageBlocks.value[index]!;
    void (async () => {
      try {
        const response = await authedFetch(filesApi.get({ deviceId: attachment.device, path: attachment.path }), { signal: controller.signal });
        if (!response.ok) throw new Error(t("chat.tool.imageReadFailedWithStatus", { status: response.status }));
        const blob = await response.blob();
        if (controller.signal.aborted) return;
        const url = URL.createObjectURL(blob);
        urls.push(url);
        image.src = url;
      } catch {
        if (!controller.signal.aborted) failedImages.value.add(image.key);
      }
    })();
  }
});

function formatJson(raw: string): string {
  if (!raw) return "";
  try { return JSON.stringify(JSON.parse(raw), null, 2); } catch { return raw; }
}

// Keep the inject call in reference form (same as the former ToolCallItem): this skeleton does not consume the subagent
// injection, but it avoids silently losing the dependency declaration if the mount shape changes later.
void inject;
void nextTick;
</script>

<style scoped>
.tool-row-header { display: flex; align-items: center; }
.tool-row-header > .tool-row { flex: 1 1 auto; min-width: 0; }
.tool-row-header:has(:deep(.ai-approval-info)) > .tool-row { flex: 0 1 auto; width: auto; }

.app-session-detail-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  padding: var(--space-2);
}
.app-session-header-meta {
  display: flex;
  align-items: center;
  gap: var(--space-3);
  min-width: 0;
}
.app-session-fact {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  min-width: 0;
  color: var(--color-text-secondary);
  font-size: var(--font-size-xs);
  white-space: nowrap;
}
.app-session-fact svg {
  width: 1em;
  height: 1em;
}
.app-session-fact strong {
  overflow: hidden;
  font-weight: 500;
  text-overflow: ellipsis;
}
.app-session-open {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: var(--space-1);
  margin-left: var(--space-1-5);
  padding: 3px 0;
  border: 0;
  background: transparent;
  color: var(--color-primary);
  font-size: var(--font-size-xs);
  cursor: pointer;
  text-decoration: none;
}
.app-session-open:hover {
  color: var(--color-primary-light, var(--color-primary));
}
.app-session-open svg {
  width: 1em;
  height: 1em;
}
.app-session-content {
  display: flex;
  flex-direction: column;
  gap: var(--space-1-5);
  padding: 0 var(--space-2) var(--space-2);
}
.app-session-detail-title {
  display: block;
  overflow: hidden;
  color: var(--color-text-primary);
  font-size: var(--font-size-sm);
  font-weight: 600;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.app-session-facts {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-1-5);
  margin-top: var(--space-1-5);
}
.app-session-fact {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  color: var(--color-text-secondary);
  font-size: var(--font-size-xs);
}
.app-session-fact svg {
  width: 1em;
  height: 1em;
}
.app-session-body {
  gap: var(--space-1-5);
  padding: var(--space-1-5) var(--space-2);
  font-size: var(--font-size-xs);
  line-height: 1.55;
}
.app-session-message {
  margin: 0;
  padding: 0;
  font-family: inherit;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  max-height: 240px;
  overflow: auto;
}
.app-session-hint {
  margin: 0;
  color: var(--color-text-secondary);
}
.app-session-link {
  align-self: flex-start;
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  padding: 0;
  background: none;
  border: none;
  color: var(--color-text-secondary);
  font: inherit;
  text-decoration: underline;
  text-underline-offset: 3px;
  cursor: pointer;
}
</style>
