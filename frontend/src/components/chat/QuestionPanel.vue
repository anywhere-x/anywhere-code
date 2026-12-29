<template>
  <section v-if="questions.length" ref="panelRef" class="question-panel" :aria-label="$t('chat.question.panelAria')">
    <article v-for="item in questions" :key="item.blockId" class="question-item" :aria-busy="busy[item.blockId]">
      <header class="question-header">
        <ChatIcon name="ask-user" />
        <h3>{{ titleOf(item) }}</h3>
        <span v-if="remainingOf(item)" class="question-deadline" :class="{ expired: isExpired(item) }">{{ remainingOf(item) }}</span>
        <nav v-if="(payloadOf(item)?.questions.length ?? 0) > 1" class="question-navigation" :aria-label="$t('chat.question.panelAria')">
          <button type="button" :aria-label="questionLabel(item, -1)" :disabled="busy[item.blockId] || indexOf(item) === 0" @click="move(item, -1)">‹</button>
          <span aria-live="polite">{{ indexOf(item) + 1 }} / {{ payloadOf(item)!.questions.length }}</span>
          <button type="button" :aria-label="questionLabel(item, 1)" :disabled="busy[item.blockId] || isLast(item)" @click="move(item, 1)">›</button>
        </nav>
        <slot v-if="item === questions[0]" name="header-actions" />
      </header>
      <EnvironmentForm v-if="environmentForm(item.blockPayload)" :request="environmentForm(item.blockPayload)!" :expired="isExpired(item)"
        :save="values => onEnvironment(item.blockId, values)" :cancel="() => onAnswer(item.blockId, '', 'cancelled', item.agentId)" />
      <div v-else :id="`question-fields-${item.blockId}`" class="question-details">
        <div class="question-fields">
          <fieldset v-if="currentQuestion(item)" :id="`question-current-${item.blockId}`" :key="currentQuestion(item)!.id" tabindex="-1" :disabled="locked(item)">
            <legend><span class="question-title">{{ currentQuestion(item)!.title }}</span><span class="question-type">{{ $t(`chat.question.type.${currentQuestion(item)!.type}`) }}</span></legend>
            <div v-if="currentQuestion(item)!.options?.length" class="question-options">
              <label v-for="(option, optionIndex) in currentQuestion(item)!.options" :key="option" class="question-option" :class="{ selected: selected(item.blockId, currentQuestion(item)!.id, option) }">
                <input v-if="currentQuestion(item)!.type !== 'text'" :type="currentQuestion(item)!.type === 'multi_select' ? 'checkbox' : 'radio'" :name="`${item.blockId}-${currentQuestion(item)!.id}`" :checked="selected(item.blockId, currentQuestion(item)!.id, option)" @change="selectOption(item.blockId, currentQuestion(item)!, option)" />
                <button v-else type="button" :aria-label="option" :aria-pressed="selected(item.blockId, currentQuestion(item)!.id, option)" @click="setAnswer(item.blockId, currentQuestion(item)!.id, option)">{{ optionIndex + 1 }}</button>
                <span class="question-option-number" aria-hidden="true">{{ optionIndex + 1 }}</span><span>{{ option }}</span>
              </label>
              <label v-if="currentQuestion(item)!.type !== 'text'" class="question-option" :class="{ selected: customOf(item.blockId, currentQuestion(item)!.id)?.selected }">
                <input
                  :type="currentQuestion(item)!.type === 'multi_select' ? 'checkbox' : 'radio'"
                  :name="`${item.blockId}-${currentQuestion(item)!.id}`"
                  :checked="customOf(item.blockId, currentQuestion(item)!.id)?.selected ?? false"
                  @change="updateCustom(item.blockId, currentQuestion(item)!.id, { selected: ($event.target as HTMLInputElement).checked })"
                />
                <span class="question-option-number" aria-hidden="true">{{ currentQuestion(item)!.options!.length + 1 }}</span>
                <span>{{ $t('chat.question.customAnswer') }}</span>
              </label>
            </div>
            <template v-if="currentQuestion(item)!.type === 'text' || customOf(item.blockId, currentQuestion(item)!.id)?.selected">
              <label :for="`question-answer-${item.blockId}-${currentQuestion(item)!.id}`" class="answer-label">{{ $t('chat.question.yourAnswer') }}</label>
              <textarea :id="`question-answer-${item.blockId}-${currentQuestion(item)!.id}`" :value="writtenAnswerOf(item.blockId, currentQuestion(item)!.id)" rows="2" :placeholder="$t('chat.question.textPlaceholder')" @input="setWrittenAnswer(item.blockId, currentQuestion(item)!.id, ($event.target as HTMLTextAreaElement).value)" />
            </template>
          </fieldset>
          <p v-else role="alert">{{ $t('chat.question.unreadable') }}</p>
        </div>
        <p v-if="errors[item.blockId]" class="question-error" role="alert">{{ errors[item.blockId] }}</p>
        <footer class="question-actions">
          <span class="question-progress">{{ $t('chat.pendingRequests.progress', { answered: answeredCount(item), total: payloadOf(item)?.questions.length ?? 0 }) }}</span>
          <button type="button" :disabled="locked(item)" @click="finish(item, true)">{{ $t('chat.question.stateCancelled') }}</button>
          <button v-if="currentQuestion(item) && !isLast(item)" type="button" class="question-submit" :aria-label="questionLabel(item, 1)" :disabled="!questionComplete(item, currentQuestion(item)!) || locked(item)" @click="move(item, 1)">→</button>
          <button v-else-if="payloadOf(item)" type="button" class="question-submit" :disabled="!complete(item) || locked(item)" @click="finish(item, false)">{{ submitted[item.blockId] ? $t('chat.question.submitted') : busy[item.blockId] ? $t('chat.question.submitting') : $t('chat.question.submit') }}</button>
        </footer>
      </div>
    </article>
  </section>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, reactive, ref, watch } from "vue";
import type { PendingView } from "../../services/timeline/viewTypes";
import type { ProductQuestionItem } from "../../../../contracts/product-tools";
import EnvironmentForm from "./EnvironmentForm.vue";
import { environmentForm, parseQuestionPayload, serializeQuestionAnswers } from "./questionPayload";
import { TIMED_OUT, deadlineLabel, isDeadlineExpired } from "./pendingDeadline";
import { serverNow } from "../../utils/serverClock";
import { t } from "../../composables/useLocale";
import ChatIcon from "./ChatIcon.vue";

const props = defineProps<{
  pending: PendingView[];
  onEnvironment: (blockId: string, values: Record<string, string>) => Promise<void>;
  onAnswer: (blockId: string, answer: string, outcome: "resolved" | "cancelled", agentId: string | null) => Promise<void>;
}>();
const questions = computed(() => props.pending.filter(item => item.kind === "wait" && item.blockKind === "question"));
const panelRef = ref<HTMLElement | null>(null);
const answers = reactive<Record<string, Record<string, string | string[]>>>({});
type CustomAnswer = { selected: boolean; text: string };
const customAnswers = reactive<Record<string, Record<string, CustomAnswer>>>({});
const busy = reactive<Record<string, boolean>>({});
const submitted = reactive<Record<string, boolean>>({});
const errors = reactive<Record<string, string>>({});
const indices = reactive<Record<string, number>>({});
const payloadOf = (item: PendingView) => parseQuestionPayload(item.blockPayload);

/**
 * A question waits ten minutes: the product opens it with a deadline (engine TL-10) and the engine closes
 * it the moment that passes, so an answer from then on is refused. The panel shows how long is left and
 * stops taking a submission at the deadline. The deadline is on the engine's clock, hence `serverNow`.
 */
const nowSec = ref(Math.floor(serverNow() / 1000));
let ticker: ReturnType<typeof setInterval> | null = null;
onMounted(() => { ticker = setInterval(() => { nowSec.value = Math.floor(serverNow() / 1000); }, 1000); });
onUnmounted(() => { if (ticker) clearInterval(ticker); });
const isExpired = (item: PendingView) => isDeadlineExpired(item.deadline, nowSec.value);
const remainingOf = (item: PendingView) => {
  const label = deadlineLabel(item.deadline, nowSec.value);
  return label === TIMED_OUT ? t("chat.question.stateTimedOut") : label;
};
/** Everything that submits is locked while busy, already sent, or past its deadline. */
const locked = (item: PendingView) => busy[item.blockId] || submitted[item.blockId] || isExpired(item);
function titleOf(item: PendingView) {
  const form = environmentForm(item.blockPayload);
  if (form) return form.scope === "public" ? t("settings.deviceEnv.publicTitle") : t("settings.deviceEnv.deviceTitle", { name: form.device_id });
  return payloadOf(item)?.title ?? t("chat.question.panelAria");
}
const indexOf = (item: PendingView) => Math.min(indices[item.blockId] ?? 0, Math.max(0, (payloadOf(item)?.questions.length ?? 1) - 1));
const currentQuestion = (item: PendingView) => payloadOf(item)?.questions[indexOf(item)];
const isLast = (item: PendingView) => indexOf(item) === (payloadOf(item)?.questions.length ?? 1) - 1;
const questionLabel = (item: PendingView, offset: number) => payloadOf(item)?.questions[indexOf(item) + offset]?.title ?? t("chat.question.panelAria");
async function move(item: PendingView, offset: number): Promise<void> {
  if (busy[item.blockId]) return;
  indices[item.blockId] = Math.max(0, Math.min(indexOf(item) + offset, (payloadOf(item)?.questions.length ?? 1) - 1));
  await nextTick();
  const field = Array.from(panelRef.value?.querySelectorAll<HTMLElement>("fieldset") ?? [])
    .find(element => element.id === `question-current-${item.blockId}`);
  // The keyed question and last-page submit replace the old focused controls.
  // Continue in the new question rather than dropping keyboard focus onto the page.
  const control = field?.querySelector<HTMLElement>('input:checked:not(:disabled), input:not(:disabled), textarea:not(:disabled), button:not(:disabled)');
  (control ?? field)?.focus();
}
const answerOf = (blockId: string, id: string) => answers[blockId]?.[id] ?? "";
const customOf = (blockId: string, id: string): CustomAnswer | undefined => customAnswers[blockId]?.[id];
function updateCustom(blockId: string, id: string, update: Partial<CustomAnswer>) {
  if (busy[blockId] || submitted[blockId]) return;
  const draft = customOf(blockId, id) ?? { selected: false, text: "" };
  customAnswers[blockId] ??= Object.create(null);
  customAnswers[blockId][id] = { ...draft, ...update };
}
function setAnswer(blockId: string, id: string, value: string | string[]) {
  if (busy[blockId] || submitted[blockId]) return;
  (answers[blockId] ??= Object.create(null))[id] = value;
}
function writtenAnswerOf(blockId: string, id: string) {
  const custom = customOf(blockId, id);
  return custom?.selected ? custom.text : answerOf(blockId, id);
}
function setWrittenAnswer(blockId: string, id: string, text: string) {
  if (customOf(blockId, id)?.selected) updateCustom(blockId, id, { text });
  else setAnswer(blockId, id, text);
}
function selected(blockId: string, id: string, option: string): boolean {
  const answer = answerOf(blockId, id);
  return Array.isArray(answer) ? answer.includes(option) : !customOf(blockId, id)?.selected && answer === option;
}
function selectOption(blockId: string, question: ProductQuestionItem, option: string) {
  if (question.type !== "multi_select") {
    if (customOf(blockId, question.id)?.selected) updateCustom(blockId, question.id, { selected: false });
    setAnswer(blockId, question.id, option);
    return;
  }
  const current = answerOf(blockId, question.id);
  const choices = new Set(Array.isArray(current) ? current : []);
  if (choices.has(option)) choices.delete(option); else choices.add(option);
  setAnswer(blockId, question.id, question.options!.filter(value => choices.has(value)));
}
function submittedAnswerOf(blockId: string, question: ProductQuestionItem): string | string[] {
  const answer = answerOf(blockId, question.id);
  const custom = customOf(blockId, question.id);
  if (!custom?.selected) return answer;
  const text = custom.text.trim();
  if (!text || question.type === "single_select") return text;
  const choices = Array.isArray(answer) ? answer : [];
  return choices.includes(text) ? choices : [...choices, text];
}
function questionComplete(item: PendingView, question: ProductQuestionItem): boolean {
  const answer = submittedAnswerOf(item.blockId, question);
  return question.type === "multi_select" ? Array.isArray(answer) && answer.length > 0 : typeof answer === "string" && !!answer.trim();
}
const complete = (item: PendingView) => payloadOf(item)?.questions.every(question => questionComplete(item, question)) ?? false;
const answeredCount = (item: PendingView) => payloadOf(item)?.questions.filter(question => questionComplete(item, question)).length ?? 0;
watch(questions, items => {
  const ids = new Set(items.map(item => item.blockId));
  for (const state of [answers, customAnswers, busy, submitted, errors, indices]) {
    for (const id of Object.keys(state)) if (!ids.has(id)) delete state[id];
  }
});
async function finish(item: PendingView, cancelled: boolean): Promise<void> {
  if (locked(item) || !cancelled && !complete(item)) return;
  const payload = payloadOf(item);
  const answer = !cancelled && payload ? serializeQuestionAnswers(payload, Object.fromEntries(
    payload.questions.map(question => [question.id, submittedAnswerOf(item.blockId, question)]),
  )) : "";
  busy[item.blockId] = true; delete errors[item.blockId];
  try {
    await props.onAnswer(item.blockId, answer, cancelled ? "cancelled" : "resolved", item.agentId);
    // Only authoritative pending/SSE state removes this panel after acknowledgement.
    submitted[item.blockId] = true;
  } catch (error) {
    errors[item.blockId] = error instanceof Error ? error.message : t("chat.question.submitFailed");
  } finally { busy[item.blockId] = false; }
}
</script>

<style scoped>
.question-panel { width: 100%; max-width: var(--composer-max, 720px); flex: 0 0 auto; min-height: 0; margin: 0 auto 8px; box-sizing: border-box; max-height: max(180px, min(60vh, 600px, var(--pending-group-height, 60vh))); overflow-y: auto; overscroll-behavior: contain; border: 1px solid var(--color-border); border-radius: 20px; background: var(--color-bg-primary); color: var(--color-text-primary); font-size: var(--font-size-sm); line-height: 1.6; }
.question-item { display: flex; flex-direction: column; flex: 0 0 auto; max-height: max(180px, min(60vh, 600px, var(--pending-group-height, 60vh))); min-height: 0; }
.question-item + .question-item { border-top: 1px solid var(--color-border); }
.question-header { display: flex; flex: none; align-items: center; gap: 8px; padding: 14px 16px 8px; color: var(--color-text-secondary); }
.question-header > .chat-icon { width: 16px; height: 16px; flex: none; }
h3 { flex: 1; min-width: 0; margin: 0; font-size: inherit; font-weight: 500; overflow-wrap: anywhere; }
.question-deadline { flex: none; font-size: var(--font-size-xs); font-variant-numeric: tabular-nums; color: var(--color-text-tertiary); white-space: nowrap; }
.question-deadline.expired { color: var(--color-error, #c0504d); }
.question-navigation { display: flex; align-items: center; gap: 4px; white-space: nowrap; font-variant-numeric: tabular-nums; }
.question-header button { padding: 0; width: 28px; min-height: 28px; border: 0; border-radius: 6px; font-size: 20px; }
.question-navigation span { font-size: var(--font-size-xs); }
.question-details { display: flex; flex-direction: column; min-height: 0; }
.question-fields { flex: 0 1 auto; min-height: 48px; overflow-y: auto; overscroll-behavior: contain; padding: 8px 16px 4px; }
fieldset { min-width: 0; margin: 0; padding: 0; border: 0; font: inherit; }
legend { width: 100%; box-sizing: border-box; padding: 0; margin-bottom: 12px; }
.question-title { font-weight: 600; white-space: pre-wrap; overflow-wrap: anywhere; }
.question-type { margin-left: 8px; color: var(--color-text-tertiary); font-size: var(--font-size-xs); }
.question-options { display: flex; flex-direction: column; gap: 6px; }
.question-option { position: relative; display: flex; align-items: flex-start; gap: 10px; padding: 8px 10px; border-radius: 8px; cursor: pointer; }
.question-option > span:last-child { min-width: 0; white-space: pre-wrap; overflow-wrap: anywhere; }
.question-option-number { display: inline-flex; flex: none; justify-content: center; align-items: center; width: 21px; height: 22px; box-sizing: border-box; border: 1px solid var(--color-border); border-radius: 5px; color: var(--color-text-tertiary); background: var(--color-bg-secondary); font-size: var(--font-size-xs); }
.question-option input, .question-option > button { position: absolute; inset: 0; width: 100%; height: 100%; margin: 0; opacity: 0; cursor: inherit; }
.question-option.selected, .question-option:hover { background: var(--color-bg-hover); }
.question-option.selected .question-option-number { background: var(--color-text-primary); color: var(--color-bg-primary); border-color: transparent; }
.question-option:has(:focus-visible) { outline: 2px solid var(--color-primary); outline-offset: -2px; }
.answer-label { display: block; margin: 12px 0 4px; color: var(--color-text-tertiary); font-size: var(--font-size-xs); }
textarea { width: 100%; box-sizing: border-box; min-height: 52px; resize: vertical; padding: 8px 10px; border: 1px solid var(--color-border-dark); border-radius: 4px; background: transparent; color: inherit; font: inherit; line-height: 1.6; }
textarea:focus { border-color: var(--color-border-focus); outline: none; }
textarea::placeholder { color: var(--color-text-tertiary); }
button { min-height: 32px; padding: 4px 13px; border: 1px solid var(--color-border); border-radius: 999px; background: transparent; color: inherit; font: inherit; cursor: pointer; }
button:focus-visible { outline: 2px solid var(--color-primary); outline-offset: 2px; }
button:disabled, fieldset:disabled { opacity: .55; cursor: default; }
.question-actions { display: flex; align-items: center; flex: none; flex-wrap: wrap; gap: 8px; padding: 12px 16px 14px; }
.question-progress { margin-right: auto; color: var(--color-text-tertiary); font-size: var(--font-size-xs); }
.question-submit { background: var(--color-text-primary); border-color: transparent; color: var(--color-bg-primary); }
.question-error { flex: none; margin: 6px 16px; max-height: 4em; overflow: auto; color: var(--color-error, #c74440); overflow-wrap: anywhere; }
@media (max-width: 520px), (pointer: coarse) { .question-header { flex-wrap: wrap; } .question-header h3 { flex-basis: 50%; } .question-header button, .question-actions button { min-height: 44px; min-width: 44px; } .question-option { min-height: 44px; box-sizing: border-box; } }
</style>
