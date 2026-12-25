<template>
  <div class="user-msg-bubble-shell">
    <div class="user-msg-clip" :class="{ 'is-collapsible': isCollapsible, expanded }">
      <div ref="contentEl" class="user-msg-bubble-content">
        <span v-if="isCompaction" class="user-compaction-request" role="note" :aria-label="$t('chat.message.compactLabel')">
          <ChatIcon name="compaction" class="user-compaction-request-icon" aria-hidden="true" />
          <span>{{ $t('chat.message.compactLabel') }}</span>
        </span>
        <span
          v-for="(cmd, ci) in view.commands"
          :key="`cmd-${ci}`"
          class="user-command-chip syntax-tag syntax-tag--command"
          :class="`user-command-chip--${cmd.command}`"
          @mouseenter="showChipPopover($event.currentTarget as HTMLElement, cmd.label, `@cmd[${cmd.command}]`, popoverOwner)"
          @mouseleave="scheduleHideElementPopover"
        >
          <span class="user-command-chip-icon syntax-tag-icon" aria-hidden="true" v-html="commandIcon(cmd.command)"></span>
          <span class="user-command-label syntax-tag-label">{{ cmd.label }}</span>
        </span>
        <template v-if="htmlReply">
          <HtmlReplyFragment v-if="htmlReply.html && htmlReply.text" :html="htmlReply.html" :text="htmlReply.text" />
          <span v-else-if="htmlReply.text || typeof htmlReply.data === 'string'" class="html-reply">{{ htmlReply.text ?? htmlReply.data }}</span>
          <details v-else class="html-reply">
            <summary>{{ $t('chat.message.htmlReplyDetails') }}</summary>
            <div v-for="(value, key) in htmlReply.data" :key="key"><strong>{{ key }}</strong> · {{ value }}</div>
          </details>
        </template>
        <MarkdownRenderer v-else class="user-msg-markdown" :content="view.markdown" :device-id="messageDeviceId" :annotation-images="annotationImages" />
      </div>
      <div v-if="isCollapsible && !expanded" class="user-msg-fade user-msg-fade--bottom" aria-hidden="true"></div>
    </div>
    <button
      v-if="isCollapsible"
      type="button"
      class="user-message-toggle"
      :aria-label="expanded ? $t('chat.message.collapseUserMessage') : $t('chat.message.expandUserMessage')"
      :title="expanded ? $t('chat.message.collapse') : $t('chat.message.expand')"
      @click.stop="expanded = !expanded"
    >
      <el-icon><component :is="expanded ? ArrowUp : ArrowDown" /></el-icon>
      <span>{{ expanded ? $t('chat.message.collapse') : $t('chat.message.expand') }}</span>
    </button>
  </div>
</template>

<script setup lang="ts">
import type { HtmlAction } from "../../../../backend/src/services/html-action";
import { computed, onBeforeUnmount, ref, watch } from "vue";
import HtmlReplyFragment from "./HtmlReplyFragment";
import MarkdownRenderer from "./MarkdownRenderer.vue";
import ChatIcon from "./ChatIcon.vue";
import { compactionRequestView, isCompactionRequest } from "./compactionMessage";
import { ArrowDown, ArrowUp } from "../../icons/element";
import type { MessageItem } from "../../api";
import { userMessageView, type UserMessageView } from "./messageView";
import { hideElementPopover, showChipPopover, scheduleHideElementPopover } from "../../utils/elementPopover";
import { commandIcon } from "./chatIcons";
import { contentChipLabel } from "./userMessageMarkdown";
import { messageAnnotationImages } from "../../utils/browserAnnotations";

const props = withDefaults(
  defineProps<{
    /** User message block used by timeline cards. */
    msg?: MessageItem;
    htmlReply?: HtmlAction;
    /** Raw body for pending messages without blocks. */
    text?: string;
  }>(),
  { msg: undefined, text: undefined },
);

/** Resolve bare file links on the device declared by the message. */
const messageDeviceId = computed(() => {
  const blocks = props.msg?.blocks as Array<{ location?: { deviceId?: string } }> | undefined;
  return blocks?.find((b) => b.location?.deviceId)?.location?.deviceId ?? undefined;
});

const annotationImages = computed(() => props.msg ? messageAnnotationImages(props.msg) : []);
const isCompaction = computed(() => isCompactionRequest(props.msg));
const view = computed<UserMessageView>(() => {
  if (props.msg) {
    return isCompaction.value ? compactionRequestView(props.msg) : userMessageView(props.msg);
  }
  return userMessageView({ blocks: [{ type: "text", text: props.text ?? "" }] } as MessageItem);
});

const popoverOwner = {};
watch(view, () => hideElementPopover(popoverOwner));
onBeforeUnmount(() => hideElementPopover(popoverOwner));

const expanded = ref(false);
const contentEl = ref<HTMLElement | null>(null);
// Reset before patching so collapsing does not flash a frame at the previous scroll offset.
watch(expanded, (isExpanded) => {
  if (!isExpanded && contentEl.value) contentEl.value.scrollTop = 0;
});
const isCollapsible = computed(() => {
  const displayLength = view.value.commands.reduce((sum, command) => sum + command.label.length, 0)
    + view.value.body.reduce((sum, block) => {
      if (block.kind === "text") return sum + block.text.length;
      if (block.kind === "file") return sum + block.filename.length;
      if (block.kind === "skill") return sum + block.name.length;
      if (block.kind === "content") return sum + contentChipLabel(block).length;
      return sum + block.label.length;
    }, 0);
  return displayLength > 300;
});
</script>

<style scoped>
.html-reply { white-space: pre-wrap; overflow-wrap: anywhere; }
.html-reply summary { cursor: pointer; }
.html-reply-fragment {
  color-scheme: var(--md-color-scheme);
  contain: paint;
  overflow-wrap: anywhere;
  max-height: 20rem;
  overflow: auto;
}
.user-compaction-request {
  display: inline;
  margin-inline-end: 0.5em;
  color: var(--color-compaction-request, var(--color-primary));
  font-size: inherit;
  line-height: inherit;
  border: none;
  background: transparent;
}
.user-compaction-request-icon { display: inline-block; width: 1em; height: 1em; margin-inline-end: 0.3em; vertical-align: -0.125em; }
.user-msg-markdown { display: inline; font-size: inherit; line-height: inherit; }
.user-msg-markdown :deep(p) { font-size: inherit; line-height: inherit; }
.user-msg-markdown.markdown-body :deep(.md-inline-file-link) {
  margin-inline: 0.25em;
  max-width: calc(100% - 0.5em);
}
.user-msg-markdown :deep(.md-renderer) { display: contents; font-size: inherit; line-height: inherit; }
.user-msg-markdown :deep(.md-renderer > div:first-child:empty) { display: none; }
.user-msg-markdown :deep(.md-renderer > p:first-of-type),
.user-msg-markdown :deep(.md-renderer > p:first-of-type > p:first-child) { display: inline; }
.user-msg-bubble-shell, .user-msg-clip { position: relative; display: block; }
.user-msg-bubble-content { display: block; white-space: normal; }
.user-msg-clip.is-collapsible:not(.expanded) .user-msg-bubble-content {
  max-height: var(--size-37-5);
  overflow: hidden;
  padding-bottom: 0;
}
.user-msg-clip.is-collapsible.expanded .user-msg-bubble-content { max-height: var(--size-100); overflow-y: auto; }
.user-msg-fade { position: absolute; left: 0; right: 0; height: var(--size-13); pointer-events: none; z-index: 1; }
.user-msg-fade--bottom {
  bottom: 0;
  background: linear-gradient(to top, var(--color-user-bubble-bg, #f2eee6) 0%, color-mix(in srgb, var(--color-user-bubble-bg, #f2eee6) 78%, transparent) 45%, transparent 100%);
}
.user-message-toggle {
  position: absolute;
  right: auto;
  bottom: 8px;
  left: 50%;
  z-index: 2;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: var(--space-0-75);
  width: auto;
  min-width: var(--size-14-5);
  height: var(--size-6-5);
  padding: 0 var(--space-2);
  white-space: nowrap;
  border: 1px solid color-mix(in srgb, var(--color-border-light, #e8e2d8) 72%, transparent);
  border-radius: var(--radius-control);
  background: color-mix(in srgb, var(--color-bg-primary, #faf8f4) 74%, transparent);
  backdrop-filter: blur(6px);
  -webkit-backdrop-filter: blur(6px);
  color: var(--color-text-secondary, #6e6860);
  font-size: var(--font-size-caption);
  line-height: 1;
  cursor: pointer;
  transform: translateX(-50%);
  transition: background var(--transition-fast, 0.2s ease), border-color var(--transition-fast, 0.2s ease), color var(--transition-fast, 0.2s ease);
}
.user-message-toggle:hover {
  border-color: var(--color-border-light, #e8e2d8);
  color: var(--color-text-primary, #2d2a26);
  background: color-mix(in srgb, var(--color-bg-primary, #faf8f4) 94%, transparent);
}
.user-message-toggle .el-icon, .user-message-toggle > span { flex: 0 0 auto; }
.user-message-toggle .el-icon { font-size: var(--font-size-sm); }
</style>
