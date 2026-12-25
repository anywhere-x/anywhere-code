<template>
  <!-- Reporting upstream (SendParentMessage custom row): at the moment a subagent
       messages its parent, the row reads "report upstream · {title}"; expanding shows the
       report body (markdown rendered as-is) and does not expose the raw
       arguments or the delivery receipt. -->
  <div class="tool-row-wrap">
    <button
      type="button"
      class="tool-row"
      :class="[statusClass, { 'is-expandable': canExpand }]"
      :disabled="!canExpand"
      :aria-expanded="canExpand ? expanded : undefined"
      @click="toggleExpand"
    >
      <span class="tool-row-title">
        <ChatIcon class="tool-row-tool-icon is-dispatch" name="send-message" />
        <span class="tool-row-state" v-scan="isRunning || isBlocked">{{ $t('chat.tool.reportUp') }}</span>
        <template v-if="reportTitleText">
          <span class="tool-state-sep" aria-hidden="true">·</span>
          <span class="tool-row-name" :title="reportTitleText">{{ reportTitleText }}</span>
        </template>
      </span>
      <ChatIcon
        v-if="canExpand"
        class="tool-row-arrow"
        :class="{ expanded }"
        name="arrow-right"
      />
    </button>

    <div v-if="expanded" class="tool-row-body">
      <MarkdownRenderer
        v-if="reportBody"
        class="tool-row-report"
        :content="reportBody"
        :device-id="props.currentDeviceId"
        :session-id="props.sessionId"
        :file-handlers="fileHandlers"
      />
      <div v-else class="tc-empty">
        {{ isRunning ? $t('chat.tool.reportPending') : $t('chat.tool.reportEmpty') }}
      </div>
      <EngineReminders :notes="toolCall.systemReminders" />
    </div>
  </div>
</template>

<script setup lang="ts">
import EngineReminders from "../../EngineReminders.vue";
import { computed, ref } from "vue";
import ChatIcon from "../../ChatIcon.vue";
import MarkdownRenderer from "../../MarkdownRenderer.vue";
import { useMarkdownFileHandlers } from "../../../../composables/useMarkdownFileHandlers";
import { parentSendView } from "../../toolCallView";
import type { ToolCall } from "../types";
import "../toolRow.css";

const props = withDefaults(defineProps<{
  toolCall: ToolCall;
  sessionId?: string;
  currentDeviceId?: string;
}>(), {});

const expanded = ref(false);
const fileHandlers = useMarkdownFileHandlers();

/**Upstream report row view: the row only carries the message title and body declared
 * in the tool arguments — the recipient is always the parent agent of the current
 * session, so it takes no row space; delivery success is carried by the card's own
 * state and stays out of the view.
 * Arguments are read-only — the result (delivery receipt) takes no part in the row. */
const reportView = computed(() =>
  parentSendView(props.toolCall.name || "", props.toolCall.args || ""),
);
const reportTitleText = computed(() => reportView.value?.title || "");
const reportBody = computed(() => reportView.value?.body || "");

const isRunning = computed(() => props.toolCall.status === "running" || props.toolCall.status === "preparing");
const isBlocked = computed(() => props.toolCall.status === "blocked");
const statusClass = computed(() => ({
  "is-running": isRunning.value,
  "is-problem": props.toolCall.status === "error" || props.toolCall.status === "interrupted",
  "is-blocked": isBlocked.value,
  "is-complete": props.toolCall.status === "done",
}));

const canExpand = computed(() => reportBody.value.trim().length > 0 || Boolean(props.toolCall.systemReminders?.length));

function toggleExpand() {
  if (!canExpand.value) return;
  expanded.value = !expanded.value;
}
</script>
