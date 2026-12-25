<template>
  <section v-if="active && state.phase !== 'closed'" ref="panelEl" class="side-chat-panel" :aria-label="t('chat.sideChat.title')" :aria-busy="state.busy || state.closing">
    <header class="side-chat-header">
      <button
        type="button"
        class="side-chat-source"
        :title="t('chat.sideChat.locateSource')"
        :aria-label="t('chat.sideChat.locateSource')"
        @click="locateSource"
      >
        <span class="side-chat-source-icon" aria-hidden="true" />
        <span>{{ t('chat.sideChat.source') }}</span>
      </button>
    </header>
    <div class="side-chat-body">
      <ChatSkeletonTimeline
        v-if="binding && !state.archived"
        ref="timelineRef"
        :key="`${binding.sessionId}:${binding.agentId}`"
        :session-id="binding.sessionId"
        :agent-id="binding.agentId"
        :allow-fork="false"
        :allow-inbox-withdraw="draftReady && !state.archived && !state.closing && !closed"
        :prepare-inbox-recovery="prepareInboxRecovery"
        :send-html-answer="sendHtmlAnswer"
        :pin-height-px="120"
        :edit-intent="editIntentBox.intent"
        :editing-request-ids="editingRequestIds"
        @open-message-source="(id, childId) => emit('open-message-source', id, childId)"
        @resend="resendEditedMessage"
        @edit-intent-change="onEditIntentChange"
        @stick-change="stuck = $event"
      />
      <div v-else class="side-chat-welcome" role="status">
        <strong>{{ state.archived ? t('chat.sideChat.archivedTitle') : t('chat.sideChat.welcome') }}</strong>
        <p>{{ state.archived ? t('chat.sideChat.archivedHint') : t('chat.sideChat.welcomeHint') }}</p>
      </div>
      <div ref="inputAreaEl" class="side-chat-input">
        <ScrollToBottomButton v-if="binding && !stuck && !state.archived" @click="timelineRef?.scrollToBottom()" />
        <PendingRequestsPanel
          v-if="binding && !state.archived"
          v-model:minimized="pendingMinimized"
          :pending="active ? pending : []"
          :self-agent-id="binding.agentId"
          :anchor-el="inputAreaEl"
          :boundary-el="panelEl"
          :on-answer-approval="answerApproval"
          :on-answer-question="answerQuestion"
          :on-environment="confirmEnvironment"
        />
        <div v-if="!draftReady" class="side-chat-notice" role="status">
          <span>{{ draftError ? t('chat.sideChat.draftRestoreFailed') : t('chat.sideChat.restoringDraft') }}</span>
          <button v-if="draftError" type="button" @click="restoreDraft">{{ t('chat.sideChat.retry') }}</button>
        </div>
        <div v-if="state.error || (state.operation && !state.busy && !state.closing)" class="side-chat-notice is-error" role="alert">
          <span>{{ errorText || t('chat.sideChat.sendPaused') }}</span>
          <button v-if="state.operation && !state.archived" type="button" :disabled="state.busy || state.closing" @click="retrySend">
            {{ t(state.operation.intent.attempted ? 'chat.sideChat.checkDelivery' : 'chat.sideChat.retrySend') }}
          </button>
        </div>
        <template v-if="binding && !state.archived">
          <div v-for="operation in sideEditResends.operations.value" :key="operation.intent.requestId" class="side-chat-notice">
            <span v-if="operation.pending" role="status">{{ t('chat.message.resending') }}</span>
            <template v-else>
              <div>
                <strong>{{ t('chat.editDraftKept') }}</strong>
                <div class="side-edit-draft">{{ operation.intent.snapshot.sourceText }}</div>
                <div v-if="operation.error" role="status">{{ operation.error }}</div>
              </div>
              <div class="side-edit-actions">
                <button type="button" :disabled="!active || state.busy || state.closing" @click="sendSideEdit(operation)">
                  {{ t(operation.intent.attempted ? 'chat.sideChat.checkDelivery' : 'chat.retryEditResend') }}
                </button>
                <button type="button" :disabled="!active || state.closing" @click="dismissSideEdit(operation)">
                  {{ t('chat.dismissEditDraft') }}
                </button>
              </div>
            </template>
          </div>
        </template>
        <ChatInput
          ref="inputRef"
          v-model:model-text="inputText"
          :images="imagePreviews"
          :annotation-images="pendingImages.images.value"
          :show-debug="true"
          :context-window="contextWindowSnapshot"
          :clear-on-send="false"
          :send-on-enter="send"
          :send-scope="instanceId"
          :disabled="composerDisabled"
          :running="agent?.status === 'running'"
          :show-attach="true"
          :show-model-select="true"
          :show-thinking-select="true"
          :show-permission-select="true"
          :models="availableModelsCache.items.value"
          :selected-model-id="selectedModelId"
          :thinking-mode="thinkingMode"
          :thinking-options="thinkingOptions"
          :permission-mode="permissionMode"
          :current-workspace="workspace?.path || ''"
          :current-device-id="workspace?.deviceId || ''"
          :current-session-id="binding?.sessionId"
          :draft-tabs="composerDrafts.tabs.value"
          :active-draft-id="composerDrafts.activeId.value"
          :draft-id-prefix="`side-chat-${instanceId}`"
          :placeholder="t('chat.sideChat.placeholder')"
          @select-draft="selectComposerDraft"
          @close-draft="closeComposerDraft"
          @new-draft="newComposerDraft"
          @send="send"
          @open-debug="contextOpen = true"
          @interrupt="interrupt"
          @attach="imagePicker?.click()"
          @paste-images="addImages"
          @remove-image="pendingImages.remove"
          @update:model-id="selectModel"
          @update:thinking="selectThinking"
          @update:permission="selectPermission"
        />
        <input ref="imagePicker" type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden @change="pickImages" />
      </div>
    </div>
    <ContextPanel
      v-if="binding && !state.archived"
      v-model="contextOpen"
      :session-id="binding.sessionId"
      :agent-id="binding.agentId"
      :agent="agent"
      :agent-loading="timelineRef?.loading ?? false"
      :agent-error="timelineRef?.error || ''"
      :z-index="10000"
    />
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, provide, ref, watch } from "vue";
import { ElMessage, ElMessageBox } from "element-plus/es/components/index.mjs";
import type { SideChatSourceAnchorDTO } from "../../../../contracts/side-chat";
import { sessions, type ContextWindowSnapshot, type SessionChatOverrides } from "../../api";
import type { InlineResendImages, UserMessageEditIntent } from "./UserMessageEditor.vue";
import { availableModelsCache, sessionsCache } from "../../caches/resources";
import { createSideChat, forgetSideChat, retainedSideChat } from "../../composables/sideChat";
import { findRewindCheckpoint, findSavedRewindCheckpoint } from "@anywhere-x/conversation-data";
import { createEditResends, type EditResend } from "../../composables/editResend";
import { createSendIntents, recoverThrough, type SendSnapshot } from "../../composables/sendIntent";
import { appStorage } from "../../utils/appStorage";
import { sideChatSourceAnchorFromMetadata } from "../../composables/sideChatSource";
import { useLocale } from "../../composables/useLocale";
import { imageLimitHint, usePendingUserImages } from "../../composables/usePendingUserImages";
import { provideSessionBus, SESSION_BUS_EVENTS } from "../../composables/useSessionBus";
import { REFERENCE_CONTEXT_KEY } from "../../composables/referenceContext";
import { applySessionArchiveState, resolveEngineSession } from "../../services/engineSelection";
import type { AgentStatusView, PendingView, SubagentView } from "../../services/timeline/viewTypes";
import { useComposerDrafts, type ComposerDraft } from "../../composables/useComposerDrafts";
import { appendWithdrawnDraft, clearComposerDraftState, loadComposerDraftState, onWithdrawnDraftStored, saveComposerDraftState } from "../../utils/composerDraftCache";
import { captureDraftScope } from "../../utils/useDraftCache";
import { assertUserScope, userScopeVersion } from "../../utils/userScope";
import { parseEditorContent } from "../../utils/editorParser";
import { prepareAnnotationRequest, retainAnnotationImages } from "../../utils/browserAnnotations";
import type { ConversationAnnotationInput } from "../../types/browserAnnotations";
import { encodeAnnotationToken, ANNOTATION_TEXT_LIMIT } from "../../utils/annotationToken";
import { clampThinkingToOptions } from "../../utils/modelConfig";
import { isKnownPermissionGroupId, permissionForGroup, permissionSelectionId } from "../../utils/permissionGroup";
import { storedImagesToRequest, toGalleryItems } from "../../types/userImages";
import { ACTIVE_SUBAGENTS_KEY, projectActiveSubagents, projectFinishedFromSnapshot } from "./activeSubagentProjection";
import { indexDispatchFacts, SUBAGENT_FACTS_KEY } from "./dispatchCardView";
import ChatInput from "./ChatInput.vue";
import ChatSkeletonTimeline from "./ChatSkeletonTimeline.vue";
import ContextPanel from "./ContextPanel.vue";
import PendingRequestsPanel from "./PendingRequestsPanel.vue";
import ScrollToBottomButton from "./ScrollToBottomButton.vue";

const props = withDefaults(defineProps<{
  instanceId: string;
  sourceSessionId: string;
  sourceAgentId: string;
  sessionId?: string;
  agentId?: string;
  active?: boolean;
  captured?: SessionChatOverrides;
  sourceAnchor?: SideChatSourceAnchorDTO;
  sourceAvailable?: boolean;
  captureWorkbench?: () => {
    isCurrent: () => boolean;
    bind: (binding: { sessionId: string; agentId: string; sourceAnchor?: SideChatSourceAnchorDTO }) => void;
  };
}>(), { active: true, sourceAvailable: false });
const emit = defineEmits<{
  bound: [binding: { sessionId: string; agentId: string; sourceAnchor?: SideChatSourceAnchorDTO }];
  "open-message-source": [sessionId: string, childId?: string];
  "title-change": [title: string];
  "open-file": [target: { deviceId: string; path: string; isDir?: boolean }];
  "open-browser-link": [url: string];
  "locate-source": [target: { element: HTMLElement }];
  "source-anchor": [anchor: SideChatSourceAnchorDTO | undefined];
}>();
const { t } = useLocale();
const scope = userScopeVersion();
const draftScope = captureDraftScope();
const instanceId = props.instanceId;
const workbench = props.captureWorkbench?.();
const draftKey = `side-chat:${instanceId}`;
const controller = retainedSideChat(instanceId, () => createSideChat({
  sourceSessionId: props.sourceSessionId, sourceAgentId: props.sourceAgentId,
  binding: props.sessionId && props.agentId ? { sessionId: props.sessionId, agentId: props.agentId } : undefined,
  choices: props.sessionId ? undefined : props.captured,
  deps: {
    requestId: () => crypto.randomUUID(), chat: sessions.chat,
    recover: recoverThrough(sessions),
    images: storedImagesToRequest, prepareMessage: prepareAnnotationRequest,
    archive: ids => sessions.batchUpdate(ids, { archived: true }), delete: sessions.batchDelete,
    create: async config => {
      // The first message is the first Side Chat request: enrich it with the source window selection.
      if (config.side_chat_source?.session_id) {
        const resolved = await resolveEngineSession(config.side_chat_source.session_id);
        const selection = resolved.state.captureCreationTarget(resolved.identity);
        assertUserScope(scope);
        if (selection.connection_id && config.connection_id && selection.connection_id !== config.connection_id) {
          throw new Error(t("chat.sideChat.sourceChanged"));
        }
        return sessions.create({ ...config, ...selection });
      }
      return sessions.create(config);
    },
  },
}));
const version = ref(0);
const stopLifecycle = controller.subscribe(() => { version.value++; });
// Publish a new shallow snapshot: the framework-free controller mutates its stable state object.
const state = computed(() => { void version.value; return { ...controller.state }; });
const binding = computed(() => state.value.binding);
const sideSendIntents = createSendIntents({
  requestId: () => crypto.randomUUID(),
  create: sessions.create,
  images: storedImagesToRequest,
  prepare: (snapshot, images) => prepareAnnotationRequest({
    sourceText: snapshot.sourceText,
    content: snapshot.content,
    images: snapshot.images,
  }, images),
  chat: sessions.chat,
  recover: recoverThrough(sessions),
});
const sideEditStoragePrefix = `side-chat:${instanceId}:edit-resends`;
const sideEditResends = createEditResends({
  storage: {
    getItem: key => appStorage.getItem(`${sideEditStoragePrefix}:${key}`),
    setItemDurable: (key, value) => appStorage.setItemDurable(`${sideEditStoragePrefix}:${key}`, value),
    removeItem: key => appStorage.removeItem(`${sideEditStoragePrefix}:${key}`),
  },
  requestId: () => crypto.randomUUID(),
  rollback: sessions.rollback,
  prepare: sideSendIntents.prepare,
  send: sideSendIntents.send,
});
let alive = true;
let draftTimer: ReturnType<typeof setTimeout> | undefined;
let draftRevision = 0;
let restoring = false;
let closed = false;
watch(() => state.value.phase, phase => {
  if (phase !== "closed") return;
  closed = true;
  if (draftTimer) clearTimeout(draftTimer);
  draftTimer = undefined;
}, { immediate: true, flush: "sync" });
// Capture image bytes before usePendingUserImages' own unmount hook releases previews.
onBeforeUnmount(() => {
  if (draftTimer) clearTimeout(draftTimer);
  if (!closed && draftReady.value) void persistDraft();
  alive = false;
  if (!workbench?.isCurrent()) controller.suspend();
  else if (controller.state.busy && !controller.state.binding) {
    // Publish the first creation receipt even if the originating panel has been unmounted.
    const stop = controller.subscribe(() => {
      const { binding, busy } = controller.state;
      if (binding || !busy || !workbench.isCurrent()) stop();
      if (binding) workbench.bind({ ...binding });
    });
  }
  sideEditResends.dispose();
  stopLifecycle();
});
const inputText = ref("");
const composerDrafts = useComposerDrafts();
// Keep the original single-draft identity readable by existing Side Chat draft records.
composerDrafts.restoreState({ activeId: instanceId, drafts: [{ id: instanceId, text: "", images: [] }] });
const draftReady = ref(false);
const draftError = ref(false);
const inputRef = ref<InstanceType<typeof ChatInput> | null>(null);
const timelineRef = ref<InstanceType<typeof ChatSkeletonTimeline> | null>(null);
const panelEl = ref<HTMLElement | null>(null);
const inputAreaEl = ref<HTMLElement | null>(null);
const imagePicker = ref<HTMLInputElement | null>(null);
const pendingImages = usePendingUserImages(() => composerDrafts.activeId.value);

const imagePreviews = computed(() => toGalleryItems(pendingImages.images.value));
watch(inputText, text => {
  if (restoring || closed) return;
  const retained = new Set(retainAnnotationImages(text, pendingImages.images.value).map(image => image.id));
  for (const image of pendingImages.images.value) if (!retained.has(image.id)) pendingImages.remove(image.id);
}, { flush: "sync" });
const agent = computed(() => (timelineRef.value?.agent as AgentStatusView | null | undefined) ?? null);
const contextWindowSnapshot = computed<ContextWindowSnapshot | null>(() => {
  const usage = agent.value?.contextUsage;
  const ownBinding = binding.value;
  if (!usage || usage.window <= 0 || !ownBinding) return null;
  return {
    used: usage.used,
    total: usage.window,
    basis: usage.basis,
    complete: usage.complete,
    identity: { sessionId: ownBinding.sessionId, agentId: ownBinding.agentId, revision: agent.value.rev },
  };
});
const pending = computed(() => (timelineRef.value?.pending as PendingView[] | undefined) ?? []);
const subagents = computed(() => (timelineRef.value?.subagents as SubagentView[] | undefined) ?? []);
const activeSubagents = computed(() => projectActiveSubagents(subagents.value));
provide(ACTIVE_SUBAGENTS_KEY, activeSubagents);
provide(SUBAGENT_FACTS_KEY, computed(() => indexDispatchFacts(activeSubagents.value, projectFinishedFromSnapshot(subagents.value))));
const stuck = ref(true);
const pendingMinimized = ref(false);
const contextOpen = ref(false);
const choices = computed(() => state.value.choices);
const selectedModelId = computed(() => choices.value.model_id ?? "");
const thinkingMode = computed(() => choices.value.thinking ?? "");
const thinkingOptions = computed(() => availableModelsCache.items.value.find(item => item.id === selectedModelId.value)?.thinking_options ?? []);
const permissionMode = computed(() => permissionSelectionId(choices.value.runtime_overrides?.permission));
const workspaces = computed(() => choices.value.runtime_overrides?.workspaces ?? []);
const activeWorkspaceId = computed(() => choices.value.runtime_overrides?.active_workspace_id ?? "");
const workspace = computed(() => {
  const item = workspaces.value.find(item => item.id === activeWorkspaceId.value);
  return item?.device_id && item.path ? { deviceId: item.device_id, path: item.path } : null;
});
const composerDisabled = computed(() => !draftReady.value || !props.active || state.value.busy || state.value.closing || state.value.archived || state.value.phase === "closed" || Boolean(state.value.operation));
const editIntent = computed<UserMessageEditIntent>(() => ({
  models: availableModelsCache.items.value,
  selectedModelId: selectedModelId.value,
  thinkingMode: thinkingMode.value,
  thinkingOptions: thinkingOptions.value,
  permissionMode: permissionMode.value,
  currentWorkspace: workspace.value?.path ?? "",
  currentDeviceId: workspace.value?.deviceId,
  running: agent.value?.status === "running",
}));
const editIntentBox = { intent: editIntent };
const editingRequestIds = {
  of(entryKey: string) {
    return computed(() => sideEditResends.operations.value.some(operation => operation.sourceEntryKey === entryKey && Boolean(operation.pending)));
  },
};
watch(agent, current => { if (current && !closed) controller.applyAgentChoices(current); }, { immediate: true });
provide(REFERENCE_CONTEXT_KEY, computed(() => workspace.value ? { deviceId: workspace.value.deviceId, workspace: workspace.value.path } : undefined));
const sourceAnchor = computed(() => agent.value
  ? sideChatSourceAnchorFromMetadata(agent.value.metadata)
  : props.sourceAnchor);
const title = computed(() => sessionsCache.items.value.find(item => item.id === binding.value?.sessionId)?.title || state.value.title || t("chat.sideChat.title"));
const errorText = computed(() => state.value.error instanceof Error ? state.value.error.message : state.value.error ? String(state.value.error) : "");

watch(sourceAnchor, anchor => emit("source-anchor", anchor), { immediate: true });
watch(title, value => emit("title-change", value), { immediate: true });
watch(binding, value => {
  if (!value) return;
  emit("bound", { ...value, ...(sourceAnchor.value ? { sourceAnchor: sourceAnchor.value } : {}) });
  sessionsCache.invalidate();
  void sessionsCache.get(true).catch(() => undefined);
  void availableModelsCache.get().catch(() => undefined);
}, { immediate: true, flush: "sync" });
watch(() => state.value.archived, archived => {
  if (!archived || !binding.value) return;
  const id = binding.value.sessionId;
  applySessionArchiveState([id], true);
  sessionsCache.set(sessionsCache.items.value.filter(item => item.id !== id));
}, { flush: "sync" });

function currentComposerSnapshot() {
  return { text: inputText.value, images: pendingImages.snapshot(),
    intent: { model_id: controller.choiceTouched("model") ? choices.value.model_id : undefined,
      thinking: controller.choiceTouched("thinking") ? choices.value.thinking : undefined,
      permission: controller.choiceTouched("permission") ? permissionMode.value : undefined } };
}
function draftSnapshot() {
  composerDrafts.commitActive(currentComposerSnapshot());
  return composerDrafts.snapshotState();
}
function applyActiveDraft() {
  const draft = composerDrafts.activeDraft.value;
  inputText.value = draft.text;
  pendingImages.replace(retainAnnotationImages(draft.text, draft.images));
  if (draft.intent) controller.updateChoices({
    ...(draft.intent.model_id ? { model_id: draft.intent.model_id } : {}),
    ...(draft.intent.thinking ? { thinking: draft.intent.thinking } : {}),
    ...(draft.intent.permission ? { runtime_overrides: { permission: permissionForGroup(draft.intent.permission) } } : {}),
  });
}
function changeComposerDraft(change: () => void) {
  if (composerDisabled.value) return;
  restoring = true;
  try { change(); applyActiveDraft(); } finally { restoring = false; }
  draftRevision++;
  void persistDraft();
  if (props.active) void nextTick(() => inputRef.value?.focus());
}
function selectComposerDraft(id: string) {
  changeComposerDraft(() => composerDrafts.select(id, currentComposerSnapshot()));
}
function closeComposerDraft(id: string) {
  changeComposerDraft(() => composerDrafts.close(id, currentComposerSnapshot()));
}
function newComposerDraft() {
  changeComposerDraft(() => composerDrafts.add(currentComposerSnapshot()));
}
async function persistDraft(): Promise<boolean> {
  if (closed || controller.state.phase === "closed") return true;
  if (!alive || !draftReady.value || scope !== userScopeVersion()) return false;
  const saved = await saveComposerDraftState(draftKey, draftSnapshot(), draftScope);
  if (!saved && !closed && alive && userScopeVersion() === scope) ElMessage.error(t("chat.sideChat.draftSaveFailed"));
  return saved;
}
async function restoreDraft() {
  draftError.value = false;
  try {
    let stored;
    let recoveryVersion: number;
    do {
      recoveryVersion = awaitingRecoveryVersion;
      stored = await loadComposerDraftState(draftKey, draftScope);
      if (!alive || userScopeVersion() !== scope || closed) return;
    } while (recoveryVersion !== awaitingRecoveryVersion);
    restoring = true;
    try {
      if (stored) { composerDrafts.restoreState(stored); applyActiveDraft(); }
    } finally { restoring = false; }
    draftReady.value = true;
    applyAcceptedDraft();
  } catch {
    if (alive && userScopeVersion() === scope) draftError.value = true;
  }
}
const awaitingRecoveries = new Map<string, ComposerDraft>();
let awaitingRecoveryVersion = 0;
function receiveWithdrawnDraft(draft: ComposerDraft) {
  if (!draftReady.value) {
    awaitingRecoveryVersion++;
    awaitingRecoveries.set(draft.sourceRequestId ?? draft.id, draft);
    return;
  }
  restoring = true;
  try { composerDrafts.add(currentComposerSnapshot(), draft); applyActiveDraft(); }
  finally { restoring = false; }
  draftRevision++;
  void persistDraft();
  const draftId = composerDrafts.activeId.value;
  if (props.active) void nextTick(() => {
    if (alive && !closed && scope === userScopeVersion() && props.active && draftId === composerDrafts.activeId.value) {
      inputRef.value?.focus("end");
    }
  });
}
const stopRecovery = onWithdrawnDraftStored(recovery => {
  if (!alive || closed || controller.state.phase === "closed" || controller.state.archived
    || recovery.key !== draftKey || recovery.scope.owner !== draftScope?.owner
    || recovery.scope.generation !== scope || scope !== userScopeVersion()) return;
  receiveWithdrawnDraft(recovery.draft);
});
onBeforeUnmount(stopRecovery);
watch(draftReady, ready => {
  if (!ready || closed) return;
  for (const draft of awaitingRecoveries.values()) receiveWithdrawnDraft(draft);
  awaitingRecoveries.clear();
});
function prepareInboxRecovery(draft: ComposerDraft): () => Promise<void> {
  const ownBinding = binding.value;
  if (!alive || closed || !draftReady.value || !ownBinding || scope !== userScopeVersion()
    || controller.state.closing || controller.state.archived || controller.state.phase === "closed") {
    throw new Error(t("chat.sideChat.sessionUnavailable"));
  }
  // Preserve all current input before the shared timeline sends its withdrawal request.
  void persistDraft();
  let recovered = false;
  return async () => {
    if (recovered || closed || controller.state.phase === "closed" || controller.state.archived) return;
    recovered = true;
    if (alive && scope === userScopeVersion() && ownBinding.sessionId === binding.value?.sessionId
      && ownBinding.agentId === binding.value?.agentId) {
      receiveWithdrawnDraft(draft);
    } else if (!await appendWithdrawnDraft(draftKey, draft, draftScope)) {
      throw new Error(t("chat.sideChat.draftSaveFailed"));
    }
  };
}
watch([inputText, pendingImages.images, choices], () => {
  if (!alive || restoring || !draftReady.value || closed || scope !== userScopeVersion()) return;
  draftRevision++;
  if (draftTimer) clearTimeout(draftTimer);
  draftTimer = setTimeout(() => { void persistDraft(); }, 150);
}, { deep: true, flush: "sync" });
let handledAcceptance = "";
function applyAcceptedDraft() {
  const accepted = state.value.accepted;
  if (closed || !alive || !draftReady.value || !accepted || handledAcceptance === accepted.requestId) return;
  handledAcceptance = accepted.requestId;
  composerDrafts.commitActive(currentComposerSnapshot());
  const draft = composerDrafts.drafts.value.find(item => item.id === (accepted.draftId ?? composerDrafts.activeId.value));
  const ids = (images: Array<{ id?: string }>) => JSON.stringify(images.map(image => image.id));
  if (draft?.text === accepted.snapshot.sourceText && ids(draft.images) === ids(accepted.snapshot.images)) {
    restoring = true;
    try {
      if (draft.id === composerDrafts.activeId.value) {
        inputRef.value?.clear();
        // A later identical message must never share the identity of this accepted draft.
        if (composerDrafts.drafts.value.length === 1) composerDrafts.reset();
        else composerDrafts.closeActiveAfterSend();
      } else composerDrafts.close(draft.id, currentComposerSnapshot());
      applyActiveDraft();
    } finally { restoring = false; }
    if (draftTimer) clearTimeout(draftTimer);
    void persistDraft().then(saved => { if (saved) controller.acknowledgeAccepted(accepted.requestId); });
  } else controller.acknowledgeAccepted(accepted.requestId);
}
watch(() => state.value.accepted, applyAcceptedDraft, { flush: "sync" });
void restoreDraft();
void availableModelsCache.get().catch(() => undefined);

function selectModel(modelId: string) {
  controller.updateChoices({ model_id: modelId,
    thinking: clampThinkingToOptions(availableModelsCache.items.value.find(item => item.id === modelId)?.thinking_options ?? [], thinkingMode.value || "off") });
}
function selectThinking(thinking: string) { controller.updateChoices({ thinking: clampThinkingToOptions(thinkingOptions.value, thinking) }); }
function selectPermission(mode: string) { controller.updateChoices({ runtime_overrides: { permission: permissionForGroup(mode) } }); }
function onEditIntentChange(kind: "model" | "thinking" | "permission", value: string): void {
  if (kind === "model") selectModel(value);
  else if (kind === "thinking") selectThinking(value);
  else selectPermission(value);
}
let editRevision = 0;
async function resendEditedMessage(entryKey: string, text: string, attachments: InlineResendImages): Promise<void> {
  const ownBinding = binding.value;
  if (!ownBinding || !timelineRef.value || state.value.busy || state.value.closing || state.value.archived) return;
  if (agent.value?.status === "running") {
    ElMessage.warning(t("chat.replyRunningCannotResend"));
    return;
  }
  const boundary = findRewindCheckpoint(timelineRef.value.store?.state.nodes ?? [], entryKey);
  if (!boundary) {
    ElMessage.warning(t("chat.noRewindBoundary"));
    return;
  }
  const parsed = parseEditorContent(text);
  const images = retainAnnotationImages(text, attachments.images);
  if (!parsed.bodyText.trim() && !parsed.command && !images.length) return;
  const snapshot: SendSnapshot = {
    sourceText: text,
    content: parsed.bodyText,
    ...(boundary.metadata ? { metadata: structuredClone(boundary.metadata) } : {}),
    images,
    overrides: structuredClone(choices.value),
    sessionId: ownBinding.sessionId,
    selectionVersion: ++editRevision,
    workspaceChoiceVersion: editRevision,
  };
  try {
    const intent = sideSendIntents.capture(`side-edit:${entryKey}`, editRevision, snapshot);
    const operation = sideEditResends.capture(boundary.requestId, `side-edit:${entryKey}`, ownBinding.agentId, boundary.checkpointId, intent, entryKey);
    await sendSideEdit(operation);
  } catch (error) {
    if (alive && !closed) ElMessage.error(error instanceof Error ? error.message : String(error));
  }
}
async function sendSideEdit(operation: EditResend) {
  const ownBinding = binding.value;
  if (closed || !alive || !props.active || state.value.busy || state.value.closing || state.value.archived
    || !ownBinding || ownBinding.sessionId !== operation.intent.sessionId) return;
  try {
    if (!operation.rewound && operation.checkpointId === undefined) {
      const boundary = operation.sourceEntryKey
        ? findRewindCheckpoint(timelineRef.value?.store?.state.nodes ?? [], operation.sourceEntryKey)
        : findSavedRewindCheckpoint(timelineRef.value?.store?.state.nodes ?? [], operation.sourceRequestId, operation.legacyToSeq);
      if (boundary && boundary.rewindToSeq !== undefined) {
        sideEditResends.attachCheckpoint(operation, {
          sessionId: ownBinding.sessionId,
          sourceAgentId: ownBinding.agentId,
          sourceRequestId: operation.sourceRequestId,
          rewindToSeq: boundary.rewindToSeq,
          rewindCheckpointId: boundary.checkpointId,
        });
      }
    }
    await sideEditResends.send(operation, { afterRollback: async () => { await timelineRef.value?.refresh?.(); } });
  } catch (error) {
    if (alive && !closed) ElMessage.error(error instanceof Error ? error.message : String(error));
  }
}
function dismissSideEdit(operation: EditResend) {
  try { sideEditResends.dismiss(operation); }
  catch (error) { ElMessage.error(error instanceof Error ? error.message : String(error)); }
}
async function sendHtmlAnswer(sessionId: string, action: NonNullable<SessionChatOverrides["html_action"]>): Promise<boolean> {
  if (closed || !alive || scope !== userScopeVersion() || composerDisabled.value || sessionId !== binding.value?.sessionId) return false;
  try {
    const accepted = await controller.sendHtmlAnswer(sessionId, action);
    if (accepted && alive && !closed && props.active) timelineRef.value?.scrollToBottom();
    return accepted;
  } catch (error) {
    if (alive && !closed && scope === userScopeVersion() && !controller.state.error) {
      ElMessage.error(error instanceof Error ? error.message : String(error));
    }
    return false;
  }
}
async function send(text: string) {
  if (closed || !draftReady.value || !alive || !props.active || state.value.closing || state.value.archived) return;
  inputText.value = text;
  const images = retainAnnotationImages(text, pendingImages.snapshot());
  const unavailable = images.find(image => image.restoreError);
  if (unavailable) { ElMessage.error(unavailable.restoreError!); return; }
  const parsed = parseEditorContent(text);
  if (!parsed.bodyText.trim() && !parsed.command && !images.length) return;
  if (parsed.command?.kind === "compact" && images.length) { ElMessage.warning(t("chat.sideChat.compactNoImages")); return; }
  const model = availableModelsCache.items.value.find(item => item.id === selectedModelId.value);
  if (!model || !permissionMode.value || !isKnownPermissionGroupId(permissionMode.value) || !thinkingMode.value
    || thinkingOptions.value.length && !thinkingOptions.value.some(item => item.value === thinkingMode.value)
    || !thinkingOptions.value.length && thinkingMode.value !== "off") {
    ElMessage.error(t("chat.sideChat.reselectIntents")); return;
  }
  const permission = { ...permissionForGroup(permissionMode.value),
    ...(!controller.choiceTouched("permission") && agent.value?.permission?.preset === permissionMode.value
      && agent.value.permission.name !== null ? { name: agent.value.permission.name } : {}) };
  // Tokens are self-describing; no metadata enrichment for conversation comments.
  const messageMetadata = composerDrafts.activeDraft.value.metadata;
  try {
    await controller.send({ sourceText: text, content: parsed.bodyText, images, revision: draftRevision,
      draftId: composerDrafts.activeId.value, metadata: messageMetadata,
      captured: props.sessionId ? undefined : props.captured,
      title: text.trim().slice(0, 80) || t("chat.sideChat.title"), overrides: {
        model_id: selectedModelId.value, thinking: thinkingMode.value,
        runtime_overrides: { ...choices.value.runtime_overrides, permission },
        ...(parsed.command?.kind === "compact" ? { command: { name: "compact", instruction: parsed.bodyText.trim() } } : {}) } });
    if (!closed && alive && userScopeVersion() === scope) timelineRef.value?.scrollToBottom();
  } catch { /* The lifecycle's recovery row retains the immutable input and request IDs. */ }
}
async function retrySend() {
  try { await controller.retry(); } catch { /* Recovery remains visible until an authoritative receipt arrives. */ }
}
const interrupting = ref(false);
async function interrupt() {
  const ownBinding = binding.value;
  const runId = agent.value?.runId;
  if (closed || !alive || scope !== userScopeVersion() || !ownBinding || !runId || state.value.archived || interrupting.value) return;
  interrupting.value = true;
  try { await sessions.interrupt(ownBinding.sessionId, runId); }
  catch (error) { if (!closed && alive && scope === userScopeVersion()) ElMessage.error(error instanceof Error ? error.message : t("chat.sideChat.stopFailed")); }
  finally { interrupting.value = false; }
}
async function addImages(files: File[]) {
  try {
    const result = await pendingImages.addFiles(files);
    if (alive && !result.cancelled && result.rejected) ElMessage.warning(imageLimitHint());
  } catch { if (alive && scope === userScopeVersion()) ElMessage.error(t("chat.sideChat.imageReadFailed")); }
}
function pickImages(event: Event) {
  const input = event.target as HTMLInputElement;
  void addImages(Array.from(input.files ?? []));
  input.value = "";
}
async function answerApproval(blockId: string, approved: boolean) {
  assertUserScope(scope);
  if (closed || !alive || !binding.value || state.value.archived) throw new Error(t("chat.sideChat.sessionUnavailable"));
  await sessions.confirm({
    session_id: binding.value.sessionId, block_id: blockId,
    response: { kind: "approval", decision: approved ? "approved" : "rejected" },
  });
}
async function confirmEnvironment(blockId: string, values: Record<string, string>) {
  assertUserScope(scope);
  if (closed || !alive || state.value.archived) throw new Error(t("chat.sideChat.sessionUnavailable"));
  const sessionId = binding.value?.sessionId;
  if (!sessionId) throw new Error(t("chat.sessionClosed"));
  await sessions.confirmEnvironment({ session_id: sessionId, block_id: blockId, values });
}

async function answerQuestion(blockId: string, content: string, outcome: "resolved" | "cancelled") {
  assertUserScope(scope);
  if (closed || !alive || !binding.value || state.value.archived) throw new Error(t("chat.sideChat.sessionUnavailable"));
  await sessions.confirm({
    session_id: binding.value.sessionId, block_id: blockId,
    response: outcome === "resolved"
      ? { kind: "tool_result", outcome, content }
      : { kind: "tool_result", outcome },
  });
}
const bus = provideSessionBus();
const stopFile = bus.on<{ deviceId: string; path: string; isDir?: boolean }>(SESSION_BUS_EVENTS.openFile, target => emit("open-file", target));
const stopBrowserLink = bus.on<{ sessionId: string; url: string }>(SESSION_BUS_EVENTS.openBrowserLink, request => {
  if (!alive || closed || !props.active || scope !== userScopeVersion() || state.value.closing || state.value.archived) return;
  const ownBinding = binding.value;
  if (!ownBinding || request.sessionId !== ownBinding.sessionId) return;
  emit("open-browser-link", request.url);
});
const stopContent = bus.on<{ deviceId: string; filename: string; path: string; payload: string }>(SESSION_BUS_EVENTS.contentRefPicked, target => {
  if (props.active) inputRef.value?.insertContent(target.deviceId, target.filename, target.path, target.payload);
});
const stopConversationAnnotation = bus.on<ConversationAnnotationInput>(SESSION_BUS_EVENTS.conversationAnnotationCreated, payload => {
  if (!props.active || closed || !draftReady.value || !alive || state.value.closing || state.value.archived) return;
  try {
    if (payload.target.text.length > ANNOTATION_TEXT_LIMIT) throw new Error(t("chat.annotation.tooLong", { limit: ANNOTATION_TEXT_LIMIT }));
    const token = encodeAnnotationToken({ kind: "conversation", text: payload.target.text, comment: payload.comment, agentId: payload.target.agentId });
    if (!inputRef.value?.insertAnnotation(token)) throw new Error(t("chat.annotation.missing"));
  } catch (error) {
    ElMessage.error(error instanceof Error ? error.message : String(error));
  }
});
onBeforeUnmount(() => { stopFile(); stopBrowserLink(); stopContent(); stopConversationAnnotation(); });
function locateSource(event: MouseEvent) { emit("locate-source", { element: event.currentTarget as HTMLElement }); }
async function beforeClose(): Promise<boolean> {
  if (controller.state.serverClosed) return true;
  const result = await controller.beforeClose(async () => {
    try {
      await ElMessageBox.confirm(t("chat.sideChat.deleteConfirm"), t("chat.sideChat.deleteTitle"), {
        type: "warning", confirmButtonText: t("chat.sideChat.deleteAction"), cancelButtonText: t("chat.sideChat.cancel"),
      });
      return alive && scope === userScopeVersion();
    } catch { return false; }
  });
  if (result) {
    closed = true;
    if (draftTimer) clearTimeout(draftTimer);
    // Host closure already clears descriptors and drafts in the workbench lifecycle handler.
    if (!controller.state.serverClosed) {
      try { clearComposerDraftState(draftKey, draftScope); }
      catch {
        if (alive && scope === userScopeVersion()) ElMessage.error(t("chat.sideChat.draftClearFailed"));
        return false;
      }
    }
    forgetSideChat(instanceId);
  }
  return result;
}
defineExpose({ beforeClose });
</script>

<style scoped>
.side-chat-panel { display: flex; flex: 1 1 auto; flex-direction: column; width: 100%; min-width: 0; min-height: 0; height: 100%; overflow: hidden; background: var(--color-bg-primary); }
.side-chat-header { display: flex; align-items: center; gap: var(--space-2); padding: var(--space-2) var(--space-3); border-bottom: 1px solid var(--color-border-lighter); }
.side-chat-source { display: inline-flex; align-items: center; gap: var(--space-1); flex-shrink: 0; border: 0; border-radius: var(--radius-sm); padding: var(--space-1) var(--space-2); background: transparent; color: var(--color-text-secondary); cursor: pointer; font: inherit; font-size: var(--font-size-sm); }
.side-chat-source-icon {
  width: 16px;
  height: 16px;
  flex: 0 0 16px;
  background-color: currentColor;
  -webkit-mask: url("../../assets/icons/ui/side-chat-source.svg") center / contain no-repeat;
  mask: url("../../assets/icons/ui/side-chat-source.svg") center / contain no-repeat;
}
.side-chat-source:hover { background: var(--color-bg-hover); }
.side-chat-source:focus-visible, .side-chat-notice button:focus-visible { outline: 2px solid var(--color-primary); outline-offset: 2px; }
.side-chat-body { display: flex; flex: 1; flex-direction: column; min-height: 0; min-width: 0; }
.side-chat-body > :deep(.timeline-shell) { flex: 1; min-height: 0; }
.side-chat-body > :deep(.timeline-shell > .skeleton-timeline) {
  padding-left: var(--space-5);
  padding-right: var(--space-4);
}
.side-chat-welcome { display: flex; flex: 1; flex-direction: column; align-items: center; justify-content: center; min-height: 0; padding: var(--space-6); text-align: center; color: var(--color-text-secondary); }
.side-chat-welcome strong { font-size: var(--font-size-md); color: var(--color-text-primary); }
.side-chat-welcome p { max-width: 30em; margin: var(--space-2) 0 0; line-height: 1.6; font-size: var(--font-size-sm); }
.side-chat-input { position: relative; flex-shrink: 0; padding: var(--space-3) var(--space-5) var(--space-3); }
/* Same 12px gap above the composer area's top edge as the main chat and the subagent detail. */
.side-chat-input > :deep(.scroll-bottom-btn) { bottom: calc(100% + var(--space-3)); }
.side-chat-notice { display: flex; gap: var(--space-2); align-items: center; justify-content: space-between; margin-bottom: var(--space-2); color: var(--color-text-secondary); font-size: var(--font-size-sm); overflow-wrap: anywhere; }
.side-edit-draft { white-space: pre-wrap; max-height: 8em; overflow: auto; }
.side-edit-actions { display: flex; flex-wrap: wrap; gap: var(--space-1); }
.side-chat-notice.is-error { color: var(--color-danger); }
.side-chat-notice button { flex-shrink: 0; border: 1px solid var(--color-border-lighter); border-radius: var(--radius-sm); background: var(--color-bg-primary); padding: var(--space-1) var(--space-2); color: var(--color-text-primary); cursor: pointer; font: inherit; }
.side-chat-notice button:disabled { cursor: default; opacity: 0.5; }
</style>
