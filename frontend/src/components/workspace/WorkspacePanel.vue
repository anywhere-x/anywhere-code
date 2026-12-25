<template>
  <FileBrowserPanel
    ref="browserRef"
    :key="browserKey"
    :instance-id="panelInstanceId"
    :device-id="selectedLocation.device_id"
    :root-path="selectedLocation.path"
    :active="panelActive"
    :current-device-id="selectedLocation.device_id"
    :theme="store.resolvedTheme"
    :device-name-of="deviceNameOf"
    :session-id="sessionId"
    :split-storage-key="splitStorageKey"
    :empty-root-hint="t('workspace.panel.emptyRootHint')"
    @reveal-in-tree="onPanelRevealInTree"
    @open-file="onLocalOpen"
    @user-navigation="consumeExternalIntent"
    @title-change="onTitleChange"
  >
    <template #location>
      <el-popover
        v-model:visible="menuVisible"
        trigger="click"
        placement="bottom-start"
        :width="360"
        :hide-after="0"
        :show-arrow="false"
        :disabled="!workspaceOptions.length"
        transition="none"
        popper-class="workspace-picker-popper"
        @before-enter="onMenuOpen"
      >
        <template #reference>
          <button
            ref="workspaceTrigger"
            type="button"
            class="workspace-trigger"
            :disabled="!workspaceOptions.length"
            :aria-label="t('workspace.panel.browseTriggerAria', { name: directoryLabel })"
            :aria-expanded="menuVisible"
            aria-haspopup="dialog"
            @keydown.esc.stop.prevent="closeMenu"
          >
            <el-icon class="workspace-folder"><FolderOpened /></el-icon>
            <span class="workspace-directory">{{ directoryLabel }}</span>
            <el-icon v-if="workspaceOptions.length" class="workspace-caret"><ArrowDown /></el-icon>
          </button>
        </template>
        <section class="workspace-menu" role="dialog" :aria-label="t('workspace.panel.browseDialog')" @keydown.esc.stop.prevent="closeMenu">
          <button
            v-for="workspace in workspaceOptions"
            :key="workspace.id"
            type="button"
            class="workspace-option"
            :disabled="isDeviceUnavailable(workspace.device_id)"
            :aria-pressed="workspace.id === selectedId"
            @click="selectWorkspace(workspace.id)"
          >
            <span class="workspace-option-copy">
              <span class="workspace-option-title">{{ workspaceLabel(workspace) }}</span>
              <span class="workspace-option-path">{{ workspace.path }}</span>
              <span class="workspace-option-device">
                {{ deviceNameOf(workspace.device_id) }}
                <span v-if="getDevicePresence(workspace.device_id) !== 'online'"> · {{ t(devicePresenceLabelKey(workspace.device_id)) }}</span>
              </span>
            </span>
            <el-icon v-if="workspace.id === selectedId" class="workspace-check"><Check /></el-icon>
          </button>
        </section>
      </el-popover>
      <el-tooltip
        :virtual-ref="workspaceTrigger"
        virtual-triggering
        :trigger="['hover', 'focus']"
        :trigger-keys="[]"
        :hide-after="0"
        effect="light"
        transition="none"
        popper-class="workspace-location-popper"
        placement="bottom-start"
        :show-after="300"
        :disabled="menuVisible || !selectedLocation.path"
      >
        <template #content>
          <div class="workspace-location-detail">{{ deviceNameOf(selectedLocation.device_id) }}</div>
          <div class="workspace-location-path">{{ selectedLocation.path }}</div>
        </template>
      </el-tooltip>
    </template>
  </FileBrowserPanel>
</template>

<script setup lang="ts">
/** Each viewer snapshots its initial location and owns subsequent browsing independently of the conversation. */
import { ref, computed, watch, nextTick, onBeforeUnmount, getCurrentInstance } from "vue";
import { ArrowDown, Check, FolderOpened } from "../../icons/element";
import { ElMessage } from "element-plus/es/components/index.mjs";
import { useAppStore } from "../../stores/app";
import { refreshDeviceStatus, getDevicePresence, isDeviceUnavailable, devicePresenceLabelKey } from "../../caches/devices";
import { absoluteTreeRoot, treeRelativeParts, useFilePanelActivity } from "../../composables/useFileTree";
import { currentEngineNamespaceKey, onEngineSelectionChange } from "../../services/engineSelection";
import { onUserScopeReset, userScopeOwner, userScopeVersion } from "../../utils/userScope";
import FileBrowserPanel from "./FileBrowserPanel.vue";
import { useLocale } from "../../composables/useLocale";
import { deviceDisplayName } from "../../utils/deviceDisplay";

export interface WorkspaceLocation { deviceId: string; path: string }
export interface WorkspaceOpenTarget extends WorkspaceLocation { isDir?: boolean }
const props = withDefaults(defineProps<{
  active?: boolean;
  instanceId?: string;
  /** Session identity for this viewer's persisted keys; defaults to the current session (a Home draft passes its own id). */
  sessionId?: string | null;
  /** Creation snapshot; subsequent navigation is local to this viewer. */
  initialLocation?: WorkspaceLocation;
  openTarget?: WorkspaceOpenTarget | null;
  /** A new explicit opening intent, including selecting the same path again. */
  openTargetRequestId?: string | number;
}>(), { active: true, instanceId: "", openTarget: null });
const store = useAppStore();
const sessionId = props.sessionId !== undefined ? props.sessionId : store.currentSessionId;
const originEngine = currentEngineNamespaceKey(), originScope = userScopeVersion();
const contextActive = ref(true);
const stopEngine = onEngineSelectionChange(() => {
  contextActive.value = userScopeVersion() === originScope && currentEngineNamespaceKey() === originEngine;
});
const stopAccount = onUserScopeReset(() => { contextActive.value = false; });
// A draft viewer (explicit sessionId prop) has no session binding to monitor: it stays active with its mount.
const bindingActive = computed(() => contextActive.value && (props.sessionId !== undefined || store.currentSessionId === sessionId));
const { active: panelActive, dispose: disposeActivity } = useFilePanelActivity(() => props.active && bindingActive.value);
const emit = defineEmits<{
  locationChange: [location: WorkspaceLocation];
  titleChange: [title: string];
}>();
const { t } = useLocale();
const ownerId = userScopeOwner();
const fallbackInstanceId = `workspace:${getCurrentInstance()!.uid}`;
const panelInstanceId = computed(() => props.instanceId || fallbackInstanceId);
const browserKey = computed(() => JSON.stringify([ownerId, originEngine, sessionId, panelInstanceId.value]));
const splitStorageKey = computed(() => `anywhere.workspace.tree-split:${browserKey.value}`);
const browserRef = ref<InstanceType<typeof FileBrowserPanel> | null>(null);
const workspaceTrigger = ref<HTMLElement | null>(null);
const menuVisible = ref(false);
const selectedLocation = ref({
  device_id: props.initialLocation?.deviceId ?? store.currentDeviceId,
  path: absoluteTreeRoot(props.initialLocation?.path ?? store.currentWorkspace),
});
let retired = false;
function basename(path: string): string {
  return path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path;
}
function deviceNameOf(deviceId: string): string {
  return deviceDisplayName(store.deviceCatalog.find(d => d.device_id === deviceId), deviceId || t("workspace.panel.unknownDevice"));
}
// A draft viewer has no session workspace list yet; its directories come from the initial location only.
const workspaceOptions = computed(() => props.sessionId !== undefined || store.currentSessionId === sessionId ? store.workspaceChoices.flatMap(w => {
  const path = absoluteTreeRoot(w.path || "");
  return w.id && w.device_id && path ? [{ ...w, id: w.id, device_id: w.device_id, path }] : [];
}) : []);
const selectedId = computed(() => workspaceOptions.value.find(w =>
  w.device_id === selectedLocation.value.device_id && w.path === selectedLocation.value.path)?.id || "");
function workspaceLabel(workspace: { name?: string; path: string }): string {
  const name = workspace.name?.trim();
  const directory = basename(workspace.path);
  return name && name !== directory ? `${name} · ${directory}` : directory;
}
const directoryLabel = computed(() => {
  const workspace = workspaceOptions.value.find(w => w.id === selectedId.value);
  return workspace ? workspaceLabel(workspace) : basename(selectedLocation.value.path) || t("workspace.panel.sessionWorkspace");
});

function setLocation(location: WorkspaceLocation) {
  const path = absoluteTreeRoot(location.path);
  if (!location.deviceId || !path) return;
  if (selectedLocation.value.device_id === location.deviceId && selectedLocation.value.path === path) return;
  selectedLocation.value = { device_id: location.deviceId, path };
  emit("locationChange", { deviceId: location.deviceId, path });
}
function selectWorkspace(id: string) {
  const workspace = workspaceOptions.value.find(w => w.id === id);
  if (!workspace || isDeviceUnavailable(workspace.device_id || "")) return;
  // A deliberate directory choice also retires an older external navigation intent.
  consumeExternalIntent();
  setLocation({ deviceId: workspace.device_id, path: workspace.path });
  closeMenu();
}
function onMenuOpen() {
  void refreshDeviceStatus();
}
function closeMenu() {
  menuVisible.value = false;
  void nextTick(() => { if (!retired) workspaceTrigger.value?.focus(); });
}

function locationKey() {
  return JSON.stringify([sessionId, selectedLocation.value.device_id, selectedLocation.value.path]);
}
/** Resolve an explicit target inside this viewer without changing the conversation's workspace. */
async function browseTo(loc: WorkspaceOpenTarget) {
  if (!loc.deviceId || !absoluteTreeRoot(loc.path)) return null;
  const contained = loc.deviceId === selectedLocation.value.device_id
    && treeRelativeParts(selectedLocation.value.path, loc.path) !== null;
  if (!contained) {
    const workspace = workspaceOptions.value
      .filter(w => w.device_id === loc.deviceId && treeRelativeParts(w.path, loc.path) !== null)
      .sort((a, b) => b.path.length - a.path.length)[0];
    if (workspace) {
      setLocation({ deviceId: loc.deviceId, path: workspace.path });
    } else if (loc.isDir) {
      const sessionRoot = props.sessionId === undefined && store.currentSessionId === sessionId && store.currentDeviceId === loc.deviceId
        ? store.currentWorkspace : "";
      setLocation({ deviceId: loc.deviceId, path: treeRelativeParts(sessionRoot, loc.path) !== null ? sessionRoot : loc.path });
    } else {
      const separator = Math.max(loc.path.lastIndexOf("/"), loc.path.lastIndexOf("\\"));
      setLocation({ deviceId: loc.deviceId, path: loc.path.slice(0, separator + 1) });
    }
  }
  const target = locationKey();
  await nextTick();
  return !retired && target === locationKey() ? target : null;
}
async function onPanelRevealInTree(loc: WorkspaceLocation) {
  if (!panelActive.value) return;
  consumeExternalIntent();
  const activity = activityRevision, revision = targetRevision;
  const target = await browseTo(loc);
  const panel = browserRef.value;
  const current = () => !retired && panelActive.value && activity === activityRevision
    && revision === targetRevision && target === locationKey() && panel === browserRef.value;
  if (!target || !panel || !current()) return;
  const found = await panel.revealFileInTree(loc.path, current);
  if (found === false && current()) ElMessage.info(t("workspace.panel.fileNotFound"));
}
let targetRevision = 0, activityRevision = 0;
watch(panelActive, () => { activityRevision++; }, { flush: "sync" });
async function loadTarget(loc: WorkspaceOpenTarget, onIssued?: () => void, isLatest: () => boolean = () => true): Promise<boolean> {
  if (!panelActive.value || !isLatest()) return false;
  const revision = ++targetRevision, activity = activityRevision;
  const target = await browseTo(loc);
  const panel = browserRef.value;
  const current = () => !retired && panelActive.value && activity === activityRevision && revision === targetRevision
    && target === locationKey() && panel === browserRef.value && isLatest();
  if (!target || !panel || !current()) return false;
  onIssued?.();
  if (loc.isDir) return await panel.locateDir(loc.path, current) && current();
  // An explicit open already sent may complete after a tab switch; automatic reveal must not.
  if (!await panel.openPath(loc.path, basename(loc.path), loc.deviceId)) return false;
  if (current()) await panel.revealFileInTree(loc.path, current);
  return !retired && panel === browserRef.value && target === locationKey();
}
function onTitleChange(title: string) {
  emit("titleChange", title || basename(props.openTarget?.path || selectedLocation.value.path));
}
let loadedTargetKey: string | null = null;
let firstTarget = true;
let pendingTarget: { key: string; activity: number; issued: boolean; directory: boolean } | null = null;
watch(bindingActive, active => {
  if (active || !pendingTarget?.directory) return;
  // A reveal started under the old identity must not replay if that identity returns.
  loadedTargetKey = pendingTarget.key;
  pendingTarget = null;
}, { flush: "sync" });
function openTargetKey() {
  const target = props.openTarget;
  return target && JSON.stringify([target.deviceId, target.path, !!target.isDir, browserKey.value, props.openTargetRequestId ?? null]);
}
watch(
  () => [props.openTarget?.deviceId, props.openTarget?.path, props.openTarget?.isDir, browserKey.value, panelActive.value, props.openTarget, props.openTargetRequestId, browserRef.value] as const,
  ([deviceId, path, isDir, key, active, _target, requestId], old) => {
    if (!active || !deviceId || !path) return;
    const targetKey = JSON.stringify([deviceId, path, !!isDir, key, requestId ?? null]);
    const panel = browserRef.value;
    if (!panel) return;
    if (firstTarget) {
      firstTarget = false;
      const handled = panel?.getLastHandledRequestId();
      if ((requestId !== undefined && handled === requestId) || (requestId === undefined && (panel.hasViewerMetadata() || panel.hasOpenFiles()))) {
        loadedTargetKey = targetKey; return;
      }
    }
    const explicitLegacyOpen = requestId === undefined && old && old[5] !== props.openTarget;
    if (loadedTargetKey === targetKey && !explicitLegacyOpen) return;
    if (pendingTarget?.key === targetKey && (pendingTarget.activity === activityRevision || (!isDir && pendingTarget.issued))) return;
    const pending = { key: targetKey, activity: activityRevision, issued: false, directory: !!isDir };
    pendingTarget = pending;
    const isLatest = () => openTargetKey() === targetKey && pendingTarget === pending;
    void loadTarget({ deviceId, path, isDir }, () => { pending.issued = true; }, isLatest).then(success => {
      if (success && isLatest()) {
        loadedTargetKey = targetKey;
        if (requestId !== undefined) browserRef.value?.markOpenRequestHandled(requestId);
      }
    }).finally(() => { if (pendingTarget === pending) pendingTarget = null; });
  },
  { immediate: true, flush: "post" },
);
function consumeExternalIntent() {
  if (retired || !panelActive.value) return;
  // Explicit navigation supersedes any earlier reveal, including one from this viewer.
  targetRevision++;
  const key = openTargetKey();
  if (!key) return;
  loadedTargetKey = key;
  pendingTarget = null;
  if (props.openTargetRequestId !== undefined) browserRef.value?.markOpenRequestHandled(props.openTargetRequestId);
}
function onLocalOpen(target: WorkspaceOpenTarget) {
  consumeExternalIntent();
  void loadTarget(target);
}
defineExpose({ beforeClose: () => browserRef.value?.beforeClose() ?? Promise.resolve(true) });
onBeforeUnmount(() => {
  retired = true;
  stopEngine(); stopAccount(); disposeActivity();
});
</script>

<style scoped>
.workspace-trigger {
  display: flex;
  align-items: center;
  gap: var(--space-1-5);
  width: 100%;
  min-width: 0;
  height: var(--size-7-5);
  padding: 0 var(--space-1-5);
  border: 0;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-text-primary);
  font: inherit;
  font-size: var(--font-size-xs);
  text-align: left;
  cursor: pointer;
}
.workspace-trigger:hover:not(:disabled),
.workspace-trigger[aria-expanded="true"] { background: var(--color-bg-hover); }
.workspace-trigger:focus-visible { outline: 2px solid var(--color-primary); outline-offset: -2px; }
.workspace-trigger:disabled { cursor: default; color: var(--color-text-tertiary); }
.workspace-folder, .workspace-caret { flex-shrink: 0; color: var(--color-text-tertiary); }
.workspace-folder { font-size: var(--font-size-md); }
.workspace-caret { margin-left: auto; font-size: var(--font-size-caption); }
.workspace-directory { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.workspace-directory { flex: 0 1 auto; font-weight: 600; }
.workspace-menu { max-height: var(--size-90); overflow-y: auto; display: flex; flex-direction: column; gap: var(--space-0-5); }
.workspace-option {
  display: flex; align-items: center; gap: var(--space-4); width: 100%; min-width: 0; padding: var(--space-2-25) var(--space-2-5);
  border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--color-text-primary);
  font: inherit; text-align: left; cursor: pointer;
}
.workspace-option:hover:not(:disabled), .workspace-option[aria-pressed="true"] { background: var(--color-bg-hover); }
.workspace-option:focus-visible { outline: 2px solid var(--color-primary); outline-offset: -2px; }
.workspace-option:disabled { cursor: not-allowed; opacity: 0.5; }
.workspace-option-copy { display: flex; flex-direction: column; gap: var(--space-0-75); min-width: 0; flex: 1; }
.workspace-option-title { font-weight: 600; color: var(--color-text-primary); }
.workspace-option-path { font-family: var(--font-family-mono, monospace); overflow-wrap: anywhere; line-height: 1.5; }
.workspace-option-path, .workspace-option-device { font-size: var(--font-size-xs); color: var(--color-text-secondary); }
.workspace-check { flex-shrink: 0; color: var(--color-primary); }
.workspace-location-detail { font-weight: 600; margin-bottom: var(--space-1); }
.workspace-location-path { max-width: min(var(--size-120), calc(100vw - var(--size-12))); overflow-wrap: anywhere; font-family: var(--font-family-mono, monospace); }
</style>

<style>
.workspace-picker-popper.el-popper.el-popover,
.workspace-location-popper.el-popper.is-light {
  max-width: calc(100vw - var(--size-6));
  border: 1px solid var(--color-border-light);
  border-radius: var(--radius-md);
  background: var(--color-bg-primary);
  color: var(--color-text-primary);
  box-shadow: var(--shadow-lg);
}
.workspace-picker-popper.el-popper.el-popover { padding: var(--space-1-5); }
.workspace-location-popper.el-popper .el-popper__arrow::before {
  background: var(--color-bg-primary);
  border-color: var(--color-border-light);
}
</style>
