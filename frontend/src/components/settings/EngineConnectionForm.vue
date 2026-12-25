<template>
  <el-form
    v-if="draft"
    class="engine-connection-form"
    label-position="top"
    :aria-label="t('engines.title')"
    :aria-busy="!!editor.busy.value"
    :disabled="!!editor.busy.value"
    novalidate
    @submit.prevent="submit"
  >
    <template v-for="field in fields" :key="field.key">
      <el-checkbox
        v-if="field.key === 'privateKeyPEM' && draft.original?.credential_configured"
        v-model="draft.replaceKey"
        @change="clearUnselectedKey"
      >{{ t('engines.replaceKey') }}</el-checkbox>
      <el-form-item
        :label="t(field.label)"
        :for="fieldId(field.key)"
        :required="!field.readonly && !field.disabled"
        :validate-status="error?.field === field.key ? 'error' : ''"
        :show-message="false"
      >
        <el-input
          :id="fieldId(field.key)"
          v-model="draft[field.key]"
          :name="field.name"
          :type="field.type"
          :rows="4"
          resize="vertical"
          :placeholder="field.placeholder"
          :readonly="field.readonly"
          :disabled="!!editor.busy.value || field.disabled"
          :required="!field.readonly && !field.disabled"
          :validate-event="false"
          :aria-invalid="error?.field === field.key || undefined"
          :aria-describedby="fieldDescription(field)"
          autocomplete="off"
          autocapitalize="off"
          spellcheck="false"
        />
        <p v-if="error?.field === field.key" :id="`${fieldId(field.key)}-error`" class="engine-error" role="alert">{{ errorText }}</p>
        <p v-if="field.hint" :id="`${fieldId(field.key)}-hint`" class="engine-field-hint">{{ t(field.hint) }}</p>
      </el-form-item>
    </template>
    <div v-if="showConnectionNotice" :id="`${id}-connection-notice`" class="engine-connection-notice">
      <p>{{ t('engines.remoteUseNotice') }}</p>
      <p v-if="draft.original">{{ t('engines.targetChangeNotice') }}</p>
      <p v-if="engineConnectionUsesPlainHttp(draft.endpoint)">{{ t('engines.plainHttpNotice') }}</p>
    </div>
    <p v-if="error && !error.field" class="engine-error" role="alert">{{ errorText }}</p>
    <p v-if="editor.testResult.value" class="engine-status" role="status">{{ t('engines.verified') }}</p>
    <p v-if="editor.busy.value" class="engine-status" role="status">{{ t(editor.busy.value === 'test' ? 'engines.testing' : 'engines.saving') }}</p>
    <div class="engine-form-actions">
      <el-button native-type="button" :disabled="!!editor.busy.value" @click="editor.test()">{{ t('engines.test') }}</el-button>
      <div>
        <el-button native-type="button" :disabled="!!editor.busy.value" @click="cancel">{{ t('engines.cancel') }}</el-button>
        <el-button v-if="draft.original" native-type="submit" type="primary" :disabled="!!editor.busy.value"
          :aria-describedby="showConnectionNotice ? `${id}-connection-notice` : undefined"
        >{{ t('engines.save') }}</el-button>
        <el-button v-else native-type="button" type="primary" :disabled="!!editor.busy.value"
          :aria-describedby="`${id}-connection-notice`" @click="save"
        >{{ t('engines.addSubmit') }}</el-button>
      </div>
    </div>
  </el-form>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, useId, watch } from "vue";
import type { EngineConnectionDTO } from "../../../../contracts/engine-connections";
import { useLocale } from "../../composables/useLocale";
import type { createEngineConnectionEditor } from "../../stores/engineConnectionEditor";
import { engineConnectionTargetChanged, engineConnectionUsesPlainHttp, type EngineConnectionField } from "../../utils/engineConnections";
import { engineErrorMessageKey } from "../../utils/engineErrorMessage";
import { onUserScopeReset } from "../../utils/userScope";

interface FormField {
  key: EngineConnectionField;
  name: string;
  label: string;
  type?: "url" | "textarea";
  placeholder?: string;
  hint?: string;
  readonly?: boolean;
  disabled?: boolean;
}

const props = defineProps<{ editor: ReturnType<typeof createEngineConnectionEditor> }>();
const emit = defineEmits<{ saved: [connection: EngineConnectionDTO]; cancel: [] }>();
const { t } = useLocale();
const id = useId();
const draft = computed(() => props.editor.draft.value);
const showConnectionNotice = computed(() => !!draft.value && (!draft.value.original || engineConnectionTargetChanged(draft.value)));
const error = computed(() => props.editor.error.value);
const keepingKey = computed(() => !!draft.value?.original?.credential_configured && !draft.value.replaceKey);
const fields = computed<FormField[]>(() => [
  { key: "name", name: "engine-name", label: "engines.name" },
  {
    key: "endpoint", name: "engine-endpoint", label: "engines.endpoint", type: "url",
    placeholder: "http://engine.example.com:8000", hint: "engines.endpointHint",
  },
  {
    key: "productId", name: "engine-product", label: "engines.productId", readonly: !!draft.value?.original,
    hint: draft.value?.original ? "engines.productCannotChange" : undefined,
  },
  {
    key: "privateKeyPEM", name: "engine-private-key", label: "engines.privateKey", type: "textarea",
    disabled: keepingKey.value,
    placeholder: keepingKey.value ? t("engines.keepKey") : undefined,
    hint: keepingKey.value ? undefined : "engines.keyHint",
  },
]);
const errorText = computed(() => {
  if (!error.value) return "";
  if (error.value.code === "ENGINE_CONNECTION_FIELDS_REQUIRED") {
    const field = fields.value.find((item) => item.key === error.value?.field);
    if (field) return t("engines.error.required", { field: t(field.label) });
  }
  return t(engineErrorMessageKey(error.value.code));
});

function fieldId(field: EngineConnectionField) { return `${id}-${field}`; }
function fieldDescription(field: FormField) {
  const inputId = fieldId(field.key);
  const descriptions = [];
  if (error.value?.field === field.key) descriptions.push(`${inputId}-error`);
  if (field.hint) descriptions.push(`${inputId}-hint`);
  return descriptions.join(" ") || undefined;
}
watch(error, (issue) => {
  if (issue?.field) document.getElementById(fieldId(issue.field))?.focus();
}, { flush: "post" });

function clearUnselectedKey() {
  if (draft.value && !draft.value.replaceKey) draft.value.privateKeyPEM = "";
}
async function save() {
  const saved = await props.editor.save();
  if (saved) emit("saved", saved);
}
function submit() {
  // Adding registers a usable remote connection. Require activation of its own button.
  if (draft.value?.original) return save();
}
function cancel() { props.editor.close(); emit("cancel"); }
const removeReset = onUserScopeReset(() => props.editor.close());
onBeforeUnmount(() => { removeReset(); props.editor.close(); });
</script>

<style scoped>
.engine-field-hint, .engine-error, .engine-status {
  width: 100%;
  margin: var(--space-1) 0 0;
  font-size: var(--font-size-caption);
  line-height: 1.5;
}
.engine-field-hint, .engine-status { color: var(--color-text-secondary); }
.engine-error { color: color-mix(in srgb, var(--color-danger) 85%, var(--color-text-primary)); }
.engine-connection-notice {
  color: var(--color-text-secondary);
  font-size: var(--font-size-caption);
  line-height: 1.6;
}
.engine-connection-notice p { margin: var(--space-1) 0; }
.engine-form-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: var(--space-2);
  margin-top: var(--space-4);
}
.engine-form-actions > div {
  display: flex;
  gap: var(--space-2);
  margin-inline-start: auto;
}
.engine-form-actions :deep(.el-button + .el-button) { margin-left: 0; }
</style>
