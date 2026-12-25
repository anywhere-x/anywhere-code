<template>
  <section v-if="active" class="processes-panel" :aria-label="t('chat.backgroundProcesses.title')">
    <div class="processes-shell">
      <header class="processes-toolbar">
        <!-- Detail: the row is headed by this process's own title, and clicking it returns to the
             list — the title moves up here instead of repeating itself below the facts. -->
        <button v-if="selectedProcess" type="button" class="processes-action processes-back"
          :aria-label="t('chat.backgroundProcesses.back')" :title="selectedProcess.description || t('chat.backgroundProcesses.noDescription')"
          @click="selection = null">
          <ChatIcon class="processes-back-icon" name="arrow-right" />
          <span class="processes-back-title">{{ selectedProcess.description || t('chat.backgroundProcesses.noDescription') }}</span>
        </button>
        <span v-else class="processes-heading">
          {{ t('chat.backgroundProcesses.title') }}
          <span class="processes-count">{{ processes.length }}</span>
        </span>
        <!-- Detail: which agent owns the process and how it ended, at the right of the back row. -->
        <span v-if="selectedProcess" class="processes-detail-owner">
          <span class="processes-detail-owner-name">{{ agentName(selectedProcess.agent_id) }}</span>
          <span class="processes-state" :data-state="selectedProcess.state">{{ stateLabel(selectedProcess.state) }}</span>
          <button v-if="selectedProcess.agent_id !== mainAgentId" type="button" class="processes-action processes-agent-link"
            @click="emit('openAgent', selectedProcess.agent_id)">
            <ChatIcon name="agent" />{{ t('chat.backgroundProcesses.openAgent') }}
          </button>
        </span>
        <button v-if="!selectedProcess" type="button" class="processes-action" :disabled="loading" @click="emit('refresh')">
          {{ t('chat.backgroundProcesses.refresh') }}
        </button>
      </header>

      <div v-if="error" class="processes-notice is-error" role="alert">
        <span>{{ t('chat.backgroundProcesses.loadError') }}</span>
        <span class="processes-error-detail">{{ error }}</span>
        <button type="button" class="processes-action" :disabled="loading" @click="emit('refresh')">
          {{ t('chat.backgroundProcesses.retry') }}
        </button>
      </div>
      <p v-if="loading && !loaded && !processes.length && !selectedProcess" class="processes-notice" role="status">{{ t('chat.backgroundProcesses.loading') }}</p>

      <div v-if="selectedProcess" class="processes-detail">
        <!-- Which device ran it, how long it took and when it started. The device sits here once,
             ahead of the timing, so the directory below is the bare path. The owning agent and its
             state sit in the back row. -->
        <div class="processes-detail-summary">
          <span class="processes-detail-device" :title="selectedDevice.title">
            <DeviceTypeIcon :type="selectedDevice.type" />
            {{ selectedDevice.name }}
          </span>
          <span class="processes-timing" :title="timingDetails(selectedProcess)">{{ timingLabel(selectedProcess) }}</span>
          <time v-if="selectedProcess.started_at && startTimeLabel(selectedProcess, true)"
            class="processes-detail-start-time" :datetime="selectedProcess.started_at">
            {{ startTimeLabel(selectedProcess, true) }}
          </time>
        </div>
        <div v-if="selectedProcess.cwd || selectedProcess.command" class="processes-detail-facts">
          <div v-if="selectedProcess.cwd" class="processes-detail-fact">
            <span class="processes-detail-fact-label">{{ t('chat.backgroundProcesses.cwd') }}</span>
            <code class="processes-detail-cwd">{{ selectedProcess.cwd }}</code>
          </div>
          <div v-if="selectedProcess.command" class="processes-detail-fact">
            <span class="processes-detail-fact-label">{{ t('chat.backgroundProcesses.command') }}</span>
            <code class="processes-detail-command">{{ selectedProcess.command }}</code>
          </div>
        </div>
        <!-- The output area opens with a rule, so it is separated from the facts above whether or
             not this process declared a directory or a command. -->
        <ProcessOutputView
          class="processes-detail-output"
          :key="selectedKey"
          :session-id="sessionId"
          :process="selectedProcess"
          :active="active"
          :device-name="selectedDevice.name"
          @missing="emit('refresh')"
          @ended="emit('refresh')"
        />
      </div>

      <div v-else class="processes-list">
        <p v-if="!processes.length && (loaded || !loading) && !error" class="processes-empty" role="status">
          {{ t('chat.backgroundProcesses.empty') }}
        </p>
        <div v-if="sortedProcesses.length" class="processes-rows">
          <div v-for="process in sortedProcesses" :key="processKey(process)" class="processes-row" @click="selectProcess(process)">
            <div class="processes-row-header">
              <!-- Which device this process runs on, ahead of its title: a session can have the main
                   agent on the local device and a child on a remote one, and the list should show
                   that without opening each process. Same tag as the detail. -->
              <span class="processes-row-device" :title="deviceTitle(process.device_id)">
                <DeviceTypeIcon :type="deviceType(process.device_id)" />
                <span class="processes-row-device-name">{{ deviceLabel(process.device_id) }}</span>
              </span>
              <button type="button" class="processes-row-main">
                <span class="processes-row-description">{{ process.description || t('chat.backgroundProcesses.noDescription') }}</span>
              </button>
              <button
                v-if="process.agent_id !== mainAgentId"
                type="button"
                class="processes-action processes-owner processes-open-agent"
                :aria-label="t('chat.backgroundProcesses.openAgent')"
                :title="t('chat.backgroundProcesses.openAgent')"
                @click.stop="emit('openAgent', process.agent_id)"
              ><ChatIcon name="agent" />{{ agentName(process.agent_id) }}</button>
              <span v-else class="processes-owner">{{ agentName(process.agent_id) }}</span>
            </div>
            <div class="processes-row-meta">
              <span class="processes-state" :data-state="process.state">{{ stateLabel(process.state) }}</span>
              <time class="processes-start-time" :datetime="process.started_at || undefined" :title="timingDetails(process)">{{ startTimeLabel(process) }}</time>
              <span class="processes-timing" :title="timingDetails(process)">{{ timingLabel(process) }}</span>
              <button v-if="canStop(process)" type="button" class="processes-action processes-stop"
                :disabled="stoppingKeys.includes(processKey(process))"
                @click.stop="emit('stop', process)">
                {{ t(stoppingKeys.includes(processKey(process)) ? 'chat.backgroundProcesses.stopping' : 'chat.backgroundProcesses.stop') }}
              </button>
            </div>
            <p v-if="stopErrors[processKey(process)]" class="processes-stop-error" role="alert">{{ stopErrors[processKey(process)] }}</p>
          </div>
        </div>
        <button v-if="hasMoreRegistered" type="button" class="processes-action" @click="emit('loadMoreRegistered')">
          {{ t('chat.backgroundProcesses.moreRegistered') }}
        </button>
        <button v-if="hasMoreHistory" type="button" class="processes-action" @click="emit('loadMoreHistory')">
          {{ t('chat.backgroundProcesses.moreHistory') }}
        </button>
      </div>
    </div>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, watch } from "vue";
import type { ActiveProcessItem } from "../../api";
import { useLocale } from "../../composables/useLocale";
import { deviceDisplayName } from "../../utils/deviceDisplay";
import { useNowTick } from "../../composables/useNowTick";
import { serverNow } from "../../utils/serverClock";
import { compareProcessOrder, formatProcessDuration, processTiming } from "./processTiming";
import ChatIcon from "./ChatIcon.vue";
import type { SessionProcessItem } from "../../composables/useSessionProcesses";
import ProcessOutputView from "./ProcessOutputView.vue";
import DeviceTypeIcon from "../common/DeviceTypeIcon.vue";

/** A complete process lets a tool card open historical output before/after registration. */
export interface ProcessFocusRequest {
  process: ActiveProcessItem;
  seq: number;
}

const props = withDefaults(defineProps<{
  sessionId: string;
  /** The host owns lifecycle facts across the main agent and all child agents. */
  processes: SessionProcessItem[];
  mainAgentId: string;
  active?: boolean;
  loading?: boolean;
  loaded?: boolean;
  error?: string | null;
  hasMoreRegistered?: boolean;
  hasMoreHistory?: boolean;
  /** Device catalog for display names and type icons; `type` drives the icon (a local device and a
   *  remote one do not share a glyph). */
  devices?: { device_id: string; name?: string; type?: string }[];
  agentLabels?: Record<string, string>;
  focus?: ProcessFocusRequest | null;
  /** Monotonic command to show the list, including repeated clicks while focus is already null. */
  listRequest?: number;
  stoppingKeys?: string[];
  stopErrors?: Record<string, string>;
}>(), {
  active: true,
  loading: false,
  loaded: false,
  error: null,
  devices: () => [],
  agentLabels: () => ({}),
  focus: null,
  stoppingKeys: () => [],
  stopErrors: () => ({}),
});
const emit = defineEmits<{
  refresh: [];
  loadMoreRegistered: [];
  loadMoreHistory: [];
  openAgent: [agentId: string];
  stop: [process: SessionProcessItem];
}>();
const { t, locale } = useLocale();
const selection = ref<{ sessionId: string; process: SessionProcessItem } | null>(null);
const page = typeof document === "undefined" ? null : document;
const pageVisible = ref(page?.visibilityState !== "hidden");
// One heartbeat for the entire panel; historical records never start a clock.
const now = useNowTick(() => props.active && pageVisible.value
  && props.processes.some(process => process.active && process.state === "running"));
function visibilityChanged(): void {
  pageVisible.value = page?.visibilityState !== "hidden";
}
onMounted(() => {
  visibilityChanged();
  page?.addEventListener("visibilitychange", visibilityChanged);
});
onBeforeUnmount(() => page?.removeEventListener("visibilitychange", visibilityChanged));

function timingLabel(process: SessionProcessItem): string {
  const timing = processTiming(process, now.value);
  if (!timing) return t("chat.backgroundProcesses.durationUnavailable");
  return t(timing.kind === "running" ? "chat.backgroundProcesses.runningFor" : "chat.backgroundProcesses.duration", {
    duration: formatProcessDuration(timing.durationMs),
  });
}

function startTimeLabel(process: SessionProcessItem, full = false): string {
  if (!process.started_at || !Number.isFinite(Date.parse(process.started_at))) return "";
  const date = new Date(process.started_at);
  const time = full
    ? date.toLocaleString(locale.value, { year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false })
    : date.toLocaleTimeString(locale.value, { hour12: false });
  return t(full ? "chat.backgroundProcesses.startedAt" : "chat.backgroundProcesses.startTime", { time });
}

function timingDetails(process: SessionProcessItem): string {
  const lines: string[] = [timingLabel(process)];
  for (const [key, value] of [["startedAt", process.started_at], ["finishedAt", process.finished_at]] as const) {
    if (!value || !Number.isFinite(Date.parse(value))) continue;
    const time = new Date(value).toLocaleString(locale.value, { hour12: false });
    lines.push(t(`chat.backgroundProcesses.${key}`, { time }));
  }
  return lines.join("\n");
}

function processKey(process: ActiveProcessItem): string {
  return JSON.stringify([props.sessionId, process.agent_id, process.device_id, process.process_id, process.call_id ?? ""]);
}

const listedSelection = computed(() => {
  const selected = selection.value;
  if (!selected || selected.sessionId !== props.sessionId) return undefined;
  const process = selected.process;
  if (process.call_id) return props.processes.find(item => processKey(item) === processKey(process));
  // Legacy focus requests have no call identity. A reused PID is ambiguous even when
  // one of its records also lacks a call ID, so only adopt a unique matching record.
  const matches = props.processes.filter(item => item.agent_id === process.agent_id
    && item.device_id === process.device_id && item.process_id === process.process_id);
  return matches.length === 1 ? matches[0] : undefined;
});
const selectedProcess = computed(() => selection.value?.sessionId === props.sessionId
  ? listedSelection.value ?? selection.value.process
  : null);
const selectedKey = computed(() => selectedProcess.value ? processKey(selectedProcess.value) : "");

function canStop(process: SessionProcessItem): boolean {
  return process.active && process.registered && process.state === "running" && Boolean(process.call_id.trim());
}

function selectProcess(process: SessionProcessItem): void {
  selection.value = { sessionId: props.sessionId, process: { ...process } };
}

// Preserve authoritative lifecycle facts and the selected output across refreshes.
watch(listedSelection, process => {
  if (process) selectProcess(process);
});
watch(() => props.listRequest, () => { selection.value = null; });
watch(() => props.sessionId, () => {
  selection.value = null;
  now.value = serverNow();
}, { flush: "sync" });
watch(
  () => [props.focus, props.focus?.seq, props.focus?.process.agent_id,
    props.focus?.process.device_id, props.focus?.process.process_id, props.focus?.process.call_id] as const,
  () => {
    if (props.focus) {
      const process = props.focus.process;
      // Tool cards historically supplied a synthetic `running` value. Only the list can
      // confirm it; a historical outcome, when supplied, remains an explicit fact.
      selectProcess({ ...process, state: process.state === "running" ? "unknown" : process.state,
        active: false, registered: false, call_id: process.call_id ?? "" });
    } else selection.value = null;
  },
  { immediate: true },
);

const sortedProcesses = computed(() => [...props.processes].sort(compareProcessOrder));

function stateLabel(state: SessionProcessItem["state"]): string {
  return t(`chat.backgroundProcesses.state.${state}`);
}

function agentName(agentId: string): string {
  return t(agentId === props.mainAgentId ? 'chat.backgroundProcesses.mainAgent' : 'chat.backgroundProcesses.childAgent');
}

/** Resolve a device through the catalog: its display name, the type that selects the icon, and a
 *  tooltip carrying both the name and the raw id. A device outside the catalog falls back to its
 *  raw id and is never given an invented name. Shared by the list rows, the detail and the
 *  ProcessOutputView device label. */
function resolveDevice(deviceId: string) {
  const device = props.devices.find(item => item.device_id === deviceId);
  const name = deviceDisplayName(device, deviceId) || deviceId;
  return { name, type: device?.type, title: name !== deviceId ? `${name} · ${deviceId}` : deviceId };
}
const deviceLabel = (deviceId: string) => resolveDevice(deviceId).name;
const deviceType = (deviceId: string) => resolveDevice(deviceId).type;
const deviceTitle = (deviceId: string) => resolveDevice(deviceId).title;
/** The device of the selected process. */
const selectedDevice = computed(() => resolveDevice(selectedProcess.value?.device_id ?? ""));
</script>

<style scoped>
.processes-panel {
  display: flex;
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
  padding: var(--space-2);
  box-sizing: border-box;
  background: var(--color-bg-secondary);
  /* The panel's own width decides how much each list row can show. */
  container: processes-panel / inline-size;
}
.processes-shell,
.processes-detail {
  display: flex;
  flex: 1;
  flex-direction: column;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
}
.processes-shell {
  border: 1px solid var(--color-border-lighter);
  border-radius: var(--radius-md);
  background: var(--color-bg-primary);
}
.processes-toolbar {
  display: flex;
  flex-shrink: 0;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  border-bottom: 1px solid var(--color-border-lighter);
}
.processes-heading {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
  margin: 0;
  color: var(--color-text-secondary);
  font-size: var(--font-size-xs);
  font-weight: 500;
  overflow-wrap: anywhere;
}
.processes-count {
  flex-shrink: 0;
  padding: 0 var(--space-1-25);
  border-radius: var(--radius-full);
  background: var(--color-bg-hover);
  color: var(--color-text-tertiary);
  font-size: var(--font-size-xxs);
}
.processes-action {
  flex-shrink: 0;
  padding: var(--space-1) var(--space-2);
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-text-secondary);
  font: inherit;
  font-size: var(--font-size-xs);
  cursor: pointer;
}
.processes-action:hover:not(:disabled) { background: var(--color-bg-hover); }
.processes-action:disabled { opacity: .5; cursor: default; }
.processes-action:focus-visible,
.processes-row-main:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: -2px;
}
.processes-notice {
  display: flex;
  flex-shrink: 0;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  margin: 0;
  padding: var(--space-2) var(--space-3);
  color: var(--color-text-secondary);
  font-size: var(--font-size-xs);
  overflow-wrap: anywhere;
}
.processes-notice.is-error { color: var(--color-danger); }
.processes-error-detail { width: 100%; }
.processes-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: var(--space-3);
}
.processes-empty {
  margin: 0;
  padding: var(--space-3) 0;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-xs);
}
.processes-rows {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
  min-width: 0;
}
.processes-row {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  gap: var(--space-1);
  min-width: 0;
  box-sizing: border-box;
  padding: var(--space-2);
  border: 1px solid var(--color-border-lighter);
  border-radius: var(--radius-md);
  background: var(--color-bg-secondary);
  cursor: pointer;
  transition: border-color 120ms ease, background-color 120ms ease;
}
.processes-row:hover,
.processes-row:focus-within {
  border-color: color-mix(in srgb, var(--color-primary) 35%, var(--color-border-lighter));
  background: color-mix(in srgb, var(--color-primary) 3%, var(--color-bg-secondary));
}
.processes-row-header {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  min-width: 0;
}
.processes-row-main {
  display: block;
  flex: 1;
  min-width: 0;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--color-text-primary);
  font: inherit;
  text-align: start;
  cursor: pointer;
}
/* The device this process runs on, at the left of its title. It never pushes the title or the
   owner marker away: a long device name truncates instead, and the full name stays in the
   tooltip. The icon is aligned with the title's first line. */
.processes-row-device {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: var(--space-0-75);
  max-width: 40%;
  height: 18px;
  /* The row keeps its items top-aligned so a wrapped title leaves the owner marker at the top.
     The title's first line is 1.6em of the small size (20.8px) and the tag is 18px, so the tag is
     nudged down by half the difference to sit centred on that line; left alone the whole 2.8px
     falls below it and the icon reads as riding high. */
  margin-top: calc(var(--font-size-sm) * 0.8 - 9px);
  padding: 0 var(--space-1-25);
  border: 1px solid var(--color-border-light);
  border-radius: var(--radius-subtle);
  background: var(--color-bg-tertiary);
  color: var(--color-text-secondary);
  font-size: var(--font-size-xxs);
  white-space: nowrap;
}
.processes-row-device :deep(.device-type-icon) { width: 12px; height: 12px; flex: none; color: var(--color-text-tertiary); }
.processes-row-device-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
/* A narrow panel cannot hold the device name, the title and the owner marker on one line: below
   this width the device shrinks to its type icon alone (the name stays in the tooltip), so the
   title keeps one line. Measured: a 320px panel leaves a 90px title beside the full tag. The
   query sees the panel's content width (the panel's own 16px of padding is already taken off),
   so a 460px panel reads 444px here — the threshold is written against that content width. */
@container processes-panel (width < 444px) {
  .processes-row-device { gap: 0; padding: 0 var(--space-0-75); }
  .processes-row-device-name { display: none; }
}
.processes-row-description { display: block; font-size: var(--font-size-sm); line-height: 1.6; overflow-wrap: anywhere; white-space: pre-wrap; }
.processes-owner {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: var(--space-1);
  padding: 0;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-xs);
  line-height: 22px;
  white-space: nowrap;
}
.processes-row-meta {
  display: flex;
  align-items: center;
  gap: var(--space-1-5);
  min-width: 0;
  min-height: 28px;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-xs);
}
.processes-timing {
  color: var(--color-text-tertiary);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.processes-start-time {
  flex: none;
  color: var(--color-text-tertiary);
  font-size: 12px;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
.processes-row-meta .processes-timing {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}
.processes-row-meta .processes-state { flex: none; }
.processes-open-agent {
  min-height: 28px;
  margin: -3px 0;
  padding: 0 var(--space-1);
}
.processes-open-agent:hover { color: var(--color-primary); }
.processes-stop { min-height: 28px; margin-left: auto; padding: var(--space-1); color: var(--color-danger); }
.processes-stop-error { margin: 0; font-size: var(--font-size-xs); color: var(--color-danger); overflow-wrap: anywhere; }
.processes-open-agent .chat-icon,
.processes-agent-link .chat-icon,
.processes-back-icon { width: 14px; height: 14px; flex: none; }
.processes-agent-link { display: inline-flex; align-items: center; gap: var(--space-1); }
/* The title is the back action. It may be long, so it takes the space left over by the owner
   group and truncates on one line instead of pushing that group off the row; the full text stays
   in the tooltip. The icon set only ships a right arrow; the back arrow is that glyph mirrored. */
.processes-back-icon { transform: rotate(180deg); }
.processes-back {
  display: flex;
  align-items: center;
  gap: var(--space-1);
  flex: 0 1 auto;
  min-width: 0;
  /* The whole title is one click target: it keeps the 28px hit height the other actions have,
     so a short title does not shrink it to a thin strip. */
  min-height: 28px;
  margin-right: auto;
  text-align: start;
}
.processes-back .processes-back-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--color-text-primary);
  font-weight: 500;
}
.processes-toolbar > .processes-action { display: inline-flex; align-items: center; gap: var(--space-1); }
/* Detail back row: the owning agent and its state at the right, next to the conversation action.
   It never shrinks: a long title truncates instead of pushing this group off the row. */
.processes-detail-owner {
  display: flex;
  flex: none;
  justify-content: flex-end;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
}
.processes-detail-owner-name {
  min-width: 0;
  color: var(--color-text-secondary);
  font-size: var(--font-size-xs);
  white-space: nowrap;
}
.processes-state {
  display: inline-flex;
  align-items: center;
  padding: var(--space-0-5) var(--space-1-25);
  border-radius: var(--radius-sm);
  background: var(--color-bg-hover);
  color: var(--color-text-secondary);
  font-size: var(--font-size-xxs);
  line-height: 1.5;
}
.processes-state[data-state="running"] { color: var(--color-primary); }
.processes-state[data-state="completed"] { color: var(--color-success); }
.processes-state[data-state="failed"] { color: var(--color-danger); }
/* When it started and how long it ran, on the device that ran it: device, duration, start time. */
.processes-detail-summary {
  display: flex;
  flex-shrink: 0;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-3);
  font-size: var(--font-size-xs);
  color: var(--color-text-tertiary);
}
/* The device is shown as a tag (type icon + display name, in a bordered pill), placed once here
   ahead of the timing so the directory below is the bare path. */
.processes-detail-device {
  display: inline-flex;
  flex: none;
  align-items: center;
  gap: var(--space-0-75);
  padding: 0 var(--space-1-25);
  border: 1px solid var(--color-border-light);
  border-radius: var(--radius-subtle);
  background: var(--color-bg-tertiary);
  color: var(--color-text-secondary);
  height: 18px;
  white-space: nowrap;
}
.processes-detail-device :deep(.device-type-icon) { width: 12px; height: 12px; flex: none; color: var(--color-text-tertiary); }
.processes-detail-start-time {
  min-width: 0;
  margin-left: auto;
  text-align: right;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}
/* Each fact (directory, command) is running text that starts with its label. The label never
   wraps and the value begins right after it; as soon as the value has to wrap, every wrapped line
   starts from the beginning of the row and uses the whole width — the continuation is never
   confined to a narrow strip beside the label. */
.processes-detail-facts {
  display: flex;
  flex-direction: column;
  align-items: stretch;
  flex-shrink: 0;
  /* A long command must not push the output off the panel: the facts keep a
     bounded height and scroll inside it, the same ceiling the shell card gives
     its expanded body. */
  max-height: var(--size-62-5);
  overflow-y: auto;
  gap: var(--space-0-5);
  padding: var(--space-2) var(--space-3);
  font-size: var(--font-size-xs);
  line-height: 18px;
  color: var(--color-text-tertiary);
}
.processes-detail-fact { min-width: 0; }
/* Hierarchy: the label names the row and carries the primary text colour; the value after it is
   one clear step quieter. The theme's secondary and tertiary greys are too close together to
   read as a hierarchy, so the contrast here is primary against tertiary. */
.processes-detail-fact-label { margin-right: var(--space-2); white-space: nowrap; color: var(--color-text-primary); }
/* A path and a command are machine strings in a monospace face, not prose: like a terminal, they
   fill every line up to the edge and break wherever the edge falls. Breaking only at natural
   points left a wide gap at the end of a line whenever the next segment did not fit. */
.processes-detail-cwd,
.processes-detail-command {
  font-family: var(--font-mono, "SF Mono", Menlo, Consolas, monospace);
  white-space: pre-wrap;
  word-break: break-all;
}
/* Both values sit one step below their label in the same quieter grey: the label is what tells
   the two rows apart, so the values do not need a second difference of their own. */
.processes-detail-cwd,
.processes-detail-command { color: var(--color-text-tertiary); }
/* A rule opens the output area, separating it from the facts above whether or not this process
   declared a directory or a command. */
.processes-detail-output { border-top: 1px solid var(--color-border-lighter); }
</style>
