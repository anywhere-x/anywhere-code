<template>
  <div v-if="!flat || active || pendingInput > 0" class="terminal-panel" :class="{ 'terminal-panel-flat': flat }">
    <section class="terminal-card">
      <div v-if="!flat && tabs.length" class="terminal-tabs">
        <div class="terminal-tabs-scroll" role="tablist" @contextmenu.prevent>
          <div v-for="(tab, idx) in tabs" :key="tab.id" class="terminal-tab" :class="{ active: tab.id === activeId }"
            role="tab" :aria-selected="tab.id === activeId" tabindex="0" :title="tabTitle(tab)" :draggable="renamingId !== tab.id"
            @click="selectTab(tab.id)" @keydown.enter="selectTab(tab.id)" @dblclick.stop="startRename(tab)"
            @contextmenu.prevent.stop="openMenu($event, idx)" @dragstart="onDragStart($event, idx)" @dragend="dragIdx = -1"
            @dragover.prevent @drop.prevent="onDrop(idx, $event)">
            <input v-if="renamingId === tab.id" :ref="setRenameInput"
              v-model="renameDraft" class="terminal-tab-rename" maxlength="64" :aria-label="$t('chat.process.terminalRename')"
              @click.stop @keydown.enter.prevent="commitRename" @keydown.esc.prevent="cancelRename" @blur="commitRename" />
            <template v-else>
              <span class="terminal-tab-label">{{ tab.label }}</span>
              <button type="button" class="terminal-tab-close" :aria-label="$t('chat.process.closeTab')" @click.stop="closeTab(tab.id)"><el-icon><Close /></el-icon></button>
            </template>
          </div>
        </div>
        <button type="button" class="terminal-tab-add" :title="$t('chat.process.newTerminal')" :aria-label="$t('chat.process.newTerminal')" @click="selectingDevice = true"><el-icon><Plus /></el-icon></button>
      </div>
      <div v-if="tabs.length" class="terminal-host">
        <div v-for="tab in tabs" :key="tab.id" :ref="el => setHost(tab.id, el as HTMLElement | null)" class="terminal-xterm" :class="{ active: tab.id === activeId }" :aria-hidden="tab.id !== activeId"></div>
        <p v-if="retiredTerminalActive" class="terminal-workspace-status" role="status">{{ $t('settings.devices.ssh.retired') }}</p>
        <div v-else-if="deferredProcess" class="terminal-log-prompt">
          <el-button @click="selectTab(deferredProcess.id)">{{ $t('chat.process.viewTaskLog') }}</el-button>
        </div>
      </div>
      <div v-else-if="flat" class="terminal-workspace-picker" :aria-busy="opening || restoring || workspacesLoading">
        <header class="terminal-workspace-heading">
          <span class="terminal-workspace-emblem"><ChatIcon name="terminal" class="terminal-empty-icon" /></span>
          <div>
            <h2>{{ $t('chat.process.chooseWorkspace') }}</h2>
            <p>{{ $t('chat.process.chooseWorkspaceHint') }}</p>
          </div>
        </header>
        <p v-if="restoring || workspacesLoading" class="terminal-workspace-status" role="status">{{ $t('chat.process.loadingWorkspaces') }}</p>
        <div v-else-if="workspacesError" class="terminal-workspace-status">
          <p role="alert">{{ workspacesError }}</p>
          <el-button class="terminal-neutral-action" size="small" @click="emit('retryWorkspaces')">{{ $t('common.retry') }}</el-button>
        </div>
        <ul v-else-if="selectableWorkspaces.length" class="terminal-workspaces" :aria-label="$t('chat.process.chooseWorkspace')">
          <li v-for="option in selectableWorkspaces" :key="option.id">
            <button type="button" class="terminal-workspace-option" :disabled="opening" :aria-busy="opening && selectedWorkspaceId === option.id" @click="openInteractive(option)">
              <span class="terminal-workspace-folder"><ChatIcon name="folder" /></span>
              <span class="terminal-workspace-copy">
                <span class="terminal-workspace-meta">
                  <strong class="terminal-workspace-name" :title="workspaceTitle(option)">{{ workspaceTitle(option) }}</strong>
                  <span class="terminal-workspace-device" :title="deviceDisplayName(devices.find(device => device.device_id === option.device_id), option.device_id)">
                    <DeviceTypeIcon :type="devices.find(device => device.device_id === option.device_id)?.type" />
                    <span class="terminal-workspace-device-name">{{ deviceDisplayName(devices.find(device => device.device_id === option.device_id), option.device_id) }}</span>
                  </span>
                </span>
                <code class="terminal-workspace-path" :title="option.path"><TailPath :path="option.path" /></code>
                <span v-if="opening && selectedWorkspaceId === option.id" class="terminal-workspace-opening" role="status">{{ $t('chat.process.opening') }}</span>
              </span>
            </button>
          </li>
        </ul>
        <p v-else class="terminal-workspace-status" role="status">{{ $t('chat.process.noWorkspaces') }}</p>
      </div>
      <div v-else class="terminal-empty">
        <ChatIcon name="terminal" class="terminal-empty-icon" />
        <h2>{{ $t('chat.process.noTerminalTabs') }}</h2>
        <el-button class="terminal-neutral-action" size="small" @click="selectingDevice = true">{{ $t('chat.process.newTerminal') }}</el-button>
      </div>
      <div v-for="recovery in activeInputRecoveries" :key="recovery.tabId" class="terminal-input-recovery">
        <p class="terminal-error" role="alert">{{ inputRecoveryMessage(recovery.error) }}</p>
        <el-button class="terminal-neutral-action" size="small" :disabled="!recovery.canResume" @click="resumeInput(recovery)">{{ $t('chat.process.terminalResumeInput') }}</el-button>
      </div>
      <p v-if="errorMessage" class="terminal-error" role="alert">{{ errorMessage }}</p>
    </section>
    <teleport to="body">
      <div v-if="menu.show" class="terminal-ctx-menu" :style="{ left: menu.x + 'px', top: menu.y + 'px' }" role="menu" @click.stop>
        <button v-for="action in menuActions" :key="action" type="button" role="menuitem" :disabled="menuDisabled(action)" @click="runMenu(action)">{{ $t(menuLabel(action)) }}</button>
      </div>
    </teleport>
    <el-dialog v-if="!flat" v-model="selectingDevice" :title="$t('chat.process.chooseDevice')" width="360px" append-to-body>
      <el-select v-model="selectedDeviceId" class="terminal-device-select" :placeholder="$t('chat.process.chooseDevice')">
        <el-option v-for="d in selectableDevices" :key="d.device_id" :label="deviceDisplayName(d)" :value="d.device_id" />
      </el-select>
      <template #footer>
        <el-button @click="selectingDevice = false">{{ $t('common.cancel') }}</el-button>
        <el-button type="primary" :loading="opening" :disabled="opening || !selectedDeviceId || restoring" @click="openInteractive()">{{ $t('chat.process.newTerminal') }}</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<script lang="ts">
import { appStorage } from "../../utils/appStorage";
import { onUserScopeReset, userScopeOwner, userScopeVersion } from "../../utils/userScope";

// One owner-scoped registry also survives a document reload. Account changes discard every
// instance binding from the previous owner; no PTY is terminated by this UI cache cleanup.
const instanceStorageKeys = new Set<string>();
const instanceOpenings = new Map<string, Promise<void>>();
onUserScopeReset(() => {
  for (const key of instanceStorageKeys) appStorage.setItem(key, "{}");
  instanceStorageKeys.clear();
  instanceOpenings.clear();
});
</script>

<script setup lang="ts">
import { computed, markRaw, nextTick, onBeforeUnmount, onMounted, reactive, ref, shallowReactive, watch } from "vue";
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Close, Plus } from "../../icons/element";
import "@xterm/xterm/css/xterm.css";
import { authedFetch, type ActiveProcessItem } from "../../api";
import { useLocale } from "../../composables/useLocale";
import { deviceDisplayName } from "../../utils/deviceDisplay";
import { sessionScopedKey } from "../../utils/sessionState";
import { TerminalChannel, TerminalRequestError, clearTerminalInputBlock, terminalRequest, type TerminalInputBlock } from "../../composables/terminalChannel";
import { TerminalSizeQueue } from "../../composables/terminalSize";
import { terminalIdentityText, terminalIdentityTitle } from "../../composables/terminalIdentity";
import { deviceErrorMessage } from "../../utils/deviceErrorMessage";
import { isProductDeviceType } from "../../utils/productDevice";
import ChatIcon from "./ChatIcon.vue";
import DeviceTypeIcon from "../common/DeviceTypeIcon.vue";
import TailPath from "../common/TailPath.vue";

interface DeviceItem { device_id: string; name?: string; type?: string; enabled?: boolean; config?: { root_path?: string } }
// The parent supplies only the current project's workspaces (or the standalone
// session's bindings). A single active cwd cannot stand in for that directory.
interface TerminalWorkspace { id: string; name?: string; device_id: string; path: string }
interface WorkspaceChoice extends TerminalWorkspace { sessionId: string; instanceId?: string; ownerVersion: number }
function workspaceTitle(workspace: TerminalWorkspace): string {
  const name = workspace.name?.trim();
  // Workspace names may themselves be paths. Keep a deliberate display name,
  // otherwise show just the directory leaf; the full cwd is rendered separately.
  const candidate = name || workspace.path;
  const normalized = candidate.replace(/\\/g, "/").replace(/\/+$/, "");
  return normalized.split("/").pop() || candidate;
}
interface Tab { id: string; label: string; kind: "process" | "interactive"; observeRequested: boolean; terminalId?: string; process?: ActiveProcessItem; sessionId: string; deviceId: string; root?: string; cwd?: string }
interface Surface { term: Terminal; fit: FitAddon; channel: TerminalChannel; host: HTMLElement; observer: ResizeObserver; resize: TerminalSizeQueue; fitFrame?: number }
interface InputRecovery extends TerminalInputBlock { tabId: string; channel: TerminalChannel }
type MenuAction = "rename" | "close" | "closeRight" | "closeLeft" | "closeOthers" | "closeAll";
const props = withDefaults(defineProps<{ sessionId: string; process?: ActiveProcessItem | null; devices: DeviceItem[]; workspace?: string; workspaceDeviceId?: string; workspaces?: TerminalWorkspace[]; workspacesLoading?: boolean; workspacesError?: string; active?: boolean; allowProcessLogs?: boolean; flat?: boolean; instanceId?: string }>(), { active: true, allowProcessLogs: true, flat: false });
const emit = defineEmits<{ close: []; back: []; titleChange: [title: string]; retryWorkspaces: [] }>();
const { t } = useLocale();
const tabs = ref<Tab[]>([]);
const activeId = ref<string | null>(null);
function isRetiredDevice(deviceId: string): boolean {
  return props.devices.some(device => device.device_id === deviceId && device.type === "ssh");
}
const retiredTerminalActive = computed(() => tabs.value.some(tab => tab.id === activeId.value && isRetiredDevice(tab.deviceId)));
const deferredProcess = computed(() => tabs.value.find(tab => tab.id === activeId.value && tab.kind === 'process' && !tab.observeRequested));
const selectingDevice = ref(false);
const selectedDeviceId = ref("");
const selectedWorkspaceId = ref("");
const workspaceOwnerVersion = ref(userScopeVersion());
// Each rendered choice captures its owner. A late click from an old render must
// never retarget the same directory to a different session, instance or account.
const selectableWorkspaces = computed<WorkspaceChoice[]>(() => (props.workspaces || [])
  .filter(option => option.id && option.device_id && option.path
    && !props.devices.some(device => device.device_id === option.device_id && device.type === "ssh"))
  .map(option => ({ ...option, sessionId: props.sessionId, instanceId: props.instanceId, ownerVersion: workspaceOwnerVersion.value })));
const opening = ref(false);
const restoring = ref(false);
const pendingInput = ref(0);
const errorMessage = ref("");
const renamingId = ref<string | null>(null);
const renameDraft = ref("");
let renameInputEl: HTMLInputElement | null = null;
const menu = reactive({ show: false, x: 0, y: 0, idx: -1 });
const menuActions: MenuAction[] = ["rename", "close", "closeRight", "closeLeft", "closeOthers", "closeAll"];
// Keep third-party stateful objects outside Vue's deep reactive graph.
const surfaces = new Map<string, Surface>();
const inputRecoveries = shallowReactive(new Map<string, InputRecovery>());
// Capture the rendered recovery in the click handler, even if the active tab changes before Vue patches the DOM.
const activeInputRecoveries = computed(() => {
  const recovery = props.active && activeId.value ? inputRecoveries.get(activeId.value) : undefined;
  return recovery ? [recovery] : [];
});
const hosts = new Map<string, HTMLElement>();
const closing = new Map<string, Promise<boolean>>();
const localInstanceId = crypto.randomUUID();
let openingTask: Promise<void> | undefined;
let restoreTask: Promise<void> | undefined;
let closeRequested = false;
let scope = new AbortController();
let generation = 0;
let mounted = false;
let dragIdx = -1;
let themeObserver: MutationObserver | undefined;
let orderTail: Promise<void> = Promise.resolve();
let orderRevision = 0;
function instanceRegistry(owner = userScopeOwner()): { key: string; bindings: Record<string, Tab> } | null {
  if (!owner) return null;
  const key = `terminal.instances.${encodeURIComponent(owner)}`;
  instanceStorageKeys.add(key);
  const saved: unknown = JSON.parse(appStorage.getItem(key) || "{}");
  return { key, bindings: saved && typeof saved === "object" && !Array.isArray(saved) ? saved as Record<string, Tab> : {} };
}
function instanceBindingKey(): string {
  return JSON.stringify([props.sessionId, props.instanceId || localInstanceId]);
}
function instanceOpeningKey(): string {
  return JSON.stringify([userScopeOwner(), instanceBindingKey()]);
}
function saveInstance(tab: Tab | undefined, bindingKey = instanceBindingKey(), owner = userScopeOwner()): void {
  const registry = instanceRegistry(owner);
  if (!registry) return;
  if (tab?.kind === "interactive") registry.bindings[bindingKey] = { ...tab };
  else delete registry.bindings[bindingKey];
  appStorage.setItem(registry.key, JSON.stringify(registry.bindings));
}
function loadInstance(): Tab | undefined {
  const tab = instanceRegistry()?.bindings[instanceBindingKey()];
  if (!tab || tab.kind !== "interactive" || tab.sessionId !== props.sessionId || typeof tab.terminalId !== "string" || !tab.terminalId
    || tab.id !== `interactive:${props.sessionId}:${tab.terminalId}` || typeof tab.deviceId !== "string" || typeof tab.label !== "string") return;
  return { ...tab, process: undefined, observeRequested: true };
}
function layoutKey(): string | null {
  const owner = userScopeOwner();
  return owner ? sessionScopedKey(`terminal.tabs.${owner}`, props.sessionId) : null;
}
function saveLayout(): void {
  if (props.flat) {
    try { saveInstance(tabs.value[0]); }
    catch (error) { report(error); }
    return;
  }
  const key = layoutKey();
  if (!key) return;
  appStorage.setItem(key, JSON.stringify({ activeId: activeId.value, order: tabs.value.map(tab => tab.id),
    processes: tabs.value.filter(tab => tab.kind === "process").map(tab => ({ process: tab.process, label: tab.label })) }));
}
function loadLayout(): { activeId?: string; order?: string[]; processes?: Array<{ process: ActiveProcessItem; label: string }> } {
  const key = layoutKey();
  try {
    const saved = JSON.parse(key ? appStorage.getItem(key) || "{}" : "{}");
    if (!saved || typeof saved !== "object") return {};
    return { activeId: typeof saved.activeId === "string" ? saved.activeId : undefined,
      order: Array.isArray(saved.order) ? saved.order.filter((id: unknown) => typeof id === "string") : [],
      processes: Array.isArray(saved.processes) ? saved.processes.filter((item: { process?: ActiveProcessItem; label?: string } | null) =>
        item && item.process && typeof item.process.agent_id === "string" && typeof item.process.process_id === "string" && typeof item.label === "string") : [] };
  } catch { return {}; }
}
const selectableDevices = computed(() => props.devices.filter(d => d.enabled !== false
  && isProductDeviceType(d.type) && d.type !== "ws" && d.type !== "ssh"));

function deviceName(tab: Tab): string {
  return terminalIdentityText(deviceDisplayName(props.devices.find(device => device.device_id === tab.deviceId), tab.deviceId));
}
function tabTitle(tab: Tab): string { return terminalIdentityTitle(tab.label, deviceName(tab), tab.deviceId, tab.terminalId || tab.process?.process_id || ""); }

function report(error: unknown): void {
  if (!scope.signal.aborted) errorMessage.value = deviceErrorMessage(
    error instanceof TerminalRequestError ? error : undefined,
    error instanceof Error ? error.message : String(error));
}
function inputRecoveryMessage(error?: TerminalRequestError): string {
  const notice = t("chat.process.terminalInputBlocked");
  let reason = error?.message || error?.detail || error?.code;
  if (error?.status === 0 && error.code === "TERMINAL_INPUT_OVERFLOW") reason = t("chat.process.terminalInputOverflow");
  if (error?.status === 0 && error.code === "TERMINAL_INPUT_UNCONFIRMED") reason = t("chat.process.terminalInputUnconfirmed");
  return reason ? `${reason} ${notice}` : notice;
}
function resumeInput(recovery: InputRecovery): void {
  const { tabId, channel } = recovery;
  if (!props.active || activeId.value !== tabId || inputRecoveries.get(tabId) !== recovery
    || surfaces.get(tabId)?.channel !== channel) return;
  if (channel.resumeInput()) inputRecoveries.delete(tabId);
}
function terminalTheme(): ITheme {
  const style = getComputedStyle(document.documentElement);
  const read = (key: string, fallback: string) => style.getPropertyValue(key).trim() || fallback;
  const foreground = read("--color-text-primary", "#0f1115");
  const background = read("--color-bg-primary", "#ffffff");
  return { background, foreground, cursor: foreground, cursorAccent: background,
    selectionBackground: read("--color-bg-selected", "rgba(65,118,230,.22)"),
    selectionInactiveBackground: read("--color-bg-selected", "rgba(65,118,230,.22)") };
}
function fitSurface(id: string): void {
  const surface = surfaces.get(id);
  if (!surface || surface.fitFrame !== undefined || !props.active || id !== activeId.value) return;
  // All observer/visibility/tab callbacks share one measurement per animation frame. Never fit from output writes.
  surface.fitFrame = requestAnimationFrame(() => {
    surface.fitFrame = undefined;
    if (!props.active || id !== activeId.value || surfaces.get(id) !== surface || !surface.host.isConnected) return;
    const rect = surface.host.getBoundingClientRect();
    if (rect.width < 30 || rect.height < 30 || getComputedStyle(surface.host).visibility === "hidden") return;
    const dimensions = surface.fit.proposeDimensions();
    if (!dimensions || dimensions.cols < 2 || dimensions.rows < 1) return;
    if (surface.term.cols !== dimensions.cols || surface.term.rows !== dimensions.rows) surface.fit.fit();
  });
}
function setHost(id: string, host: HTMLElement | null): void {
  if (!host) { disposeSurface(id); return; }
  hosts.set(id, host);
  if (mounted && !surfaces.has(id)) void nextTick(() => mountSurface(id));
}
function mountSurface(id: string): void {
  const tab = tabs.value.find(item => item.id === id);
  const host = hosts.get(id);
  if (!mounted || !tab || !host || surfaces.has(id) || isRetiredDevice(tab.deviceId) || (props.flat && restoring.value)) return;
  const term = markRaw(new Terminal({ fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
    fontSize: 12, lineHeight: 1.4, scrollback: 5000, cursorBlink: tab.kind === "interactive",
    disableStdin: tab.kind === "process", convertEol: tab.kind === "process", rightClickSelectsWord: true, theme: terminalTheme() }));
  const fit = markRaw(new FitAddon());
  term.loadAddon(fit);
  term.loadAddon(new WebLinksAddon());
  term.open(host);
  // Product identity is a local decoration, written once before raw replay; it never advances the device cursor.
  term.writeln(t("chat.process.terminalDeviceIdentity", { name: deviceName(tab), id: terminalIdentityText(tab.deviceId) }));
  const channel = new TerminalChannel({ fetcher: authedFetch, terminalId: tab.terminalId,
    inputSessionId: tab.kind === "interactive" ? tab.sessionId : undefined,
    process: tab.process ? { sessionId: tab.sessionId, agentId: tab.process.agent_id, processId: tab.process.process_id } : undefined,
    write: data => term.write(data),
    truncated: () => term.writeln(`\r\n[${t("chat.process.terminalHistoryTruncated")}]`),
    missing: () => { removeTab(id, true); saveLayout(); },
    ended: () => { if (tab.kind === "interactive") { removeTab(id, true); saveLayout(); } }, error: report,
    inputBlocked: block => {
      if (!scope.signal.aborted && surfaces.get(id)?.channel === channel) inputRecoveries.set(id, { tabId: id, channel, ...block });
    },
  });
  const observer = new ResizeObserver(() => fitSurface(id));
  const resize = new TerminalSizeQueue(async ({ cols, rows }, signal) => {
    if (!tab.terminalId || channel.disposed || !props.active || activeId.value !== id) return;
    await terminalRequest(authedFetch, "/api/terminals/resize", { terminal_id: tab.terminalId, cols, rows }, signal);
  }, report);
  surfaces.set(id, { term, fit, channel, host, observer, resize });
  const savedBlock = channel.inputBlock;
  if (savedBlock) inputRecoveries.set(id, { tabId: id, channel, ...savedBlock });
  if (tab.process) {
    term.writeln(`${terminalIdentityText(tab.process.agent_id)} · ${terminalIdentityText(tab.process.process_id)}`);
    term.writeln(`${t("chat.process.terminalReadonly")}\r\n`);
  }
  observer.observe(host);
  term.onData(data => {
    if (!props.active || activeId.value !== id) return;
    const version = generation;
    pendingInput.value++;
    void channel.send(data).finally(() => {
      if (version === generation) pendingInput.value--;
    });
  });
  term.onResize(dimensions => {
    if (tab.terminalId && !channel.disposed && props.active && activeId.value === id) resize.set(dimensions);
  });
  fitSurface(id);
  if (props.active && activeId.value === id && tab.observeRequested) void channel.start();
}
function selectTab(id: string): void {
  const tab = tabs.value.find(item => item.id === id);
  if (tab) tab.observeRequested = true;
  activeId.value = id;
  syncObservation();
  saveLayout();
  void nextTick(() => { fitSurface(id); });
}
function disposeSurface(id: string): void {
  const surface = surfaces.get(id);
  surface?.channel.dispose(); surface?.resize.dispose(); surface?.observer.disconnect();
  if (surface?.fitFrame !== undefined) cancelAnimationFrame(surface.fitFrame);
  surface?.term.dispose();
  surfaces.delete(id); hosts.delete(id);
  inputRecoveries.delete(id);
}
function removeTab(id: string, retired = false): void {
  disposeSurface(id);
  if (retired) {
    const tab = tabs.value.find(tab => tab.id === id);
    if (tab?.terminalId) clearTerminalInputBlock(tab.sessionId, tab.terminalId);
  }
  tabs.value = tabs.value.filter(tab => tab.id !== id);
  if (activeId.value === id) activeId.value = tabs.value.at(-1)?.id || null;
}
function closeTab(id: string): Promise<boolean> {
  const pending = closing.get(id);
  if (pending) return pending;
  const tab = tabs.value.find(item => item.id === id);
  if (!tab) return Promise.resolve(true);
  const version = generation; const signal = scope.signal;
  const task = (async () => {
    try {
      if (tab.terminalId) {
        try { await terminalRequest(authedFetch, "/api/terminals/close", { terminal_id: tab.terminalId }, signal); }
        catch (error) { if (!(error instanceof TerminalRequestError && error.code === "TERMINAL_NOT_FOUND")) throw error; }
      }
      if (signal.aborted || version !== generation) return false;
      removeTab(id, true);
      saveLayout();
      return true;
    } catch (error) {
      if (!signal.aborted && version === generation) report(error);
      return false;
    }
  })();
  closing.set(id, task);
  void task.finally(() => { if (closing.get(id) === task) closing.delete(id); });
  return task;
}
async function beforeClose(): Promise<boolean> {
  closeRequested = true;
  const version = generation;
  await Promise.all([openingTask, ensureRestore()]);
  if (version !== generation || scope.signal.aborted) return false;
  for (const tab of [...tabs.value]) {
    if (!await closeTab(tab.id)) { if (version === generation) closeRequested = false; return false; }
    if (version !== generation || scope.signal.aborted) return false;
  }
  // An empty instance is closed as well; it must never re-adopt another terminal.
  saveLayout();
  return true;
}
defineExpose({ beforeClose });
function nextDefaultLabel(): string {
  const used = new Set(tabs.value.map(tab => tab.label));
  let n = 1;
  while (used.has(t("chat.process.terminalDefaultName", { n }))) n++;
  return t("chat.process.terminalDefaultName", { n });
}
function setRenameInput(el: unknown): void { renameInputEl = el instanceof HTMLInputElement ? el : null; }
function startRename(tab: Tab): void {
  renamingId.value = tab.id; renameDraft.value = tab.label;
  void nextTick(() => { renameInputEl?.focus(); renameInputEl?.select(); });
}
function cancelRename(): void { renamingId.value = null; renameDraft.value = ""; }
async function commitRename(): Promise<void> {
  const tab = tabs.value.find(item => item.id === renamingId.value);
  const label = renameDraft.value.trim();
  cancelRename();
  if (!tab || !label || label === tab.label) return;
  try {
    if (tab.terminalId) await terminalRequest(authedFetch, "/api/terminals/rename", { terminal_id: tab.terminalId, label }, scope.signal);
    if (tabs.value.includes(tab)) { tab.label = label; saveLayout(); }
  } catch (error) { report(error); }
}
function onDragStart(event: DragEvent, idx: number): void {
  dragIdx = idx;
  event.dataTransfer?.setData("text/plain", tabs.value[idx].id);
  if (event.dataTransfer) event.dataTransfer.effectAllowed = "move";
}
function onDrop(idx: number, event: DragEvent): void {
  event.stopPropagation();
  if (dragIdx >= 0 && dragIdx !== idx) {
    const before = [...tabs.value];
    const tab = tabs.value.splice(dragIdx, 1)[0]; tabs.value.splice(idx, 0, tab);
    const terminalIds = tabs.value.flatMap(item => item.terminalId ? [item.terminalId] : []);
    const version = generation; const signal = scope.signal; const sessionId = props.sessionId;
    const revision = ++orderRevision;
    orderTail = orderTail.then(async () => {
      if (signal.aborted) return;
      try {
        await terminalRequest(authedFetch, "/api/terminals/reorder", { session_id: sessionId, terminal_ids: terminalIds }, signal);
        if (version === generation) saveLayout();
      } catch (error) {
        if (version === generation && !signal.aborted) {
          const current = tabs.value;
          if (revision === orderRevision) tabs.value = [...before.filter(item => current.includes(item)), ...current.filter(item => !before.includes(item))];
          report(error);
        }
      }
    });
  }
  dragIdx = -1;
}
function openMenu(event: MouseEvent, idx: number): void {
  menu.idx = idx; menu.x = Math.max(0, Math.min(event.clientX, window.innerWidth - 220));
  menu.y = Math.max(0, Math.min(event.clientY, window.innerHeight - 240)); menu.show = true;
}
function closeMenu(): void { menu.show = false; }
function menuDisabled(action: MenuAction): boolean {
  return action === "closeLeft" ? menu.idx <= 0 : action === "closeRight" ? menu.idx >= tabs.value.length - 1 : action === "closeOthers" && tabs.value.length < 2;
}
function menuLabel(action: MenuAction): string {
  return `chat.process.terminal${action === "rename" ? "Rename" : action === "close" ? "CloseCurrent" : action[0].toUpperCase() + action.slice(1)}`;
}
async function runMenu(action: MenuAction): Promise<void> {
  const idx = menu.idx; const tab = tabs.value[idx]; closeMenu();
  if (!tab) return;
  if (action === "rename") { startRename(tab); return; }
  const victims = action === "close" ? [tab] : action === "closeLeft" ? tabs.value.slice(0, idx)
    : action === "closeRight" ? tabs.value.slice(idx + 1) : action === "closeOthers" ? tabs.value.filter(item => item.id !== tab.id) : [...tabs.value];
  for (const victim of victims) await closeTab(victim.id);
}
function openInteractive(workspace?: WorkspaceChoice): Promise<void> {
  if (openingTask) return openingTask;
  const key = props.flat ? instanceOpeningKey() : undefined;
  const task = (key && instanceOpenings.get(key)) || createInteractive(workspace);
  openingTask = task;
  if (key) instanceOpenings.set(key, task);
  void task.finally(() => {
    if (openingTask === task) openingTask = undefined;
    if (key && instanceOpenings.get(key) === task) instanceOpenings.delete(key);
  });
  return task;
}
async function createInteractive(workspace?: WorkspaceChoice): Promise<void> {
  const flat = props.flat;
  const option = flat ? selectableWorkspaces.value.find(item => item === workspace && item.sessionId === props.sessionId
    && item.instanceId === props.instanceId && item.ownerVersion === userScopeVersion()) : undefined;
  const device = flat ? undefined : selectableDevices.value.find(item => item.device_id === selectedDeviceId.value);
  const deviceId = option?.device_id || device?.device_id;
  if (!deviceId || (flat && (!option || props.workspacesLoading || props.workspacesError)) || opening.value || restoring.value || closeRequested || (flat && tabs.value.length > 0)) return;
  const version = generation; const signal = scope.signal; const sessionId = props.sessionId;
  const bindingKey = instanceBindingKey(); const owner = userScopeOwner(); const ownerVersion = userScopeVersion();
  // The server allocates and persists flat names under the session's creation lock,
  // so independent panels and windows share one sequence without guessing PTY identity.
  const naming = flat ? { default_label_prefix: t("chat.process.terminalLabelPrefix") } : { label: nextDefaultLabel() };
  selectedWorkspaceId.value = option?.id || "";
  opening.value = true; errorMessage.value = "";
  try {
    // Creating a PTY is a resource operation, not observation. Let a flat creation finish
    // across a view unmount/session switch so its identity can still be recovered.
    const response = await terminalRequest(authedFetch, "/api/terminals/open", {
      device_id: deviceId, ...(option ? { cwd: option.path } : {}),
      cols: 100, rows: 30, session_id: sessionId, ...naming,
    }, flat ? undefined : signal);
    const data = await response.json();
    if (ownerVersion !== userScopeVersion()) return;
    if (!data.terminal_id) throw new Error("Terminal open returned no terminal_id");
    const tab: Tab = { id: `interactive:${sessionId}:${data.terminal_id}`, terminalId: data.terminal_id,
      deviceId: data.device_id || deviceId, root: data.root, cwd: data.cwd,
      sessionId, kind: "interactive", observeRequested: true, label: data.label || naming.label || nextDefaultLabel() };
    if (flat) saveInstance(tab, bindingKey, owner);
    if (signal.aborted || version !== generation) return;
    tabs.value.push(tab); activeId.value = tab.id; selectingDevice.value = false;
    saveLayout();
    await nextTick(); mountSurface(tab.id);
    // Only the explicit creation gesture focuses the new terminal; output and resizing never steal selection.
    if (props.active) surfaces.get(tab.id)?.term.focus();
  } catch (error) { if (!signal.aborted && version === generation) report(error); }
  finally { if (version === generation) opening.value = false; }
}
async function restoreTabs(version: number): Promise<void> {
  const sessionId = props.sessionId; const signal = scope.signal;
  if (!sessionId) return;
  restoring.value = true;
  try {
    if (props.flat) await instanceOpenings.get(instanceOpeningKey());
    if (signal.aborted || version !== generation) return;
    const bound = props.flat ? loadInstance() : undefined;
    // New dock instances own no existing PTY. Never turn the session directory into inner tabs.
    if (props.flat && !bound) return;
    if (bound) {
      tabs.value = [bound]; activeId.value = bound.id;
      if (isRetiredDevice(bound.deviceId)) return;
    }
    const response = await terminalRequest(authedFetch, `/api/terminals/list?session_id=${encodeURIComponent(sessionId)}`, undefined, signal);
    const data = await response.json();
    if (signal.aborted || version !== generation) return;
    const rows = (data.terminals || []).filter((row: { terminal_id: string }) => !props.flat || row.terminal_id === bound?.terminalId);
    if (props.flat && !rows.length) {
      if (bound) removeTab(bound.id, Array.isArray(data.terminals));
      saveLayout();
      return;
    }
    for (const row of rows) {
      const id = `interactive:${sessionId}:${row.terminal_id}`;
      const existing = tabs.value.find(tab => tab.id === id);
      if (existing && props.flat) Object.assign(existing, { label: row.label || existing.label, deviceId: row.device_id, root: row.root, cwd: row.cwd });
      else if (!existing) tabs.value.push({ id, sessionId, kind: "interactive", observeRequested: true, terminalId: row.terminal_id,
        deviceId: row.device_id, root: row.root, cwd: row.cwd, label: row.label || nextDefaultLabel() });
    }
    const layout = props.flat ? {} : loadLayout();
    if (layout.order && tabs.value.some(tab => tab.kind === "process")) tabs.value.sort((a, b) => {
      const ai = layout.order!.indexOf(a.id), bi = layout.order!.indexOf(b.id);
      return (ai < 0 ? Number.MAX_SAFE_INTEGER : ai) - (bi < 0 ? Number.MAX_SAFE_INTEGER : bi);
    });
    if (!activeId.value) activeId.value = tabs.value.some(tab => tab.id === layout.activeId) ? layout.activeId! : tabs.value[0]?.id || null;
    if (props.flat) saveLayout();
    await nextTick();
    if (!signal.aborted && version === generation) for (const tab of tabs.value) mountSurface(tab.id);
  } catch (error) { if (!signal.aborted && version === generation) report(error); }
  finally {
    if (version === generation) {
      restoring.value = false;
      await nextTick();
      if (!signal.aborted && version === generation) for (const tab of tabs.value) mountSurface(tab.id);
    }
  }
}
function ensureRestore(): Promise<void> {
  return restoreTask ??= restoreTabs(generation);
}
function openProcess(): void {
  const process = props.process;
  if (props.flat || closeRequested || !props.allowProcessLogs || !process || !props.sessionId) return;
  const id = `process:${props.sessionId}:${process.agent_id}:${process.process_id}`;
  if (!tabs.value.some(tab => tab.id === id)) tabs.value.push({ id, sessionId: props.sessionId, kind: "process", observeRequested: true, process,
    deviceId: process.device_id, label: process.description || process.process_id });
  selectTab(id); saveLayout();
  void nextTick(() => mountSurface(id));
}
watch(() => [props.sessionId, props.flat, props.instanceId] as const, (_identity, previousIdentity) => {
  scope.abort(); scope = new AbortController(); generation++;
  for (const tab of [...tabs.value]) removeTab(tab.id);
  cancelRename(); closeMenu(); errorMessage.value = ""; opening.value = false; restoring.value = false;
  selectingDevice.value = false; closeRequested = false; openingTask = undefined; restoreTask = undefined;
  pendingInput.value = 0; closing.clear();
  // The chat's separate process dock owns logs; do not resurrect legacy log tabs in its terminal.
  for (const saved of !props.flat && props.allowProcessLogs ? loadLayout().processes || [] : []) {
    const process = saved.process;
    if (!process || typeof process.agent_id !== "string" || typeof process.process_id !== "string") continue;
    tabs.value.push({ id: `process:${props.sessionId}:${process.agent_id}:${process.process_id}`, sessionId: props.sessionId, observeRequested: false,
      kind: "process", process, deviceId: process.device_id, label: saved.label || process.description || process.process_id });
  }
  if (!props.flat || props.active) void ensureRestore();
  // A retained process prop can still belong to the previous session. Only initial mount or a fresh focus request
  // opens it; never relabel the previous session's process identity as the new session.
  if (previousIdentity === undefined) openProcess();
}, { immediate: true });
watch(() => tabs.value.find(tab => tab.id === activeId.value)?.label || (props.flat
  ? t("chat.process.terminalLabelPrefix") : t("chat.process.terminalDefaultName", { n: 1 })),
  title => { if (!props.flat || props.active || tabs.value.length) emit("titleChange", terminalIdentityText(title)); }, { immediate: true });
watch(() => props.process, openProcess);
watch(selectableDevices, devices => {
  if (!devices.some(device => device.device_id === selectedDeviceId.value)) selectedDeviceId.value = devices.find(device => device.type === "local")?.device_id || devices[0]?.device_id || "";
}, { immediate: true });
function syncObservation(): void {
  // Pause every previous observer before starting the selected one. PTYs and input queues remain alive.
  for (const [id, surface] of surfaces) if (!props.active || id !== activeId.value || !tabs.value.find(tab => tab.id === id)?.observeRequested) surface.channel.pause();
  const selected = activeId.value && surfaces.get(activeId.value);
  if (props.active && selected && tabs.value.find(tab => tab.id === activeId.value)?.observeRequested) { fitSurface(activeId.value!); void selected.channel.start(); }
}
watch(() => props.active, active => { if (active) void ensureRestore(); });
watch([activeId, () => props.active], () => {
  syncObservation();
  if (props.active && activeId.value) void nextTick(() => fitSurface(activeId.value!));
}, { flush: "sync" });
onMounted(() => {
  mounted = true; document.addEventListener("click", closeMenu);
  themeObserver = new MutationObserver(() => { for (const [id, surface] of surfaces) { surface.term.options.theme = terminalTheme(); fitSurface(id); } });
  themeObserver.observe(document.documentElement, { attributes: true, attributeFilter: ["class", "style", "data-theme"] });
  for (const tab of tabs.value) mountSurface(tab.id);
});
const stopUserReset = onUserScopeReset(() => {
  scope.abort(); scope = new AbortController(); generation++;
  workspaceOwnerVersion.value = userScopeVersion(); selectedWorkspaceId.value = "";
  for (const tab of [...tabs.value]) removeTab(tab.id);
  opening.value = false; restoring.value = false; openingTask = undefined; restoreTask = undefined;
  pendingInput.value = 0; closing.clear(); closeRequested = false;
  errorMessage.value = ""; selectingDevice.value = false; cancelRename(); closeMenu();
});
onBeforeUnmount(() => {
  stopUserReset();
  mounted = false; generation++; scope.abort(); themeObserver?.disconnect(); document.removeEventListener("click", closeMenu);
  for (const tab of [...tabs.value]) removeTab(tab.id);
});
</script>

<style scoped>
.terminal-panel { display:flex; flex-direction:column; flex:1 1 auto; height:100%; min-height:0; min-width:0; padding:var(--space-2); background:var(--color-bg-secondary); box-sizing:border-box; }
.terminal-card { display:flex; flex-direction:column; flex:1 1 auto; min-height:0; min-width:0; overflow:hidden; background:var(--color-bg-primary); border:1px solid var(--color-border-lighter); border-radius:var(--radius-md); }
/* The flat surface already lives inside SideDock's card. */
.terminal-panel-flat { padding:0; background:var(--color-bg-primary); }
.terminal-panel-flat .terminal-card { border:0; border-radius:0; }
.terminal-log-prompt { position:absolute; inset:0; display:grid; place-items:center; background:var(--color-bg-primary); }
.terminal-tabs { display:flex; align-items:center; gap:var(--space-1); padding:var(--space-1-5) var(--space-2); border-bottom:1px solid var(--color-border-lighter); flex-shrink:0; }
.terminal-tabs-scroll { display:flex; align-items:center; gap:var(--space-1); flex:1 1 auto; min-width:0; overflow-x:auto; scrollbar-width:none; }
.terminal-tab { display:inline-flex; align-items:center; gap:var(--space-1-25); max-width:180px; padding:var(--space-1) var(--space-2); border-radius:var(--radius-tight); color:var(--color-text-secondary); font-size:var(--font-size-xs); cursor:pointer; white-space:nowrap; flex-shrink:0; }
.terminal-tab:hover { background:var(--color-bg-hover); }
.terminal-tab.active { background:var(--color-bg-selected); color:var(--color-text-primary); }
.terminal-tab-label { overflow:hidden; text-overflow:ellipsis; }
.terminal-tab-rename { width:120px; min-width:0; padding:0; border:0; outline:0; background:transparent; color:inherit; font:inherit; }
.terminal-tab-close,.terminal-tab-add { display:inline-flex; align-items:center; justify-content:center; padding:0; border:0; background:transparent; color:inherit; cursor:pointer; }
.terminal-tab-close { font-size:10px; opacity:0; }
.terminal-tab:hover .terminal-tab-close,.terminal-tab.active .terminal-tab-close { opacity:.65; }
.terminal-tab-add { width:var(--size-5); height:var(--size-5); flex-shrink:0; border-radius:var(--radius-tight); color:var(--color-text-secondary); }
.terminal-tab-add:hover { background:var(--color-bg-hover); }
.terminal-host { position:relative; flex:1 1 auto; min-height:0; min-width:0; }
.terminal-xterm { position:absolute; inset:var(--space-2) var(--space-2-5); padding:0; overflow:hidden; visibility:hidden; pointer-events:none; }
.terminal-xterm.active { visibility:visible; pointer-events:auto; }
.terminal-xterm :deep(.xterm) { height:100%; }
/* xterm 6 themes its new scrollable element, but leaves the full-height legacy
   viewport at its CSS default #000. Integer-row fitting exposes that viewport
   below the screen. Theme the actual layers; keep their scrolling and geometry. */
.terminal-xterm,
.terminal-xterm :deep(.xterm),
.terminal-xterm :deep(.xterm-viewport),
.terminal-xterm :deep(.xterm-screen) { background-color:var(--color-bg-primary); }
.terminal-empty { display:flex; flex:1; flex-direction:column; align-items:center; justify-content:center; gap:var(--space-3); padding:var(--space-5); color:var(--color-text-secondary); text-align:center; font-size:var(--font-size-sm); }
.terminal-empty h2,.terminal-workspace-heading h2 { margin:0; color:var(--color-text-primary); font-size:var(--font-size-sm); font-weight:500; }
.terminal-empty-icon { width:28px; height:28px; font-size:28px; color:var(--color-text-tertiary); }
.terminal-neutral-action { border-radius:var(--radius-sm); }
.terminal-workspace-picker { display:flex; flex:1 1 auto; min-height:0; flex-direction:column; align-items:center; gap:var(--space-5); padding:clamp(var(--space-4), 5%, var(--space-6)); overflow-y:auto; }
.terminal-workspace-heading { display:flex; align-items:center; gap:var(--space-3); width:100%; max-width:520px; padding:var(--space-3) 0 var(--space-1); text-align:left; }
.terminal-workspace-heading > div { min-width:0; }
.terminal-workspace-emblem { display:flex; flex-shrink:0; align-items:center; justify-content:center; width:44px; height:44px; border-radius:var(--radius-md); background:var(--color-primary-bg); }
.terminal-workspace-emblem .terminal-empty-icon { color:var(--color-primary); }
.terminal-workspace-heading h2 { font-weight:600; line-height:1.5; }
.terminal-workspace-heading p { margin:var(--space-1) 0 0; color:var(--color-text-secondary); font-size:var(--font-size-xs); line-height:1.6; }
.terminal-workspace-status { display:flex; flex-direction:column; align-items:center; gap:var(--space-3); width:100%; max-width:520px; margin:0; padding:var(--space-5) var(--space-3); border:1px dashed var(--color-border-light); border-radius:var(--radius-sm); color:var(--color-text-secondary); font-size:var(--font-size-xs); text-align:center; overflow-wrap:anywhere; box-sizing:border-box; }
.terminal-workspace-status [role="alert"] { margin:0; color:var(--color-danger); }
.terminal-workspaces { display:flex; flex-direction:column; gap:var(--space-2); width:100%; max-width:520px; margin:0; padding:0; list-style:none; }
.terminal-workspaces > li { min-width:0; }
.terminal-workspace-option { display:flex; align-items:center; gap:var(--space-3); width:100%; min-width:0; padding:var(--space-3); border:1px solid var(--color-border-light); border-radius:var(--radius-sm); background:var(--color-bg-secondary); color:var(--color-text-primary); font:inherit; text-align:left; cursor:pointer; transition:background-color var(--transition-fast), border-color var(--transition-fast); }
.terminal-workspace-option:hover:not(:disabled),.terminal-workspace-option:focus-visible { border-color:color-mix(in srgb, var(--color-primary) 35%, var(--color-border-light)); background:var(--color-primary-bg); }
.terminal-workspace-option:focus-visible { outline:2px solid var(--color-border-focus); outline-offset:2px; }
.terminal-workspace-option:disabled { cursor:wait; opacity:.65; }
.terminal-workspace-option[aria-busy="true"] { opacity:1; border-color:var(--color-border-focus); background:var(--color-primary-bg); }
.terminal-workspace-folder { display:flex; flex-shrink:0; align-items:center; justify-content:center; width:32px; height:32px; border:1px solid var(--color-border-lighter); border-radius:var(--radius-sm); background:var(--color-bg-primary); color:var(--color-text-secondary); }
.terminal-workspace-folder .chat-icon { width:18px; height:18px; }
.terminal-workspace-copy { display:flex; flex:1; min-width:0; flex-direction:column; gap:var(--space-1-5); }
.terminal-workspace-meta { display:flex; align-items:center; flex-wrap:wrap; gap:var(--space-1) var(--space-2); min-width:0; }
.terminal-workspace-name { flex:1 1 120px; min-width:0; max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; font-size:var(--font-size-sm); font-weight:500; line-height:1.5; }
.terminal-workspace-device { display:inline-flex; align-items:center; gap:var(--space-1); flex:0 1 auto; min-width:0; max-width:min(100%, 160px); padding:1px var(--space-1-5); border:1px solid var(--color-border-light); border-radius:var(--radius-tight); background:var(--color-bg-primary); color:var(--color-text-secondary); font-size:var(--font-size-xs); line-height:1.5; }
.terminal-workspace-device .device-type-icon { width:13px; height:13px; }
.terminal-workspace-device-name { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.terminal-workspace-path { display:block; max-width:100%; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; color:var(--color-text-secondary); font-family:var(--font-mono); font-size:var(--font-size-xs); line-height:1.6; }
.terminal-workspace-opening { color:var(--color-primary); font-size:var(--font-size-xs); }
.terminal-error { margin:0; padding:var(--space-2); color:var(--color-danger); font-size:var(--font-size-xs); overflow-wrap:anywhere; }
.terminal-input-recovery { display:flex; align-items:center; gap:var(--space-2); padding:var(--space-2); }
.terminal-input-recovery .terminal-error { min-width:0; padding:0; }
.terminal-input-recovery .terminal-neutral-action { flex-shrink:0; }
.terminal-device-select { width:100%; }
.terminal-ctx-menu { position:fixed; z-index:9999; min-width:190px; padding:var(--space-1); background:var(--color-bg-primary); border:1px solid var(--color-border); border-radius:var(--radius-sm); box-shadow:var(--shadow-md); display:flex; flex-direction:column; }
.terminal-ctx-menu button { padding:var(--space-1-5) var(--space-2-5); border:0; border-radius:var(--radius-tight); background:transparent; color:var(--color-text-primary); font-family:inherit; font-size:var(--font-size-sm); text-align:left; cursor:pointer; }
.terminal-ctx-menu button:hover:not(:disabled) { background:var(--color-bg-hover); }
.terminal-ctx-menu button:disabled { color:var(--color-text-tertiary); cursor:default; }
</style>
