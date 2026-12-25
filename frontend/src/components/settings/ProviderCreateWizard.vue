<template>
  <el-dialog
    :model-value="modelValue" :title="copy.title" class="provider-create-dialog"
    width="min(620px, calc(100vw - 24px))" append-to-body destroy-on-close align-center
    :close-on-click-modal="false" :close-on-press-escape="!locked" :show-close="!locked"
    :before-close="requestClose" @update:model-value="onOpenChange"
  >
    <section ref="root" class="provider-create-wizard" :aria-busy="locked">
      <p class="provider-create-intro">{{ copy.intro }}</p>
      <el-steps class="provider-create-steps" :active="step" :aria-label="copy.stepsLabel" process-status="process" finish-status="success" align-center>
        <el-step v-for="(label, index) in copy.steps" :key="index" :title="label" :aria-current="step === index ? 'step' : undefined" />
      </el-steps>
      <div class="provider-create-content">
        <h3 ref="heading" tabindex="-1" class="provider-create-step-title">{{ copy.steps[step] }}</h3>
        <p v-if="error" class="provider-create-error" role="alert">{{ error }}</p>
        <p v-if="saved" class="provider-create-next provider-create-saved-hint" role="status">{{ copy.savedHint }}</p>
        <form v-show="step !== 2" :id="formId" novalidate @submit.prevent="advance">
          <fieldset :disabled="locked" class="provider-create-fields">
            <template v-if="step === 0">
              <div class="provider-create-field">
                <label :for="`${formId}-name`">{{ copy.name }}</label>
                <input :id="`${formId}-name`" :value="form.name" :placeholder="copy.namePlaceholder" autocomplete="off" :aria-invalid="!!visibleIssues.name" :aria-describedby="visibleIssues.name ? `${formId}-name-error` : undefined" @input="update('name', ($event.target as HTMLInputElement).value)" />
                <p v-if="visibleIssues.name" :id="`${formId}-name-error`" class="provider-create-error" role="alert">{{ copy[visibleIssues.name] }}</p>
              </div>
              <fieldset class="provider-create-protocols" :aria-describedby="`${formId}-type-hint`">
                <legend>{{ copy.type }}</legend>
                <p :id="`${formId}-type-hint`" class="provider-create-help">{{ copy.typeHint }}</p>
                <label v-for="option in providerTypeOptions" :key="option.value" class="provider-create-protocol" :class="{ selected: form.provider_type === option.value }">
                  <input type="radio" :name="`${formId}-type`" :value="option.value" :checked="form.provider_type === option.value" :aria-invalid="!!visibleIssues.provider_type" @change="update('provider_type', option.value)" />
                  <span><strong>{{ option.label }}</strong><small v-if="option.value === 'openai' || option.value === 'anthropic'">{{ option.value === 'openai' ? copy.openaiHint : copy.anthropicHint }}</small></span>
                </label>
                <p v-if="visibleIssues.provider_type" class="provider-create-error" role="alert">{{ copy[visibleIssues.provider_type] }}</p>
              </fieldset>
            </template>
            <template v-else-if="step === 1">
              <div class="provider-create-field">
                <label :for="`${formId}-url`">{{ copy.url }}</label>
                <input :id="`${formId}-url`" :value="form.base_url" type="url" :placeholder="copy.urlPlaceholder" autocomplete="off" spellcheck="false" :aria-invalid="!!visibleIssues.base_url" :aria-describedby="`${formId}-url-hint${visibleIssues.base_url ? ` ${formId}-url-error` : ''}`" @input="update('base_url', ($event.target as HTMLInputElement).value)" />
                <p :id="`${formId}-url-hint`" class="provider-create-help">{{ copy.urlHint }}</p>
                <p v-if="visibleIssues.base_url" :id="`${formId}-url-error`" class="provider-create-error" role="alert">{{ copy[visibleIssues.base_url] }}</p>
              </div>
              <div class="provider-create-field">
                <label :for="`${formId}-key`">{{ copy.key }}</label>
                <div class="provider-create-key">
                  <input :id="`${formId}-key`" :value="form.api_key" :type="keyVisible ? 'text' : 'password'" :placeholder="copy.keyPlaceholder" autocomplete="new-password" autocapitalize="off" spellcheck="false" :aria-describedby="`${formId}-key-hint`" @input="update('api_key', ($event.target as HTMLInputElement).value)" />
                  <button type="button" :aria-pressed="keyVisible" :aria-controls="`${formId}-key`" @click="keyVisible = !keyVisible">{{ keyVisible ? copy.hideKey : copy.showKey }}</button>
                </div>
                <p :id="`${formId}-key-hint`" class="provider-create-help">{{ copy.keyHint }}</p>
              </div>
            </template>
            <template v-else-if="step === 3">
              <dl class="provider-create-review">
                <div><dt>{{ copy.name }}</dt><dd>{{ form.name.trim() }}</dd></div>
                <div><dt>{{ copy.type }}</dt><dd>{{ selectedType }}</dd></div>
                <div><dt>{{ copy.url }}</dt><dd>{{ form.base_url.trim() || copy.defaultUrl }}</dd></div>
                <div><dt>{{ copy.key }}</dt><dd>{{ form.api_key ? copy.keyProvided : copy.keyEmpty }}</dd></div>
                <div>
                  <dt>{{ copy.selectedModels }} ({{ selectedModels.length }})</dt>
                  <dd>
                    <ul v-if="selectedModels.length" class="provider-create-model-list">
                      <li v-for="(model, index) in selectedModels" :key="index">{{ model.model }}</li>
                    </ul>
                    <span v-else>{{ copy.providerOnly }}</span>
                  </dd>
                </div>
              </dl>
              <p v-if="!saved" class="provider-create-next">{{ copy.reviewHint }}</p>
              <p v-if="!saved" class="provider-create-help">{{ copy.noConnectionTest }}</p>
            </template>
          </fieldset>
        </form>
        <div v-show="step === 2">
          <slot name="models" :active="step === 2 && modelValue" />
        </div>
      </div>
    </section>
    <template #footer>
      <div class="provider-create-actions">
        <el-button :disabled="locked" @click="requestClose">{{ saved ? copy.close : copy.cancel }}</el-button>
        <span class="provider-create-action-spacer" />
        <el-button v-if="step > 0 && !saved" :disabled="locked" @click="goBack">{{ copy.back }}</el-button>
        <el-button type="primary" :form="formId" native-type="submit" :disabled="locked || (step === 2 && !selectionValid)" :loading="locked" @click="onPrimaryClick">{{ locked ? (saved ? copy.refreshing : copy.saving) : saved ? copy.retryRefresh : step === 3 ? copy.save : copy.next }}</el-button>
      </div>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, useId, watch } from 'vue'
import { ElMessageBox } from 'element-plus/es/components/index.mjs'
import type { ProviderModelsImportRequest } from '../../../../contracts/model-definition'
import { useLocale } from '../../composables/useLocale'
import { providerCreateIssues, providerCreateSnapshot, type ProviderCreateForm, type ProviderTypeOption } from './providerCreateWizard'
import { providerCreateCopy } from './providerCreateWizardCopy'

const props = withDefaults(defineProps<{
  modelValue: boolean
  form: ProviderCreateForm
  providerTypeOptions: readonly ProviderTypeOption[]
  selection?: ProviderModelsImportRequest
  selectionValid?: boolean
  saved?: boolean
  saving?: boolean
  error?: string
}>(), { saving: false, selectionValid: true, saved: false, error: '' })
const emit = defineEmits<{
  'update:modelValue': [open: boolean]
  'update:form': [form: ProviderCreateForm]
  submit: []
}>()
const { locale } = useLocale()
const copy = computed(() => providerCreateCopy[locale.value])
const formId = `provider-create-${useId()}`
const root = ref<HTMLElement | null>(null)
const heading = ref<HTMLElement | null>(null)
const configurationStep = ref(0)
const step = computed(() => props.saved ? 3 : configurationStep.value)
const keyVisible = ref(false)
const attempted = ref(false)
const submitting = ref(false)
const initial = ref('')
const locked = computed(() => props.saving || submitting.value)
const dirty = computed(() => props.modelValue && draftSnapshot() !== initial.value)
const selectedModels = computed(() => props.selection?.items ?? [])
const selectedType = computed(() => props.providerTypeOptions.find(option => option.value === props.form.provider_type)?.label ?? props.form.provider_type)
const issues = computed(() => providerCreateIssues(props.form, props.providerTypeOptions))
const visibleIssues = computed(() => attempted.value ? issues.value : {})
let confirmPending: { epoch: number; promise: Promise<boolean> } | null = null
let epoch = 0
let advancing = false
watch(() => props.modelValue, open => {
  epoch++
  keyVisible.value = false
  if (open) {
    initial.value = draftSnapshot()
    configurationStep.value = 0
    attempted.value = false
    submitting.value = false
  }
}, { immediate: true, flush: 'sync' })
watch(() => props.saved, saved => {
  if (saved) {
    epoch++
    initial.value = draftSnapshot()
    submitting.value = false
    keyVisible.value = false
    attempted.value = false
    void focusHeading()
  }
}, { immediate: true, flush: 'sync' })
watch(() => props.saving, saving => { if (!saving) submitting.value = false })

function draftSnapshot() {
  return JSON.stringify([providerCreateSnapshot(props.form), props.selection ?? null])
}
function update(field: keyof ProviderCreateForm, value: string) {
  if (!locked.value && !props.saved) emit('update:form', { ...props.form, [field]: value })
}
async function focusHeading() {
  await nextTick()
  heading.value?.focus?.()
}
function goBack() {
  if (advancing || locked.value || props.saved || step.value === 0) return
  configurationStep.value--
  attempted.value = false
  keyVisible.value = false
  void focusHeading()
}
function onPrimaryClick(event: MouseEvent) {
  // A double click may reach the same button after Next has rendered as Confirm.
  if (event.detail > 1) event.preventDefault()
}
async function advance() {
  if (advancing || locked.value || !props.modelValue) return
  advancing = true
  try {
    if (!props.saved) {
      attempted.value = true
      const invalidStep = issues.value.name || issues.value.provider_type ? 0 : issues.value.base_url ? 1 : null
      if (invalidStep !== null && invalidStep <= step.value) {
        configurationStep.value = invalidStep
        await nextTick()
        const input = root.value?.querySelector<HTMLElement>('[aria-invalid="true"]')
        input?.focus?.()
        return
      }
      if (step.value >= 2 && !props.selectionValid) {
        configurationStep.value = 2
        await focusHeading()
        return
      }
      if (step.value < 3) {
        configurationStep.value++
        attempted.value = false
        keyVisible.value = false
        await focusHeading()
        return
      }
    }
    // Lock before the owner receives the event, including repeated keyboard submissions.
    // After ACK, the owner handles this event as a refresh retry rather than another create.
    submitting.value = true
    emit('submit')
    await nextTick()
    if (!props.saving) submitting.value = false
  } finally {
    advancing = false
  }
}
async function canLeave(): Promise<boolean> {
  if (locked.value) return false
  if (props.saved || !dirty.value) return true
  const started = epoch
  if (!confirmPending || confirmPending.epoch !== started) {
    const promise: Promise<boolean> = ElMessageBox.confirm(copy.value.discardQuestion, copy.value.unsaved, {
      confirmButtonText: copy.value.discard, cancelButtonText: copy.value.keepEditing,
      type: 'warning', closeOnClickModal: false,
    }).then(() => true, () => false).finally(() => {
      // A previous opening may finish after a new opening has its own confirmation.
      if (confirmPending?.promise === promise) confirmPending = null
    })
    confirmPending = { epoch: started, promise }
  }
  const allowed = await confirmPending.promise
  return allowed && started === epoch && !locked.value
}
async function requestClose() {
  if (await canLeave()) emit('update:modelValue', false)
}
function onOpenChange(open: boolean) { if (!open) void requestClose() }
defineExpose({ canLeave, requestClose, dirty })
</script>

<style src="./ProviderCreateWizard.css"></style>
