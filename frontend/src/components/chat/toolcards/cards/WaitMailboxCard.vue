<template>
  <!-- WaitMailbox: the wait-inbox card. Only the summary row (hourglass + wait_for + countdown) is
       shown and arguments/results never expand; once settled, the projection layer drops the whole
       row (timelinePolicy), so this only covers "the moment of waiting". -->
  <div class="tool-row-wrap">
    <button type="button" class="tool-row" :class="statusClass" disabled>
      <span class="tool-row-title">
        <WaitingHourglass class="tool-row-tool-icon" :active="isActive" />
        <span
          class="tool-row-name"
          :title="waitFor || $t('chat.tool.waitingInbox')"
          v-scan="isActive"
        >{{ waitFor || $t('chat.tool.waitingInbox') }}</span>
        <template v-if="countdown">
          <span class="tool-state-sep" aria-hidden="true">·</span>
          <span class="tool-wait-countdown">{{ countdown }}</span>
        </template>
      </span>
    </button>
  </div>
</template>

<script setup lang="ts">
import { computed, onUnmounted, ref, watch } from "vue";
import WaitingHourglass from "../WaitingHourglass.vue";
import { waitToolCountdownLabel } from "../../waitCountdown";
import { serverNow } from "../../../../utils/serverClock";
import { parseArgs } from "../registry";
import type { ToolCall } from "../types";
import "../toolRow.css";

const props = withDefaults(defineProps<{
  toolCall: ToolCall;
  sessionId?: string;
  currentDeviceId?: string;
}>(), { currentDeviceId: "local" });

const isRunning = computed(() => props.toolCall.status === "running" || props.toolCall.status === "preparing");
const isBlocked = computed(() => props.toolCall.status === "blocked");
/** Waiting = in flight or suspended (BLOCKED=external suspension while waiting on the inbox): flipping hourglass animation + countdown. */
const isActive = computed(() => isRunning.value || isBlocked.value);
const statusClass = computed(() => ({
  "is-running": isRunning.value,
  "is-blocked": isBlocked.value,
  "is-problem": props.toolCall.status === "error" || props.toolCall.status === "interrupted",
  "is-complete": props.toolCall.status === "done",
}));

/** wait_for: the waiting note filled in by the model (engine schema: rendered on the wait card). */
const waitFor = computed(() => {
  const parsed = parseArgs(props.toolCall.args || "");
  const raw = parsed?.wait_for;
  return typeof raw === "string" ? raw : "";
});

const nowMs = ref(serverNow());
let timer: ReturnType<typeof setInterval> | null = null;
watch(
  isActive,
  (active) => {
    if (timer != null) { clearInterval(timer); timer = null; }
    if (!active) return;
    nowMs.value = serverNow();
    timer = setInterval(() => { nowMs.value = serverNow(); }, 1000);
  },
  { immediate: true },
);
onUnmounted(() => { if (timer != null) clearInterval(timer); });

const countdown = computed(() => {
  if (!isActive.value) return "";
  return waitToolCountdownLabel(
    props.toolCall.args || "",
    props.toolCall.startedAt,
    props.toolCall.deadline,
    nowMs.value,
  );
});
</script>
