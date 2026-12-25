<template>
  <UserMessageActionButton
    v-if="copyText"
    :icon="copied ? Select : CopyDocument"
    :title="copied ? $t('common.copied') : $t('chat.message.copyFull')"
    :active="copied"
    :active-title="$t('common.copied')"
    @action="onCopy"
  />
</template>

<script setup lang="ts">
import { computed } from "vue";
import { CopyDocument, Select } from "../../icons/element";
import type { MessageItem } from "../../api";
import { userMessageToEditorText } from "./messageView";
import { useCopyFeedback } from "../../composables/useCopyFeedback";
import UserMessageActionButton from "./UserMessageActionButton.vue";

/**The user message "copy full text" action: restores the bubble body blocks to
 * pasteable text (file references become standard file links). Every host that
 * renders user messages shares this component, so the copy action and the
 * "Copied" feedback have a single implementation.
 *
 * This only owns the button — the action row layout (whether it appears on
 * hover, whether it sits beside edit/retract) belongs to the host.
 * Nothing renders when there is no copyable text, so a click cannot copy an
 * empty string. */
const props = defineProps<{ msg: MessageItem }>();

const { copy, isCopied } = useCopyFeedback();
// Isolate copy feedback per message by stable identity.
const copyKey = computed(() => props.msg.message_id);
const copied = computed(() => isCopied(copyKey.value));
const copyText = computed(() => userMessageToEditorText(props.msg));

function onCopy() {
  const text = copyText.value;
  if (!text) return;
  void copy(text, copyKey.value);
}
</script>
