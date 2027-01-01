<template>
  <!--
    The "edit and resend" container for a user message: the complete interaction shell of one message.

    Non-edit state: the bubble (injected by the host through the #bubble slot) + the action row (copy / edit);
    edit state: the whole message is replaced in place by the **same component** as the bottom composer
    (ChatInput) — model/permission/thinking effort/attachments/slash commands are all available, fully
    aligned with the bottom composer.

    State ownership: the edit state is local UI state of this message and never enters the engine or the
    store — cancelling simply exits, and sending goes through the host-provided onResend (the
    revert + resend transaction lives in that layer).

    Reactivity contract: intent / sending are **refs** handed down by the host (the skeleton only repaints
    the whole row when node rev changes, so ordinary prop changes never reach here; refs let the editor
    track session-intent changes itself — switching the model in the bottom composer switches the selector
    here too).
  -->
  <div class="user-msg-edit-root" :class="{ 'is-editing': editing }" @mouseenter="refreshTime" @focusin="refreshTime">
    <!-- Non-edit state: bubble + action row -->
    <div v-if="!editing" class="user-msg-edit-view">
      <!-- Mirror of the action row below the bubble: those buttons stay laid out (only their opacity
           changes) so hovering never shifts the message, which otherwise leaves the bubble with a
           hidden 28px slot underneath and nothing above. This spacer gives the top the same slot, so
           the bubble sits centred between its neighbours. -->
      <div v-if="sender || fromCard || showTopSpacer" class="user-msg-actions-spacer" :aria-hidden="sender || fromCard ? undefined : 'true'">
        <button v-if="sender" type="button" class="message-source" :title="senderName" @click.stop="emit('openSource', sender.session_id)">
          <ChatIcon name="agent" class="message-source-icon" />
          <span class="message-source-label">
            <span class="message-source-caption">{{ $t('chat.appSender') }}</span>
            <span class="message-source-title">{{ senderName }}</span>
          </span>
        </button>
        <span v-else-if="fromCard" class="card-source">
          <svg viewBox="0 0 16 16" width="14" height="14" fill="currentColor" aria-hidden="true">
            <path d="M6.5 2C7.4 6.3 8.3 7.2 12.5 8.5C8.3 9.5 7.4 10.5 6.5 15C5.5 10.5 4.6 9.5.5 8.5C4.6 7.2 5.5 6.3 6.5 2ZM13 0C13.5 2 14 2.5 16 3C14 3.5 13.5 4 13 6C12.5 4 12 3.5 10 3C12 2.5 12.5 2 13 0Z"/>
          </svg>
          {{ $t('chat.message.htmlReply') }}
        </span>
      </div>
      <div class="user-msg-edit-bubble msg-bubble user-bubble" :class="{ 'card-answer': fromCard }">
        <slot name="bubble" />
      </div>
      <div class="user-msg-footer">
        <div class="user-msg-actions">
          <time v-if="sentAtLabel" class="user-msg-sent-at" :datetime="sentAtIso ?? undefined">{{ sentAtLabel }}</time>
          <UserMessageCopyButton v-if="copyable" :msg="msg" />
          <UserMessageActionButton
            v-if="canWithdraw"
            :icon="WithdrawIcon"
            :title="withdrawingState ? $t('chat.message.withdrawing') : $t('chat.message.withdraw')"
            :disabled="withdrawingState"
            :aria-busy="withdrawingState"
            @action="canWithdraw && !withdrawingState && emit('withdraw')"
          />
          <UserMessageActionButton
            v-if="canEdit"
            :icon="EditPen"
            :title="$t('chat.message.editAndResend')"
            @action="startEdit"
          />
        </div>
        <!-- The message group already announces unread to assistive technology. -->
        <span v-if="unread" class="user-msg-unread" aria-hidden="true">{{ $t('chat.message.unread') }}</span>
      </div>
    </div>

    <!-- Edit state: an inline composer fully aligned with the bottom composer -->
    <div v-else class="user-msg-edit-composer">
      <ChatInput
        ref="editorRef"
        v-model:model-text="draft"
        :images="imagePreviews"
        :annotation-images="images"
        :show-attach="true"
        :show-permission-select="true"
        :show-model-select="true"
        :show-thinking-select="true"
        :models="intentState?.models"
        :selected-model-id="intentState?.selectedModelId"
        :thinking-mode="intentState?.thinkingMode"
        :thinking-options="intentState?.thinkingOptions"
        :thinking-ghost="intentState?.thinkingGhost"
        :permission-mode="intentState?.permissionMode"
        :current-workspace="intentState?.currentWorkspace"
        :current-device-id="intentState?.currentDeviceId"
        :clear-on-send="false"
        :placeholder="$t('chat.message.editPlaceholder')"
        :disabled="sendingState"
        @send="onSend"
        @attach="onAttach"
        @paste-images="onPasteImages"
        @remove-image="removeImage"
        @update:model-id="(id: string) => emit('update:model-id', id)"
        @update:thinking="(mode: string) => emit('update:thinking', mode)"
        @update:permission="(mode: string) => emit('update:permission', mode)"
      />
      <div class="user-msg-edit-actions">
        <span v-if="sendingState" class="user-msg-edit-hint-text" role="status">
          <span class="user-msg-edit-spinner" aria-hidden="true"></span>
          {{ $t('chat.message.resending') }}
        </span>
        <button
          v-else
          type="button"
          class="user-msg-edit-cancel"
          @click="cancelEdit"
        >
          <el-icon class="user-msg-edit-cancel-icon" aria-hidden="true"><Close /></el-icon>
          <span>{{ $t('chat.message.cancelEdit') }}</span>
        </button>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * View state machine of edit-and-resend: view (bubble) <-> edit (composer).
 *
 * Key decisions:
 * 1. **The edit state reuses ChatInput itself** (it does not imitate one) — the only guarantee of
 *    "fully aligned with the bottom composer". Model selection, permission mode, thinking effort,
 *    attachments, slash commands and file drops all work out of the box.
 * 2. **The intent value is handed down one-way by the host as a ref**: changing the model/permission in
 *    the editor changes the session's send intent — the same state as the bottom composer (update
 *    events bubble up to the host).
 * 3. **Sending does not clear the content** (clearOnSend=false): resending is a two-step
 *    "revert + send" transaction, and the edited content must survive a failure. On success the old
 *    node is reverted by the engine and this component unmounts with it.
 */
import { computed, nextTick, onBeforeUnmount, ref, unref, watch, type Ref } from "vue";
import type { AnywhereMessageSource } from "../../../../contracts/product-tools";
import type { UserMessageView } from "../../view/entryViews";
import { Close, EditPen } from "../../icons/element";
import ChatIcon from "./ChatIcon.vue";
import WithdrawIcon from "./WithdrawIcon.vue";
import type { MessageItem } from "../../api";
import { userMessageEditDraft } from "./userMessageEditDraft";
import { retainAnnotationImages } from "../../utils/browserAnnotations";
import ChatInput from "./ChatInput.vue";
import UserMessageActionButton from "./UserMessageActionButton.vue";
import UserMessageCopyButton from "./UserMessageCopyButton.vue";
import { userScopeVersion } from "../../utils/userScope";
import { ElMessage } from "element-plus/es/components/index.mjs";
import { imageLimitHint, usePendingUserImages } from "../../composables/usePendingUserImages";
import type { StoredUserImage } from "../../types/userImages";
import { t } from "../../composables/useLocale";
import { clockLabel } from "../../view/panelViews";
export interface InlineResendImages { images: StoredUserImage[]; revision: number }

/** The editor declares the recipient before opening the asynchronous file chooser. */
export interface UserMessageAttachmentTarget {
  sessionId: string;
  messageId: string;
  scopeVersion: number;
  editVersion: number;
  draftVersion: number;
  isCurrent(): boolean;
  insertFile(deviceId: string, path: string, isDir: boolean): void;
}

/** Session intent snapshot the editor needs (a projection of the same state as the bottom composer). */
export interface UserMessageEditIntent {
  models?: Array<{ id: string; model?: string; provider?: string; provider_name?: string; provider_type?: string; context_size?: number | null; multimodal?: number | boolean }>;
  selectedModelId?: string;
  thinkingMode?: string;
  thinkingOptions?: Array<{ value: string; label: string }>;
  thinkingGhost?: string;
  permissionMode?: string;
  currentWorkspace?: string;
  currentDeviceId?: string;
  /** Agent is running: reverting requires idle (RW-02), so the edit button is disabled. */
  running?: boolean;
}

const props = defineProps<{
  /** The user message (in blocks form). */
  msg: MessageItem;
  senderSource?: UserMessageView["source"];
  fromCard?: boolean;
  senderTitle?: Readonly<Ref<string | undefined>>;
  /** The message is still waiting in the engine inbox. */
  unread?: boolean;
  /** The host allows editing (a resend callback was provided and the message has engine coordinates). */
  editable?: boolean;
  /** The copy button only appears when there is copyable text. */
  copyable?: boolean;
  /**
   * The message carries an image gallery rendered above the bubble (by the host). The top mirror
   * spacer exists only to optically balance the hover action row against empty space; a gallery
   * already fills that spot, so the spacer must not add a second gap.
   */
  hasImageGallery?: boolean;
  /** Keep host authorization reactive while the skeleton caches this unread inbox row. */
  withdrawable?: boolean | Readonly<Ref<boolean>>;
  /** Shared request state survives a row repaint and prevents duplicate withdrawal. */
  withdrawing?: Ref<boolean>;
  /** Session intent (a ref so it follows changes without the skeleton repainting). */
  intent?: Ref<UserMessageEditIntent | null>;
  /** Send instant (engine epoch seconds), shown beside the action buttons. */
  sentAt?: number | null;
  /** Reveal clock shared by the complete message row, including avatar and image gallery. */
  timeNow?: Ref<Date>;
  /** This message's resend is in flight (a ref: sending disables the editor and cancel). */
  sending?: Ref<boolean>;
  sessionId?: string | null;
}>();

const emit = defineEmits<{
  openSource: [sessionId: string];
  "reveal-time": [];
  withdraw: [];
  /** Resend: the host performs "revert to before this message + resend the edited content". */
  resend: [text: string, attachments: InlineResendImages];
  /** Intent changes inside the editor (the same chain as the bottom composer). */
  attach: [target: UserMessageAttachmentTarget];
  "update:model-id": [id: string];
  "update:thinking": [mode: string];
  "update:permission": [mode: string];
}>();

const sender = computed(() => {
  if (props.senderSource) return props.senderSource;
  const value = (props.msg?.metadata as { anywhere_source?: AnywhereMessageSource })?.anywhere_source;
  return value?.kind === "anywhere_code" && typeof value.session_id === "string" && value.session_id
    && typeof value.agent_id === "string" && value.agent_id ? value : null;
});
const senderName = computed(() => unref(props.senderTitle) || t("composables.desktopNotify.untitledSession"));

const editing = ref(false);
const draft = ref("");
const editorRef = ref<InstanceType<typeof ChatInput>>();
let alive = true, draftVersion = 0;
const editGeneration = ref(0);
const { images, addFiles, remove: removeImage, clear: clearImages, replace: replaceImages, snapshot: snapshotImages } = usePendingUserImages(
  () => JSON.stringify([props.sessionId, props.msg.message_id, editGeneration.value]),
);
const imagePreviews = computed(() => images.value.filter(image => !image.annotation).map(image => ({ id: image.id, name: image.name, src: image.previewUrl, error: image.restoreError })));
watch(draft, text => {
  draftVersion++;
  const retained = new Set(retainAnnotationImages(text, images.value).map(image => image.id));
  for (const image of [...images.value]) if (!retained.has(image.id)) removeImage(image.id);
}, { flush: "sync" });
watch(images, () => { draftVersion++; }, { deep: true, flush: "sync" });
onBeforeUnmount(() => { alive = false; editGeneration.value++; });

const intentState = computed(() => props.intent?.value ?? null);
const sendingState = computed(() => props.sending?.value === true);
const withdrawingState = computed(() => props.withdrawing?.value === true);
const canWithdraw = computed(() => unref(props.withdrawable) === true);
/** Not editable while running: reverting only applies to an idle agent (RW-02), and the engine would reject the click anyway. */
const canEdit = computed(() =>
  props.editable === true && !sendingState.value && intentState.value?.running !== true);
/**
 * Whether the action row under the bubble renders at all — it decides the top spacer too. The row is
 * always laid out (only its opacity changes, so hovering never shifts the message), so an empty row
 * would still be 0px tall and the spacer would add a gap with nothing to balance.
 */
const hasActions = computed(() =>
  props.copyable === true || canWithdraw.value || canEdit.value);
/**
 * The top mirror spacer balances the action row against empty space above the bubble. When an image
 * gallery already occupies that spot the spacer is dropped — the avatar's top offset then collapses
 * to its base value via `.user-msg:not(:has(.user-msg-actions-spacer))`, keeping it flush with the bubble.
 */
const showTopSpacer = computed(() => hasActions.value && props.hasImageGallery !== true);
/** Refresh the local calendar comparison on reveal, including a page left open past midnight. */
const timeReference = ref(new Date());
function refreshTime(): void {
  const now = new Date();
  timeReference.value = now;
  emit("reveal-time");
}
const sentAtLabel = computed(() => clockLabel(props.sentAt ?? null, props.timeNow?.value ?? timeReference.value));
/** Machine-readable form for the <time datetime> attribute (ISO), kept separate from the display label. */
const sentAtIso = computed(() => {
  const at = props.sentAt;
  if (typeof at !== "number" || !Number.isFinite(at)) return null;
  const date = new Date(at * 1000);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
});

function startEdit(): void {
  if (editing.value || canEdit.value === false) return;
  const restored = userMessageEditDraft(props.msg);
  editGeneration.value++;
  draft.value = restored.text;
  replaceImages(restored.images);
  editing.value = true;
  void nextTick(() => editorRef.value?.focus());
}

function cancelEdit(): void {
  editGeneration.value++;
  clearImages();
  editing.value = false;
  draft.value = "";
}

function onAttach(): void {
  if (!alive || !editing.value || sendingState.value || !props.sessionId || !props.msg.message_id) return;
  const sessionId = props.sessionId, messageId = props.msg.message_id;
  const scopeVersion = userScopeVersion(), originalEdit = editGeneration.value, originalDraft = draftVersion;
  const isCurrent = () => alive && editing.value && !sendingState.value && scopeVersion === userScopeVersion()
    && props.sessionId === sessionId && props.msg.message_id === messageId
    && editGeneration.value === originalEdit && draftVersion === originalDraft;
  emit("attach", {
    sessionId, messageId, scopeVersion, editVersion: originalEdit, draftVersion: originalDraft, isCurrent,
    insertFile(deviceId, path, isDir) {
      if (!isCurrent() || !deviceId || !path) return;
      editorRef.value?.insertFile(deviceId, path, isDir);
      editorRef.value?.focus();
    },
  });
}

function onSend(text: string): void {
  if ((!text.trim() && !images.value.length) || sendingState.value) return;
  editGeneration.value++;
  emit("resend", text, { images: snapshotImages(), revision: draftVersion });
}
async function onPasteImages(files: File[]): Promise<void> {
  const scope = userScopeVersion(), generation = editGeneration.value;
  const owns = () => alive && editing.value && !sendingState.value && scope === userScopeVersion() && generation === editGeneration.value;
  if (!owns()) return;
  try { const result = await addFiles(files); if (owns() && !result.cancelled && result.rejected) ElMessage.warning(imageLimitHint()); }
  catch { if (owns()) ElMessage.error(t("chat.message.imageReadFailed")); }
}

/** Lets the host keep/restore the edited content after a failed resend (the success path needs no call: the node is gone). */
function restoreDraft(text: string): void {
  editGeneration.value++;
  draft.value = text;
  if (!editing.value) editing.value = true;
}

defineExpose({ startEdit, cancelEdit, restoreDraft });
</script>

<style scoped>
.user-msg-edit-root {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  width: 100%;
  min-width: 0;
}
.user-msg-edit-view {
  display: flex;
  flex-direction: column;
  align-items: flex-end;
  gap: var(--space-1);
  width: 100%;
  min-width: 0;
}
/* The bubble frame lives here (it used to be a div.msg-bubble assembled by the renderer; it is now
   managed together with the editor and yields entirely to the composer when switching to edit state) */
.user-msg-edit-bubble {
  max-width: 100%;
}
/* Anchor the label to the trailing edge. When space is tight, keep it closest to the bubble. */
.user-msg-footer {
  display: flex;
  flex-wrap: wrap-reverse;
  justify-content: flex-end;
  align-items: center;
  align-self: stretch;
  column-gap: var(--space-1-5);
  margin-top: calc(-1 * var(--space-0-5));
}
.user-msg-actions {
  display: flex;
  align-items: center;
  gap: var(--space-0-5);
  min-width: 0;
  opacity: 0;
  transition: opacity 0.15s ease;
  pointer-events: none;
}
.user-msg-actions > :deep(button) { flex-shrink: 0; }
/* The timestamp can truncate to make room for the status and buttons in a narrow column. */
.user-msg-sent-at {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--font-size-caption);
  color: var(--color-text-tertiary);
  line-height: 1;
  padding-inline-end: var(--space-1);
  user-select: none;
}
.user-msg-unread {
  display: inline-flex;
  align-items: center;
  flex: none;
  gap: var(--space-1);
  color: var(--color-text-secondary);
  font-size: var(--font-size-caption);
  line-height: 1;
  white-space: nowrap;
}
.user-msg-unread::before {
  content: "";
  width: var(--size-1-25);
  height: var(--size-1-25);
  border-radius: 50%;
  background: var(--color-text-tertiary);
}
.user-msg-edit-root:hover .user-msg-actions,
.user-msg-edit-root:focus-within .user-msg-actions {
  opacity: 1;
  pointer-events: auto;
}
.card-source {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  height: 100%;
  color: color-mix(in srgb, #9670f9 62%, var(--color-text-primary));
  font-size: var(--font-size-caption);
}
.user-bubble.card-answer {
  --card-accent: #905af5;
  --color-user-bubble-bg: color-mix(in srgb, var(--card-accent) 11%, var(--color-bg-primary));
  --color-user-bubble-border: color-mix(in srgb, var(--card-accent) 26%, var(--color-bg-primary));
  background-image: radial-gradient(ellipse at top left, color-mix(in srgb, var(--card-accent) 10%, transparent), transparent 78%);
  border-radius: var(--radius-md);
}
.message-source {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  height: 100%;
  max-width: 100%;
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-caption);
  cursor: pointer;
  pointer-events: auto;
}
.message-source-label {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  min-width: 0;
}
.message-source-label > span {
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.message-source-caption {
  flex-shrink: 0;
  max-width: 100%;
}
.message-source-title {
  max-width: 300px;
  color: var(--color-primary);
}
.message-source-icon {
  flex: none;
  font-size: var(--size-3-25);
  color: var(--color-text-secondary);
}
.message-source:hover, .message-source:focus-visible {
  color: var(--color-text-primary);
}
.message-source:is(:hover, :focus-visible) .message-source-label::after {
  content: "";
  position: absolute;
  inset-inline: 0;
  inset-block-end: 0;
  height: 1px;
  background: currentColor;
  pointer-events: none;
}
/* Mirror of the action row below the bubble: those buttons stay laid out (only their opacity
   changes) so hovering never shifts the message, which leaves a hidden 28px slot underneath. This
   spacer occupies the same slot above, so the bubble sits optically centred between its neighbours. */
.user-msg-actions-spacer {
  flex: none;
  /* The view stacks spacer + bubble with a 4px gap, so the spacer itself contributes the slot minus
     that gap; the total above the bubble then matches the total below it. */
  height: calc(var(--user-msg-actions-slot) - var(--space-1));
  pointer-events: none;
}
/* Edit state: fills the timeline width (the same width as the bottom composer) and the bubble layout yields */
.user-msg-edit-root.is-editing {
  align-items: stretch;
}
.user-msg-edit-composer {
  width: 100%;
  min-width: 0;
  max-width: var(--composer-max);
  margin-inline: auto;
  /* No horizontal bleed: the row lives inside `[data-hv="motion-clip"]` (overflow: clip), so any
     negative margin wider than the entry is simply cut off — that clipped both rounded corners of
     the card and pushed the hint row past its right edge. The bottom composer's extra padding is
     small enough to leave as a sub-pixel-level optical difference. */
}
.user-msg-edit-actions {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  min-height: var(--size-6);
  margin-top: var(--space-1);
  padding-inline: var(--space-1);
}
/* Cancel: no frame at rest — the action must not compete with the send arrow inside the composer.
   Only on hover does it lift off the surface with a soft shadow, which reads as "clickable" without
   drawing a permanent outline around a secondary action. */
.user-msg-edit-cancel {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  flex: 0 0 auto;
  height: var(--size-6);
  /* Asymmetric on purpose: the leading icon carries optical weight, so equal insets read as a tight
     right edge next to the text. The trailing side gets 2px more to balance it. */
  padding: 0 var(--space-2-5) 0 var(--space-2);
  border: 0;
  border-radius: var(--radius-compact);
  background: transparent;
  color: var(--color-text-secondary, #6e6860);
  font-size: var(--font-size-xs);
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition: color 0.15s ease, background 0.15s ease, box-shadow 0.15s ease;
}
.user-msg-edit-cancel:hover {
  color: var(--color-text-primary, #2d2a26);
  /* Not a border: the action lifts off the surface instead. The shadow is a neutral black rather
     than a tint of the text colour — in the dark theme the text is near-white, and a light-tinted
     shadow glows instead of shading. */
  background: var(--color-bg-hover, rgba(38, 49, 72, 0.06));
  box-shadow: 0 1px 3px rgba(0, 0, 0, 0.16), 0 2px 8px rgba(0, 0, 0, 0.1);
}
.user-msg-edit-cancel:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 2px;
}
.user-msg-edit-cancel-icon {
  display: inline-flex;
  align-items: center;
  font-size: var(--font-size-sm);
}
/* Sending hint replaces the cancel action while a resend is in flight. */
.user-msg-edit-hint-text {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1-5);
  min-width: 0;
  font-size: var(--font-size-xs);
  color: var(--color-text-tertiary, #9e978d);
}
.user-msg-edit-spinner {
  width: 12px;
  height: 12px;
  flex-shrink: 0;
  border: 1.5px solid var(--color-border);
  border-top-color: currentColor;
  border-radius: 50%;
  animation: user-msg-edit-spin 0.8s linear infinite;
}
@keyframes user-msg-edit-spin { to { transform: rotate(360deg); } }
@media (prefers-reduced-motion: reduce) {
  .user-msg-edit-spinner { animation: none; }
}
</style>
