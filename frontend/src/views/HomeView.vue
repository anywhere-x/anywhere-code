<template>
  <div class="home-root" :class="{ 'workspace-collapsed': homeDockCollapsed }">
    <SplitPane :storage-key="homeSplitStorageKey" :panes="homeSplitPanes" v-model:collapsed="homeCollapsedIds" hide-expand-btn class="home-split">
    <template #home>
    <div class="home-view">
      <button
        type="button"
        class="workspace-fixed-toggle"
        data-window-no-drag
        :class="{ 'is-collapsed': homeDockCollapsed }"
        :title="homeDockCollapsed ? t('chat.expandSidebar') : t('chat.collapseSidebar')"
        :aria-label="homeDockCollapsed ? t('chat.expandSidebar') : t('chat.collapseSidebar')"
        :aria-expanded="!homeDockCollapsed"
        @click="homeDockCollapsed ? expandHomeDock() : (homeDockCollapsed = true)"
        :aria-controls="homeDockAvailable ? 'home-side-dock' : undefined"
      >
        <span class="sidebar-toggle-icon" aria-hidden="true"></span>
      </button>
    <div class="hero">
      <!-- Brand area (aligned with DeepSeek EmptyHero: logo + title on one row) -->
      <div class="hero-brand">
        <div class="brand-headline">
          <AnywhereLogo />
          <h1 class="brand-title">{{ t('app.title') }}</h1>
        </div>
        <p class="brand-subtitle">{{ t("home.brandSubtitle") }}</p>
      </div>
      <div class="home-composer">
        <ComposerStatusBar>
          <EnginePicker />
          <DeviceWorkspaceBar
            ref="deviceWorkspaceBarRef"
            variant="entry"
            @attach-file="onAttachFile"
            @update:device="onDeviceUpdate"
          />
          <template #end>
            <el-popover
              v-if="deviceNotice"
              placement="bottom-end"
              :width="300"
              trigger="hover"
              popper-class="dw-picker-popper home-device-notice-popper"
              :hide-after="0"
              :show-arrow="false"
            >
              <template #reference>
                <button type="button" class="home-device-notice" role="status" :aria-label="deviceNotice.details.join(' ')">
                  <el-icon class="home-device-notice-icon" aria-hidden="true"><WarningFilled /></el-icon>
                  <span class="home-device-notice-label">{{ deviceNotice.label }}</span>
                </button>
              </template>
              <div class="home-device-notice-detail">
                <p v-for="detail in deviceNotice.details" :key="detail" class="home-device-notice-text">{{ detail }}</p>
                <el-button v-if="deviceNotice.retryable" link type="primary" @click="retryWorkspaceDevice">
                  {{ t('common.retry') }}
                </el-button>
              </div>
            </el-popover>
          </template>
        </ComposerStatusBar>
        <ChatInput
          ref="chatInputRef"
          v-model:model-text="inputText"
          :images="pendingImagePreviews"
          :annotation-images="pendingImages"
          large
          :clear-on-send="false"
          :send-on-enter="handleSend"
          :show-attach="true"
          :show-model-select="true"
          :show-thinking-select="true"
          :show-permission-select="true"
          :models="modelList"
          :selected-model-id="selectedModelId"
          :thinking-mode="thinkingMode"
          :thinking-options="thinkingOptions"
          :permission-mode="permissionMode"
          :show-commands="false"
          :current-workspace="store.currentWorkspace"
          :current-device-id="store.currentDeviceId ?? undefined"
          :placeholder="t('home.inputPlaceholder')"
          @update:model-id="onModelSwitch"
          @update:thinking="onThinkingChange"
          @update:permission="onPermissionChange"
          @attach="onAttach"
          @paste-images="onPasteImages"
          @remove-image="removePendingImage"
          @send="handleSend"
        />
      </div>
    </div>
    </div>
    </template>
    <template #workspace>
    <SideDock
      v-if="homeDockAvailable"
      v-model="homeActiveDockTab"
      :panels="homeDockPanels"
      :scope-key="homeDockScope"
      :scope-epoch="homeDockScopeEpoch"
      :suspended="homeDockCollapsed"
      :close-pending="false"
      @create="kind => createHomeDockPanel(kind)"
      @close="closeHomeDockPanel"
      @rename="renameHomeDockPanel"
      @reorder="reorderHomeDockPanels"
    >
      <template #panel="{ panel, active }">
        <WorkbenchLauncher
          v-if="panel.kind === 'new'"
          :key="homeDockInstanceId(panel.id)"
          :options="homeDockCreateOptions"
          @create="kind => createHomeDockPanel(kind, panel.id)"
        />
        <WorkspacePanel
          v-else-if="panel.kind === 'files'"
          :key="homeDockInstanceId(panel.id)"
          flat
          :session-id="homeDraftSessionId ?? null"
          :instance-id="homeDockInstanceId(panel.id)"
          :open-target="panel.target"
          :open-target-request-id="panel.openRequestId"
          :initial-location="panel.location"
          :active="active"
          @location-change="location => homeWorkbench.location(panel.id, location)"
          @title-change="title => updateHomeDockTitle(panel.id, title)"
        />
        <BrowserPanel
          v-else-if="panel.kind === 'browser' && homeDockBrowserReady"
          :key="homeDockInstanceId(panel.id)"
          :session-id="homeDraftSessionId ?? undefined"
          :tab-id="panel.tabId"
          :guest-id="panel.guestId"
          :active="active"
        />
      </template>
    </SideDock>
    </template>
    </SplitPane>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, onMounted, onBeforeUnmount, watch } from "vue";
import { ElMessage } from "element-plus/es/components/index.mjs";
import { useAppStore } from "../stores/app";
import * as api from "../api";
import SideDock from "../components/workspace/SideDock.vue";
import SplitPane from "../components/common/SplitPane.vue";
import type { PaneConfig } from "../components/common/splitPaneSize";
import WorkbenchLauncher from "../components/workspace/WorkbenchLauncher.vue";
import WorkspacePanel from "../components/workspace/WorkspacePanel.vue";
import BrowserPanel from "../components/workspace/BrowserPanel.vue";
import { useWorkbenchPanels } from "../composables/useWorkbenchPanels";
import { browserTabsForSession, createBrowserTab, closeBrowserTab } from "../composables/useEmbeddedBrowser";
import { provideSessionBus, SESSION_BUS_EVENTS, type SessionBus } from "../composables/useSessionBus";
import type { BrowserAnnotationInput } from "../types/browserAnnotations";
import { browserEnabled } from "../caches/browserSettings";
import { isDesktopEnv } from "../utils/windowEnv";
import { currentEngineNamespaceKey } from "../services/engineSelection";
import { ElMessageBox } from "element-plus/es/components/index.mjs";
import ChatInput from "../components/chat/ChatInput.vue";
import ComposerStatusBar from "../components/chat/ComposerStatusBar.vue";
import DeviceWorkspaceBar from "../components/chat/DeviceWorkspaceBar.vue";
import EnginePicker from "../components/chat/EnginePicker.vue";
import AnywhereLogo from "../components/common/AnywhereLogo.vue";
import { parseEditorContent } from "../utils/editorParser";
import { WarningFilled } from "../icons/element";
import { loadPersistedSelection, savePersistedSelection } from "../utils/persistedSelection";
import { normalizePermissionGroupId, permissionForGroup } from "../utils/permissionGroup";
import { useModelSelection } from "../composables/useModelSelection";
import { createSendIntents, recoverThrough } from "../composables/sendIntent";
import { userScopeVersion, userScopeOwner, onUserScopeChange } from "../utils/userScope";
import { storedImagesToRequest } from "../types/userImages";
import { sessionsCache } from "../caches/resources";
import { refreshSessionStatus } from "../composables/useSessionStatus";
import { imageLimitHint, usePendingUserImages } from "../composables/usePendingUserImages";
import { annotationFromInput, annotationToken } from "../utils/browserAnnotations";
import { availableModelsCache } from "../caches/resources";
import { newSessionWorkspaceSelection } from "../utils/workspaceSelection";
import { retainAvailableWorkspaces } from "../utils/workspaceBinding";
import { isEngineDeviceUnavailable } from "../caches/devices";
import { navigateSettingsTab } from "../router";
import { migrateDraft, clearDraft, captureDraftScope } from "../utils/useDraftCache";
import { loadComposerDraftState, saveComposerDraftState, clearComposerDraftState } from "../utils/composerDraftCache";
import { homeWorkspaceKey, ensureHomeDraftSlot, clearHomeDraftSlot } from "../utils/homeDraftSlot";
import { engineNamespaceKey } from "../utils/engineConnections";
import { ensureEngineDirectory, deviceHostState, engineDirectory, homeEngine, homeEngineChoosing, retryDeviceHostConnection } from "../services/engineSelection";
import { canRetryDeviceHostConnection, deviceHostErrorMessageKey } from "../services/deviceHostSelection";
import { engineErrorMessageKey } from "../utils/engineErrorMessage";
import { useLocale } from "../composables/useLocale";

const { t } = useLocale();
const store = useAppStore();
store.resetDeviceBindingForHome();
const workspaceSelection = computed(() => newSessionWorkspaceSelection({
  deviceId: store.standaloneDeviceId, projectId: store.currentProjectId,
  projectPath: store.currentProjectPath, binding: store.currentWorkspaceBinding,
}));
function activeWorkspaceDevice(selection: Pick<api.SessionConfig, "standalone_device_id" | "workspaces" | "active_workspace_id">): string {
  return selection.standalone_device_id ?? selection.workspaces?.find(workspace => workspace.id === selection.active_workspace_id)?.device_id ?? "";
}
function workspaceTransport(deviceId: string) {
  return homeEngine.value?.kind === "manual_remote" && deviceId === "local" ? deviceHostState.value : null;
}
function transportAvailable(deviceId: string): boolean {
  const device = store.standaloneDeviceOptions.find(item => item.device_id === deviceId);
  if (!device || device.type === "ssh") return false;
  const transport = workspaceTransport(deviceId);
  return !transport || transport.state === "ready";
}
const primaryDirectoryUnavailable = computed(() => {
  if (store.isSessionIndependent || !homeEngine.value || homeEngineChoosing.value) return false;
  const deviceId = activeWorkspaceDevice(workspaceSelection.value);
  return !deviceId || !transportAvailable(deviceId) || isEngineDeviceUnavailable(deviceId);
});
const deviceIssue = computed(() => {
  const connection = homeEngine.value;
  const state = workspaceTransport(activeWorkspaceDevice(workspaceSelection.value));
  return connection && state?.state === "error" ? { connection, state } : null;
});
// A compact badge at the composer's top-right corner; the full explanation lives in its hover popover.
// The status row above the card always exists, so showing/hiding the badge never shifts the page layout.
const deviceNotice = computed(() => {
  const issue = deviceIssue.value;
  const directoryUnavailable = primaryDirectoryUnavailable.value;
  if (!issue && !directoryUnavailable) return null;
  const details: string[] = [];
  if (directoryUnavailable) details.push(t('chat.deviceBar.primaryDirectoryUnavailable'));
  if (issue) details.push(t(deviceHostErrorMessageKey(issue.state.code)));
  return {
    label: t(issue ? 'home.deviceNotice.deviceError' : 'home.deviceNotice.unavailable'),
    details,
    retryable: !!issue && canRetryDeviceHostConnection(issue.state),
  };
});
async function retryWorkspaceDevice() {
  const issue = deviceIssue.value;
  if (!issue) return;
  const owner = userScopeVersion();
  try { await retryDeviceHostConnection(issue.connection); }
  catch (error) {
    if (homeAlive && owner === userScopeVersion()) ElMessage.error(t(deviceHostErrorMessageKey((error as { code?: string })?.code)));
  }
}

const HOME_DRAFT_KEY = "home";
/** One parked draft per (owner, workspace) choice; the draft's product session id is minted lazily
 * on first send and stays that session's identity for its whole life (no re-keying on activation). */
const homeSlotKey = computed(() => homeWorkspaceKey({
  projectId: store.currentProjectId, projectPath: store.currentProjectPath, standaloneDeviceId: store.standaloneDeviceId,
}));

// ---- Home right dock (draft workbench) ----
// The draft's session id is minted the first time the dock is expanded (a resource needs a stable identity);
// the slot itself keeps it parked per workspace. Scope shape matches the chat dock's four-tuple so the same
// workbench machinery, cleanup listeners and panel keys apply unchanged.
const homeSplitPanes: PaneConfig[] = [
  { id: "home", flex: true, min: 420 },
  { id: "workspace", default: 360, min: 240, collapsible: true, defaultCollapsed: true },
];
const homeSplitStorageKey = computed(() => `anywhere.home.workspace-split.v1.${JSON.stringify(["home", userScopeOwner()])}`);
const homeCollapsedIds = ref<string[]>(["workspace"]);
// Collapsed = no draft yet, or the user collapsed it. Expanding mints the draft identity first.
const homeDockCollapsed = computed({
  get: () => homeCollapsedIds.value.includes("workspace"),
  set: (collapsed: boolean) => {
    if (!collapsed) ensureHomeDraftIdentity();
    homeCollapsedIds.value = collapsed ? ["workspace"] : [];
  },
});
const homeDraftSessionId = ref<string | null>(null);
function draftOwner(): string | null { return userScopeOwner(); }
const homeDockScope = computed(() => {
  const owner = draftOwner();
  const engine = currentEngineNamespaceKey();
  return owner && homeDraftSessionId.value
    ? JSON.stringify(["home", owner, engine, homeDraftSessionId.value]) : null;
});
const homeDockAvailable = computed(() => !!homeDockScope.value);
const homeDockScopeEpoch = ref(0);
watch(homeDockScope, () => { homeDockScopeEpoch.value++; }, { flush: "sync" });
const homeWorkbench = useWorkbenchPanels(() => homeDockScope.value, {
  resolveDevice: (deviceId) => store.deviceCatalog.length > 0 && !store.deviceCatalog.some(item => item.device_id === deviceId)
    && store.currentDeviceId ? store.currentDeviceId : null,
  directoryReady: () => store.deviceCatalog.length > 0,
});
function homeDockInstanceId(id: string): string { return `${homeDockScope.value}:${id}`; }
const homeBus: SessionBus = provideSessionBus();
homeBus.on<BrowserAnnotationInput>(SESSION_BUS_EVENTS.browserAnnotationCreated, payload => {
  let added = false;
  try {
    const sid = homeDraftSessionId.value;
    if (!homeAlive || !sid || !chatInputRef.value || restoringDraft) throw new Error(t("chat.annotation.missing"));
    const tab = browserTabsForSession(sid).find(tab => tab.tabId === payload.source?.tabId);
    if (!tab || tab.url !== payload.source.url) throw new Error(t("chat.annotation.missing"));
    annotationFromInput(payload);
    addPendingAnnotation(payload);
    added = true;
    const token = annotationToken({ id: payload.id, descriptor: payload.descriptor, comment: payload.comment });
    if (!chatInputRef.value.insertAnnotation(token)) throw new Error(t("chat.annotation.missing"));
    homeBus.emit(SESSION_BUS_EVENTS.browserAnnotationResult, { id: payload.id, accepted: true });
  } catch (error) {
    if (added) removePendingImage(payload.imageId);
    const message = error instanceof Error ? error.message : String(error);
    homeBus.emit(SESSION_BUS_EVENTS.browserAnnotationResult, { id: payload?.id ?? "", accepted: false, error: message });
  }
});
homeBus.on<{ deviceId: string; filename: string; path: string; payload: string }>(SESSION_BUS_EVENTS.contentRefPicked, payload => {
  if (payload?.path && payload.payload) {
    chatInputRef.value?.insertContent(payload.deviceId, payload.filename, payload.path, payload.payload);
  }
});
const homeDockBrowserReady = isDesktopEnv && browserEnabled.value;
const homeDockCreateOptions = computed(() => [
  { id: "files", title: t("chat.dockFiles"), icon: "files" },
  ...(homeDockBrowserReady ? [{ id: "browser", title: t("chat.dockBrowser"), icon: "browser" }] : []),
]);
const homeDockPanels = computed(() => homeWorkbench.panels.value.map(panel => {
  const option = homeDockCreateOptions.value.find(item => item.id === panel.kind);
  const fallback = panel.kind === "new" ? t("chat.dockNewTabTitle")
    : panel.kind === "files" ? t("chat.dockFileViewer") : option?.title || panel.kind;
  const browserTab = panel.kind === "browser" && homeDraftSessionId.value
    ? browserTabsForSession(homeDraftSessionId.value).find(tab => tab.tabId === panel.tabId) : undefined;
  return { ...panel, title: panel.customTitle || (panel.kind !== "files" && panel.title) || fallback || panel.kind,
    icon: panel.kind === "new" ? "new" : option?.icon || "browser",
    ...(panel.kind === "browser" ? { iconUrl: browserTab?.favicon ?? null } : {}), stable: false };
}));
const homeActiveDockTab = computed({
  get: () => homeWorkbench.activeId.value,
  set: (id: string) => { homeWorkbench.activeId.value = id; },
});
/** Expanding onto an empty board opens a "New" tab right away (same as the chat view): never a bare header. */
function ensureHomeDockTab(): void {
  if (homeDockCollapsed.value || !homeDockScope.value || homeWorkbench.scope.value !== homeDockScope.value) return;
  homeWorkbench.ensurePanel();
}
watch([homeDockCollapsed, homeDockScope, homeWorkbench.scope], ensureHomeDockTab, { immediate: true, flush: "post" });
// Closing the last panel collapses the dock (a scope change must never inherit the old board's count).
watch(() => ({ scope: homeDockScope.value, board: homeWorkbench.scope.value, count: homeWorkbench.panels.value.length }), (next, previous) => {
  if (next.scope && next.scope === next.board && next.scope === previous?.scope
    && next.board === previous.board && previous.count > 0 && next.count === 0) homeDockCollapsed.value = true;
}, { flush: "sync" });
function ensureHomeDraftIdentity(): void {
  if (homeDraftSessionId.value) return;
  homeDraftSessionId.value = ensureHomeDraftSlot(homeSlotKey.value, draftScope) ?? null;
}
// An expanded dock always owns its draft identity. The splitter restores "expanded" straight into
// the collapsed-id list (bypassing the setter above), so the invariant is enforced here instead of
// trusting every writer: otherwise the pane keeps its width while `v-if="homeDockAvailable"`
// removes the dock and the user sees an empty strip until toggling the button once.
watch(homeCollapsedIds, (ids) => {
  if (!ids.includes("workspace")) ensureHomeDraftIdentity();
}, { flush: "sync" });
function expandHomeDock(): void {
  homeDockCollapsed.value = false;
}
const browserTabsForSessionDispatcher = computed(() => homeDraftSessionId.value ? browserTabsForSession(homeDraftSessionId.value).map(tab => tab.tabId).join(",") : "");
watch(browserTabsForSessionDispatcher, () => {
  const sid = homeDraftSessionId.value;
  if (!sid || !homeDockScope.value || homeWorkbench.scope.value !== homeDockScope.value) return;
  const tabs = browserTabsForSession(sid);
  for (const tab of tabs) {
    homeWorkbench.open({ kind: "browser", tabId: tab.tabId, guestId: tab.guestId }, {
      activate: false, title: tab.title || (tab.url && tab.url !== "about:blank" ? tab.url : t("chat.dockBrowser")),
    });
  }
  for (const panel of [...homeWorkbench.panels.value]) {
    if (panel.kind === "browser" && !tabs.some(tab => tab.tabId === panel.tabId)) homeWorkbench.close(panel.id);
  }
});
async function createHomeDockPanel(kind: string, replaceId?: string): Promise<void> {
  if (!homeDockScope.value) return;
  homeWorkbench.cancelRestore();
  if (kind === "new") {
    homeWorkbench.open({ kind: "new" }, { replaceId });
    homeDockCollapsed.value = false;
    return;
  }
  if (kind === "files") {
    homeWorkbench.open({ kind: "files", location: homeFileLocation() }, { replaceId });
    homeDockCollapsed.value = false;
    return;
  }
  if (kind === "browser") {
    if (!homeDockBrowserReady || !homeDraftSessionId.value) return;
    ensureHomeDraftIdentity();
    const tab = await createBrowserTab(homeDraftSessionId.value!);
    if (!tab) return;
    homeWorkbench.open({ kind: "browser", tabId: tab.tabId, guestId: tab.guestId }, { replaceId });
    homeDockCollapsed.value = false;
  }
}
/** The directory a Home file panel opens on — the SAME source the send path uses for a new session:
 * the project's active workspace when a project is selected, otherwise the standalone device directory.
 * `store.currentWorkspace` alone is empty for project selections (it only tracks standalone devices). */
function homeFileLocation(): { deviceId: string; path: string } | undefined {
  const binding = store.currentWorkspaceBinding;
  const active = binding?.workspaces.find(workspace => workspace.id === binding.active_workspace_id);
  const deviceId = active?.device_id ?? store.currentDeviceId;
  const path = active?.path ?? store.currentWorkspace;
  return deviceId && path ? { deviceId, path } : undefined;
}
async function closeHomeDockPanel(id: string): Promise<void> {
  const panel = homeWorkbench.panels.value.find(item => item.id === id);
  if (!panel) return;
  if (panel.kind === "browser" && panel.tabId && homeDraftSessionId.value) {
    await closeBrowserTab(homeDraftSessionId.value, panel.tabId).catch(() => {});
  }
  homeWorkbench.close(id);
}
async function renameHomeDockPanel(id: string): Promise<void> {
  const panel = homeWorkbench.panels.value.find(item => item.id === id);
  if (!panel) return;
  try {
    const result = await ElMessageBox.prompt(t("chat.dockRenamePrompt"), t("chat.dockRenameTab"), {
      inputValue: homeDockPanels.value.find(item => item.id === id)?.title || t("chat.dockFileViewer"),
      inputValidator: value => !!value?.trim() || t("chat.dockRenameEmpty"),
      confirmButtonText: t("chat.renameSave"), cancelButtonText: t("common.cancel"),
    });
    if (result.value?.trim()) homeWorkbench.rename(id, result.value);
  } catch { /* Cancelled renames change nothing. */ }
}
function reorderHomeDockPanels(request: { scopeKey: string; sourceId: string; targetId: string }): void {
  if (request.scopeKey !== homeDockScope.value) return;
  homeWorkbench.move(request.sourceId, request.targetId);
}
function updateHomeDockTitle(id: string, title: string): void {
  const panel = homeWorkbench.panels.value.find(item => item.id === id);
  if (panel?.kind !== "files") return;
  homeWorkbench.title(id, title);
}

const sendIntents = createSendIntents({ requestId: () => crypto.randomUUID(), create: api.sessions.create, images: storedImagesToRequest, chat: api.sessions.chat, recover: recoverThrough(api.sessions) });
const homeDraftId = crypto.randomUUID();
let homeRevision = 0;
let homeAlive = true;
const modelList = availableModelsCache.items;
const persisted = loadPersistedSelection();
let draftScope = captureDraftScope();
let restoringDraft = false;
// The Home draft is one composer tab saved through the same cache as the chat view's tabs, so its images
// live in private media storage (never localStorage) and survive leaving the page. The legacy text-only
// draft under the engine-scoped key is migrated once.
const HOME_DRAFT_ID = "home";
function readLegacyHomeDraft(): string {
  const connection = homeEngine.value;
  const previousKey = connection ? engineNamespaceKey(connection) : "unresolved";
  return migrateDraft(`home:${previousKey}`, HOME_DRAFT_KEY, draftScope) ?? "";
}
const inputText = ref("");
// Registered before `usePendingUserImages` registers its own unmount hook, because Vue runs same-type
// hooks in registration order and that composable's hook clears its images. Running first means the
// composer is already marked dead when the clearing re-triggers the auto-save watch (so that watch is
// ignored) and the real state is saved while the images are still in memory. With the old order the
// clearing scheduled an image-less save that overwrote the stored draft on every navigation.
onBeforeUnmount(() => {
  homeAlive = false;
  if (draftTimer) clearTimeout(draftTimer);
  draftTimer = null;
  void persistHomeDraft();
  stopDraftScope();
});
const {
  images: pendingImages,
  addFiles: addPendingImages,
  addAnnotation: addPendingAnnotation,
  remove: removePendingImage,
  clear: clearPendingImages,
  replace: replacePendingImages,
  snapshot: snapshotPendingImages,
} = usePendingUserImages(() => homeDraftId);
const pendingImagePreviews = computed(() => pendingImages.value.map((image) => ({
  id: image.id,
  name: image.name,
  src: image.previewUrl,
})));

// Bumps only when the composer's text or images actually change; the restore itself sets it so its own
// writes are not mistaken for user input.
let draftEditVersion = 0;
async function restoreHomeDraft(): Promise<void> {
  const scope = draftScope, version = draftEditVersion;
  const state = await loadComposerDraftState(HOME_DRAFT_KEY, scope);
  // Discard a restore that landed after the user typed/attached, switched account or left the page.
  // Workspace and engine selection changes are deliberately NOT part of this check: they are what
  // rebuilds the Home view in the first place, and must not void the restore.
  if (!homeAlive || draftScope !== scope || restoringDraft || version !== draftEditVersion) return;
  restoringDraft = true;
  try {
    const draft = state?.drafts.find(item => item.id === HOME_DRAFT_ID) ?? state?.drafts[0];
    if (draft) {
      inputText.value = draft.text;
      replacePendingImages(draft.images);
    } else {
      inputText.value = readLegacyHomeDraft();
    }
  } finally {
    restoringDraft = false;
  }
}
function persistHomeDraft(): Promise<boolean> {
  return saveComposerDraftState(HOME_DRAFT_KEY, {
    drafts: [{ id: HOME_DRAFT_ID, text: inputText.value, images: snapshotPendingImages() }],
    activeId: HOME_DRAFT_ID,
  }, draftScope);
}
// Draft auto-save: debounced write to persistence while the user types or attaches; the restore never counts as input.
let draftTimer: ReturnType<typeof setTimeout> | null = null;
function scheduleHomeDraftSave(): void {
  if (restoringDraft || !homeAlive) return;
  if (draftTimer) clearTimeout(draftTimer);
  draftTimer = setTimeout(() => { draftTimer = null; if (homeAlive) void persistHomeDraft(); }, 500);
}
watch([inputText, pendingImages], () => {
  if (!restoringDraft) draftEditVersion++;
  scheduleHomeDraftSave();
}, { flush: "sync" });
void restoreHomeDraft();
const stopDraftScope = onUserScopeChange(() => {
  if (draftTimer) clearTimeout(draftTimer);
  draftTimer = null;
  draftScope = captureDraftScope();
  restoringDraft = true; inputText.value = ""; clearPendingImages(); restoringDraft = false;
  void restoreHomeDraft();
});
watch([inputText, pendingImages, () => store.workspaceChoiceVersion, () => homeEngine.value?.connection_id], () => {
  homeRevision++;
}, { deep: true, flush: "sync" });
const chatInputRef = ref<InstanceType<typeof ChatInput>>();
const deviceWorkspaceBarRef = ref<InstanceType<typeof DeviceWorkspaceBar>>();
const {
  selectedModelId,
  permissionMode,
  thinkingMode,
  thinkingOptions,
  handleModelSwitch,
  handleThinkingChange,
} = useModelSelection({
  store,
  defaults: {
    ...persisted,
    permission: normalizePermissionGroupId(persisted.permission),
  },
});

/**The home page is the new-session entry: model/level switches go through useModelSelection's single legal write path,
 * so the (model, level) pair is self-consistent before it is stored as "the user's most recent choice". */
function onModelSwitch(id: string) {
  homeRevision++;
  handleModelSwitch(id);
  savePersistedSelection({ modelId: id, thinking: thinkingMode.value });
}
function onThinkingChange(mode: string) {
  homeRevision++;
  handleThinkingChange(mode);
  savePersistedSelection({ thinking: thinkingMode.value });
}

// A missing model is not auto-selected (honest display): a user who never chose a model
// sees an empty selector and the pre-send validation blocks until one is picked explicitly; users with a persisted
// preference get it restored through applyPersistedSelection (useModelSelection defaults).

onMounted(() => {
  void availableModelsCache.get().catch(() => ElMessage.error(t("home.modelCatalogFailed")));
  // Restore only after the catalog is available for the same project eligibility check as an explicit pick.
  void store.loadDevices().then(() => {
    if (homeAlive && !store.workspacePending) return store.restoreLastProjectForHome();
  }).catch((err: unknown) => {
    if ((err as { status?: number })?.status === 401) return;
    ElMessage.error(t("home.deviceCatalogFailed"));
  });
});


// Workspace defaults come from the current engine's first available compatible product device.
// The store initializes only an empty choice, so later catalog refreshes cannot replace user intent.

function onPermissionChange(mode: string) {
  homeRevision++;
  permissionMode.value = mode;
  savePersistedSelection({ permission: mode });
}

async function handleSend(text: string) {
  if (text !== inputText.value) inputText.value = text;
  const parsed = parseEditorContent(text);
  const images = snapshotPendingImages();
  if (!parsed.bodyText.trim() && !parsed.content.length && !parsed.command && !images.length) return;
  if (parsed.command?.kind === "compact") { ElMessage.info(t("home.compactOnlyInSession")); return; }
  const selectedModel = modelList.value.find((item) => item.id === selectedModelId.value);
  if (!selectedModel) { ElMessage.warning(t("home.selectModelFirst")); navigateSettingsTab("models"); return; }
  const selectedEngine = homeEngine.value;
  if (homeEngineChoosing.value) { ElMessage.info(t('engines.connecting')); return; }
  if (!selectedEngine) { ElMessage.warning(t('home.enginePicker.title')); return; }
  if (selectedEngine.kind === 'manual_remote' && !selectedEngine.configuration_sharing_allowed) {
    ElMessage.warning(t('engines.error.chooseAgain')); return;
  }
  const engineState = ensureEngineDirectory();
  const draftBinding = store.currentWorkspaceBinding;
  const draftSelection = workspaceSelection.value;
  const previous = sendIntents.latest(homeDraftId);
  const retryIntent = previous?.revision === homeRevision && previous.snapshot.sourceText === text
    && previous.scopeVersion === userScopeVersion()
    && previous.snapshot.create?.connection_id === selectedEngine.connection_id ? previous : undefined;
  const activeDevice = activeWorkspaceDevice(retryIntent?.snapshot.create ?? draftSelection);
  if (!retryIntent?.attempted) {
    if (primaryDirectoryUnavailable.value) {
      ElMessage.warning(t('chat.deviceBar.primaryDirectoryUnavailable'));
      return;
    }
    if (selectedEngine.kind === 'manual_remote' && activeDevice === 'local' && !selectedEngine.local_device_allowed) {
      ElMessage.warning(t('engines.localDevice.offHint')); return;
    }
    const transport = workspaceTransport(activeDevice);
    if (transport && transport.state !== 'ready') {
      ElMessage.warning(t(transport.state === 'error' ? deviceHostErrorMessageKey(transport.code) : 'engines.error.deviceConnecting'));
      return;
    }
    if (!activeDevice || isEngineDeviceUnavailable(activeDevice)
      || !store.standaloneDeviceOptions.some(device => device.device_id === activeDevice)) {
      ElMessage.warning(t('chat.deviceBar.deviceUnavailable')); return;
    }
  }
  // Secondary directories on a channel that is not registered cannot block the selected HTTP or WS directory.
  const binding = draftBinding && retainAvailableWorkspaces(draftBinding, transportAvailable);
  const selection = binding ? { ...draftSelection, ...binding } : draftSelection;
  const engineOrigin = engineState.capture();
  // Activation identity: the parked slot's id is this draft's product session id for its whole life.
  // When the user scope is not yet established there is no slot; the server derives the id as before.
  const draftSessionId = ensureHomeDraftSlot(homeSlotKey.value, draftScope);
  const intent = retryIntent ?? sendIntents.capture(homeDraftId, homeRevision, {
    sessionId: null, sourceText: text, content: parsed.bodyText, images,
    workspaceChoiceVersion: store.workspaceChoiceVersion, selectionVersion: homeRevision,
    create: { ...engineState.newSessionSelection(crypto.randomUUID()), ...(draftSessionId ? { id: draftSessionId } : {}), title: text, generate_title: true, model_id: selectedModel.id, ...selection },
    overrides: { model_id: selectedModel.id, thinking: thinkingMode.value, runtime_overrides: { ...(!store.isSessionIndependent ? binding ?? {} : {}), ...(permissionMode.value ? { permission: permissionForGroup(permissionMode.value) } : {}) } },
  });
  const ownsDraft = () => homeAlive && !homeEngineChoosing.value && engineDirectory.value === engineState
    && engineState.isCurrent(engineOrigin) && userScopeVersion() === intent.scopeVersion && store.currentSessionId === null && homeRevision === intent.revision;
  try {
    const receipt = await sendIntents.send(intent, (submitted) => {
      if (ownsDraft()) {
        if (submitted.createdWorkspaceBinding) store.setWorkspaceBinding(submitted.createdWorkspaceBinding.workspaces, submitted.createdWorkspaceBinding.active_workspace_id);
        store.markWorkspaceSubmitted(submitted.requestId, submitted.snapshot.workspaceChoiceVersion);
      }
    });
    if (!ownsDraft()) return;
    if (receipt.newlyAccepted) refreshSessionStatus(receipt.sessionId, true);
    // Refresh the list first; only once the draft is still owned are the draft cleared AND the session
    // opened, in the same synchronous step (clearing the draft bumps the revision, so the ownership
    // check must happen before it, and the navigation must not be deferred after it).
    await enterCreatedSession(receipt.sessionId, ownsDraft, () => {
      if (draftTimer) clearTimeout(draftTimer);
      restoringDraft = true; inputText.value = ""; clearPendingImages(); restoringDraft = false;
      if (draftTimer) clearTimeout(draftTimer);
      clearComposerDraftState(HOME_DRAFT_KEY, draftScope);
      clearDraft(HOME_DRAFT_KEY, draftScope);
      clearHomeDraftSlot(homeSlotKey.value, draftScope);
    });
  } catch (error) {
    if (!ownsDraft()) return;
    const code = (error as { code?: string })?.code;
    ElMessage.error(code?.startsWith('ENGINE_') ? t(engineErrorMessageKey(code)) : error instanceof Error ? error.message : t("home.sendFailed"));
    // The POST was issued and its outcome is NOT known to be a rejection: the session already exists
    // (creation succeeded before the POST) and may well be running. A lost receipt must never block
    // OBSERVATION — navigate to that session so the session view opens its first screen (backfill) and
    // event stream, and the engine's own truth shows whether the message arrived. This is a navigation,
    // not a resend: nothing is posted, the intent keeps its fixed request identity (a retry of the same
    // draft observes instead), and the draft is kept on the home page for that retry.
    // NOT navigated: a DEFINITE engine rejection (`SUBMISSION_REJECTED` — the session is empty, nothing
    // to observe), a failure before the POST (creation/prepare), or an edited draft (ownsDraft is false:
    // the user's newer draft wins and stays right here).
    if (code !== "SUBMISSION_REJECTED" && intent.attempted && intent.sessionId && intent.phase === "failed") {
      // Reported here, once; never escapes this catch.
      await enterCreatedSession(intent.sessionId, ownsDraft).catch((navError: unknown) => {
        if (ownsDraft()) ElMessage.error(navError instanceof Error ? navError.message : t("home.sendFailed"));
      });
    }
  }
  // The created session and the fixed request identity stay in intent; the original draft is kept and a retry continues at that stage.
}

/**
 * ONE list refresh, then open `sessionId`. Shared by the accepted path and the lost-receipt path so both
 * refresh and navigate exactly once and the same way. `ownsDraft` is the initiating send's predicate,
 * re-checked AFTER the await: if the user switched away/changed the draft while the list was loading,
 * nothing is navigated (the session exists in the list either way). `beforeNavigate` runs synchronously
 * right before `selectSession`, i.e. after the final ownership check — the accepted path clears the
 * draft there (clearing bumps the revision, so it must not run before the check nor be deferred after
 * the navigation). A list that still does not show the session is reported by the caller — never
 * navigated blind.
 */
async function enterCreatedSession(sessionId: string, ownsDraft: () => boolean, beforeNavigate?: () => void): Promise<void> {
  let items = await sessionsCache.get(true);
  if (!items.some((item) => item.id === sessionId)) items = await sessionsCache.get(true);
  if (!items.some((item) => item.id === sessionId)) throw new Error(t("home.listNotUpdated"));
  if (!ownsDraft()) return;
  beforeNavigate?.();
  store.selectSession(sessionId);
}

// Record explicit choices; new-session initialization follows the current engine's device catalog.
function onDeviceUpdate(deviceId: string) {
  savePersistedSelection({ deviceId });
}

function onAttach() {
  deviceWorkspaceBarRef.value?.openFilePicker();
}

async function onPasteImages(files: File[]) {
  const scope = userScopeVersion();
  const ownsImport = () => homeAlive && scope === userScopeVersion() && store.currentSessionId === null;
  try {
    const result = await addPendingImages(files);
    if (ownsImport() && !result.cancelled && result.rejected) ElMessage.warning(imageLimitHint());
  } catch {
    if (ownsImport()) ElMessage.error(t("common.imageReadFailed"));
  }
}

function onAttachFile(deviceId: string, path: string, isDir: boolean) {
  if (!path) return;
  chatInputRef.value?.insertFile(deviceId || "local", path, isDir);
  chatInputRef.value?.focus();
}
</script>

<style scoped>
.home-root {
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}
.home-split {
  flex: 1 1 auto;
  min-height: 0;
  background: var(--color-bg-primary);
}
/* No painted rail between the hero and the dock (same as the chat view). */
.home-split :deep(> .sp-divider),
.home-split :deep(> .sp-divider:hover) { background: transparent; }
/* 12px hit area, centred on the seam via negative margins so the panes keep their exact widths. */
.home-split :deep(> .sp-divider) { flex: 0 0 12px; width: 12px; margin-inline: -3.5px; z-index: 3; }
/* A faint seam so the eye can find the edge, brighter on hover; the inner grip is hidden (it is what
   made the divider look glued to one side). */
.home-split :deep(> .sp-divider::after) {
  content: ""; position: absolute; inset: 0; margin-inline: auto; width: 1px;
  background: var(--color-border-lighter); opacity: 0; transition: opacity var(--transition-fast);
}
.home-split :deep(> .sp-divider:hover::after),
.home-split.dragging :deep(> .sp-divider::after) { opacity: 1; }
.home-split :deep(> .sp-divider > .sp-divider-grip) { display: none; }
.home-view {
  position: relative;
  width: 100%;
  height: 100%;
  min-height: 0;
  box-sizing: border-box;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--color-bg-primary);
  overflow: hidden;
  padding: var(--space-6);
}
.hero {
  text-align: center;
  max-width: var(--size-190);
  width: 100%;
  position: relative;
}
.workspace-fixed-toggle {
  position: fixed;
  top: calc(var(--window-content-top, 0px) + 6px);
  right: calc(8px + var(--tb-right, 0px));
  z-index: 101;
  width: var(--size-7);
  height: var(--size-7);
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--color-text-secondary);
  border-radius: var(--radius-sm);
  cursor: pointer;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.workspace-fixed-toggle:hover { background: var(--color-bg-active); }
.workspace-fixed-toggle:focus-visible { outline: 2px solid var(--color-primary-lighter); outline-offset: 2px; }
.workspace-fixed-toggle.is-collapsed { background: transparent; color: var(--color-text-tertiary); }
.workspace-fixed-toggle.is-collapsed:hover { background: var(--color-bg-hover); color: var(--color-text-secondary); }
.sidebar-toggle-icon {
  position: relative;
  display: block;
  flex-shrink: 0;
  width: var(--size-4-5);
  height: var(--size-3-5);
  box-sizing: border-box;
  border: 1.4px solid currentColor;
  border-radius: var(--radius-xs);
}
.sidebar-toggle-icon::after {
  content: "";
  position: absolute;
  top: 3px;
  right: 3.4px;
  bottom: 3px;
  width: 1.4px;
  border-radius: var(--radius-hairline);
  background: currentColor;
}
.hero {
  text-align: center;
  flex: 1 1 auto;
  min-width: 0;
  max-width: var(--size-190);
  width: 100%;
  position: relative;
}
.hero-brand {
  margin-bottom: var(--space-7);
}
.home-composer {
  width: 100%;
  max-width: var(--composer-max);
  margin-inline: auto;
}
.home-device-notice {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  flex: 0 0 auto;
  max-width: var(--size-40);
  height: var(--size-7);
  padding: 0 var(--space-2);
  border: 0;
  border-radius: var(--radius-compact);
  background: var(--color-warning-bg);
  color: var(--color-warning-dark);
  font: inherit;
  font-size: var(--font-size-xs);
  cursor: default;
}
.home-device-notice-icon {
  flex-shrink: 0;
  font-size: var(--font-size-md);
}
.home-device-notice-label {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.home-device-notice:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 2px;
}
.brand-headline {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-3);
}
.brand-title {
  margin: 0;
  font-size: 2.25rem;
  font-weight: 700;
  letter-spacing: 0.04em;
  line-height: 1.1;
  color: var(--color-text-primary, #25272a);
}
.brand-subtitle {
  margin: var(--space-3) 0 0;
  color: var(--color-text-tertiary, #8b9098);
  font-size: var(--font-size-md);
}
</style>

<style>
/* The notice popover teleports to <body>; scope its detail styles to the popper class. */
.home-device-notice-popper .home-device-notice-detail {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-1);
}
.home-device-notice-popper .home-device-notice-text {
  margin: 0;
  color: var(--color-text-secondary);
  font-size: var(--font-size-xs);
  line-height: 1.5;
}
</style>
