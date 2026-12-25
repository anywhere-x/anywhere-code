<template>
  <!--
    Selection-to-annotation surface for the conversation timeline.

    Two states: a small floating "评价" hint near the user's text selection inside an assistant
    reply, then a comment popover (comment may stay empty). On confirm it emits the payload for the
    session bus; insertion into the composer belongs to the page (ChatView), not this component.
  -->
  <button
    v-if="stage === 'hint'"
    type="button"
    class="ca-hint"
    :style="{ left: `${hint.x}px`, top: `${hint.y}px` }"
    :title="t('chat.annotation.annotateSelectionTitle')"
    @mousedown.prevent
    @click="openComment"
  >
    <el-icon><Promotion /></el-icon>{{ t("chat.annotation.annotateSelection") }}
  </button>
  <div
    v-else-if="stage === 'comment'"
    class="ca-comment"
    :style="{ left: `${hint.x}px`, top: `${hint.y}px` }"
    role="dialog"
    :aria-label="t('chat.annotation.commentTitle')"
  >
    <label class="ca-comment-label" for="ca-comment-input">{{ t("chat.annotation.commentLabel") }}</label>
    <textarea
      id="ca-comment-input"
      ref="textareaRef"
      v-model="comment"
      class="ca-comment-input"
      rows="3"
      :placeholder="t('chat.annotation.commentPlaceholder')"
      :maxlength="16384"
      @keydown.enter.exact.prevent="confirm"
      @keydown.esc.prevent="cancel"
    ></textarea>
    <div class="ca-comment-actions">
      <span class="ca-comment-excerpt" :title="selection.text">{{ excerpt }}</span>
      <button type="button" class="ca-comment-cancel" @click="cancel">{{ t("chat.annotation.commentCancel") }}</button>
      <button type="button" class="ca-comment-confirm" @click="confirm">{{ t("chat.annotation.commentConfirm") }}</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import { Promotion } from "../../icons/element";
import { t } from "../../composables/useLocale";

/** One confirmed-in-progress selection: verbatim text plus the timeline entry it belongs to. */
const props = defineProps<{
  selection: {
    text: string;
    agentId: string;
    entryKey: string;
    seq?: number;
    runId?: string;
    x: number;
    y: number;
  };
}>();

const emit = defineEmits<{
  /** The hint was clicked and the comment popover opened (the host stops dismissing on selection loss). */
  "open-comment": [];
  /** Confirm: hand the payload (comment possibly empty) to the page for bus dispatch. */
  confirm: [payload: { comment: string; target: { agentId: string; entryKey: string; seq?: number; runId?: string; text: string } }];
  /** Cancel or confirm finished: the page clears its pending selection either way. */
  done: [];
}>();

/** Current stage; exposed read-only so the host can scope selection-dismiss to the hint stage. */
const stage = ref<"hint" | "comment">("hint");
defineExpose({ stage });
const comment = ref("");
const textareaRef = ref<HTMLTextAreaElement | null>(null);
const hint = computed(() => ({ x: props.selection.x, y: props.selection.y + 8 }));
const excerpt = computed(() => props.selection.text.length > 40
  ? `${props.selection.text.slice(0, 39)}…`
  : props.selection.text);

function openComment(): void {
  stage.value = "comment";
  emit("open-comment");
  void nextTick(() => textareaRef.value?.focus());
}
function cancel(): void {
  emit("done");
}
function confirm(): void {
  emit("confirm", {
    comment: comment.value.trim(),
    target: {
      agentId: props.selection.agentId,
      entryKey: props.selection.entryKey,
      ...(props.selection.seq !== undefined ? { seq: props.selection.seq } : {}),
      ...(props.selection.runId !== undefined ? { runId: props.selection.runId } : {}),
      text: props.selection.text,
    },
  });
  emit("done");
}
</script>

<style scoped>
.ca-hint {
  position: fixed;
  z-index: 20;
  display: inline-flex;
  align-items: center;
  gap: var(--space-1-25);
  padding: var(--space-1) var(--space-2-5);
  border: 0;
  border-radius: var(--radius-sm);
  background: #8b5cf6;
  color: #fff;
  font-size: var(--font-size-xs);
  cursor: pointer;
  box-shadow: 0 2px 8px rgba(139, 92, 246, 0.35), 0 1px 3px rgba(0, 0, 0, 0.12);
  white-space: nowrap;
}
.ca-hint:hover { background: #7c3aed; }
.ca-comment {
  position: fixed;
  z-index: 21;
  width: 300px;
  padding: var(--space-2-5);
  border-radius: var(--radius-md);
  background: var(--color-bg-primary, #fff);
  border: 1px solid var(--color-border, #e5e2da);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.16);
  display: flex;
  flex-direction: column;
  gap: var(--space-1-5);
}
.ca-comment-label { font-size: var(--font-size-xs); color: var(--color-text-secondary); }
.ca-comment-input {
  resize: vertical;
  min-height: 60px;
  max-height: 160px;
  font: inherit;
  padding: var(--space-1-5);
  border: 1px solid var(--color-border, #d8d4cb);
  border-radius: var(--radius-sm);
  background: var(--color-bg-secondary, #faf9f6);
  color: var(--color-text-primary);
}
.ca-comment-input:focus { outline: 2px solid var(--color-primary); outline-offset: 1px; }
.ca-comment-actions { display: flex; align-items: center; gap: var(--space-1-5); }
.ca-comment-excerpt {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--font-size-xs);
  color: var(--color-text-secondary);
}
.ca-comment-cancel, .ca-comment-confirm {
  border: 1px solid var(--color-border, #d8d4cb);
  border-radius: var(--radius-sm);
  padding: var(--space-1) var(--space-2);
  font-size: var(--font-size-xs);
  cursor: pointer;
  background: transparent;
  color: var(--color-text-primary);
}
.ca-comment-confirm {
  background: var(--color-primary);
  border-color: var(--color-primary);
  color: #fff;
}
</style>
