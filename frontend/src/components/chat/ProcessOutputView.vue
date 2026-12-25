<template>
  <section class="process-output-view">
    <div v-if="!process" class="process-output-empty">
      <slot name="empty">{{ t("chat.backgroundProcesses.outputEmpty") }}</slot>
    </div>
    <div v-else class="process-output-status" :class="{ 'is-error': status === 'error' }"
      :role="status === 'error' ? 'alert' : 'status'" aria-live="polite">
      <span v-if="visibleStatus !== 'streaming'" class="process-output-status-text">{{ statusText }}</span>
      <span v-if="fileSnapshot" class="process-output-notice">{{ t("chat.backgroundProcesses.outputFileSnapshot") }}</span>
      <span v-if="gapMessage" class="process-output-notice">{{ gapMessage }}</span>
      <details v-if="status === 'error' && errorMessage" class="process-output-error-detail">
        <summary :title="errorMessage">{{ errorMessage }}</summary>
        <pre>{{ errorMessage }}<template v-if="errorDetail && errorDetail !== errorMessage">{{ "\n" + errorDetail }}</template></pre>
      </details>
      <span v-if="canRetry && restartFromZero" class="process-output-notice">{{ t("chat.backgroundProcesses.outputRestartHint") }}</span>
      <button v-if="canRetry" type="button" class="process-output-retry" :disabled="!active || !pageVisible" @click="retry">
        {{ t(restartFromZero ? "chat.backgroundProcesses.outputReadFromStart" : "common.retry") }}
      </button>
    </div>
    <div v-show="process" ref="host" class="process-output-terminal" role="region"
      :aria-label="t('chat.backgroundProcesses.outputLabel')" />
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import "@xterm/xterm/css/xterm.css";
import { authedFetch, type ActiveProcessItem } from "../../api";
import { TerminalChannel, TerminalRequestError } from "../../composables/terminalChannel";
import { deviceErrorMessage } from "../../utils/deviceErrorMessage";
import { useLocale } from "../../composables/useLocale";

const props = withDefaults(defineProps<{
  sessionId: string;
  process: ActiveProcessItem | null;
  active?: boolean;
  deviceName?: string;
}>(), { active: true });
const emit = defineEmits<{ missing: []; ended: [] }>();
const { t } = useLocale();
type StreamStatus = "loading" | "streaming" | "reconnecting" | "error" | "missing" | "ended";
interface Surface {
  identity: string;
  term: Terminal;
  fit: FitAddon;
  channel: TerminalChannel;
  observer: ResizeObserver;
  connected: boolean;
}
const host = ref<HTMLElement | null>(null);
const status = ref<StreamStatus>("loading");
const errorMessage = ref("");
const errorDetail = ref("");
const errorCode = ref("");
const gapMessage = ref("");
const fileSnapshot = ref(false);
const restartFromZero = computed(() => errorCode.value === "PROCESS_LOG_UNAVAILABLE" || fileSnapshot.value);
const pageVisible = ref(true);
const identity = computed(() => props.process
  ? JSON.stringify([props.sessionId, props.process.agent_id, props.process.device_id, props.process.process_id, props.process.call_id ?? ""]) : "");
const canRetry = computed(() => ["error", "missing"].includes(status.value));
const visibleStatus = computed(() => !props.active || !pageVisible.value
  ? (canRetry.value ? status.value : "paused") : status.value);
const statusText = computed(() => {
  if (["streaming", "ended", "paused"].includes(visibleStatus.value)) return "";
  const keys = {
    loading: "outputLoading", streaming: "outputLabel", reconnecting: "outputReconnecting",
    error: "outputError", missing: "outputMissing", ended: "outputEnded", paused: "outputPaused",
  };
  return t(`chat.backgroundProcesses.${keys[visibleStatus.value]}`);
});
let mounted = false;
let surface: Surface | undefined;
let fitFrame: number | undefined;
let themeObserver: MutationObserver | undefined;
let visibilityObserver: MutationObserver | undefined;

function terminalTheme(): ITheme {
  const style = getComputedStyle(document.documentElement);
  const read = (key: string, fallback: string) => style.getPropertyValue(key).trim() || fallback;
  const foreground = read("--color-text-primary", "#0f1115");
  const background = read("--color-bg-primary", "#ffffff");
  return {
    background, foreground, cursor: foreground, cursorAccent: background,
    selectionBackground: read("--color-bg-selected", "rgba(65,118,230,.22)"),
    selectionInactiveBackground: read("--color-bg-selected", "rgba(65,118,230,.22)"),
  };
}

function scheduleFit(): void {
  if (fitFrame !== undefined || !surface || !props.active || !pageVisible.value) return;
  const current = surface;
  fitFrame = requestAnimationFrame(() => {
    fitFrame = undefined;
    const element = host.value;
    if (surface !== current || !props.active || !pageVisible.value || !element?.isConnected) return;
    const rect = element.getBoundingClientRect();
    if (rect.width < 30 || rect.height < 30 || getComputedStyle(element).visibility === "hidden") return;
    const dimensions = current.fit.proposeDimensions();
    if (!dimensions || dimensions.cols < 2 || dimensions.rows < 1) return;
    if (current.term.cols !== dimensions.cols || current.term.rows !== dimensions.rows) current.fit.fit();
  });
}

function disposeSurface(): void {
  const previous = surface;
  surface = undefined;
  if (fitFrame !== undefined) cancelAnimationFrame(fitFrame);
  fitFrame = undefined;
  previous?.channel.dispose();
  previous?.observer.disconnect();
  previous?.term.dispose();
}

function syncObservation(): void {
  if (!surface) return;
  if (!props.active || !pageVisible.value || surface.identity !== identity.value) {
    surface.channel.pause();
    return;
  }
  scheduleFit();
  // TerminalChannel owns the single observation loop and preserves its cursor on pause.
  if (!canRetry.value) void surface.channel.start();
}

function mountSurface(): void {
  disposeSurface();
  status.value = "loading";
  errorMessage.value = "";
  errorDetail.value = "";
  errorCode.value = "";
  gapMessage.value = "";
  fileSnapshot.value = false;
  const process = props.process;
  if (!mounted || !host.value || !process) return;
  const key = identity.value;
  const term = new Terminal({
    fontFamily: "ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace",
    fontSize: 12, lineHeight: 1.4, scrollback: 5000, convertEol: true,
    disableStdin: true, cursorBlink: false, rightClickSelectsWord: true, theme: terminalTheme(),
  });
  const fit = new FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new WebLinksAddon());
  term.open(host.value);
  const isCurrent = () => mounted && surface === current && identity.value === key;
  const channel = new TerminalChannel({
    process: { sessionId: props.sessionId, agentId: process.agent_id, processId: process.process_id, callId: process.call_id },
    fetcher: async (url, init) => {
      if (isCurrent()) status.value = current.connected ? "reconnecting" : "loading";
      try {
        const response = await authedFetch(url, init);
        if (isCurrent() && !init?.signal?.aborted) {
          if (response.ok) {
            current.connected = true;
            errorMessage.value = "";
            status.value = "streaming";
          }
        }
        return response;
      } catch (error) {
        if (isCurrent() && !init?.signal?.aborted) status.value = "reconnecting";
        throw error;
      }
    },
    write: data => { if (isCurrent()) term.write(data); },
    truncated: gap => {
      if (!isCurrent()) return;
      gapMessage.value = t("chat.backgroundProcesses.outputGap", gap);
      term.write(`\r\n[${gapMessage.value}]\r\n`);
    },
    snapshot: () => { if (isCurrent()) fileSnapshot.value = true; },
    missing: () => {
      if (!isCurrent()) return;
      status.value = "missing";
      emit("missing");
    },
    ended: () => {
      if (!isCurrent()) return;
      // This is the end of the log stream; process outcome belongs to the authoritative list.
      status.value = "ended";
      emit("ended");
    },
    error: error => {
      if (!isCurrent()) return;
      const requestError = error instanceof TerminalRequestError ? error : undefined;
      errorCode.value = requestError?.code ?? "";
      errorMessage.value = deviceErrorMessage(requestError, error.message);
      errorDetail.value = requestError?.detail ?? error.message;
      status.value = "error";
    },
  });
  const observer = new ResizeObserver(scheduleFit);
  const current: Surface = { identity: key, term, fit, channel, observer, connected: false };
  surface = current;
  observer.observe(host.value);
  syncObservation();
}

function retry(): void {
  if (!props.active || !pageVisible.value || !canRetry.value) return;
  if (restartFromZero.value || !surface || surface.channel.disposed) {
    // Reset scrollback and cursor together; a file observation always starts from physical byte zero.
    mountSurface();
    return;
  }
  errorMessage.value = "";
  errorDetail.value = "";
  errorCode.value = "";
  status.value = surface.connected ? "reconnecting" : "loading";
  syncObservation();
}

function onVisibilityChange(): void {
  pageVisible.value = document.visibilityState !== "hidden";
  syncObservation();
}

// Observe the final props pair after Vue batches a session/process selection change. The
// identity guard already rejects callbacks from the previous pair before this watcher runs.
watch(identity, mountSurface, { flush: "post" });
watch(() => props.active, syncObservation, { flush: "sync" });
onMounted(() => {
  mounted = true;
  pageVisible.value = document.visibilityState !== "hidden";
  mountSurface();
  themeObserver = new MutationObserver(() => {
    if (surface) surface.term.options.theme = terminalTheme();
    scheduleFit();
  });
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style", "data-theme"] });
  visibilityObserver = new MutationObserver(scheduleFit);
  for (let ancestor = host.value?.parentElement; ancestor; ancestor = ancestor.parentElement) {
    visibilityObserver.observe(ancestor, { attributes: true, attributeFilter: ["class", "style", "inert", "aria-hidden"] });
  }
  document.addEventListener("visibilitychange", onVisibilityChange);
});
onBeforeUnmount(() => {
  mounted = false;
  document.removeEventListener("visibilitychange", onVisibilityChange);
  themeObserver?.disconnect();
  visibilityObserver?.disconnect();
  disposeSurface();
});
</script>

<style scoped>
.process-output-view {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  height: 100%;
  overflow: hidden;
  background: var(--color-bg-primary);
}
.process-output-empty {
  display: grid;
  flex: 1;
  place-content: center;
  padding: 20px;
  color: var(--color-text-secondary);
  font-size: 12px;
}
.process-output-status {
  display: flex;
  flex: 0 0 auto;
  flex-wrap: wrap;
  min-height: 28px;
  min-width: 0;
  box-sizing: border-box;
  align-items: center;
  gap: 6px 12px;
  padding: 2px 10px;
  color: var(--color-text-secondary);
  font-size: 12px;
}
.process-output-status.is-error { color: var(--color-danger, #dc2626); }
.process-output-status-text { flex-shrink: 0; }
.process-output-notice { overflow-wrap: anywhere; }
.process-output-error-detail { position: relative; flex: 1; min-width: 0; }
.process-output-error-detail summary { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; cursor: pointer; }
.process-output-error-detail summary:focus-visible { outline: 2px solid var(--color-primary); outline-offset: -2px; }
.process-output-error-detail pre {
  position: absolute;
  z-index: 3;
  top: 100%;
  left: 0;
  width: 100%;
  max-height: 160px;
  box-sizing: border-box;
  overflow: auto;
  margin: 4px 0 0;
  padding: 8px;
  border: 1px solid var(--color-border);
  border-radius: var(--radius-subtle);
  background: var(--color-bg-primary);
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font: inherit;
}
.process-output-retry {
  padding: 2px 6px;
  border: 1px solid var(--color-border);
  border-radius: 4px;
  background: var(--color-bg-primary);
  color: var(--color-text-primary);
  font: inherit;
  cursor: pointer;
}
.process-output-retry:disabled { opacity: .5; cursor: default; }
.process-output-terminal {
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  padding: 6px 10px;
}
.process-output-terminal :deep(.xterm) { height: 100%; }
/* Cursor cells contain output text too: remove their decoration without hiding the cell. */
.process-output-terminal :deep(.xterm-cursor-layer) { visibility: hidden !important; }
.process-output-terminal :deep(.xterm .xterm-rows .xterm-cursor) {
  outline: none !important;
  box-shadow: none !important;
  border: none !important;
  animation: none !important;
}
.process-output-terminal :deep(.xterm .xterm-rows .xterm-cursor.xterm-cursor-block),
.process-output-terminal :deep(.xterm .xterm-rows .xterm-cursor.xterm-cursor-block:not(.xterm-cursor-blink)) {
  background-color: transparent !important;
  color: inherit !important;
}
</style>
