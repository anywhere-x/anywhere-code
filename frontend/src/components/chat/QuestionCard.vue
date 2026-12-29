<template>
  <section v-if="settled" class="question-card" :aria-label="$t('chat.question.historyAria')">
    <button type="button" class="tool-row is-expandable question-toggle" :aria-expanded="expanded" :aria-controls="bodyId" @click="expanded = !expanded"><ChatIcon class="tool-row-tool-icon" name="ask-user" /><span class="tool-row-title"><span class="tool-row-name is-fixed">{{ $t('chat.question.defaultTitle') }}</span></span><span v-if="payload" class="tool-row-detail">{{ payload.title }}</span><span class="tool-row-status">{{ statusText }}</span><ChatIcon class="tool-row-arrow" :class="{ expanded }" name="arrow-right" /></button>
    <div v-if="expanded" :id="bodyId" class="question-body">
      <p v-if="failureDetail" class="question-error">{{ failureDetail }}</p>
      <article v-for="(question, index) in payload?.questions ?? []" :key="question.id" class="question-result">
        <div class="question-heading"><span class="question-number">{{ index + 1 }}</span><p class="question-title">{{ question.title }}</p><span class="question-type">{{ $t(`chat.question.type.${question.type}`) }}</span></div>
        <div v-if="answerList(question.id).length" class="question-answers"><span v-for="(answer, answerIndex) in answerList(question.id)" :key="answerIndex">{{ answer }}</span></div>
        <p v-else class="question-empty">{{ $t('chat.question.unanswered') }}</p>
      </article>
      <p v-if="!payload && !failureDetail" class="question-empty">{{ $t('chat.question.unavailable') }}</p>
    </div>
  </section>
  <div v-else class="tool-row question-progress" role="status"><ChatIcon class="tool-row-tool-icon" name="ask-user" /><span class="tool-row-title"><span class="tool-row-name is-fixed">{{ progressText }}</span></span><span v-if="payload" class="tool-row-detail">{{ payload.title }}</span></div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from "vue";
import ChatIcon from "./ChatIcon.vue";
import type { ToolCall } from "./toolcards/types";
import { parseQuestionPayload, questionAnswers } from "./questionPayload";
import { anywhereOperation } from "./toolcards/anywherePresentation";
import { t } from "../../composables/useLocale";
import "./toolcards/toolRow.css";
const props = defineProps<{ toolCall: ToolCall }>();
const payload = computed(() => {
  if (props.toolCall.waitRequest?.block?.kind === "question") return parseQuestionPayload(props.toolCall.waitRequest.block.payload);
  // Before the panel arrives, the question is read from the call itself. A product tool keeps its fields
  // in `command_args`; any other question tool (or a stored call from an earlier shape) is read as it is.
  try {
    const parsed: unknown = JSON.parse(props.toolCall.args);
    const operation = anywhereOperation(props.toolCall.name, parsed);
    return parseQuestionPayload(operation ? operation.args : parsed);
  } catch { return null; }
});
const outcome = computed(() => props.toolCall.waitResult?.outcome);
const settled = computed(() => !!outcome.value || ["done", "error", "interrupted"].includes(props.toolCall.status));
const progressText = computed(() => props.toolCall.status === "preparing"
  ? t(payload.value ? "chat.question.defaultTitle" : "chat.question.generatingParameters")
  : t("chat.question.asking"));
const failureDetail = computed(() => {
  const tool = props.toolCall;
  return tool.status === "error" && !tool.waitRequest && !outcome.value ? tool.result : "";
});
const expanded = ref(false);
// Entries use independent Vue roots; random ids also stay unique across module reloads.
const bodyId = `question-body-${Array.from(crypto.getRandomValues(new Uint32Array(4)), value => value.toString(16)).join("-")}`;
watch([() => props.toolCall.id, settled], () => { expanded.value = false; });
const answerContent = computed(() => {
  const tool = props.toolCall;
  if (outcome.value !== "resolved") return "";
  // Rust publishes the answer in the completed tool message. Older records carry it in the wait result.
  return tool.waitResult?.result?.content ?? (tool.status === "done" ? tool.result : "");
});
const answers = computed(() => payload.value ? questionAnswers(payload.value, answerContent.value) : {});
function answerList(id: string): string[] {
  const answer = Object.hasOwn(answers.value, id) ? answers.value[id] : undefined;
  return Array.isArray(answer) ? answer : answer ? [answer] : [];
}
const statusText = computed(() => {
  if (outcome.value === "cancelled") return t("chat.question.stateCancelled");
  if (outcome.value === "timed_out") return t("chat.question.stateTimedOut");
  if (outcome.value === "resolved") return t("chat.question.stateAnswered");
  if (props.toolCall.status === "interrupted") return t("chat.question.stateInterrupted");
  return t("chat.question.stateNotCompleted");
});
</script>

<style scoped>
.question-card {
  display: grid;
  grid-template-columns: minmax(0, 1fr) var(--question-body-right-inset, 0px);
  width: 100%;
  min-width: 0;
}
.question-toggle { grid-column: 1 / -1; }
.question-toggle:focus-visible { outline: 2px solid var(--color-primary); outline-offset: -2px; }
@media (prefers-reduced-motion: reduce) { .question-toggle .tool-row-arrow { transition: none; } }
.question-body { grid-column: 1; display: flex; flex-direction: column; gap: var(--space-2); width: 100%; max-width: var(--composer-max); box-sizing: border-box; margin: var(--space-1-5) auto 0; padding: var(--space-3); border: 1px solid var(--color-border); border-radius: var(--radius-md, 12px); background: var(--color-bg-primary); box-shadow: var(--shadow-sm, 0 2px 8px rgb(0 0 0 / 4%)); }
.question-result { padding: var(--space-2-5); border: 1px solid var(--color-border); border-radius: var(--radius-control); background: color-mix(in srgb, var(--color-bg-secondary) 34%, var(--color-bg-primary)); }
.question-heading { display: flex; align-items: baseline; gap: var(--space-2); margin-bottom: var(--space-2); }
.question-number { flex-shrink: 0; color: var(--color-primary); font-size: var(--font-size-xs); }
.question-title { flex: 1; min-width: 0; margin: 0; color: var(--color-text-primary); font-weight: 500; white-space: pre-wrap; overflow-wrap: anywhere; }
.question-type { flex-shrink: 0; align-self: flex-start; padding: var(--space-0-5) var(--space-1-5); border-radius: var(--radius-control); color: var(--color-text-tertiary); background: var(--color-bg-secondary); font-size: var(--font-size-xs); white-space: nowrap; }
.question-answers { display: flex; flex-wrap: wrap; gap: var(--space-1-5); }
.question-answers span { max-width: 100%; padding: var(--space-1) var(--space-2); border-radius: var(--radius-control); color: var(--color-primary); background: color-mix(in srgb, var(--color-primary) 9%, var(--color-bg-primary)); white-space: pre-wrap; overflow-wrap: anywhere; }
.question-empty { margin: 0; color: var(--color-text-tertiary); font-size: var(--font-size-xs); }
.question-error { margin: 0; color: var(--color-text-primary); white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
