<template>
  <form autocomplete="off" @submit.prevent="finish(false)">
    <div class="fields">
      <p>{{ t('chat.env.protection') }}</p>
    <p v-if="expired" class="env-expired" role="status">{{ t('chat.question.stateTimedOut') }}</p>
      <p v-if="request.scope === 'public'">{{ t('settings.deviceEnv.publicBrief') }}</p>
      <label v-for="(key, index) in request.keys" :key="key">
        <span><code>{{ key }}</code> <small v-if="request.replacing.includes(key)">{{ t('chat.env.replace') }}</small></span>
        <input v-model="draft[index]" type="password" autocomplete="new-password" spellcheck="false" :aria-label="key" required :disabled="busy || submitted" />
      </label>
    </div>
    <p v-if="error" role="alert">{{ error }}</p>
    <footer>
      <button type="button" :disabled="busy || submitted || expired" @click="finish(true)">{{ t('common.cancel') }}</button>
      <button type="submit" :disabled="busy || submitted || expired || !complete">{{ t(submitted ? 'chat.question.submitted' : busy ? 'chat.question.submitting' : 'chat.env.submit') }}</button>
    </footer>
  </form>
</template>
<script setup lang="ts">
import { computed, ref } from "vue";
import type { EnvironmentForm } from "../../../../contracts/product-tools";
import { t } from "../../composables/useLocale";

const props = defineProps<{
  request: EnvironmentForm;
  save: (values: Record<string, string>) => Promise<void>;
  cancel: () => Promise<void>;
  /** The wait's deadline has passed: the engine has closed it, so neither button can do anything now. */
  expired?: boolean;
}>();
// Only this mounted block holds plaintext. It never enters the chat draft or question serializer.
const draft = ref<string[]>([]);
const busy = ref(false), submitted = ref(false), error = ref("");
const complete = computed(() => props.request.keys.every((_, i) => !!draft.value[i]));
async function finish(cancel: boolean) {
  if (busy.value || submitted.value || props.expired || (!cancel && !complete.value)) return;
  error.value = "";
  busy.value = true;
  try {
    if (cancel) await props.cancel();
    else await props.save(Object.fromEntries(props.request.keys.map((key, i) => [key, draft.value[i]])));
    draft.value = [];
    submitted.value = true;
  } catch (failure) {
    error.value = t((failure as { code?: string })?.code === "ENV_SAVED_RESUME_UNCONFIRMED" ? "chat.env.savedOnly" : "chat.env.failed");
  } finally { busy.value = false; }
}
</script>
<style scoped>
form { display: flex; flex-direction: column; min-height: 0; padding: 0 16px 14px; gap: 12px; }
.fields { overflow-y: auto; min-height: 52px; overscroll-behavior: contain; }
p { margin: 0; color: var(--color-text-secondary); }
label { display: grid; grid-template-columns: minmax(0, 2fr) minmax(0, 3fr); align-items: center; gap: 12px; margin-top: 10px; overflow-wrap: anywhere; }
small { color: var(--color-text-secondary); }
input, button { border-radius: 8px; border: 1px solid var(--color-border); background: var(--color-bg-primary); color: inherit; padding: 7px 12px; font: inherit; min-width: 0; }
footer { display: flex; gap: 8px; justify-content: flex-end; }
button { cursor: pointer; }
button[type=submit] { background: var(--color-text-primary); color: var(--color-bg-primary); }
button:disabled { opacity: .5; cursor: default; }
[role=alert] { color: var(--color-error); }
.env-expired { color: var(--color-error); }
@media (max-width: 480px) { label { grid-template-columns: 1fr; gap: 4px; } }
</style>
