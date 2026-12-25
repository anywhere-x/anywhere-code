<template>
  <div class="chat-input-container" :class="{ 'chat-input--large': large }">
    <div class="chat-input-shell" @dragover.prevent @drop.prevent="onDropFile">
      <ComposerDraftTabs
        v-if="draftTabs.length > 1"
        :tabs="draftTabs"
        :active-id="activeDraftId"
        :id-prefix="draftIdPrefix"
        :disabled="disabled"
        @select="$emit('select-draft', $event)"
        @close="$emit('close-draft', $event)"
        @new="$emit('new-draft')"
      />

      <!-- Input body -->
      <div
        :id="`${draftIdPrefix}-panel`"
        class="chat-input-frame"
        :role="draftTabs.length > 1 ? 'tabpanel' : undefined"
        :aria-labelledby="draftTabs.length > 1 ? `${draftIdPrefix}-tab-${activeDraftId}` : undefined"
      >
        <UserImageGallery
          v-if="images.length && !preparingSend"
          class="chat-input-images"
          :items="images"
          :removable="!disabled"
          size="compact"
          @remove="$emit('remove-image', $event)"
        />
        <ChatEditor
          ref="editorRef"
          :model-value="preparingSend ? '' : text"
          :placeholder="placeholder"
          :disabled="disabled || preparingSend !== null"
          :show-commands="props.showCommands"
          :current-workspace="props.currentWorkspace"
          :current-device-id="props.currentDeviceId"
          :annotation-images="props.annotationImages"
          :annotation-payloads="props.annotationPayloads"
          :current-session-id="props.currentSessionId"
          @update:model-value="onEditorText"
          @paste-images="$emit('paste-images', $event)"
          @send="onEnterSend"
        />
      </div>

      <!-- Bottom: left (+ button / agent / permission mode) + right (context usage / model / thinking effort / send) -->
      <div class="chat-footer composer-footer">
        <div class="footer-left composer-footer-left">
          <!-- Attachment + button -->
          <button
            v-if="showAttach"
            type="button"
            class="chip-btn attach-btn"
            :title="$t('chat.deviceBar.chooseFile')"
            :disabled="disabled"
            @click="$emit('attach')"
          >
            <el-icon><FolderOpened /></el-icon>
          </button>
          <!-- Permission mode -->
          <PermissionSelect
            v-if="showPermissionSelect"
            v-model="permissionMode"
            :disabled="disabled"
          />
        </div>

        <div class="footer-right composer-footer-right">
          <!-- Context usage ring: a thin solid-colour line + 9-category hover details + click opens the Debug panel.
               With no data it renders the empty grey ring as the Debug entry fallback (always clickable). -->
          <ContextWindowRing
            v-if="showDebug"
            :context-window="contextWindow"
            @open-debug="$emit('open-debug')"
          />
          <!-- Model selection (self-built popover; the thinking-effort slider joins the same popover and the trigger carries the tier badge) -->
          <ModelSelect
            v-if="showModelSelect"
            v-model="selectedModelId"
            v-model:thinking-value="thinkingMode"
            :options="props.models"
            :thinking-options="showThinkingSelect ? thinkingOptions : []"
            :thinking-ghost="thinkingGhost"
            :disabled="disabled"
          />
          <!-- Running without sendable content: stop the current reply.
               It is not disabled by `disabled` — the reply can still be terminated while editing a history message. -->
          <button
            v-if="running && !canSend"
            type="button"
            class="stop-btn composer-footer-stop"
            :title="$t('chat.input.stopReply')"
            @click="$emit('interrupt')"
          >
            <span class="stop-mark composer-footer-stop-mark"></span>
          </button>
          <!-- Sendable content takes priority while running; click and Enter both send to the session inbox. -->
          <button
            v-else
            type="button"
            class="send-btn"
            :disabled="!canSend"
            :title="canSend ? $t('chat.input.sendTitle') : $t('chat.input.emptyTitle')"
            @click="onSendClick"
          >
            <ChatIcon class="send-arrow" name="send" />
          </button>
        </div>
      </div>
      <div v-if="sendOnEnter" class="chat-input-send-status" :class="{ 'is-preparing': showPreparingStatus }" role="status">
        <span class="chat-input-send-spinner" aria-hidden="true"></span>
        {{ $t('chat.input.preparingResources') }}
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, watch, useId, nextTick } from "vue";
import "./composerFooter.css";
import ComposerDraftTabs from "./ComposerDraftTabs.vue";
import { FolderOpened } from "../../icons/element";
import ModelSelect from "./ModelSelect.vue";
import PermissionSelect from "./PermissionSelect.vue";
import ChatEditor from "./ChatEditor.vue";
import ChatIcon from "./ChatIcon.vue";
import UserImageGallery from "./UserImageGallery.vue";
import { getDragData, readLocalFilePaths } from "../../utils/fileClipboard";
import type { ContextWindowSnapshot } from "../../api";
import type { ImageGalleryItem, StoredUserImage } from "../../types/userImages";
import type { ConversationAnnotationInput } from "../../types/browserAnnotations";
import ContextWindowRing from "./ContextWindowRing.vue";
import { t } from "../../composables/useLocale";

const props = withDefaults(
  defineProps<{
    /**Controlled input text (v-model:text). */
    modelText?: string;
    /**Preview of images to send; state and URL lifetime are managed by an external composable. */
    images?: ImageGalleryItem[];
    annotationImages?: StoredUserImage[];
  /** Pending message-text annotation payloads for chip rendering. */
  annotationPayloads?: ConversationAnnotationInput[];
    placeholder?: string;
    disabled?: boolean;
    sendOnEnter?: (text: string) => Promise<void>;
    /** The composer owner can stay the same while its first send creates a session. */
    sendScope?: string;
    running?: boolean;
    /**Large composer (home page and other roomy contexts) — increases the input area's height. */
    large?: boolean;
    /**Show the Debug entry button. */
    showDebug?: boolean;
    /**Show the attachment button. */
    showAttach?: boolean;
    /**Show the model selector (used on the home page). */
    showModelSelect?: boolean;
    /**Show the thinking-effort area (the tier slider joins the model selection popover; must be enabled together with showModelSelect). */
    showThinkingSelect?: boolean;
    /**Show the permission mode selector. */
    showPermissionSelect?: boolean;
    /**Context window snapshot (drives the conic-gradient ring on the right). */
    contextWindow?: ContextWindowSnapshot | null;
    /**Model candidate list. */
    models?: Array<{ id: string; model?: string; provider?: string; provider_name?: string; provider_type?: string; context_size?: number | null; multimodal?: number | boolean }>;
    /**Externally controlled selected values (v-model:modelId / v-model:thinking / v-model:permission). */
    selectedModelId?: string;
    thinkingMode?: string;
    permissionMode?: string;
    /**Selectable thinking tiers (passed in dynamically per the selected model's capability); defaults to the built-in three tiers for backward compatibility. */
    thinkingOptions?: Array<{ value: string; label: string }>;
    /**Ghost tier label (echoes the raw tier name when the identity cannot be resolved, shown as "original · does not exist"). */
    thinkingGhost?: string;
    /**Whether the slash panel shows built-in commands (compact/clear); passed through to ChatEditor. */
    showCommands?: boolean;
    /**Current workspace and its device; passed through to ChatEditor for slash skill candidates. */
    currentWorkspace?: string;
    currentDeviceId?: string;
    currentSessionId?: string;
    /**Whether to clear the editor automatically after sending; editors that need asynchronous confirmation can turn this off and let the parent clear after success. */
    clearOnSend?: boolean;
    /**Multiple input drafts; a tab bar appears above the editing area when there is more than one. */
    draftTabs?: Array<{ id: string; label: string; origin?: "withdrawn"; imageCount?: number }>;
    activeDraftId?: string;
  }>(),
  {
    modelText: "",
    images: () => [],
    placeholder: t("chat.input.placeholder"),
    disabled: false,
    running: false,
    large: false,
    showDebug: false,
    showAttach: false,
    showModelSelect: false,
    showThinkingSelect: true,
    showPermissionSelect: false,
    contextWindow: null,
    models: () => [],
    selectedModelId: "",
    thinkingMode: "off",
    permissionMode: "workspace_default",
    thinkingGhost: "",
    thinkingOptions: () => [],
    showCommands: true,
    currentWorkspace: "",
    currentDeviceId: "",
    draftTabs: () => [],
    activeDraftId: "",
    clearOnSend: true,
  },
);

const emit = defineEmits<{
  send: [text: string];
  interrupt: [];
  "open-debug": [];
  attach: [];
  "paste-images": [files: File[]];
  "remove-image": [id: string];
  "update:modelText": [text: string];
  "update:modelId": [id: string];
  "update:thinking": [mode: string];
  "update:permission": [mode: string];
  "select-draft": [id: string];
  "close-draft": [id: string];
  "new-draft": [];
}>();

const draftIdPrefix = `composer-${useId()}`;

const text = ref(props.modelText);
const editorRef = ref<InstanceType<typeof ChatEditor>>();
const preparingSend = ref<symbol | null>(null);
const showPreparingStatus = ref(false);
watch(preparingSend, (operation, _, onCleanup) => {
  if (!operation) {
    showPreparingStatus.value = false;
    return;
  }
  const delay = setTimeout(() => { showPreparingStatus.value = true; }, 120);
  onCleanup(() => clearTimeout(delay));
}, { flush: "sync" });
const sendScope = computed(() => props.sendScope ?? props.currentSessionId);
watch(sendScope, () => { preparingSend.value = null; }, { flush: "sync" });

// v-model:text two-way sync
watch(
  () => props.modelText,
  (v) => {
    if (v !== text.value) text.value = v;
  },
);
watch(text, (v) => emit("update:modelText", v), { flush: "sync" });

// Only a user action reports a selection; a snapshot backfill from the parent must not be treated as a manual pick.
const selectedModelId = computed({ get: () => props.selectedModelId, set: (value: string) => emit("update:modelId", value) });
const thinkingMode = computed({ get: () => props.thinkingMode, set: (value: string) => emit("update:thinking", value) });
const permissionMode = computed({ get: () => props.permissionMode, set: (value: string) => emit("update:permission", value) });

// Only the saved model declares its selectable tiers.
const thinkingOptions = computed(() => props.thinkingOptions);
const canSend = computed(() =>
  (text.value.trim().length > 0 || props.images.length > 0) && !props.disabled && !preparingSend.value,
);

/**Editor text callback: updates the local ref (the watch syncs the parent's v-model:text automatically). */
function onEditorText(v: string) {
  // The submitted draft stays with the parent until it receives a send receipt.
  if (preparingSend.value) return;
  if (text.value !== v) text.value = v;
}

function onSend(editorText?: string) {
  // Enter carries CodeMirror's current document. Publish the exact submitted text
  // before the parent captures its draft revision; a queued v-model echo must not
  // turn the same draft into a newer edit while the request is in flight.
  // Whitespace is part of Markdown syntax (notably indented code), so only trim
  // for the empty check; the parser and edit/retry snapshots need the original document.
  const value = editorText ?? text.value;
  if ((!value.trim() && props.images.length === 0) || props.disabled || preparingSend.value) return;
  text.value = value;
  emit("send", value);
  // A normal send clears immediately; an editor that needs asynchronous confirmation is cleared by the parent after
  // success, so cancelling the confirmation does not lose the user's edited content.
  if (props.clearOnSend) {
    text.value = "";
    editorRef.value?.clear();
  }
}

async function onEnterSend(value: string) {
  if (!props.sendOnEnter) {
    onSend(value);
    return;
  }
  if ((!value.trim() && props.images.length === 0) || props.disabled || preparingSend.value) return;
  const operation = Symbol();
  const scope = sendScope.value;
  preparingSend.value = operation;
  editorRef.value?.blur();
  try {
    text.value = value;
    await props.sendOnEnter(value);
  } finally {
    if (preparingSend.value === operation) {
      preparingSend.value = null;
      await nextTick();
      if (sendScope.value === scope && !preparingSend.value && !props.disabled) editorRef.value?.focus();
    }
  }
}

/**Send button click (no event argument). */
function onSendClick() {
  onSend();
}

/**Dropping a file onto the composer (device file tree / desktop OS files) -> insert a file link reference. */
function onDropFile(e: DragEvent) {
  // The editing area (CodeMirror) already handled the drop and called preventDefault; this only covers the areas outside it (status bar / bottom bar).
  if (props.disabled || preparingSend.value || e.defaultPrevented) return;
  const data = getDragData(e.dataTransfer);
  if (data) {
    editorRef.value?.insertFile(data.deviceId, data.path, data.type === "directory");
    editorRef.value?.focus();
    return;
  }
  // The local path is stashed by the desktop shell and cleared once taken: fetch it only when this drag actually carried
  // files, otherwise a leftover path from the previous event would be consumed and an incorrect file link inserted.
  const localPaths = (e.dataTransfer?.files?.length ?? 0) ? readLocalFilePaths() : [];
  if (localPaths.length) {
    for (const f of localPaths) editorRef.value?.insertFile("local", f.path, f.isDir);
    editorRef.value?.focus();
  }
}

defineExpose({
  clear: () => {
    text.value = "";
    editorRef.value?.clear();
  },
  focus: (position?: "end") => editorRef.value?.focus(position),
  /**Lets the parent insert a file reference at the editor cursor after an attachment is picked. */
  insertFile: (deviceId: string, path: string, isDir?: boolean) =>
    editorRef.value?.insertFile(deviceId, path, isDir),
  /**Lets the parent insert an @element token at the editor cursor after a browser element is picked. */
  insertElement: (descriptor: string) => editorRef.value?.insertElement(descriptor),
  insertAnnotation: (id: string) => editorRef.value?.insertAnnotation(id) ?? false,
  /**Lets the parent insert an @content token at the editor cursor after a selection hint in the file panel. */
  insertContent: (deviceId: string, filename: string, path: string, payload: string) =>
    editorRef.value?.insertContent(deviceId, filename, path, payload),
});
</script>

<!-- The scoped styles are extracted into a separate file (375 lines) for maintainability. -->
<style scoped src="./ChatInput.css"></style>

<!-- Non-scoped: the dropdown popper teleports to body, so only global styles can reach it. -->
<style>
/* The width is left entirely to Element Plus's own fitInputWidth (select-v2 defaults to true):
   - .el-select-dropdown / the virtual list receive an inline width (= the trigger's offsetWidth)
   - each <li> is set to position:absolute + width:100% by the virtual list and fills the panel automatically
   - .el-vl__window hides its scrollbar by default, so no width difference appears
   Do not set min-width/max-width/width !important to override any of these — each one would make the popper container
   and the dropdown's inline width disagree and leave a blank strip to the right of the hover background. Only visual
   details are adjusted here. */
.chat-select-popper .el-select-dropdown__item {
  height: auto !important;
  line-height: 1.5;
  padding: var(--space-2) var(--space-3);
}
.chat-select-popper .el-select-dropdown__item .select-option {
  display: flex;
  align-items: center;
  column-gap: var(--space-1-75);
  width: 100%;
  overflow: hidden;
}
.chat-select-popper .select-option-icon {
  font-size: var(--font-size-md);
  flex: 0 0 auto;
  color: var(--color-text-tertiary, #9e978d);
}
.chat-select-popper .select-option-label {
  flex: 1 1 auto;
  min-width: 0;
  font-size: var(--font-size-sm);
  font-weight: 600;
  color: var(--color-text-primary, #2d2a26);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.chat-select-popper .select-option-text {
  display: flex;
  flex-direction: column;
  gap: var(--space-0-5);
  min-width: 0;
  flex: 1 1 auto;
}
.chat-select-popper .select-option-text strong {
  font-size: var(--font-size-sm);
  font-weight: 600;
  color: var(--color-text-primary, #2d2a26);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.chat-select-popper .select-option-text small {
  display: inline-flex;
  gap: var(--space-1-5);
  align-items: center;
  font-size: var(--font-size-caption);
  color: var(--color-text-tertiary, #9e978d);
  white-space: nowrap;
}
</style>
