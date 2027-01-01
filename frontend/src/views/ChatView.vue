<template>
  <div class="chat-view-root" :class="{ 'workspace-collapsed': workspaceCollapsed }">
    <!-- Session not resolved yet (the application-level session list is in flight): show only a loading indicator, never an empty frame. -->
    <SessionLoadingMask v-if="!store.currentSessionId" />
    <template v-else>
    <!-- Fixed collapse button in the top-right corner: pinned in window coordinates, so it stays put
         whether the right panel is expanded (hugging the splitter) or collapsed (hugging the window
         edge). -->
    <button
      type="button"
      class="workspace-fixed-toggle"
      data-window-no-drag
      :class="{ 'is-collapsed': workspaceCollapsed }"
      :title="workspaceCollapsed ? t('chat.expandSidebar') : t('chat.collapseSidebar')"
      :aria-label="workspaceCollapsed ? t('chat.expandSidebar') : t('chat.collapseSidebar')"
      :aria-expanded="!workspaceCollapsed"
      @click="workspaceCollapsed = !workspaceCollapsed"
    >
      <span class="sidebar-toggle-icon" aria-hidden="true"></span>
    </button>
    <SplitPane
      :storage-key="workspaceSplitStorageKey"
      :panes="chatSplitPanes"
      v-model:collapsed="workspaceCollapsedIds"
      hide-expand-btn
      class="chat-split"
    >
    <template #chat>
    <div class="chat-pane">
    <ChatStatusbar
      :title="store.currentSession?.title || ''"
      :project-label="sessionProjectLabel"
      :project-directories="projectDirectories"
      :panel-collapsed="workspaceCollapsed"
      :controls-collapsed="effectiveSidebarCollapsed"
      @rename="renameSession"
      @toggle-collapse="workspaceCollapsed = !workspaceCollapsed"
    />
    <div ref="chatMainEl" class="chat-view">
    <!-- Read-path disconnect mask: a permanent 4xx error or repeated failures beyond the budget cover the whole page; clicking reconnects. -->
    <StreamDisconnectedMask
      v-if="timeline.loaded.value && timeline.disconnected.value"
      :error="readErrorText"
      @reconnect="handleReconnect"
    />
    <!-- First-screen timeline in flight: covers the message area that has no content yet and is removed once loaded. -->
    <SessionLoadingMask v-if="bindingLoading" />
    <!-- Main conversation timeline: remounted as a whole tree per session, and internal view state is
         never reused across sessions. Identity is (session, agent): agent_id comes from the session
         row, and the subagent view mounts a separate instance. Edit-and-resend: the intent ref and the
         in-flight set live here, and so does the transaction (rewind + resend). -->
    <ChatSkeletonTimeline
      ref="timelineRef"
      detached-scrollbar
      show-run-navigation
      :navigation-container="chatMainEl"
      :show-initial-read-error="false"
      allow-inbox-withdraw
      :prepare-inbox-recovery="prepareInboxRecovery"
      :send-html-answer="sendHtmlAnswer"
      :key="`sk-${store.currentSessionId || 'none'}`"
      :session-id="store.currentSessionId!"
      :agent-id="currentAgentId"
      :fork-from="forkFrom"
      :focus-seq="focusSeq"
      :search-target="searchTarget"
      @open-fork-source="openForkSource"
      @open-message-source="store.selectSession"
      @focus-error="(message) => ElMessage.error(message)"
      :edit-intent="editIntentBox.intent"
      :editing-request-ids="editingRequestIdsProbe"
      @stick-change="onStickChange"
      @open-subagent="openSubagentFromCard"
      @open-inherited-subagent="openInheritedSubagent"
      @resend="handleResend"
      @edit-intent-change="onEditIntentChange"
      @edit-attach="onEditAttach"
    />
    <!-- Debug panel opened from the ring: overview/context/detail/journal, all read from the engine. -->
    <ContextPanel v-model="contextPanelOpen" :session-id="store.currentSessionId" :agent-id="currentAgentId" :agent="timeline.agent.value" :agent-loading="timeline.loading.value" :agent-error="timeline.readError.value?.message || ''" />

    <!-- Bottom interaction area: the HITL panel (questions/approvals) was retired with the old read path, so only the input remains. -->
    <div ref="inputAreaEl" class="input-area">
      <!--
        Bottom-pin button: mounted inside the input-area container and floated above it with
        `bottom: 100%`. The container knows its own height (multi-line input and font-size changes
        alike), so nothing needs measuring and the input area cannot cover it — positioning and
        stacking follow the layout.
      -->
      <transition name="scroll-btn-fade">
        <ScrollToBottomButton
          v-if="showScrollButton"
          @click="scrollToBottom"
        />
      </transition>
      <div key="composer" class="message-composer">
        <div class="composer-panels">
          <!-- The chip stays in this row; the floating card escapes composer clipping via Teleport. -->
          <PendingRequestsPanel
            :key="`${store.currentSessionId}:${currentAgentId}`"
            v-model:minimized="pendingRequestsMinimized"
            :anchor-el="inputAreaEl"
            :boundary-el="chatMainEl"
            :pending="timeline.pending.value"
            :on-answer-approval="answerApproval"
            :on-answer-question="answerQuestion"
            :on-environment="confirmEnvironment"
            :self-agent-id="currentAgentId"
          />
          <!-- Subagent entry: appears only while a dispatch is active; opens the "Subagents" tab in the right panel. -->
          <SubagentEntryChip :subagents="activeSubagents" @open="focusSubagentPanel()" />
          <TaskStepList
            floating
            :tasks="taskList"
            :open="openPanel === 'tasks'"
            @update:open="(v) => (openPanel = v ? 'tasks' : null)"
          />
          <ActiveProcessList
            :processes="activeProcesses"
            @open="openProcessesPanel"
          />
        </div>
        <template v-for="operation in currentEditResends" :key="operation.intent.requestId">
          <div v-if="operation.pending" class="edit-resend-progress" role="status" aria-live="polite">
            <span class="edit-resend-spinner" aria-hidden="true"></span>
            <span>{{ t('chat.message.resending') }}</span>
          </div>
          <section
            v-else
            class="edit-resend-recovery"
            role="region"
            :aria-label="t('chat.editResendDraftRegion')"
          >
            <strong>{{ operation.phase === 'failed' ? t('chat.editResendFailed') : t('chat.editDraftKept') }}</strong>
            <pre v-if="operation.intent.snapshot.sourceText">{{ operation.intent.snapshot.sourceText }}</pre>
            <UserImageGallery :items="editImagePreviews[operation.intent.requestId] || []" size="compact" />
            <p v-if="operation.error" role="status">{{ operation.error }}</p>
            <div class="edit-resend-actions">
              <button type="button" @click="retryEditResend(operation)">{{ t("chat.retryEditResend") }}</button>
              <button type="button" @click="dismissEditResend(operation)">{{ t("chat.dismissEditDraft") }}</button>
            </div>
          </section>
        </template>
        <RunStatusStrip :metrics="timelineRef?.runningMetrics">
          <ChatInput
            ref="chatInputRef"
            v-model:model-text="inputText"
            :images="pendingImagePreviews"
            :annotation-images="pendingImages"
            :show-debug="true"
            :show-attach="true"
            :show-permission-select="true"
            :show-model-select="true"
            :show-thinking-select="true"
            :models="modelList"
            :selected-model-id="selectedModelId"
            :running="agentStatus === 'running'"
            :disabled="false"
            :context-window="contextWindowSnapshot"
            :permission-mode="permissionMode"
            :thinking-mode="thinkingMode"
            :thinking-options="thinkingOptions"
            :thinking-ghost="thinkingGhost"
            :current-workspace="store.currentWorkspace"
            :current-device-id="store.currentDeviceId ?? undefined"
            :current-session-id="store.currentSessionId ?? undefined"
            :clear-on-send="false"
            :send-on-enter="handleSend"
            :placeholder="t('chat.input.placeholder')"
            :draft-tabs="composerDraftTabs"
            :active-draft-id="composerActiveDraftId"
            @send="handleSend"
            @open-debug="contextPanelOpen = true"
            @interrupt="handleInterrupt"
            @attach="onAttach"
            @paste-images="onPasteImages"
            @remove-image="removePendingImage"
            @select-draft="selectComposerDraft"
            @close-draft="closeComposerDraft"
            @new-draft="newComposerDraft"
            @update:permission="onPermissionChange"
            @update:thinking="onThinkingChange"
            @update:model-id="onModelSwitch"
          />
        </RunStatusStrip>
        <ElDialog
          v-model="showFilePicker"
          :title="t('chat.deviceBar.chooseFile')"
          width="var(--size-225)"
          append-to-body
          class="file-picker-dialog"
        >
          <FilePicker
            v-for="request in filePickerRequest ? [filePickerRequest] : []"
            :key="request.id"
            :device-id="filePickerDeviceId"
            :select-dir="false"
            switchable
            :resolve-workspace="store.getDeviceWorkspace"
            :resolve-workspace-root="store.getDeviceWorkspaceRoot"
            @confirm="(path, isDir) => onFileSelected(request, path, isDir)"
            @cancel="closeFilePicker(request)"
            @switch-device="filePickerDeviceId = $event"
          />
        </ElDialog>
      </div>
    </div>

    <!-- Scrollbar rail spans the whole chat-view: below the title bar, alongside the composer. -->
    <DetachedScrollbar
      :container="timelineRef?.scrollContainer ?? null"
      :aria-label="t('chat.messageScroll')"
      @scroll-start="timelineRef?.beginScrollbarScroll?.()"
      @scroll-end="timelineRef?.endScrollbarScroll?.($event)"
    />
    </div><!-- /.chat-view -->
    </div><!-- /.chat-pane -->
    </template>

    <template #workspace>
      <SideDock
        v-model="activeDockTab"
        :panels="dockPanels"
        :scope-key="dockScope"
        :scope-epoch="dockScopeEpoch"
        :suspended="workspaceCollapsed"
        :close-pending="dockClosePending"
        @close-request="closeDockPanels"
        @create="createDockPanel"
        @close="closeDockPanel"
        @rename="renameDockPanel"
        @reorder="reorderDockPanels"
      >
        <template #panel="{ panel, active }">
          <WorkbenchLauncher
            v-if="panel.kind === 'new'"
            :key="dockInstanceId(panel.id)"
            :options="dockCreateOptions"
            @create="kind => createDockPanel(kind, panel.id)"
          />
          <WorkspacePanel
            v-else-if="panel.kind === 'files'"
            :key="dockInstanceId(panel.id)"
            :ref="dockPanelRefFor(panel.id)"
            flat
            :instance-id="dockInstanceId(panel.id)"
            :open-target="panel.target"
            :open-target-request-id="panel.openRequestId"
            :initial-location="panel.location"
            :active="active"
            @location-change="location => workbench.location(panel.id, location)"
            @title-change="title => updateDockTitle(panel.id, title)"
          />
          <SideChatPanel
            v-else-if="panel.kind === 'side-chat'"
            :key="dockInstanceId(panel.id)"
            :ref="dockPanelRefFor(panel.id)"
            :instance-id="dockInstanceId(panel.id)"
            :source-session-id="panel.sourceSessionId"
            :source-agent-id="panel.sourceAgentId"
            :session-id="panel.sessionId"
            :agent-id="panel.agentId"
            :source-anchor="panel.sourceAnchor"
            :source-available="sideChatSourceAvailable(panel)"
            :captured="sideChatInitialChoices"
            :capture-workbench="() => captureSideChatWorkbench(panel.id)"
            :active="active"
            @open-message-source="store.selectSession"
            @bound="binding => workbench.bindSideChat(panel.id, binding)"
            @source-anchor="anchor => updateSideChatSourceAnchor(panel.id, anchor)"
            @title-change="title => updateDockTitle(panel.id, title)"
            @open-file="openFilePanel"
            @open-browser-link="url => openBrowserLink({ sessionId: panel.sourceSessionId, url })"
            @locate-source="request => locateSideChatSource(panel, request.element)"
          />
          <ProcessesDockPanel
            v-else-if="panel.kind === 'processes'"
            :key="dockInstanceId(panel.id)"
            :session-id="store.currentSessionId"
            :main-agent-id="currentAgentId"
            :processes="sessionProcesses.items.value"
            :loading="sessionProcesses.loading.value"
            :loaded="sessionProcesses.loaded.value"
            :has-more-registered="sessionProcesses.hasMoreRegistered.value"
            :has-more-history="sessionProcesses.hasMoreHistory.value"
            :error="sessionProcesses.error.value?.message ?? null"
            :devices="store.availableDevices"
            :agent-labels="processAgentLabels"
            :focus="panel.focus"
            :list-request="processListRequest"
            :stopping-keys="stoppingProcessKeys"
            :stop-errors="processStopErrors"
            :active="active"
            @refresh="sessionProcesses.refresh()"
            @load-more-registered="sessionProcesses.loadMoreRegistered()"
            @load-more-history="sessionProcesses.loadMoreHistory()"
            @stop="stopBackgroundProcess"
            @open-agent="openProcessAgent"
          />
          <TerminalPanel
            v-else-if="panel.kind === 'terminal'"
            :key="dockInstanceId(panel.id)"
            :ref="dockPanelRefFor(panel.id)"
            flat
            :instance-id="dockInstanceId(panel.id)"
            :session-id="store.currentSessionId"
            :allow-process-logs="false"
            :devices="store.managedDevices"
            :workspace="store.currentWorkspace"
            :workspace-device-id="store.currentDeviceId ?? undefined"
            :workspaces="terminalWorkspaces"
            :workspaces-loading="projectWorkspacesLoading"
            :workspaces-error="projectWorkspacesError"
            :active="active"
            @retry-workspaces="loadSessionProjectWorkspaces(true)"
            @title-change="title => workbench.title(panel.id, title)"
            @back="closeDockPanel(panel.id)"
            @close="closeDockPanel(panel.id)"
          />
          <SubagentDockPanel
            v-else-if="panel.kind === 'subagents'"
            :key="dockInstanceId(panel.id)"
            :session-id="store.currentSessionId"
            :active="active"
            :active-subagents="activeSubagents"
            :finished-subagents="finishedSubagents"
            :has-more-subagents="hasMoreSubagents"
            :loading-subagents="loadingSubagents"
            :inherited-subagents="timeline.agent.value?.inheritedSubagents ?? []"
            :focus="panel.focus"
            :list-request="subagentListRequest"
            :current-device-id="store.currentDeviceId ?? undefined"
            :stopping-ids="stoppingSubagentIds"
            @update:focus="focus => workbench.focusSubagent(panel.id, focus)"
            @open-inherited="openInheritedSubagent"
            @stop="stopSubagent"
            @load-more="loadSubagentPage"
            @open-process="openProcessPanel"
            @open-processes="openProcessesPanel"
          />
          <BrowserPanel
            v-else-if="panel.kind === 'browser' && isDesktop"
            :key="dockInstanceId(panel.id)"
            :session-id="store.currentSessionId ?? undefined"
            :tab-id="panel.tabId"
            :guest-id="panel.guestId"
            :active="active"
          />
        </template>
      </SideDock>
      <SideChatSourceLink
        :from="sideChatConnection?.from ?? null"
        :to="sideChatConnectorTarget"
        :active="!!sideChatConnection && !workspaceCollapsed"
        :fading="sideChatConnectionFading"
      />
    </template>
    </SplitPane>
    </template>
  </div>
</template>

<script setup lang="ts">
import { contextSnapshot } from "../services/timeline/usage";
import RunStatusStrip from "../components/chat/RunStatusStrip.vue";
/**
 * Session page (the main conversation).
 *
 * The timeline component owns the session observation. It reads the first page
 * and follows its cursor through the product's session updates subscription.
 */
import { computed, defineAsyncComponent, inject, nextTick, onBeforeUnmount, onMounted, provide, reactive, ref, shallowRef, watch, type Ref } from "vue";
import type { InlineResendImages, UserMessageAttachmentTarget, UserMessageEditIntent } from "../components/chat/UserMessageEditor.vue";
import { useRoute, useRouter } from "vue-router";
import { currentEngineNavigationAttemptVersion } from "../router/engineNavigation";
import { ElDialog, ElMessage, ElMessageBox } from "element-plus/es/components/index.mjs";
import { useAppStore } from "../stores/app";
import { sessions as sessionApi, type SessionChatOverrides, type SideChatSourceAnchorDTO } from "../api";
import { modelsCache, availableModelsCache, sessionsCache } from "../caches/resources";
import { primaryProjectWorkspaceBinding, retainAvailableWorkspaces } from "../utils/workspaceBinding";
import {
  provideSessionBus,
  SESSION_BUS_EVENTS,
  type BrowserElementConsumedPayload,
  type BrowserElementPickedPayload,
} from "../composables/useSessionBus";
import { useWorkbenchPanels } from "../composables/useWorkbenchPanels";
import { workbenchResourceKey, type WorkbenchFileTarget, type WorkbenchPanel, type WorkbenchPanelContent, type WorkbenchSideChatBinding } from "../composables/workbenchPanels";
import { browserFocusRequest, browserTabs, browserTabsForSession, createBrowserTab, closeBrowserTab, guestIntentFor } from "../composables/useEmbeddedBrowser";
import { browserEnabled } from "../caches/browserSettings";
import { htmlActionText, type HtmlAction } from "../../../backend/src/services/html-action";
import { createSendIntents, recoverThrough, type SendIntent } from "../composables/sendIntent";
import { findRewindCheckpoint, findSavedRewindCheckpoint } from "@anywhere-x/conversation-data";
import type { TimelineNode } from "@anywhere-x/conversation-skeleton";
import { editResends, type EditResend } from "../composables/editResend";
import { userScopeVersion, onUserScopeReset, onUserScopeChange } from "../utils/userScope";
import { createForkAction } from "../composables/forkSession";
import ChatSkeletonTimeline from "../components/chat/ChatSkeletonTimeline.vue";
import SideChatPanel from "../components/chat/SideChatPanel.vue";
import SideChatSourceLink from "../components/chat/SideChatSourceLink.vue";
import DetachedScrollbar from "../components/common/DetachedScrollbar.vue";
import ChatStatusbar from "../components/chat/ChatStatusbar.vue";
import ScrollToBottomButton from "../components/chat/ScrollToBottomButton.vue";
import StreamDisconnectedMask from "../components/chat/StreamDisconnectedMask.vue";
import SessionLoadingMask from "../components/chat/SessionLoadingMask.vue";
import ChatInput from "../components/chat/ChatInput.vue";
import ContextPanel from "../components/chat/ContextPanel.vue";
import WorkspacePanel from "../components/workspace/WorkspacePanel.vue";
import BrowserPanel from "../components/workspace/BrowserPanel.vue";
import SideDock from "../components/workspace/SideDock.vue";
import WorkbenchLauncher from "../components/workspace/WorkbenchLauncher.vue";
import SplitPane from "../components/common/SplitPane.vue";
import type { PaneConfig } from "../components/common/splitPaneSize";
import FilePicker from "../components/common/FilePicker.vue";
import UserImageGallery from "../components/chat/UserImageGallery.vue";
import TaskStepList, { type TaskItem } from "../components/chat/TaskStepList.vue";
import type { TaskState } from "../components/chat/TaskStateIcon.vue";
import { extractAtomicTokens, parseEditorContent } from "../utils/editorParser";
import { splitElementDescriptorSource } from "../utils/elementDescriptor";
import { useComposerDrafts, mergeComposerDraftState, type ComposerDraft } from "../composables/useComposerDrafts";
import { draftImages } from "../utils/draftImages";
import { annotationFromInput, annotationToken, retainAnnotationImages, prepareAnnotationRequest } from "../utils/browserAnnotations";
import { encodeAnnotationToken, ANNOTATION_TEXT_LIMIT } from "../utils/annotationToken";
import type { BrowserAnnotationInput, ConversationAnnotationInput } from "../types/browserAnnotations";
import { createComposerRestoreCheckpoint } from "../composables/composerRestoreCheckpoint";
import { loadComposerDraftState, saveComposerDraftState, appendWithdrawnDraft, acknowledgeComposerDraftState, mergeDetachedComposerDraftState } from "../utils/composerDraftCache";
import { useModelSelection } from "../composables/useModelSelection";
import { imageLimitHint, usePendingUserImages } from "../composables/usePendingUserImages";
import { toGalleryItems, storedImagesToRequest, type StoredUserImage, type ImageGalleryItem } from "../types/userImages";
import { useSideChatTabs, sideChatTabs } from "../composables/sideChatTabs";
import { refreshSessionStatus, setViewedCompletion } from "../composables/useSessionStatus";
import { saveDraft, loadDraft, clearDraft, captureDraftScope } from "../utils/useDraftCache";
import { isKnownPermissionGroupId, normalizePermissionGroupId, permissionForGroup, permissionSelectionId } from "../utils/permissionGroup";
import { useSubagents } from "../composables/useSubagents";
import SubagentDockPanel from "../components/chat/SubagentDockPanel.vue";
import PendingRequestsPanel from "../components/chat/PendingRequestsPanel.vue";
import SubagentEntryChip from "../components/chat/SubagentEntryChip.vue";
import ActiveProcessList from "../components/chat/ActiveProcessList.vue";
// Resource tabs mount on demand; keep PTY and process runtimes out of the route's initial graph.
const TerminalPanel = defineAsyncComponent(() => import("../components/chat/TerminalPanel.vue"));
const ProcessesDockPanel = defineAsyncComponent(() => import("../components/chat/ProcessesDockPanel.vue"));
import { useSessionProcesses, type SessionProcessItem } from "../composables/useSessionProcesses";
import { ACTIVE_SESSION_PROCESSES_KEY } from "../components/chat/sessionProcessContext";
import { toSubagentInfo, finishedToSubagentInfo, type SubagentFocusRequest } from "../components/chat/subagentView";
/** The engine's conventional id for a session's main agent (the agent snapshot does not carry its own id). */
import type { ActiveProcessItem } from "../api";
import type { InheritedSubagentView, AgentStatusView, TodoView, SubagentView, PendingView, InboxView, TimelineReadError } from "../services/timeline/viewTypes";
import { activeEngineSession, currentEngine, deviceHostState, onEngineSelectionChange, routeEngineSession, sessionEngineNamespace } from "../services/engineSelection";
import { engineNamespaceKey } from "../utils/engineConnections";
import { useLocale } from "../composables/useLocale";
import { deviceDisplayName } from "../utils/deviceDisplay";

const { t } = useLocale();

const store = useAppStore();
// Layout owns responsive collapse as well as the user's persistent sidebar preference.
const effectiveSidebarCollapsed = inject<Ref<boolean>>("chat-sidebar-collapsed", computed(() => store.sidebarCollapsed));
const sendIntents = createSendIntents({ requestId: () => crypto.randomUUID(), create: sessionApi.create, images: storedImagesToRequest, prepare: prepareAnnotationRequest, chat: sessionApi.chat, recover: recoverThrough(sessionApi) });
let sendViewAlive = true;
let restoringComposer = false;
let composerScope = userScopeVersion();
let sendViewVersion = 0;
const selectionVersion = ref(0);
const draftVersions = new Map<string, number>();
type ConfigSelectionVersions = { model: number; thinking: number; permission: number };
const configSelectionVersions: ConfigSelectionVersions = { model: 0, thinking: 0, permission: 0 };
// Capture before asynchronous image preparation; retries keep the identity of their original choices.
const capturedConfigVersions = new WeakMap<SendIntent, ConfigSelectionVersions>();
const submittedConfigs = new Map<string, { sessionId: string; versions: ConfigSelectionVersions; viewVersion: number; modelId: string }>();
const submittedProjectWorkspaces = new Map<string, NonNullable<SessionChatOverrides["runtime_overrides"]>["workspaces"]>();
const modelList = availableModelsCache.items;
const route = useRoute();
const router = useRouter();
const forkAction = createForkAction({
  requestId: () => crypto.randomUUID(),
  fork: sessionApi.fork,
  refresh: async (sessionId) => {
    let items = await sessionsCache.get(true);
    // When a list request already in flight before creation is reused, read it once more so the just-created session is included.
    if (!items.some((item) => item.id === sessionId)) items = await sessionsCache.get(true);
    if (!items.some((item) => item.id === sessionId)) throw new Error(t("chat.newSessionListUnavailable"));
  },
  open: (sessionId, sourceSessionId) => store.currentSessionId === sourceSessionId
    ? router.push({ name: "chat", params: { sessionId } }) : Promise.resolve(),
});
async function forkFrom(checkpointId: string): Promise<void> {
  const sourceSessionId = store.currentSessionId;
  if (!sourceSessionId) return;
  try {
    await forkAction(sourceSessionId, checkpointId);
  } catch (error) {
    ElMessage.error(t("chat.forkFailed", { message: error instanceof Error ? error.message : String(error) }));
  }
}
async function openForkSource(sessionId: string, toSeq: number): Promise<void> {
  const originSessionId = store.currentSessionId;
  try {
    await sessionsCache.get(true);
    if (!sessionsCache.items.value.some((item) => item.id === sessionId)) {
      throw new Error(t("chat.sourceSessionUnavailable"));
    }
    if (store.currentSessionId !== originSessionId) return;
    await router.push({ name: "chat", params: { sessionId }, query: { seq: String(toSeq) } });
  } catch {
    if (store.currentSessionId === originSessionId && sendViewAlive) {
      ElMessage.error({ message: t("chat.sessionOpenFailed"), grouping: true });
    }
  }
}
let inheritedSourceOpening = false;
async function openInheritedSubagent(reference: InheritedSubagentView): Promise<void> {
  const origin = store.currentSessionId;
  const scopeVersion = userScopeVersion();
  const navigationVersion = currentEngineNavigationAttemptVersion(router);
  if (!origin || inheritedSourceOpening) return;
  inheritedSourceOpening = true;
  const current = () => sendViewAlive && userScopeVersion() === scopeVersion && store.currentSessionId === origin
    && currentEngineNavigationAttemptVersion(router) === navigationVersion;
  try {
    const source = await sessionApi.inheritedSubagentSource(origin, reference.sourceSessionId);
    if (!current()) return;
    if (source.status !== "available") {
      ElMessage.error({ message: t("chat.sourceSessionUnavailable"), grouping: true });
      return;
    }
    await router.push({ name: "chat", params: { sessionId: source.session_id }, query: { subagent: reference.agentId } });
  } catch {
    if (current()) ElMessage.error({ message: t("chat.sourceSessionUnavailable"), grouping: true });
  } finally {
    inheritedSourceOpening = false;
  }
}
const searchTarget = computed(() => {
  const { run, item, visit } = route.query;
  if (route.params.sessionId !== store.currentSessionId || typeof run !== "string" || typeof item !== "string") return undefined;
  const offset = Number(route.query.offset), length = Number(route.query.length);
  if (!Number.isSafeInteger(offset) || offset < 0 || !Number.isSafeInteger(length) || length < 1) return undefined;
  return { run, item, visit, offset, length };
});
const focusSeq = computed(() => {
  const value = route.query.seq;
  if (typeof value !== "string" || !/^\d+$/.test(value)) return undefined;
  const seq = Number(value);
  return Number.isSafeInteger(seq) ? seq : undefined;
});

// A URL alone cannot activate private state. Account teardown may remount this view before
// logout navigation finishes; wait for the route guard's current-owner binding to be committed.
watch(
  () => [route.params.sessionId as string | undefined, activeEngineSession.value] as const,
  ([sid]) => {
    const metadata = routeEngineSession(sid);
    if (metadata && store.currentSessionId !== metadata.id) {
      store.restoreSessionWorkspace(metadata);
    }
  },
  { immediate: true },
);

// === Read path (single-connection session sync: entries + live document) ===
async function answerApproval(blockId: string, approved: boolean): Promise<void> {
  const sessionId = store.currentSessionId;
  if (!sessionId) throw new Error(t("chat.sessionClosed"));
  await sessionApi.confirm({
    session_id: sessionId, block_id: blockId,
    response: { kind: "approval", decision: approved ? "approved" : "rejected" },
  });
}

async function confirmEnvironment(blockId: string, values: Record<string, string>) {
  const sessionId = store.currentSessionId;
  if (!sessionId) throw new Error(t("chat.sessionClosed"));
  await sessionApi.confirmEnvironment({ session_id: sessionId, block_id: blockId, values });
}

async function answerQuestion(blockId: string, content: string, outcome: "resolved" | "cancelled"): Promise<void> {
  const sessionId = store.currentSessionId;
  if (!sessionId) throw new Error(t("chat.sessionClosed"));
  await sessionApi.confirm({
    session_id: sessionId, block_id: blockId,
    response: outcome === "resolved"
      ? { kind: "tool_result", outcome, content }
      : { kind: "tool_result", outcome },
  });
}

/**
 * The exposed face of the timeline component: the page's scroll/refresh controls plus the
 * **shared session sync source** (the single owner of this identity's engine timeline + SSE).
 */
type TimelineSourceRef = {
  runningMetrics?: import("../services/timeline/usage").RunningMetrics | null;
  scrollToBottom?: () => void;
  scrollContainer?: HTMLElement | null;
  beginScrollbarScroll?: () => void;
  endScrollbarScroll?: (allowFollow?: boolean) => void;
  refresh?: (options?: { force?: boolean }) => Promise<void>;
  hasSourceAnchor?: (anchor: SideChatSourceAnchorDTO) => boolean;
  locateSourceAnchor?: (anchor: SideChatSourceAnchorDTO, isCurrent?: () => boolean) => Promise<HTMLElement | null>;
  sourceAnchorElement?: (anchor: SideChatSourceAnchorDTO) => HTMLElement | null;
  sourceRevision?: number;
  store?: { state: { nodes: TimelineNode[] } };
} & Record<string, unknown>;
const timelineRef = ref<TimelineSourceRef | null>(null);

/**
 * The page's session data source: **the timeline component's `useSessionSync` instance, and no
 * other**. This page must not create its own sync — a second instance for the same
 * (session, agent) identity would re-send the identical first-page request and hold a
 * parallel engine SSE stream, doubling transport and rev-merging for the same facts.
 *
 * Each exposed ref resolves through `timelineRef`; before the component mounts (or between session
 * remounts) reads are stable empty defaults — the first-screen mask (`bindingLoading`) covers
 * exactly that window, so no chrome surface ever shows the defaults as real data.
 */
function exposedRef<T>(key: string, fallback: T): Ref<T> {
  return computed(() => {
    const value = timelineRef.value?.[key];
    return value === undefined ? fallback : (value as T);
  }) as Ref<T>;
}

const timeline = {
  agent: exposedRef<AgentStatusView | null>("agent", null),
  subagents: exposedRef<SubagentView[]>("subagents", []),
  subagentsAfter: exposedRef<string | null | undefined>("subagentsAfter", undefined),
  pending: exposedRef<PendingView[]>("pending", []),
  inbox: exposedRef<InboxView | null>("inbox", null),
  visibleCompletion: exposedRef<{ sessionId: string; agentId: string; runId: string; rev: number } | null>("visibleCompletion", null),
  loading: exposedRef<boolean>("loading", false),
  loaded: exposedRef<boolean>("loaded", false),
  connected: exposedRef<boolean>("connected", false),
  disconnected: exposedRef<boolean>("disconnected", false),
  readError: exposedRef<TimelineReadError | null>("readError", null),
};
// Permanent read errors and over-budget disconnects: the mask is driven by `disconnected`; this
// only surfaces the closed code as a toast (the old private sync's onReadError behavior).
let sessionOpenFailureNotified = false;
function notifySessionOpenFailure(): void {
  if (!sendViewAlive || sessionOpenFailureNotified) return;
  sessionOpenFailureNotified = true;
  ElMessage.error({ message: t("chat.sessionOpenFailed"), grouping: true });
}
watch(
  () => timeline.readError.value,
  (error) => {
    if (!error) return;
    if (!timeline.loaded.value) notifySessionOpenFailure();
    else if (!error.retryable) ElMessage.error(t("chat.readPathStopped", { code: error.code }));
  },
);
watch([
  () => timeline.visibleCompletion.value, () => timeline.loaded.value,
  () => timeline.loading.value, () => timeline.disconnected.value, () => store.currentSessionId,
], () => {
  const completion = timeline.visibleCompletion.value;
  setViewedCompletion(timeline.loaded.value && !timeline.loading.value && !timeline.disconnected.value
    && completion?.sessionId === store.currentSessionId ? completion : null);
}, { flush: "post", immediate: true });


// === Subagent observation surface (the single owner of the list/focus/stop actions) ===
// All state is owned by the composable: the active and terminal lists are two halves cut from the
// same `docs.subagents` snapshot, and the view only forwards clicks instead of keeping a second
// copy. The two provides (active list / dispatch fact table) are emitted inside the composable —
// tool cards render in their own mount root, so only a provide made here can be injected there.
const {
  activeSubagents,
  finishedSubagents,
  hasMoreSubagents,
  loadingSubagents,
  loadSubagentPage,
  stoppingSubagentIds,
  subagentFocus,
  focusSubagentPanel,
  openSubagentFromCard,
  stopSubagent,
  resetSubagentState,
} = useSubagents({
  currentSessionId: () => store.currentSessionId,
  snapshot: timeline.subagents,
  openingAfter: timeline.subagentsAfter,
  loaded: timeline.loaded,
  revealPanel: () => openSubagentDock(subagentFocus.value),
  notifyError: (message) => ElMessage.error(message),
});

// Subagent stop has exactly one implementation: `useSubagents.stopSubagent` (calling the product
// backend's `POST /api/sessions/subagents/stop`). The list row's stop button and the detail status
// bar's stop both connect to it — the panel only emits events and keeps no second call chain for the
// same action. Failures surface through notifyError above (a backend 501 NOT_IMPLEMENTED, say: the
// published @anywhere-x/engine-sdk has no stopSubagent yet) instead of silently doing nothing.

/** Agent run state (`AgentSnapshot.status`, authoritative on the engine). */
const agentStatus = computed(() => timeline.agent.value?.status ?? "idle");

/** Refresh visible project Git facts when a run settles. */
const agentRunning = computed(() => store.sessionStatus === "running");

/** Syncs the session run state into the store (the sidebar status dot and the input's stop button read it). */
watch(
  () => timeline.agent.value,
  (agent: AgentStatusView | null) => {
    if (!agent) return;
    store.sessionStatus = agent.status === "running" ? "running" : "idle";
    store.isStreaming = agent.status === "running";
    store.currentReplyId = agent.runId;
    const sid = store.currentSessionId;
    // Queued configuration may preview a new location. Only the applied snapshot moves the current directory.
    const appliedWorkspaceList = agent.configRequestId ? submittedProjectWorkspaces.get(agent.configRequestId) : undefined;
    if (appliedWorkspaceList && agent.configRequestId) {
      store.confirmProjectWorkspaceList(appliedWorkspaceList);
      submittedProjectWorkspaces.delete(agent.configRequestId);
    }
    if (agent.appliedWorkspace) store.applyAgentWorkspace(agent.appliedWorkspace, agent.configRequestId);
    else if (store.hasSessionProject && agent.configRequestId) store.setWorkspaceBinding([], "");
    const confirmedRequestId = agent.pendingConfigRequestId ?? agent.configRequestId;
    const submittedConfig = confirmedRequestId ? submittedConfigs.get(confirmedRequestId) : undefined;
    const confirmed = submittedConfig && submittedConfig.sessionId === sid
      && submittedConfig.viewVersion === sendViewVersion;
    if (confirmed && submittedConfig) {
      const modelConfirmed = submittedConfig.versions.model === configSelectionVersions.model;
      const thinkingConfirmed = submittedConfig.versions.thinking === configSelectionVersions.thinking;
      confirmRuntimeBinding({ model: modelConfirmed, thinking: thinkingConfirmed });
      if (modelConfirmed) store.confirmAppliedModel(submittedConfig.sessionId, submittedConfig.modelId);
      if (submittedConfig.versions.permission === configSelectionVersions.permission) permissionTouched = false;
      submittedConfigs.delete(confirmedRequestId!);
    }
    restoreRuntimeModel(agent.model);
    // Preset references and display names remain independent. The product's explicit AI mode
    // has its own structural declaration; arbitrary display names cannot reconstruct permissions.
    // Preserve a new local choice until the engine acknowledges the submitted request.
    if (!permissionTouched) {
      permissionMode.value = permissionSelectionId(agent.permission);
    }
  },
);

/** Context-window ring: keeps the engine-known window; usage stays null when not supplied. */
const contextWindowSnapshot = computed(() =>
  contextSnapshot(timeline.agent.value, store.currentSessionId, currentAgentId.value),
);

/** Task list: engine `AgentSnapshot.todos` (the state vocabulary matches the task panel's four states). */
const taskList = computed<TaskItem[]>(() =>
  (timeline.agent.value?.todos ?? []).map((todo: TodoView): TaskItem => ({
    id: todo.id,
    subject: todo.content,
    state: todo.status satisfies TaskState,
  })),
);

const readErrorText = computed(() => {
  const error = timeline.readError.value;
  return error ? `${error.code} · ${error.message}` : "";
});

/** Scroll entry exposed by the conversation component (provided in the skeleton component's `defineExpose`). */
/** Whether the user left the bottom (the skeleton's follow lock): decides whether the bottom-pin button shows. */
const showScrollButton = ref(false);
function onStickChange(stuck: boolean): void {
  showScrollButton.value = !stuck;
}
function scrollToBottom(): void {
  timelineRef.value?.scrollToBottom?.();
}
/**
 * Agent id of the current session: the other half of session identity.
 *
 * While the session row is missing it waits for the server identity; once present the stream is
 * opened for the (session, agent) pair.
 */
const currentAgentId = computed(() => store.currentSession?.agent_id || "");
const chatInputRef = ref<InstanceType<typeof ChatInput>>();
/** ContextPanel (opened from the input ring): the debug read surface for model/permission/device/working directory/context/journal. */
const contextPanelOpen = ref(false);
/** Minimized state of the floating pending-requests (approval/question) card; expanded by default. */
const pendingRequestsMinimized = ref(false);
const sessionProjectCatalog = computed(() => store.sessionProjectCatalog);
const sessionProjectLabel = computed(() => {
  if (bindingLoading.value) return t("chat.deviceBar.loading");
  if (store.isSessionIndependent) {
    const deviceId = store.currentDeviceId;
    const device = store.deviceCatalog.find(item => item.device_id === deviceId)
      ?? store.managedDevices.find(item => item.device_id === deviceId);
    const name = deviceDisplayName(device, deviceId || t("chat.deviceBar.unknownDevice"));
    return `${name} · ${t("chat.deviceBar.standaloneWorkspace")}`;
  }
  const project = sessionProjectCatalog.value?.items.value.find(item => item.id === store.currentProjectId);
  return project?.title || t("chat.deviceBar.noProject");
});

async function handleReconnect(): Promise<void> {
  await timelineRef.value?.refresh?.();
}

// === Input + attachments ===
function draftKey(sessionId: string): string {
  const item = sessionsCache.items.value.find(candidate => candidate.id === sessionId)
    ?? (activeEngineSession.value?.id === sessionId ? activeEngineSession.value : null);
  const identity = item ? sessionEngineNamespace(item) : null;
  return identity ? engineNamespaceKey(identity, "composer") : `unresolved-session:${sessionId}`;
}
const initialSessionId = store.currentSessionId;
let draftScope = captureDraftScope();
let draftTimer: ReturnType<typeof setTimeout> | null = null;
const inputText = ref(initialSessionId ? (loadDraft(draftKey(initialSessionId), draftScope) ?? "") : "");
const composerDrafts = useComposerDrafts();
const composerDraftTabs = composerDrafts.tabs;
const composerActiveDraftId = composerDrafts.activeId;
// Registered before `usePendingUserImages` registers its own unmount hook, because Vue runs same-type
// hooks in registration order and that composable's hook clears its images. Running first means the
// composer is already marked dead when the clearing re-triggers the auto-save watch (so that watch never
// reaches storage) and the real draft is saved while its images are still in memory. With the old order
// the page saved an image-less draft over the stored one on every unmount, so a pasted or annotated
// screenshot vanished as soon as the user left the session. HomeView relies on the same ordering.
onBeforeUnmount(() => {
  cancelFirstScreenWait?.();
  setViewedCompletion(null);
  persistComposer();
  composerRestoreGeneration++;
  sendViewAlive = false; stopSendScope(); stopDraftScope();
  if (draftTimer) clearTimeout(draftTimer);
  if (store.currentSessionId) saveDraft(draftKey(store.currentSessionId), inputText.value, draftScope);
  // The timeline component unmounts with this page and closes its own sync (the single source).
});
const {
  images: pendingImages,
  addFiles: addPendingImages,
  addAnnotation: addPendingAnnotation,
  remove: removePendingImage,
  clear: clearPendingImages,
  replace: replacePendingImages,
  snapshot: snapshotPendingImages,
} = usePendingUserImages(() => JSON.stringify([store.currentSessionId, composerActiveDraftId.value]));

const savedComposers = new Map<string, ReturnType<typeof composerDrafts.snapshotState>>();
const stopSendScope = onUserScopeReset(() => {
  // Earlier resetters have already cleared media. Keep the last snapshot captured in the old scope.
  savedComposers.clear(); draftVersions.clear(); submittedConfigs.clear(); submittedProjectWorkspaces.clear();
  if (draftTimer) clearTimeout(draftTimer);
  draftTimer = null;
  draftScope = null;
  restoringComposer = true;
  inputText.value = "";
  composerDrafts.reset();
  restoringComposer = false;
});
const stopDraftScope = onUserScopeChange(() => {
  draftScope = captureDraftScope();
  restoringComposer = true;
  const sid = store.currentSessionId;
  composerDrafts.reset(sid ? (loadDraft(draftKey(sid), draftScope) ?? "") : "");
  applyActiveDraftToComposer();
  restoringComposer = false;
  if (sid) void restoreComposer(sid);
});
function bumpDraftVersion(): void {
  if (restoringComposer) return;
  const id = composerActiveDraftId.value;
  draftVersions.set(id, (draftVersions.get(id) ?? 0) + 1);
}
watch([inputText, pendingImages], bumpDraftVersion, { deep: true, flush: "sync" });
watch(() => store.currentSessionId, () => {
  sendViewVersion++;
  submittedConfigs.clear();
  submittedProjectWorkspaces.clear();
  pendingRequestsMinimized.value = false;
}, { flush: "sync" });
watch(() => store.workspaceChoiceVersion, () => { if (!restoringComposer) { selectionVersion.value++; bumpDraftVersion(); } }, { flush: "sync" });
watch(inputText, text => {
  if (restoringComposer) return;
  const retained = new Set(retainAnnotationImages(text, pendingImages.value).map(image => image.id));
  for (const image of [...pendingImages.value]) if (!retained.has(image.id)) removePendingImage(image.id);
}, { flush: "sync" });
const pendingImagePreviews = computed(() => pendingImages.value.filter(image => !image.annotation).map((image, index) => ({
  id: image.id || `${image.location?.deviceId || "image"}:${image.location?.path || index}`,
  name: image.name || t("chat.imageFallbackName", { n: index + 1 }),
  error: image.restoreError,
  src: image.previewUrl || toGalleryItems([image])[0]?.src || "",
})).filter((image) => image.src || image.error));

let composerRestoreGeneration = 0;
let loadingComposerSession: string | null = null;
let composerLoadCheckpoint: { sid: string; capture: ReturnType<typeof createComposerRestoreCheckpoint>["capture"] } | null = null;
function persistComposer(): void {
  const sid = store.currentSessionId;
  if (!sid || !draftScope || draftScope.generation !== userScopeVersion()) return;
  composerDrafts.commitActive(currentComposerSnapshot());
  savedComposers.set(sid, composerDrafts.snapshotState());
  if (loadingComposerSession === sid) {
    composerLoadCheckpoint?.capture(composerDrafts.snapshotState());
    return;
  }
  void saveComposerDraftState(draftKey(sid), composerDrafts.snapshotState(), draftScope)
    .then(saved => { if (!saved) reportDraftError(new Error(t("chat.draftSaveFailed"))); }).catch(reportDraftError);
}
function reportDraftError(error: unknown): void {
  if (sendViewAlive) ElMessage.error(error instanceof Error ? error.message : String(error));
}
async function restoreComposer(sid: string): Promise<void> {
  const token = ++composerRestoreGeneration;
  loadingComposerSession = sid;
  const scope = draftScope;
  const media = new Map<string, Promise<StoredUserImage>>();
  const checkpoint = createComposerRestoreCheckpoint(
    state => mergeDetachedComposerDraftState(draftKey(sid), state, scope),
    async state => {
      for (const draft of state.drafts) draft.images = await Promise.all(draft.images.map(image => {
        if (image.draftRef || !image.data) return image;
        const key = JSON.stringify([image.id, image.data]);
        let prepared = media.get(key);
        if (!prepared) { prepared = draftImages.save(image); media.set(key, prepared); }
        return prepared;
      }));
      return state;
    },
  );
  composerLoadCheckpoint = { sid, capture: checkpoint.capture };
  const version = draftVersions.get(composerActiveDraftId.value) ?? 0;
  const activeId = composerActiveDraftId.value;
  const choices = selectionVersion.value;
  let loaded = false;
  try {
    const state = await loadComposerDraftState(draftKey(sid), scope);
    loaded = true;
    if (!sendViewAlive || token !== composerRestoreGeneration || sid !== store.currentSessionId
      || scope?.generation !== draftScope?.generation) {
      if (!await checkpoint.finish(state) && scope?.generation === draftScope?.generation) reportDraftError(new Error(t("chat.draftSaveFailed")));
      return;
    }
    if (state) {
      const edited = activeId !== composerActiveDraftId.value || version !== (draftVersions.get(activeId) ?? 0)
        || choices !== selectionVersion.value;
      if (edited) {
        composerDrafts.commitActive(currentComposerSnapshot());
        const merged = mergeComposerDraftState(state, composerDrafts.snapshotState());
        state.drafts = merged.drafts;
        state.activeId = merged.activeId;
      }
      restoringComposer = true;
      composerDrafts.restoreState(state);
      applyActiveDraftToComposer();
      restoringComposer = false;
      acknowledgeComposerDraftState(draftKey(sid), state, scope);
    }
  } catch (error) {
    if (!sendViewAlive || sid !== store.currentSessionId || scope?.generation !== draftScope?.generation) {
      await checkpoint.finish(null);
    } else reportDraftError(error);
  }
  finally {
    if (token === composerRestoreGeneration) {
      composerLoadCheckpoint = null;
      loadingComposerSession = null;
      if (loaded && sid === store.currentSessionId) persistComposer();
    }
  }
}
watch([inputText, pendingImages], () => {
  const sid = store.currentSessionId;
  if (!sid || restoringComposer || draftScope?.generation !== userScopeVersion()) return;
  composerDrafts.commitActive(currentComposerSnapshot());
  if (draftTimer) clearTimeout(draftTimer);
  if (loadingComposerSession === sid) {
    composerLoadCheckpoint?.capture(composerDrafts.snapshotState());
    return;
  }
  const scope = draftScope;
  const state = composerDrafts.snapshotState();
  draftTimer = setTimeout(() => {
    if (sendViewAlive) {
      saveDraft(draftKey(sid), state.drafts.find(draft => draft.id === state.activeId)?.text ?? "", scope);
      void saveComposerDraftState(draftKey(sid), state, scope)
        .then(saved => { if (!saved && scope?.generation === draftScope?.generation) reportDraftError(new Error(t("chat.draftSaveFailed"))); }).catch(reportDraftError);
    }
  }, 500);
}, { deep: true, flush: "sync" });

// === Panels and layout ===
const chatSplitPanes: PaneConfig[] = [
  { id: "chat", flex: true, min: 420 },
  { id: "workspace", default: 360, min: 240, collapsible: true, defaultCollapsed: true, stableWhenCollapsed: true },
];
const workspaceSplitStorageKey = computed(() =>
  `anywhere.chat.workspace-split.v2.${dockScope.value ?? JSON.stringify(["pending", userScopeVersion(), store.currentSessionId])}`,
);
// Until this scope's layout is read (or explicitly opened), never inherit another session's expansion.
const workspaceCollapseState = ref<{ storageKey: string; ids: string[] }>({ storageKey: "", ids: ["workspace"] });
const workspaceCollapsedIds = computed({
  get: () => workspaceCollapseState.value.storageKey === workspaceSplitStorageKey.value
    ? workspaceCollapseState.value.ids : ["workspace"],
  set: (ids: string[]) => { workspaceCollapseState.value = { storageKey: workspaceSplitStorageKey.value, ids }; },
});
const workspaceCollapsed = computed({
  get: () => workspaceCollapsedIds.value.includes("workspace"),
  set: (v: boolean) => {
    workspaceCollapsedIds.value = v ? ["workspace"] : [];
  },
});
const chatMainEl = ref<HTMLElement | null>(null);
const inputAreaEl = ref<HTMLElement | null>(null);

/** First-screen timeline in flight: while true the message area is covered (removed as soon as the data is complete). */
const bindingLoading = ref(true);
/** Only task details expand inline; background processes have their own right-side tab. */
const openPanel = ref<"tasks" | null>(null);

// One session-wide registry includes processes from every agent, even unopened subagent details.
// The observer stays subscribed for the whole session so a background start
// appears in the composer chip within milliseconds of its commit, without
// waiting for the dock panel to open or the 5 s poll to fire.
const sessionProcesses = useSessionProcesses(
  computed(() => store.currentSessionId),
  computed(() => Boolean(store.currentSession?.agent_id)),
  computed(() => Boolean(store.currentSession?.agent_id)),
);
const stoppingProcessKeys = ref<string[]>([]);
const processStopErrors = ref<Record<string, string>>({});
let processStopGeneration = 0;
function clearProcessStops(): void {
  processStopGeneration++;
  stoppingProcessKeys.value = [];
  processStopErrors.value = {};
}
watch(() => store.currentSessionId, clearProcessStops, { flush: "sync" });
const stopProcessScopeReset = onUserScopeReset(clearProcessStops);
const stopProcessEngineChange = onEngineSelectionChange(clearProcessStops);
onBeforeUnmount(() => {
  clearProcessStops();
  stopProcessScopeReset();
  stopProcessEngineChange();
});
function processStopKey(sessionId: string, process: SessionProcessItem): string {
  return JSON.stringify([sessionId, process.agent_id, process.device_id, process.process_id, process.call_id ?? ""]);
}
async function stopBackgroundProcess(process: SessionProcessItem): Promise<void> {
  const sessionId = store.currentSessionId;
  if (!sessionId || !sendViewAlive || !process.active || process.state !== "running" || !process.registered
    || !process.call_id?.trim()) return;
  const key = processStopKey(sessionId, process);
  const currentProcess = sessionProcesses.items.value.find(item => processStopKey(sessionId, item) === key);
  if (!currentProcess?.active || currentProcess.state !== "running" || !currentProcess.registered
    || !currentProcess.call_id?.trim() || stoppingProcessKeys.value.includes(key)) return;

  const generation = processStopGeneration;
  const scopeVersion = userScopeVersion();
  const current = () => sendViewAlive && store.currentSessionId === sessionId
    && processStopGeneration === generation && userScopeVersion() === scopeVersion;
  // Reserve synchronously before starting the request so repeated clicks cannot send another stop.
  stoppingProcessKeys.value = [...stoppingProcessKeys.value, key];
  const errors = { ...processStopErrors.value };
  delete errors[key];
  processStopErrors.value = errors;
  try {
    await sessionApi.stopProcess(sessionId, currentProcess.process_id, currentProcess.agent_id, currentProcess.call_id);
    if (current()) await sessionProcesses.refresh();
  } catch (error) {
    if (current()) {
      processStopErrors.value = { ...processStopErrors.value, [key]: error instanceof Error ? error.message : String(error) };
    }
  } finally {
    if (current()) stoppingProcessKeys.value = stoppingProcessKeys.value.filter(item => item !== key);
  }
}
// Chips show only their own agent; children filter the same shared active projection.
const activeProcesses = computed(() => sessionProcesses.activeItems.value.filter(
  process => process.agent_id === store.currentSession?.agent_id,
));
provide(ACTIVE_SESSION_PROCESSES_KEY, sessionProcesses.activeItems);
const processAgentLabels = computed(() => Object.fromEntries(
  timeline.subagents.value.map(agent => [agent.agentId, agent.label || agent.name || agent.agentId]),
));
let processFocusSequence = 0;
const processListRequest = ref(0);
const subagentListRequest = ref(0);
function openProcessesPanel(): void {
  processListRequest.value++;
  openDockContent({ kind: "processes" });
  void sessionProcesses.refresh();
}
function openProcessPanel(process: ActiveProcessItem): void {
  openDockContent({ kind: "processes", focus: { process: { ...process }, seq: ++processFocusSequence } });
  void sessionProcesses.refresh();
}
function openSubagentDock(focus: SubagentFocusRequest | null): void {
  if (!focus) subagentListRequest.value++;
  openDockContent({ kind: "subagents", ...(focus ? { focus } : {}) });
}
function openProcessAgent(agentId: string): void {
  const active = activeSubagents.value.find(agent => agent.child_agent_id === agentId);
  const finished = finishedSubagents.value.find(agent => agent.childAgentId === agentId);
  const info = active ? toSubagentInfo(active) : finished ? finishedToSubagentInfo(finished) : null;
  if (!info) {
    focusSubagentPanel();
    return;
  }
  focusSubagentPanel({
    childAgentId: agentId,
    toolCallId: active?.tool_call_id ?? "",
    task: info.task,
    mode: info.mode,
    agentLabel: info.agentLabel || agentId,
    agentKind: info.agentKind,
    status: info.status,
    result: info.result,
  });
}

async function renameSession() {
  const sessionId = store.currentSessionId;
  if (!sessionId) return;
  try {
    const r = await ElMessageBox.prompt(t("chat.renamePrompt"), t("chat.renameTitle"), {
      inputValue: store.currentSession?.title || "",
      inputPlaceholder: t("chat.renamePlaceholder"),
      inputValidator: (v) => Boolean(v && v.trim()) || t("chat.renameEmpty"),
      confirmButtonText: t("chat.renameSave"),
      cancelButtonText: t("common.cancel"),
      customClass: "anywhere-rename-box",
    });
    const title = (r.value || "").trim();
    if (!title) return;
    await store.updateSession(sessionId, { title });
    ElMessage.success(t("chat.renamed"));
  } catch (err) {
    if (err instanceof Error && err.message) ElMessage.error(err.message);
  }
}

const dockScope = computed(() => {
  const session = store.currentSession;
  const identity = session ? sessionEngineNamespace(session) : null;
  return identity ? JSON.stringify([identity.owner_user_id, identity.connection_id, identity.product_id, identity.product_session_id]) : null;
});
// A restored file panel can carry a device the product directory does not know: older engines stamped their internal local
// identity (`engine-local-<sha256>`) onto tool results, and opening such a file persisted it. The directory is the authority
// only once it has loaded: while it is empty (still loading, or just cleared by an account/connection switch) a
// not-yet-listed remote device must not be rewritten, so the board is left untouched until the next read.
const workbench = useWorkbenchPanels(() => dockScope.value, {
  resolveDevice: (deviceId) => store.deviceCatalog.length > 0 && !store.deviceCatalog.some(item => item.device_id === deviceId)
    && store.currentDeviceId ? store.currentDeviceId : null,
  directoryReady: () => store.deviceCatalog.length > 0,
});
const activeDockTab = computed({
  get: () => workbench.activeId.value,
  set: (id: string) => { dockActivityRevision++; workbench.activeId.value = id; },
});
const dockPanelRefs = new Map<string, { beforeClose?: () => Promise<boolean> }>();
const closingDockPanels = reactive(new Set<string>());
const dockRefSetters = new Map<string, (value: unknown) => void>();
const dockScopeEpoch = ref(0);
let dockActivityRevision = 0;
// Synchronous and monotonic: A → B → A is a different visit even within one tick.
watch(dockScope, () => { dockScopeEpoch.value++; }, { flush: "sync" });
watch([dockScope, workbench.activeId, workspaceCollapsed], () => { dockActivityRevision++; }, { flush: "sync" });
function captureDockScope(): () => boolean {
  const scope = dockScope.value, epoch = dockScopeEpoch.value, ownerVersion = userScopeVersion();
  return () => sendViewAlive && !!scope && epoch === dockScopeEpoch.value && ownerVersion === userScopeVersion()
    && dockScope.value === scope && workbench.scope.value === scope;
}
function dockPanelExists(panel: WorkbenchPanel): boolean {
  return workbench.panels.value.some(current => current.id === panel.id && current.kind === panel.kind
    && workbenchResourceKey(current) === workbenchResourceKey(panel)
    && (current.kind !== "browser" || panel.kind !== "browser" || current.guestId === panel.guestId));
}
function dockInstanceId(id: string): string { return `${dockScope.value ?? ""}:${id}`; }
function captureSideChatWorkbench(id: string) {
  const ownsScope = captureDockScope();
  const isCurrent = () => ownsScope() && workbench.panels.value.some(panel => panel.id === id && panel.kind === "side-chat");
  return {
    isCurrent,
    bind(binding: WorkbenchSideChatBinding) { if (isCurrent()) workbench.bindSideChat(id, binding); },
  };
}

// The side panel copies these ordinary composer choices once when opened, then owns its choices.
const sideChatInitialChoices = computed<SessionChatOverrides>(() => ({
  ...(selectedModelId.value ? { model_id: selectedModelId.value } : {}),
  ...(thinkingMode.value ? { thinking: thinkingMode.value } : {}),
  runtime_overrides: {
    ...(store.currentWorkspaceBinding ?? {}),
    ...(permissionMode.value ? { permission: permissionForGroup(permissionMode.value) } : {}),
  },
}));
const sideChatConnection = shallowRef<{ panelId: string; from: HTMLElement; anchor: SideChatSourceAnchorDTO } | null>(null);
const sideChatConnectionFading = ref(false);
let sideChatSourceRequestVersion = 0;
let sideChatConnectionTimer: number | null = null;
let sideChatConnectionFadeTimer: number | null = null;
function clearSideChatConnectionTimers(): void {
  if (sideChatConnectionTimer !== null) window.clearTimeout(sideChatConnectionTimer);
  if (sideChatConnectionFadeTimer !== null) window.clearTimeout(sideChatConnectionFadeTimer);
  sideChatConnectionTimer = sideChatConnectionFadeTimer = null;
}
function hideSideChatConnection(): void {
  clearSideChatConnectionTimers();
  sideChatConnection.value = null;
  sideChatConnectionFading.value = false;
}
function clearSideChatConnection(): void {
  sideChatSourceRequestVersion++;
  hideSideChatConnection();
}
function resetSideChatConnectionTimer(requestVersion: number): void {
  clearSideChatConnectionTimers();
  sideChatConnectionFading.value = false;
  const connection = sideChatConnection.value;
  if (!connection) return;
  sideChatConnectionTimer = window.setTimeout(() => {
    if (requestVersion !== sideChatSourceRequestVersion || sideChatConnection.value !== connection) return;
    sideChatConnectionTimer = null;
    sideChatConnectionFading.value = true;
    sideChatConnectionFadeTimer = window.setTimeout(() => {
      if (requestVersion === sideChatSourceRequestVersion && sideChatConnection.value === connection) clearSideChatConnection();
    }, 400);
  }, 3000);
}
function sideChatSourceAvailable(panel: WorkbenchPanel): boolean {
  // The timeline owns the source; its revision is only a render invalidation, never an inferred fact.
  void timelineRef.value?.sourceRevision;
  void timeline.agent.value?.rev;
  if (panel.kind !== "side-chat" || !panel.sourceAnchor || !timeline.loaded.value
    || panel.sourceSessionId !== store.currentSessionId || panel.sourceAgentId !== currentAgentId.value
    || panel.sourceAnchor.session_id !== panel.sourceSessionId || panel.sourceAnchor.agent_id !== panel.sourceAgentId) return false;
  return timelineRef.value?.hasSourceAnchor?.(panel.sourceAnchor) ?? false;
}
function updateSideChatSourceAnchor(id: string, sourceAnchor: SideChatSourceAnchorDTO | undefined): void {
  const panel = workbench.panels.value.find(item => item.id === id);
  if (!sourceAnchor || panel?.kind !== "side-chat" || !panel.sessionId || !panel.agentId) return;
  workbench.bindSideChat(id, { sessionId: panel.sessionId, agentId: panel.agentId, sourceAnchor });
}
async function locateSideChatSource(panel: WorkbenchPanel, from: HTMLElement): Promise<void> {
  const ownsScope = captureDockScope();
  if (!ownsScope() || panel.kind !== "side-chat" || workbench.activeId.value !== panel.id || workspaceCollapsed.value || !from.isConnected) return;
  const requestVersion = ++sideChatSourceRequestVersion;
  const anchor = panel.sourceAnchor, sourceTimeline = timelineRef.value;
  const current = () => requestVersion === sideChatSourceRequestVersion && ownsScope()
    && dockPanelExists(panel) && workbench.activeId.value === panel.id && !workspaceCollapsed.value && from.isConnected
    && timelineRef.value === sourceTimeline && workbench.panels.value.some(item => item.id === panel.id
      && item.kind === "side-chat" && item.sourceAnchor === anchor);
  if (!anchor) {
    clearSideChatConnection();
    ElMessage.info(t("chat.sideChat.sourceUnavailable"));
    return;
  }
  // Keep a repeated click visible while positioning; its fresh three seconds start after success.
  clearSideChatConnectionTimers();
  sideChatConnectionFading.value = false;
  let target: HTMLElement | null | undefined;
  // The locator must check this lease before expansion/scrolling, not only before drawing the link.
  try { target = await sourceTimeline?.locateSourceAnchor?.(anchor, current); } catch { target = null; }
  if (!current()) return;
  const livePanel = workbench.panels.value.find(item => item.id === panel.id);
  if (!target || livePanel?.kind !== "side-chat" || livePanel.sourceAnchor !== anchor || !sideChatSourceAvailable(livePanel)) {
    clearSideChatConnection();
    ElMessage.info(t("chat.sideChat.sourceUnavailable"));
    return;
  }
  sideChatConnection.value = { panelId: panel.id, from, anchor };
  resetSideChatConnectionTimer(requestVersion);
}
const sideChatConnectorTarget = computed(() => {
  const connection = sideChatConnection.value;
  void timelineRef.value?.sourceRevision;
  void timeline.agent.value?.rev;
  if (!connection || workspaceCollapsed.value || connection.panelId !== workbench.activeId.value) return null;
  const panel = workbench.panels.value.find(item => item.id === connection.panelId);
  if (panel?.kind !== "side-chat" || panel.sourceAnchor !== connection.anchor || !sideChatSourceAvailable(panel)) return null;
  return timelineRef.value?.sourceAnchorElement?.(connection.anchor) ?? null;
});
watch([dockScope, workbench.scope, workbench.activeId, workspaceCollapsed], clearSideChatConnection, { flush: "sync" });
// A removed card can redirect to a folded neighbour during an active locate. Hide the old
// geometry without revoking that click; actual scope/tab changes still cancel its lease.
watch(sideChatConnectorTarget, target => { if (!target) hideSideChatConnection(); }, { flush: "post" });
onBeforeUnmount(clearSideChatConnection);

function dockPanelRefFor(id: string): (value: unknown) => void {
  // Capture the rendering scope. A previous session's unmount cannot clear the new session's handle.
  const key = dockInstanceId(id);
  let setter = dockRefSetters.get(key);
  if (!setter) {
    setter = value => {
      if (value) dockPanelRefs.set(key, value as { beforeClose?: () => Promise<boolean> });
      else { dockPanelRefs.delete(key); dockRefSetters.delete(key); }
    };
    dockRefSetters.set(key, setter);
  }
  return setter;
}
function updateDockTitle(id: string, title: string): void {
  const panel = workbench.panels.value.find(item => item.id === id);
  // Inner file names belong to FileTabs; the outer viewer always keeps its own UI label.
  if (panel?.kind === "files") return;
  workbench.title(id, title);
}
async function renameDockPanel(id: string): Promise<void> {
  const panel = workbench.panels.value.find(item => item.id === id);
  const ownsScope = captureDockScope();
  if (!panel || !ownsScope()) return;
  workbench.cancelRestore();
  try {
    const result = await ElMessageBox.prompt(t("chat.dockRenamePrompt"), t("chat.dockRenameTab"), {
      inputValue: dockPanels.value.find(item => item.id === id)?.title || t("chat.dockFileViewer"),
      inputValidator: value => !!value?.trim() || t("chat.dockRenameEmpty"),
      confirmButtonText: t("chat.renameSave"), cancelButtonText: t("common.cancel"),
    });
    if (ownsScope() && dockPanelExists(panel)) workbench.rename(id, result.value);
  } catch { /* A cancelled label edit leaves the resource and its draft untouched. */ }
}
function openDockContent(content: WorkbenchPanelContent, title?: string): void {
  if (!dockScope.value) return;
  workbench.open(content, { title });
  workspaceCollapsed.value = false;
}
async function openBrowserLink(request: { sessionId: string; url: string }): Promise<void> {
  const ownsScope = captureDockScope();
  if (!ownsScope() || request.sessionId !== store.currentSessionId || !isDesktop.value || !browserEnabled.value) return;
  workbench.cancelRestore();
  const activity = ++dockActivityRevision;
  const tab = await createBrowserTab(request.sessionId, request.url);
  // A late page creation may update its own session, but must not steal a newer selection or another session's dock.
  if (!tab || !ownsScope() || activity !== dockActivityRevision || !browserEnabled.value || !isDesktop.value) return;
  openDockContent({ kind: "browser", tabId: tab.tabId, guestId: tab.guestId });
}
function reorderDockPanels(request: { scopeKey: string; sourceId: string; targetId: string }): void {
  if (!captureDockScope()() || request.scopeKey !== dockScope.value) return;
  workbench.move(request.sourceId, request.targetId);
}
function dockFileLocation(): WorkbenchFileTarget | undefined {
  const deviceId = store.currentDeviceId, path = store.currentWorkspace;
  return deviceId && path ? { deviceId, path, isDir: true } : undefined;
}
function openFilePanel(target: WorkbenchFileTarget): void {
  if (!captureDockScope()() || !target.deviceId || !target.path) return;
  dockActivityRevision++;
  if (workbench.openFile(target, { location: dockFileLocation() })) workspaceCollapsed.value = false;
}
function dockSourceExists(sourceId: string | undefined, scope: string | null): boolean {
  return !!scope && dockScope.value === scope && workbench.scope.value === scope
    && (!sourceId || workbench.panels.value.some(panel => panel.id === sourceId && panel.kind === "new"));
}
function ensureDockTab(): void {
  if (workspaceCollapsed.value || !dockSourceExists(undefined, dockScope.value)) return;
  workbench.ensurePanel();
}
// The splitter restores collapse state after mount. Wait for the matching authorized board before writing.
watch([workspaceCollapsed, dockScope, workbench.scope], ensureDockTab, { immediate: true, flush: "post" });
// Main-driven closes also pass here; a scope change must never inherit the previous board's count.
watch(() => ({ scope: dockScope.value, boardScope: workbench.scope.value, count: workbench.panels.value.length }), (next, previous) => {
  if (next.scope && next.scope === next.boardScope && next.scope === previous?.scope
    && next.boardScope === previous.boardScope && previous.count > 0 && next.count === 0) workspaceCollapsed.value = true;
}, { flush: "sync" });
async function createDockPanel(kind: string, sourceId?: string): Promise<void> {
  const scope = dockScope.value;
  const ownsScope = captureDockScope();
  if (!ownsScope() || !dockSourceExists(sourceId, scope)) return;
  workbench.cancelRestore();
  if (kind === "new") {
    workbench.open({ kind: "new" });
    workspaceCollapsed.value = false;
    return;
  }
  if (kind === "side-chat") {
    const sourceSessionId = store.currentSessionId, sourceAgentId = currentAgentId.value;
    if (!sourceSessionId || !sourceAgentId) return;
    dockActivityRevision++;
    workbench.open({ kind: "side-chat", sourceSessionId, sourceAgentId }, { duplicate: true, replaceId: sourceId });
    workspaceCollapsed.value = false;
    return;
  }
  if (kind === "browser") {
    const sid = store.currentSessionId;
    if (!sid || !isDesktop.value || !browserEnabled.value) return;
    const activity = ++dockActivityRevision;
    const tab = await createBrowserTab(sid);
    // Main may retain the real page in the background; an obsolete view must never activate it.
    if (tab && ownsScope() && activity === dockActivityRevision && dockSourceExists(sourceId, scope)) {
      workbench.open({ kind: "browser", tabId: tab.tabId, guestId: tab.guestId }, { replaceId: sourceId });
      workspaceCollapsed.value = false;
    }
    return;
  }
  if (kind !== "files" && kind !== "terminal" && kind !== "subagents" && kind !== "processes") return;
  // Replacing the selected New tab keeps its ID, but still supersedes pending link focus.
  dockActivityRevision++;
  workbench.open(kind === "files" ? { kind, location: dockFileLocation() } : { kind },
    { duplicate: kind === "files" || kind === "terminal", replaceId: sourceId });
  if (kind === "subagents") subagentListRequest.value++;
  if (kind === "processes") { processListRequest.value++; void sessionProcesses.refresh(); }
  workspaceCollapsed.value = false;
}
const dockClosePending = ref(false);
async function closeDockPanel(id: string, canClose: () => boolean = () => true): Promise<boolean> {
  const panel = workbench.panels.value.find(item => item.id === id);
  const ownsScope = captureDockScope();
  const key = dockInstanceId(id);
  if (!panel || !ownsScope() || !canClose() || closingDockPanels.has(key)) return false;
  workbench.cancelRestore();
  const current = () => ownsScope() && canClose() && dockPanelExists(panel);
  const removed = () => ownsScope() && canClose() && !workbench.panels.value.some(item => item.id === id);
  closingDockPanels.add(key);
  try {
    // Explicit close temporarily mounts a detached panel to run its existing guard.
    const needsGuard = panel.kind === "files" || panel.kind === "side-chat";
    if (needsGuard && !dockPanelRefs.has(key)) await nextTick();
    if (!current()) return removed();
    const beforeClose = dockPanelRefs.get(key)?.beforeClose;
    if (needsGuard && !beforeClose) return false;
    if (beforeClose && !await beforeClose()) return false;
    if (!current()) return removed();
    if (panel.kind === "browser") {
      const sid = store.currentSessionId;
      if (!sid || !await closeBrowserTab(sid, panel.tabId)) return false;
      // Main can remove the projection before its close ACK reaches this renderer.
      if (!current()) return removed();
    }
    workbench.close(id);
    dockPanelRefs.delete(key);
    return true;
  } catch (error) {
    if (current()) ElMessage.error(error instanceof Error ? error.message : String(error));
    return false;
  } finally { closingDockPanels.delete(key); }
}
async function closeDockPanels(request: { scopeKey: string; scopeEpoch: number; sourceId: string; mode: 'current' | 'right' | 'others' }): Promise<boolean> {
  const ownsScope = captureDockScope();
  if (dockClosePending.value || request.scopeKey !== dockScope.value || request.scopeEpoch !== dockScopeEpoch.value || !ownsScope()) return false;
  const panels = workbench.panels.value;
  const sourceIndex = panels.findIndex(panel => panel.id === request.sourceId);
  if (sourceIndex < 0 || !['current', 'right', 'others'].includes(request.mode)) return false;
  // Freeze visible order and stable resource identities when the command is chosen, never after an await.
  const targets = (request.mode === 'current' ? [panels[sourceIndex]!]
    : request.mode === 'right' ? panels.slice(sourceIndex + 1) : panels.filter(panel => panel.id !== request.sourceId))
    .map(panel => ({ ...panel }));
  const removedIds = new Set<string>(), replacedIds = new Set<string>();
  const stop = watch(workbench.panels, () => {
    for (const target of targets) {
      const live = workbench.panels.value.find(panel => panel.id === target.id);
      if (!live) removedIds.add(target.id);
      else if (removedIds.has(target.id) || !dockPanelExists(target)) replacedIds.add(target.id);
    }
  }, { flush: 'sync' });
  dockClosePending.value = true;
  try {
    for (const target of targets) {
      if (!ownsScope() || replacedIds.has(target.id)) return false;
      // A Main-driven removal is already complete; a reused id is never treated as the old resource.
      if (!workbench.panels.value.some(panel => panel.id === target.id)) continue;
      if (!dockPanelExists(target) || !await closeDockPanel(target.id, () => ownsScope() && !replacedIds.has(target.id))) return false;
    }
    return ownsScope();
  } finally {
    stop();
    dockClosePending.value = false;
  }
}
// The navigation guard has resolved both identities before the host becomes active.
watch([() => route.meta.sideChatBinding, () => store.currentSessionId, currentAgentId, workbench.scope], () => {
  const side = route.meta.sideChatBinding as { sessionId: string; agentId: string; hostId: string } | undefined;
  if (!side || side.hostId !== store.currentSessionId || side.hostId !== route.params.sessionId
    || !currentAgentId.value || !workbench.scope.value || workbench.scope.value !== dockScope.value) return;
  const panel = workbench.panels.value.find(item => item.kind === "side-chat" && item.sessionId === side.sessionId);
  if (panel) activeDockTab.value = panel.id;
  else workbench.open({ kind: "side-chat", sourceSessionId: side.hostId, sourceAgentId: currentAgentId.value,
    sessionId: side.sessionId, agentId: side.agentId });
  workspaceCollapsed.value = false;
}, { immediate: true, flush: "post" });
let appliedSubagentRouteFocus = "";
watch([
  () => route.params.sessionId,
  () => route.query.subagent,
  () => route.query.visit,
  () => store.currentSessionId,
  () => timeline.loaded.value,
  () => timeline.subagents.value,
], () => {
  const sessionId = route.params.sessionId;
  const childId = route.query.subagent;
  if (typeof sessionId !== "string" || sessionId !== store.currentSessionId || typeof childId !== "string" || !childId || !timeline.loaded.value) return;
  const key = JSON.stringify([sessionId, childId, route.query.visit]);
  if (appliedSubagentRouteFocus === key) return;
  // Only the destination's own current directory can authorize mounting its child observation surface.
  if (!timeline.subagents.value.some(row => row.agentId === childId)) return;
  appliedSubagentRouteFocus = key;
  openProcessAgent(childId);
}, { flush: "post" });
const isDesktop = computed(() => typeof window !== "undefined" && !!window.anywhereDesktop);
const projectCatalogReady = ref(false);
const projectCatalogError = ref("");
async function loadSessionProjectWorkspaces(force = false) {
  const projectId = store.currentProjectId;
  const catalog = sessionProjectCatalog.value;
  const sessionId = store.currentSessionId;
  const ownerVersion = userScopeVersion();
  if (!projectId || !catalog) return;
  const current = () => sendViewAlive && store.currentSessionId === sessionId
    && ownerVersion === userScopeVersion() && projectId === store.currentProjectId && catalog === sessionProjectCatalog.value;
  projectCatalogError.value = "";
  try {
    const items = await catalog.get(force);
    if (!current()) return;
    projectCatalogReady.value = true;
    return items.find(project => project.id === projectId);
  } catch (error) {
    if (current() && (error as Error)?.name !== "AbortError") {
      projectCatalogError.value = `${t("chat.deviceBar.projectLoadFailed")}: ${error instanceof Error ? error.message : String(error)}`;
    }
  }
}
watch([() => store.currentSessionId, () => store.currentProjectId, sessionProjectCatalog], () => {
  projectCatalogReady.value = false;
  projectCatalogError.value = "";
  void loadSessionProjectWorkspaces();
}, { immediate: true });
const projectWorkspacesError = computed(() => !store.currentProjectId ? "" : projectCatalogError.value
  || (projectCatalogReady.value && !store.sessionWorkspaceProject ? t("chat.deviceBar.projectLoadFailed") : ""));
const projectWorkspacesLoading = computed(() => bindingLoading.value || (!!store.currentProjectId
  && (sessionProjectCatalog.value?.loading.value || (!projectCatalogReady.value && !projectWorkspacesError.value))));
const projectDirectories = computed(() => {
  if (bindingLoading.value) return undefined;
  if (store.isSessionIndependent) return standaloneDirectories.value;
  if (!store.currentProjectId || !sessionProjectCatalog.value) return undefined;
  return {
    key: JSON.stringify([userScopeVersion(), store.currentSessionId, store.currentProjectId]),
    kind: "project" as const,
    items: store.sessionWorkspaceProject?.workspaces ?? [],
    loading: !store.sessionWorkspaceProject && projectWorkspacesLoading.value,
    error: store.sessionWorkspaceProject ? "" : projectWorkspacesError.value,
    busy: agentRunning.value,
  };
});
/** A standalone session still runs in one device directory; the product allocates it, so it is shown, never picked. */
const standaloneDirectories = computed(() => {
  const active = store.sessionWorkspaces.find(workspace => workspace.id === store.currentWorkspaceId)
    ?? store.sessionWorkspaces[0];
  const items = active?.id && active.device_id && active.path
    ? [{ id: active.id, device_id: active.device_id, path: active.path, name: active.name || "" }]
    : [];
  return {
    key: JSON.stringify([userScopeVersion(), store.currentSessionId, "standalone", items[0]?.id ?? ""]),
    kind: "standalone" as const,
    items,
    loading: false,
    error: "",
    busy: agentRunning.value,
  };
});
const terminalWorkspaces = computed(() => {
  if (projectWorkspacesLoading.value || projectWorkspacesError.value) return [];
  return store.workspaceChoices.flatMap(workspace => {
    const { id, device_id, path, name } = workspace;
    return typeof id === "string" && id && typeof device_id === "string" && device_id && typeof path === "string" && path
      ? [{ id, device_id, path, ...(typeof name === "string" ? { name } : {}) }] : [];
  });
});
const dockCreateOptions = computed(() => [
  { id: "files", title: t("chat.dockFiles"), icon: "files" },
  { id: "side-chat", title: t("chat.sideChat.title"), icon: "side-chat" },
  { id: "subagents", title: t("chat.dockSubagents"), icon: "agent" },
  { id: "processes", title: t("chat.dockProcesses"), icon: "process" },
  { id: "terminal", title: t("chat.dockTerminal"), icon: "terminal" },
  ...(isDesktop.value && browserEnabled.value ? [{ id: "browser", title: t("chat.dockBrowser"), icon: "browser" }] : []),
]);
useSideChatTabs(workbench.panels, refreshSessionStatus);
const dockPanels = computed(() => workbench.panels.value.map(panel => {
  const side = panel.kind === "side-chat" && panel.sessionId ? sideChatTabs.get(panel.sessionId) : undefined;
  const option = dockCreateOptions.value.find(item => item.id === panel.kind);
  const fallback = panel.kind === "new" ? t("chat.dockNewTabTitle")
    : panel.kind === "files" ? t("chat.dockFileViewer") : option?.title || panel.kind;
  const browserTab = panel.kind === "browser"
    ? browserTabs.value.find(tab => tab.tabId === panel.tabId)
    : undefined;
  const stable = panel.kind === "terminal" || panel.kind === "processes"
    || ((panel.kind === "files" || panel.kind === "side-chat") && closingDockPanels.has(dockInstanceId(panel.id)));
  return { ...panel, running: side?.summary?.working, title: panel.customTitle || side?.title || (panel.kind !== "files" && panel.title) || fallback || panel.kind,
    icon: panel.kind === "new" ? "new" : option?.icon || "browser",
    ...(panel.kind === "browser" ? { iconUrl: browserTab?.favicon ?? null } : {}), stable };
}));
// Main owns the pages. Tool-created pages appear without changing the user's selected panel or expanding the dock.
watch([browserTabs, () => store.currentSessionId, dockScope, workbench.scope], () => {
  const sid = store.currentSessionId;
  if (!sid || !dockScope.value || workbench.scope.value !== dockScope.value) return;
  const tabs = browserTabsForSession(sid);
  // Add current facts first so replacing a page never transiently looks like the last tab closed.
  for (const tab of tabs) {
    workbench.open({ kind: "browser", tabId: tab.tabId, guestId: tab.guestId }, {
      activate: false, title: tab.title || (tab.url && tab.url !== "about:blank" ? tab.url : t("chat.dockBrowser")),
    });
  }
  for (const panel of [...workbench.panels.value]) {
    if (panel.kind === "browser" && !tabs.some(tab => tab.tabId === panel.tabId)) workbench.close(panel.id);
  }
}, { immediate: true });
// A newly mounted view must not replay a focus request received while it was absent.
let handledBrowserFocus = browserFocusRequest.value;
watch([browserFocusRequest, browserTabs, () => store.currentSessionId, browserEnabled, isDesktop, dockScope], () => {
  const request = browserFocusRequest.value;
  if (!request || request === handledBrowserFocus) return;
  const sid = store.currentSessionId;
  // Discard background/disabled requests as they arrive; switching sessions must never replay them.
  if (request.sessionId !== sid || !isDesktop.value || !browserEnabled.value) {
    handledBrowserFocus = request;
    return;
  }
  if (!dockScope.value) return;
  // Main sends intent before focus, but renderer projections can settle in either order.
  const tab = browserTabsForSession(sid).find(item => item.tabId === request.tabId);
  if (!tab) return;
  handledBrowserFocus = request;
  openDockContent({ kind: "browser", tabId: tab.tabId, guestId: tab.guestId });
}, { immediate: true, flush: "sync" });
const sessionBus = provideSessionBus();
sessionBus.on(SESSION_BUS_EVENTS.openFile, (target: WorkbenchFileTarget) => openFilePanel(target));
sessionBus.on(SESSION_BUS_EVENTS.focusDockFiles, () => {
  if (captureDockScope()() && workbench.openFile(undefined, { location: dockFileLocation() })) workspaceCollapsed.value = false;
});
if (isDesktop.value) {
  sessionBus.on<{ sessionId: string; url: string }>(SESSION_BUS_EVENTS.openBrowserLink, request => { void openBrowserLink(request); });
  sessionBus.on<{ sessionId?: string; tabId?: string; guestId?: string } | undefined>(SESSION_BUS_EVENTS.focusDockBrowser, payload => {
    const sid = store.currentSessionId;
    if (!sid || (payload?.sessionId && payload.sessionId !== sid)) return;
    const tabs = browserTabsForSession(sid);
    const tab = payload?.tabId || payload?.guestId
      ? tabs.find(item => item.tabId === payload.tabId || item.guestId === payload.guestId) : tabs[0];
    if (tab) openDockContent({ kind: "browser", tabId: tab.tabId, guestId: tab.guestId });
    else if (!payload?.tabId && !payload?.guestId) void createDockPanel("browser");
  });
  sessionBus.on<BrowserAnnotationInput>(SESSION_BUS_EVENTS.browserAnnotationCreated, payload => {
    let added = false;
    try {
      const sid = store.currentSessionId;
      if (!sendViewAlive || !sid || !chatInputRef.value || restoringComposer) throw new Error(t("chat.annotation.missing"));
      const tab = browserTabsForSession(sid).find(tab => tab.tabId === payload.source?.tabId);
      if (!tab || guestIntentFor(tab.guestId)?.generation !== payload.source.generation || tab.url !== payload.source.url) throw new Error(t("chat.annotation.missing"));
      annotationFromInput(payload);
      const token = annotationToken({ id: payload.id, descriptor: payload.descriptor, comment: payload.comment });
      addPendingAnnotation(payload);
      added = true;
      if (!chatInputRef.value.insertAnnotation(token)) throw new Error(t("chat.annotation.missing"));
      sessionBus.emit(SESSION_BUS_EVENTS.browserAnnotationResult, { id: payload.id, accepted: true });
    } catch (error) {
      if (added) removePendingImage(payload.imageId);
      const message = error instanceof Error ? error.message : String(error);
      sessionBus.emit(SESSION_BUS_EVENTS.browserAnnotationResult, { id: payload?.id ?? "", accepted: false, error: message });
    }
  });
  sessionBus.on(SESSION_BUS_EVENTS.browserElementPicked, (payload: BrowserElementPickedPayload) => {
    if (typeof payload?.descriptor === "string" && payload.descriptor) {
      chatInputRef.value?.insertElement(payload.descriptor);
    }
  });
  watch(inputText, (val, old) => {
    const oldElements = extractAtomicTokens(old ?? "").filter(token => token.kind === "element");
    if (!oldElements.length) return;
    const newRaw = new Set(extractAtomicTokens(val ?? "").map(token => token.raw));
    for (const token of oldElements) {
      if (newRaw.has(token.raw) || token.block.type !== "element") continue;
      const source = splitElementDescriptorSource(token.block.descriptor).source;
      const payload: BrowserElementConsumedPayload = {
        descriptor: token.block.descriptor,
        ...(source ? { tabId: source.tabId } : {}),
      };
      sessionBus.emit(SESSION_BUS_EVENTS.browserElementConsumed, payload);
    }
  });
}
sessionBus.on<ConversationAnnotationInput>(SESSION_BUS_EVENTS.conversationAnnotationCreated, payload => {
  try {
    const sid = store.currentSessionId;
    if (!sendViewAlive || !sid || !chatInputRef.value || restoringComposer) throw new Error(t("chat.annotation.missing"));
    if (payload.target.text.length > ANNOTATION_TEXT_LIMIT) throw new Error(t("chat.annotation.tooLong", { limit: ANNOTATION_TEXT_LIMIT }));
    const token = encodeAnnotationToken({ kind: "conversation", text: payload.target.text, comment: payload.comment, agentId: payload.target.agentId });
    if (!chatInputRef.value.insertAnnotation(token)) throw new Error(t("chat.annotation.missing"));
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : String(error));
  }
});
sessionBus.on(SESSION_BUS_EVENTS.contentRefPicked, (payload: {
  deviceId: string; filename: string; path: string; payload: string;
}) => {
  if (payload?.path && payload.payload) {
    chatInputRef.value?.insertContent(payload.deviceId, payload.filename, payload.path, payload.payload);
  }
});

// === Model selection / thinking level / permission mode (extracted to composables/useModelSelection) ===
const {
  currentModelName,
  selectedModelId,
  permissionMode,
  thinkingMode,
  thinkingGhost,
  thinkingOptions,
  handleModelSwitch,
  isModelTouched,
  clearModelSwitchFlag,
  clearThinkingChangeFlag,
  applyModelBinding,
  handleThinkingChange,
  applyThinking,
  isThinkingTouched,
  restoreRuntimeModel,
  confirmRuntimeBinding,
  resetForSessionSwitch,
} = useModelSelection({ store });

const onModelSwitch = (id: string) => {
  configSelectionVersions.model++; configSelectionVersions.thinking++;
  selectionVersion.value++; bumpDraftVersion(); handleModelSwitch(id);
};
const onThinkingChange = (mode: string) => {
  configSelectionVersions.thinking++;
  selectionVersion.value++; bumpDraftVersion(); handleThinkingChange(mode);
};

// === Edit-and-resend of a user message (rewind + resend, one transaction orchestrated at the page level) ===
/**
 * The session intent the editor sees (a projection of the same state the bottom composer uses).
 *
 * A shallowRef carried inside a plain object: templates unwrap **top-level** refs (unwrapping into a
 * plain object loses reactivity), so only a boxed ref hands the child the ref itself — the skeleton
 * repaints a whole row only when the node's rev changes, and the editor needs reactivity inside the
 * ref to follow the session intent (switch the model at the bottom and the selector in edit mode
 * follows). A watch keeps the content fresh.
 */
const editIntentBox = {
  intent: shallowRef<UserMessageEditIntent>({
    models: [],
    selectedModelId: "",
    thinkingMode: "off",
    permissionMode: "",
    currentWorkspace: "",
  }),
};
watch(
  [modelList, selectedModelId, thinkingMode, thinkingOptions, thinkingGhost,
    permissionMode, () => store.currentWorkspace, () => store.currentDeviceId, agentStatus],
  () => {
    editIntentBox.intent.value = {
      models: modelList.value,
      selectedModelId: selectedModelId.value,
      thinkingMode: thinkingMode.value,
      thinkingOptions: thinkingOptions.value,
      thinkingGhost: thinkingGhost.value,
      permissionMode: permissionMode.value,
      currentWorkspace: store.currentWorkspace,
      currentDeviceId: store.currentDeviceId ?? undefined,
      running: agentStatus.value === "running",
    };
  },
  { immediate: true, deep: false },
);
/** In-flight resend entry key → ref (the editor shows "resending…" and disables itself). */
const resendingIds = new Map<string, Ref<boolean>>();
function resendBusy(entryKey: string, sessionId = store.currentSessionId, scope = userScopeVersion()): Ref<boolean> {
  const key = JSON.stringify([scope, sessionId, entryKey]);
  let busy = resendingIds.get(key);
  if (!busy) { busy = ref(false); resendingIds.set(key, busy); }
  return busy;
}
const currentEditResends = computed(() => editResends.operations.value.filter(operation =>
  operation.intent.sessionId === store.currentSessionId && operation.intent.scopeVersion === userScopeVersion()));
const editImagePreviews = ref<Record<string, ImageGalleryItem[]>>({});
watch(currentEditResends, operations => {
  editImagePreviews.value = {};
  for (const operation of operations) void editResends.preview(operation).then(images => {
    if (sendViewAlive && operation.intent.scopeVersion === userScopeVersion() && operation.intent.sessionId === store.currentSessionId) editImagePreviews.value[operation.intent.requestId] = toGalleryItems(images);
  }).catch(() => {});
}, { immediate: true });
const editingRequestIdsProbe = {
  of(entryKey: string): Ref<boolean> | null {
    return resendBusy(entryKey);
  },
};
/** Intent change from inside the editor: the same handler chain as the bottom composer (it changes the session intent). */
function onEditIntentChange(kind: "model" | "thinking" | "permission", value: string): void {
  if (kind === "model") onModelSwitch(value);
  else if (kind === "thinking") onThinkingChange(value);
  else onPermissionChange(value);
}

/** Rewind the source message's run and keep the edited draft until submission is confirmed. */
async function handleResend(entryKey: string, text: string, attachments: InlineResendImages = { images: [], revision: 0 }): Promise<void> {
  const sessionId = store.currentSessionId;
  if (!sessionId || (!text.trim() && !attachments.images.length)) return;
  if (resendBusy(entryKey).value) return;
  if (agentStatus.value === "running") {
    ElMessage.warning(t("chat.replyRunningCannotResend"));
    return;
  }
  const boundary = findRewindCheckpoint(timelineNodes(), entryKey);
  if (!boundary) {
    ElMessage.warning(t("chat.noRewindBoundary"));
    return;
  }

  const draftId = `resend:${sessionId}:${entryKey}:${crypto.randomUUID()}`;
  const busy = resendBusy(entryKey);
  const owner = userScopeVersion(), view = sendViewVersion;
  const ownsView = () => sendViewAlive && owner === userScopeVersion() && view === sendViewVersion && store.currentSessionId === sessionId;
  busy.value = true;
  draftVersions.set(draftId, attachments.revision);
  let operation: EditResend | undefined;
  try {
    const resendIntent = await captureSend(text, true, draftId, attachments.images, boundary.metadata);
    if (!resendIntent || !ownsView()) return;
    if (timeline.agent.value?.status === "running") {
      ElMessage.warning(t("chat.replyRunningCannotResend"));
      return;
    }
    operation = editResends.capture(boundary.requestId, draftId, currentAgentId.value, boundary.checkpointId, resendIntent, entryKey);
  } catch (err) {
    if (ownsView()) ElMessage.error(err instanceof Error ? err.message : t("chat.saveEditDraftFailed"));
  } finally {
    busy.value = false;
  }
  if (operation) await retryEditResend(operation);
}

async function retryEditResend(operation: EditResend): Promise<void> {
  const sessionId = operation.intent.sessionId!;
  const viewVersion = sendViewVersion;
  const ownsView = () => sendViewAlive && userScopeVersion() === operation.intent.scopeVersion
    && store.currentSessionId === sessionId && sendViewVersion === viewVersion;
  if (!ownsView() || operation.pending) return;
  const busy = resendBusy(operation.sourceEntryKey ?? operation.sourceRequestId, sessionId, operation.intent.scopeVersion);
  if (busy.value) return;
  busy.value = true;
  try {
    if (!operation.rewound && operation.checkpointId === undefined) {
      const boundary = operation.sourceEntryKey
        ? findRewindCheckpoint(timelineNodes(), operation.sourceEntryKey)
        : findSavedRewindCheckpoint(timelineNodes(), operation.sourceRequestId, operation.legacyToSeq);
      if (boundary && boundary.rewindToSeq !== undefined) {
        editResends.attachCheckpoint(operation, {
          sessionId,
          sourceAgentId: currentAgentId.value,
          sourceRequestId: operation.sourceRequestId,
          rewindToSeq: boundary.rewindToSeq,
          rewindCheckpointId: boundary.checkpointId,
        });
      }
    }
    const receipt = await editResends.send(operation, {
      afterRollback: () => {
        if (!ownsView()) return;
        // Start a fresh read generation before sending, but do not put history loading
        // (including expanded old runs) on the message submission's critical path.
        void timelineRef.value?.refresh?.({ force: true }).catch(() => {
          // Timeline read failures are surfaced by the timeline's own error/retry UI.
        });
        return undefined;
      },
      beforePost: (intent) => recordSubmittedConfig(intent, viewVersion),
    });
    if (receipt.newlyAccepted) refreshSessionStatus(receipt.sessionId);
    if (ownsView()) timelineRef.value?.scrollToBottom?.();
  } catch {
    // The separate recovery area shows the error and the full draft; it never touches the bottom input or another session's draft.
  } finally {
    busy.value = false;
  }
}

function dismissEditResend(operation: EditResend): void {
  try { editResends.dismiss(operation); } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : t("chat.closeEditDraftFailed"));
  }
}
/** Snapshot of the current timeline nodes (used to look up rewind targets; read through the store the skeleton exposes). */
function timelineNodes() {
  return timelineRef.value?.store?.state.nodes ?? [];
}
/** The user picked a permission inside the session and the engine has not confirmed it yet: the
 * snapshot echo must not revert it. The same rule as `isThinkingTouched()` for the thinking tier —
 * user intent outranks snapshot facts until the next run delivers it successfully (the engine then
 * reports agreement). */
let permissionTouched = false;
const onPermissionChange = (mode: string) => {
  configSelectionVersions.permission++;
  selectionVersion.value++; bumpDraftVersion();
  permissionTouched = true;
  permissionMode.value = mode;
};

/** Effective mirror of the permission: written from the engine snapshot and used when sending or when a draft falls back. */
const appliedPermissionId = ref("");

watch(
  () => timeline.agent.value,
  (agent) => {
    if (!agent) return;
    appliedPermissionId.value = permissionSelectionId(agent.permission);
    // Model identity echo: the engine only gives name/provider (no key or URL), and an existing selector value is left alone.
    if (agent.model && !currentModelName.value) currentModelName.value = agent.model.name;
  },
);

// === Draft tabs ===
function currentComposerSnapshot() {
  return {
    modelTouched: isModelTouched(),
    thinkingTouched: isThinkingTouched(),
    text: inputText.value,
    images: snapshotPendingImages(),
    intent: {
      permission: permissionMode.value,
      model_id: selectedModelId.value || undefined,
      model: currentModelName.value || undefined,
      thinking: thinkingMode.value,
    },
  };
}

function applyActiveDraftToComposer() {
  const draft = composerDrafts.activeDraft.value;
  // Restoring another draft creates a new local choice identity, even for equal values.
  if (draft.intent) {
    configSelectionVersions.model++; configSelectionVersions.thinking++; configSelectionVersions.permission++;
  }
  inputText.value = draft.text;
  replacePendingImages(draft.images);
  clearModelSwitchFlag();
  clearThinkingChangeFlag();
  permissionTouched = false;
  permissionMode.value = permissionSelectionId(timeline.agent.value?.permission);
  restoreRuntimeModel(timeline.agent.value?.model ?? null);
  if (draft.intent) {
    if (draft.modelTouched && draft.intent.model_id) handleModelSwitch(draft.intent.model_id);
    if (draft.intent.permission) {
      permissionTouched = true;
      permissionMode.value = normalizePermissionGroupId(draft.intent.permission);
    }
    if ((draft.modelTouched || draft.thinkingTouched) && draft.intent.thinking) {
      if (draft.intent.model_id) applyModelBinding(draft.intent.model_id, draft.intent.thinking);
      applyThinking(draft.intent.thinking, draft.thinkingTouched === true);
    }
  }
}

function selectComposerDraft(id: string) {
  selectionVersion.value++;
  restoringComposer = true;
  composerDrafts.select(id, currentComposerSnapshot());
  applyActiveDraftToComposer();
  restoringComposer = false;
  persistComposer();
}

function closeComposerDraft(id: string) {
  selectionVersion.value++;
  restoringComposer = true;
  composerDrafts.close(id, currentComposerSnapshot());
  applyActiveDraftToComposer();
  restoringComposer = false;
  persistComposer();
}

function newComposerDraft() {
  selectionVersion.value++;
  restoringComposer = true;
  composerDrafts.add(currentComposerSnapshot());
  applyActiveDraftToComposer();
  restoringComposer = false;
  persistComposer();
  void nextTick(() => chatInputRef.value?.focus());
}

function prepareInboxRecovery(draft: ComposerDraft): () => Promise<void> {
  const sid = store.currentSessionId!;
  const scope = draftScope;
  const ownerVersion = userScopeVersion();
  // Queue the complete current composer before deleting anything on the server.
  persistComposer();
  let recovered = false;
  return async () => {
    if (recovered) return;
    recovered = true;
    if (sendViewAlive && ownerVersion === userScopeVersion() && store.currentSessionId === sid) {
      selectionVersion.value++;
      restoringComposer = true;
      composerDrafts.add(currentComposerSnapshot(), draft);
      applyActiveDraftToComposer();
      restoringComposer = false;
      persistComposer();
      const draftId = composerActiveDraftId.value;
      const viewVersion = sendViewVersion;
      void nextTick(() => {
        if (sendViewAlive && ownerVersion === userScopeVersion() && sid === store.currentSessionId
          && viewVersion === sendViewVersion && draftId === composerActiveDraftId.value) {
          chatInputRef.value?.focus("end");
        }
      });
    } else {
      const saved = savedComposers.get(sid);
      if (saved && ownerVersion === userScopeVersion()) {
        const holder = useComposerDrafts(); holder.restoreState(saved);
        holder.add(holder.activeDraft.value, draft);
        savedComposers.set(sid, holder.snapshotState());
      }
      if (!await appendWithdrawnDraft(draftKey(sid), draft, scope)) {
        if (sendViewAlive && ownerVersion === userScopeVersion()) ElMessage.error(t("chat.draftSaveFailed"));
      }
    }
  };
}

// === Attachments ===
interface FilePickerRequest {
  id: number;
  sessionId: string | null;
  scopeVersion: number;
  deliver(deviceId: string, path: string, isDir: boolean): void;
}
const showFilePicker = ref(false);
const filePickerDeviceId = ref("");
const filePickerRequest = shallowRef<FilePickerRequest | null>(null);
let filePickerVersion = 0;

function openFilePicker(deliver: FilePickerRequest["deliver"]) {
  filePickerRequest.value = {
    id: ++filePickerVersion,
    sessionId: store.currentSessionId,
    scopeVersion: userScopeVersion(),
    deliver,
  };
  filePickerDeviceId.value = store.currentDeviceId || "local";
  showFilePicker.value = true;
}
function closeFilePicker(request?: FilePickerRequest) {
  if (request && request !== filePickerRequest.value) return;
  filePickerRequest.value = null;
  showFilePicker.value = false;
}
function onFileSelected(request: FilePickerRequest, path: string, isDir: boolean) {
  if (request !== filePickerRequest.value || !showFilePicker.value
    || request.scopeVersion !== userScopeVersion() || request.sessionId !== store.currentSessionId) return;
  const deviceId = filePickerDeviceId.value;
  closeFilePicker(request);
  if (deviceId && path) request.deliver(deviceId, path, isDir);
}
watch(showFilePicker, open => { if (!open) filePickerRequest.value = null; }, { flush: "sync" });
watch(() => store.currentSessionId, () => closeFilePicker(), { flush: "sync" });
const stopFilePickerScope = onUserScopeReset(() => closeFilePicker());
onBeforeUnmount(() => { closeFilePicker(); stopFilePickerScope(); });

function onAttach() {
  const sessionId = store.currentSessionId, draftId = composerActiveDraftId.value;
  const scopeVersion = userScopeVersion(), viewVersion = sendViewVersion, revision = draftVersions.get(draftId) ?? 0;
  openFilePicker((deviceId, path, isDir) => {
    if (!sendViewAlive || scopeVersion !== userScopeVersion() || sessionId !== store.currentSessionId
      || viewVersion !== sendViewVersion || draftId !== composerActiveDraftId.value
      || revision !== (draftVersions.get(draftId) ?? 0)) return;
    onAttachFile(deviceId, path, isDir);
  });
}
function onEditAttach(target: UserMessageAttachmentTarget) {
  const viewVersion = sendViewVersion;
  const ownsTarget = () => sendViewAlive && target.scopeVersion === userScopeVersion()
    && target.sessionId === store.currentSessionId && viewVersion === sendViewVersion && target.isCurrent();
  if (!ownsTarget()) return;
  openFilePicker((deviceId, path, isDir) => {
    if (ownsTarget()) target.insertFile(deviceId, path, isDir);
  });
}
async function onPasteImages(files: File[]) {
  const sessionId = store.currentSessionId, draftId = composerActiveDraftId.value, scope = userScopeVersion();
  const ownsImport = () => sendViewAlive && scope === userScopeVersion()
    && sessionId === store.currentSessionId && draftId === composerActiveDraftId.value;
  try {
    const result = await addPendingImages(files);
    if (ownsImport() && !result.cancelled && result.rejected) ElMessage.warning(imageLimitHint());
  } catch {
    if (ownsImport()) ElMessage.error(t("common.imageReadFailed"));
  }
}
function onAttachFile(deviceId: string, path: string, _isDir: boolean) {
  if (!path || !deviceId) return;
  chatInputRef.value?.insertFile(deviceId, path, _isDir);
  chatInputRef.value?.focus();
}

// === Send (the write path, still the product backend's existing chat endpoint) ===
/**
 * @param sendText       Body to send (defaults to the bottom input's current text)
 * @param options.origin "composer" (default, the bottom input) or "resend" (edit-and-resend): the
 *                       resend path does not clear the bottom input or its pending images — that is a
 *                       different piece of state, and clearing it would swallow the draft being typed.
 */
async function captureSend(sendText: string, fromResend: boolean, draftId: string, inlineImages: StoredUserImage[] = [], metadata?: Record<string, unknown>, htmlAction?: HtmlAction): Promise<SendIntent | null> {
  const sessionId = store.currentSessionId;
  if (!sessionId) return null;
  const revision = draftVersions.get(draftId) ?? 0;
  // A retry is the original message with its original configuration, even after a project edit.
  const previous = sendIntents.matching(draftId, revision, htmlAction ? "" : sendText);
  if (previous) return previous.sessionId === sessionId ? previous : null;
  const parsed = htmlAction ? { bodyText: sendText, content: [], command: undefined } : parseEditorContent(sendText);
  const bodyText = parsed.bodyText.trim();
  const images = retainAnnotationImages(sendText, fromResend ? inlineImages : snapshotPendingImages());
  const damagedImage = images.find(image => image.restoreError);
  if (damagedImage) { ElMessage.error(damagedImage.restoreError!); return null; }
  if (!bodyText && !parsed.content.length && !parsed.command && !images.length) return null;
  if (parsed.command?.kind === "compact" && images.length) { ElMessage.warning(t("chat.compactNoImages")); return null; }
  const model = modelList.value.find(item => item.id === selectedModelId.value);
  const permissionId = permissionMode.value;
  const thinking = thinkingMode.value;
  if (!permissionId) { ElMessage.error(t("chat.permissionIncomplete")); return null; }
  if (!model || !isKnownPermissionGroupId(permissionId) || !thinking) {
    ElMessage.error(t("chat.reselectIntents")); return null;
  }
  const enginePermission = timeline.agent.value?.permission;
  const permission = { ...permissionForGroup(permissionId),
    ...(!permissionTouched && enginePermission?.preset === permissionId && enginePermission.name !== null ? { name: enginePermission.name } : {}),
  };
  // Tokens are self-describing; no metadata enrichment is needed for conversation comments.
  const messageMetadata = fromResend ? metadata : composerDrafts.activeDraft.value.metadata;
  const workspaceChoiceVersion = store.workspaceChoiceVersion;
  const choices = selectionVersion.value;
  const configVersions = { ...configSelectionVersions };
  let binding = store.currentWorkspaceBinding;
  if (store.hasSessionProject) {
    const owner = userScopeVersion(), view = sendViewVersion, projectId = store.currentProjectId;
    const latest = await loadSessionProjectWorkspaces(true);
    if (!sendViewAlive || owner !== userScopeVersion() || view !== sendViewVersion || store.currentSessionId !== sessionId
      || store.currentProjectId !== projectId || choices !== selectionVersion.value || (draftVersions.get(draftId) ?? 0) !== revision
      || (!fromResend && composerActiveDraftId.value !== draftId)) return null;
    if (!latest) { ElMessage.warning(t("chat.deviceBar.projectLoadFailed")); return null; }
    const compatible = store.compatibleProjectWorkspaces(latest.workspaces);
    binding = primaryProjectWorkspaceBinding(latest.workspaces[0], compatible);
    if (!binding) {
      ElMessage.warning(t(latest.workspaces.length
        ? "chat.deviceBar.primaryDirectoryUnavailable" : "chat.deviceBar.projectDirectoriesEmpty"));
      return null;
    }
  }
  if ((store.hasSessionProject || store.workspacePending) && binding) {
    const remote = currentEngine.value?.kind === "manual_remote";
    binding = retainAvailableWorkspaces(binding, deviceId => {
      const device = store.standaloneDeviceOptions.find(item => item.device_id === deviceId);
      if (!device) return false;
      return !remote || device.type !== "local" || deviceHostState.value.state === "ready";
    });
    if (!binding) {
      ElMessage.warning(t(store.hasSessionProject ? "chat.deviceBar.primaryDirectoryUnavailable" : "chat.deviceBar.deviceUnavailable"));
      return null;
    }
  }
  const activeDevice = binding?.workspaces.find(workspace => workspace.id === binding?.active_workspace_id)?.device_id ?? store.currentDeviceId;
  if (store.managedDevices.some(device => device.device_id === activeDevice && device.type === "ssh")) {
    ElMessage.warning(t("settings.devices.ssh.retired"));
    return null;
  }
  const intent = sendIntents.capture(draftId, revision, {
    ...(messageMetadata !== undefined ? { metadata: messageMetadata } : {}),
    sessionId, sourceText: htmlAction ? "" : sendText, content: parsed.command?.kind === "compact" ? bodyText : parsed.bodyText,
    images, workspaceChoiceVersion, selectionVersion: choices,
    overrides: { model_id: model.id, thinking,
      ...(htmlAction ? { html_action: htmlAction } : {}),
      runtime_overrides: { ...binding, permission },
      ...(parsed.command?.kind === "compact" ? { command: { name: "compact", instruction: bodyText } } : {}),
    },
  });
  if (!capturedConfigVersions.has(intent)) capturedConfigVersions.set(intent, configVersions);
  return intent;
}

async function sendHtmlAnswer(sessionId: string, action: HtmlAction): Promise<boolean> {
  if (store.currentSessionId !== sessionId) return false;
  const viewVersion = sendViewVersion;
  try {
    const intent = await captureSend(htmlActionText(action), true, `html:${sessionId}:${action.answer_id}:${action.block}:${action.file_sha256 ?? "inline"}`, [], undefined, action);
    if (!intent || viewVersion !== sendViewVersion || store.currentSessionId !== sessionId) return false;
    const receipt = await sendIntents.send(intent, submitted => recordSubmittedConfig(submitted, viewVersion));
    if (receipt.newlyAccepted) refreshSessionStatus(receipt.sessionId);
    if (viewVersion === sendViewVersion) timelineRef.value?.scrollToBottom?.();
    return true;
  } catch (error) {
    if (viewVersion === sendViewVersion) ElMessage.error(error instanceof Error ? error.message : t("chat.sendFailed"));
    return false;
  }
}

async function handleSend(sendText?: string, options: { origin?: "composer" | "resend"; intent?: SendIntent } = {}): Promise<void> {
  const fromResend = options.origin === "resend";
  const raw = sendText ?? inputText.value;
  const draftId = fromResend ? `resend:${store.currentSessionId}` : composerActiveDraftId.value;
  if (!fromResend && raw !== inputText.value) inputText.value = raw;
  const intent = options.intent ?? await captureSend(raw, fromResend, draftId);
  if (!intent) return;
  const viewVersion = sendViewVersion;
  const currentDraft = () => sendViewAlive && userScopeVersion() === intent.scopeVersion
    && store.currentSessionId === intent.sessionId
    && composerActiveDraftId.value === draftId && (draftVersions.get(draftId) ?? 0) === intent.revision;
  try {
    const receipt = await sendIntents.send(intent, submitted => recordSubmittedConfig(submitted, viewVersion));
    if (receipt.newlyAccepted) refreshSessionStatus(receipt.sessionId);
    if (!fromResend && currentDraft()) {
      if (draftTimer) clearTimeout(draftTimer);
      chatInputRef.value?.clear();
      clearPendingImages();
      clearDraft(draftKey(receipt.sessionId), draftScope);
      composerDrafts.closeActiveAfterSend();
      applyActiveDraftToComposer();
      persistComposer();
      if (sendViewVersion === viewVersion) timelineRef.value?.scrollToBottom?.();
    }
  } catch (error) {
    if (sendViewAlive && userScopeVersion() === intent.scopeVersion && store.currentSessionId === intent.sessionId) {
      ElMessage.error(error instanceof Error ? error.message : t("chat.sendFailed"));
    }
  }
}

function recordSubmittedConfig(submitted: SendIntent, viewVersion: number): void {
  if (sendViewAlive && userScopeVersion() === submitted.scopeVersion && sendViewVersion === viewVersion && store.currentSessionId === submitted.sessionId) {
    store.markWorkspaceSubmitted(submitted.requestId, submitted.snapshot.workspaceChoiceVersion);
    const workspaces = submitted.snapshot.overrides.runtime_overrides?.workspaces;
    if (store.hasSessionProject && workspaces) submittedProjectWorkspaces.set(submitted.requestId, workspaces);
    const versions = capturedConfigVersions.get(submitted);
    // Restored recovery operations have no live selection identity: never confirm a newer draft.
    if (versions) submittedConfigs.set(submitted.requestId, {
      sessionId: submitted.sessionId!, versions,
      viewVersion, modelId: submitted.snapshot.overrides.model_id!,
    });
  }
}

// === Interrupt (write path; the target run comes from the engine-declared `AgentSnapshot.run_id`) ===
const interrupting = ref(false);
async function handleInterrupt() {
  const sessionId = store.currentSessionId;
  const runId = timeline.agent.value?.runId;
  if (!sessionId || !runId || interrupting.value) return;
  interrupting.value = true;
  try {
    const result = await sessionApi.interrupt(sessionId, runId);
    if (result.status !== "accepted") return;
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : t("chat.stopFailed"));
  } finally {
    interrupting.value = false;
  }
}

// === Session switching ===
watch(
  () => [store.currentSessionId, currentAgentId.value] as const,
  async ([sid, agentId], [oldSid]) => {
    // The old timeline component unmounts with the session key change and closes its own sync
    // (the single source); the page only resets its own chrome state here.
    store.isStreaming = false;
    store.sessionStatus = "idle";
    store.currentReplyId = null;
    bindingLoading.value = Boolean(sid);
    if (sid !== oldSid) sessionOpenFailureNotified = false;
    if (sid === oldSid) {
      if (sid && agentId) await openSession(sid);
      return;
    }
    if (oldSid && composerScope === userScopeVersion()) {
      saveDraft(draftKey(oldSid), inputText.value, draftScope);
      composerDrafts.commitActive(currentComposerSnapshot());
      savedComposers.set(oldSid, composerDrafts.snapshotState());
      if (composerLoadCheckpoint?.sid === oldSid) composerLoadCheckpoint.capture(composerDrafts.snapshotState());
      if (loadingComposerSession !== oldSid) void saveComposerDraftState(draftKey(oldSid), composerDrafts.snapshotState(), draftScope)
        .then(saved => { if (!saved) reportDraftError(new Error(t("chat.draftSaveFailed"))); }).catch(reportDraftError);
    }
    composerScope = userScopeVersion();
    draftScope = captureDraftScope();
    if (draftTimer) clearTimeout(draftTimer);
    restoringComposer = true;
    const saved = sid ? savedComposers.get(sid) : undefined;
    if (saved) composerDrafts.restoreState(saved);
    else composerDrafts.reset(sid ? (loadDraft(draftKey(sid), draftScope) ?? "") : "");
    clearPendingImages();
    resetForSessionSwitch();
    appliedPermissionId.value = "";
    // A permission hand-pick the previous session never confirmed is not this session's intent.
    permissionTouched = false;
    // Subagent local interaction state follows the session (detail focus, in-flight stop markers); the
    // two lists are derived from the new session's snapshot and recompute themselves, so they are not
    // cleared here — clearing them would fight the data source.
    resetSubagentState();
    const latest = sendIntents.latest(composerActiveDraftId.value);
    if (latest?.phase === "accepted" && latest.revision === (draftVersions.get(composerActiveDraftId.value) ?? 0)
      && latest.scopeVersion === userScopeVersion()) {
      composerDrafts.closeActiveAfterSend();
      if (sid) clearDraft(draftKey(sid), draftScope);
    }
    applyActiveDraftToComposer();
    restoringComposer = false;
    if (sid && !saved) void restoreComposer(sid);
    if (!sid) {
      bindingLoading.value = false;
      return;
    }
    await nextTick();
    if (store.currentSessionId !== sid) return;
    await openSession(sid);
  },
  { flush: "post" },
);

/**
 * Opens the session read path; the mask is removed once the first screen lands.
 *
 * The agent id comes only from the server session row's `agent_id`. While the session row is not
 * loaded it waits for the identity instead of requesting another agent with a protocol default or a
 * browser-guessed account.
 *
 * The actual open is **owned by the timeline component**: its `useSkeletonTimeline` watches the
 * (session, agent) pair (props below) and runs `open` itself. This function only resolves the
 * identity, makes sure the component received it, and waits for the shared source's first screen
 * (`loaded`) or failure (`readError`) to drop the mask — the page never opens a second sync.
 */
async function openSession(sessionId: string): Promise<void> {
  let agentId = store.currentSession?.agent_id;
  if (!agentId && focusSeq.value !== undefined) {
    try {
      // The directory of a cold start may still be in flight; wait for the authoritative list before deciding whether the source exists.
      await sessionsCache.get();
    } catch {
      if (store.currentSessionId !== sessionId) return;
      bindingLoading.value = false;
      notifySessionOpenFailure();
      return;
    }
    if (store.currentSessionId !== sessionId) return;
    agentId = store.currentSession?.agent_id;
  }
  if (!agentId) {
    if (focusSeq.value !== undefined) {
      bindingLoading.value = false;
      notifySessionOpenFailure();
    }
    return;
  }
  if (store.currentSessionId !== sessionId) return;
  // The component remounts per session key; let its watcher run the open, then wait for the result.
  await nextTick();
  if (store.currentSessionId !== sessionId) return;
  await waitForFirstScreen(sessionId, agentId);
}

/** First screen lands when the shared source reports `loaded` (or a read error aborts the wait). */
let cancelFirstScreenWait: (() => void) | undefined;
function waitForFirstScreen(sessionId: string, agentId: string): Promise<void> {
  cancelFirstScreenWait?.();
  return new Promise(resolve => {
    let settled = false;
    let stop: (() => void) | undefined;
    const finish = () => {
      if (settled) return;
      settled = true;
      stop?.();
      if (cancelFirstScreenWait === finish) cancelFirstScreenWait = undefined;
      resolve();
    };
    cancelFirstScreenWait = finish;
    stop = watch(
      () => [store.currentSessionId, currentAgentId.value, timeline.loaded.value, timeline.readError.value] as const,
      ([currentSession, currentAgent, loaded, error]) => {
        if (settled) return;
        // Session genuinely switched away: the new session's own openSession re-arms bindingLoading
        // and runs its own wait, so this stale wait only settles without touching the mask.
        if (currentSession !== sessionId) {
          finish();
          return;
        }
        // Same session but the agent id has not settled yet (it can lag the session row): keep
        // waiting instead of settling — settling here would leave bindingLoading stuck on forever,
        // since the matching branch below is the only place that clears it.
        if (currentAgent !== agentId) return;
        if (loaded || error) {
          bindingLoading.value = false;
          restoreRuntimeModel(timeline.agent.value?.model ?? null);
          finish();
        }
      },
      { immediate: true },
    );
    // An immediate result can settle before the watcher handle is assigned.
    if (settled) stop();
  });
}

onMounted(async () => {
  if (store.currentSessionId) void restoreComposer(store.currentSessionId);
  bindingLoading.value = true;
  await Promise.all([modelsCache.get(), availableModelsCache.get()]);
  await store.loadDevices().catch(() => {});
  if (!store.currentSessionId) {
    bindingLoading.value = false;
    return;
  }
  await nextTick();
  await openSession(store.currentSessionId);
});
</script>

<style scoped>
.chat-view-root {
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
}
/* Status bar styles live in components/chat/ChatStatusbar.vue. */
/* Fixed collapse button in the top-right corner: pinned in window coordinates (it does not move when the
   right panel expands or collapses).
   The right offset adds --tb-right: on win it avoids the top-right WCO system window controls.
   z-index 101: above the browser webview host (BrowserGuestSurfaceHost is z-index 2)
   and the conversation-area masks (loading 90 / disconnect 100), below full-screen dialogs (3000+). */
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
  transition:
    background-color var(--transition-fast),
    color var(--transition-fast),
    opacity var(--transition-fast);
}
.workspace-fixed-toggle:hover {
  background: var(--color-bg-active);
}
.workspace-fixed-toggle:focus-visible {
  outline: 2px solid var(--color-primary-lighter);
  outline-offset: 2px;
}
.workspace-fixed-toggle.is-collapsed {
  background: transparent;
  color: var(--color-text-tertiary);
}
.workspace-fixed-toggle.is-collapsed:hover {
  background: var(--color-bg-hover);
  color: var(--color-text-secondary);
}
.sidebar-toggle-icon {
  --toggle-border-width: 1.4px;
  --toggle-divider-width: 1.4px;
  --toggle-divider-right: 3.4px;
  position: relative;
  display: block;
  flex-shrink: 0;
  width: var(--size-4-5);
  height: var(--size-3-5);
  box-sizing: border-box;
  border: var(--toggle-border-width) solid currentColor;
  border-radius: var(--radius-xs);
}
.sidebar-toggle-icon::after {
  content: "";
  position: absolute;
  top: 3px;
  right: var(--toggle-divider-right);
  bottom: 3px;
  width: var(--toggle-divider-width);
  border-radius: var(--radius-hairline);
  background: currentColor;
  transition:
    right var(--transition-fast, 0.1s cubic-bezier(0.4, 0, 0.2, 1)),
    background var(--transition-fast, 0.1s cubic-bezier(0.4, 0, 0.2, 1));
}
.workspace-fixed-toggle:not(.is-collapsed) .sidebar-toggle-icon::after {
  right: calc(
    100% - var(--toggle-divider-right) - var(--toggle-divider-width)
  );
  background: var(--color-text-primary);
}
.chat-split {
  flex: 1 1 auto;
  min-height: 0;
  background: var(--color-bg-secondary);
}
/* Keep the full resize hit area, but no painted rail or grip between the two cards. */
.chat-split :deep(> .sp-divider),
.chat-split :deep(> .sp-divider:hover) { background: transparent; }
.chat-split :deep(> .sp-divider > .sp-divider-grip) { opacity: 0; background: transparent; }
.chat-pane {
  position: relative;
  display: flex;
  flex-direction: column;
  height: 100%;
  min-width: 0;
  min-height: 0;
  overflow: hidden;
  background: var(--color-bg-secondary);
}
.chat-view {
  --timeline-scrollbar-gutter: var(--space-3);
  position: relative;
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  padding-right: var(--timeline-scrollbar-gutter);
  margin: var(--space-2) var(--space-0-5) var(--space-2) var(--space-2);
  border: 1px solid var(--color-border-lighter);
  border-radius: var(--radius-md);
  box-shadow: none;
  box-sizing: border-box;
  overflow: hidden;
  background: var(--color-bg-primary);
}
.workspace-collapsed .chat-view { margin-right: var(--space-2); }
/* The only conversation scrollbar stays inside the rounded card, never in the splitter gap. */
.chat-view > :deep(.detached-scrollbar) {
  top: var(--space-2);
  right: var(--space-0-5);
  bottom: var(--space-2);
  background: transparent;
}
/* Position belongs to this composer's layout; shared button visuals follow the main chat's 36px control.
   Unified bottom pin: 12px above the composer area's top edge — side chat and subagent detail match this gap. */
.scroll-bottom-btn { bottom: calc(100% + var(--space-3)); }
.scroll-btn-fade-enter-active,
.scroll-btn-fade-leave-active { transition: opacity 0.2s ease; }
.scroll-btn-fade-enter-from,
.scroll-btn-fade-leave-to { opacity: 0; }
/* The composer occupies layout space; only the soft edge overlaps the message viewport. */
.input-area::after {
  content: '';
  position: absolute;
  left: 12px;
  right: 12px;
  bottom: 100%;
  height: var(--size-6);
  background: linear-gradient(to top, var(--color-bg-primary), transparent);
  pointer-events: none;
  z-index: -1;
}
.input-area {
  position: relative;
  display: flex;
  flex: 0 0 auto;
  min-height: 0;
  max-height: 60%;
  isolation: isolate;
  width: 100%;
  padding: var(--space-3) var(--space-5) 0 36px;
  box-sizing: border-box;
  background: var(--color-bg-primary);
}
.message-composer {
  position: relative;
  width: 100%;
  min-height: 0;
  overflow-y: auto;
  container: composer / inline-size;
}
/* Compact entries share one left-aligned row above the input. */
.composer-panels {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: flex-start;
  gap: var(--space-2);
  width: 100%;
  max-width: var(--composer-max);
  margin: 0 auto var(--space-2-5);
  position: relative;
  z-index: 10;
}
.composer-panels:empty {
  display: none;
}
.composer-panels > :deep(.task-step-list) {
  flex: 0 0 auto;
  min-width: 0;
  max-width: 100%;
}
.edit-resend-progress {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  max-width: var(--composer-max);
  margin: 0 auto var(--space-2-5);
  padding: var(--space-1) var(--space-3);
  color: var(--color-text-secondary);
  font-size: var(--font-size-sm);
}
.edit-resend-spinner {
  width: 14px;
  height: 14px;
  flex-shrink: 0;
  border: 1.5px solid var(--color-border);
  border-top-color: var(--color-text-secondary);
  border-radius: 50%;
  animation: edit-resend-spin 0.8s linear infinite;
}
@keyframes edit-resend-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
  .edit-resend-spinner { animation: none; }
}
.edit-resend-recovery {
  max-width: var(--composer-max);
  margin: 0 auto var(--space-2-5);
  padding: var(--space-3) var(--space-4);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-lg);
  background: var(--color-bg-secondary);
  color: var(--color-text-primary);
  font-size: var(--font-size-sm);
  line-height: 1.5;
}
.edit-resend-recovery strong {
  display: block;
  font-weight: 500;
}
.edit-resend-recovery pre {
  max-height: var(--size-40);
  margin: var(--space-2) 0;
  padding: var(--space-2) var(--space-3);
  border-radius: var(--radius-sm);
  background: var(--color-bg-primary);
  color: var(--color-text-secondary);
  overflow: auto;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  font: inherit;
  user-select: text;
}
.edit-resend-recovery p {
  margin: var(--space-2) 0;
  color: var(--color-text-secondary);
  overflow-wrap: anywhere;
}
.edit-resend-actions {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-2);
  margin-top: var(--space-3);
}
.edit-resend-actions button {
  border: 1px solid var(--color-border);
  border-radius: var(--radius-compact);
  padding: var(--space-1-25) var(--space-2-5);
  background: transparent;
  color: var(--color-text-secondary);
  font: inherit;
  cursor: pointer;
  transition: background-color var(--transition-fast), color var(--transition-fast);
}
.edit-resend-actions button:first-child {
  background: var(--color-bg-primary);
  color: var(--color-text-primary);
}
.edit-resend-actions button:hover { background: var(--color-bg-hover); color: var(--color-text-primary); }
.edit-resend-actions button:focus-visible { outline: 2px solid var(--color-primary); outline-offset: 2px; }
</style>
