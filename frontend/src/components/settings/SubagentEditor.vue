<template>
  <el-dialog :model-value="open" :title="item ? t('settings.subagents.edit') : t('settings.create.subagents')" width="min(var(--size-225), calc(100vw - var(--size-10)))"
    class="settings-resource-dialog subagent-resource-dialog" align-center destroy-on-close :close-on-click-modal="!saving" :close-on-press-escape="!saving"
    :show-close="!saving" @close="$emit('close')">
    <el-form label-position="top" class="subagent-editor" :disabled="saving">
      <div class="editor-layout">
        <section class="identity-panel editor-card">
          <h3 class="editor-card-title">{{ t('settings.subagents.roleSection') }}</h3>
          <div class="editor-identifiers">
            <el-form-item :label="t('settings.subagents.fieldName')"><el-input v-model="draft.name" :disabled="!!item" :placeholder="t('settings.subagents.namePlaceholder')" /></el-form-item>
            <el-form-item :label="t('settings.subagents.fieldLabel')"><el-input v-model="draft.label" :placeholder="t('settings.subagents.labelPlaceholder')" /></el-form-item>
          </div>
          <el-form-item :label="t('settings.subagents.fieldDescription')"><el-input v-model="draft.description" type="textarea" :rows="3" resize="vertical" :placeholder="t('settings.subagents.descriptionPlaceholder')" /></el-form-item>
          <div class="prompt-workspace">
            <div class="prompt-heading">
              <span>{{ t('settings.subagents.fieldSystemPrompt') }}</span>
              <div class="prompt-tabs">
                <button type="button" :class="{ active: promptView === 'edit' }" :aria-pressed="promptView === 'edit'" :aria-label="t('settings.subagents.promptEditAria')" @click="promptView = 'edit'">{{ t('settings.subagents.editPrompt') }}</button>
                <button type="button" :class="{ active: promptView === 'preview' }" :aria-pressed="promptView === 'preview'" :aria-label="t('settings.subagents.promptPreviewAria')" @click="promptView = 'preview'">{{ t('settings.subagents.preview') }}</button>
              </div>
            </div>
            <div v-show="promptView === 'edit'" class="prompt-editor">
              <CodeEditor v-model="draft.systemPrompt" language="markdown" :theme="appStore.resolvedTheme" :readonly="saving" :min-height="14" :placeholder="t('settings.subagents.promptPlaceholder')" />
            </div>
            <div v-if="promptView === 'preview'" class="prompt-preview">
              <MarkdownRenderer :content="draft.systemPrompt || t('settings.subagents.noPrompt')" />
            </div>
          </div>
        </section>
        <div class="configuration-column">
          <section class="editor-card execution-panel">
            <h3 class="editor-card-title">{{ t('settings.subagents.executionSection') }}</h3>
            <div class="editor-setting-row">
              <span class="setting-label">{{ t('settings.subagents.fieldModel') }}</span>
              <ModelSelect :model-value="draft.modelId" :options="availableModelsCache.items.value" variant="outlined"
                :special-options="modelChoices" :special-value="draft.modelMode === 'fixed' ? undefined : draft.modelMode"
                :unlisted-label="definitionModelLabel" :thinking-value="draft.thinking" :thinking-options="thinkingOptions"
                :disabled="saving || loading" @update:special-value="selectModelMode"
                @update:model-value="selectModel" @update:thinking-value="draft.thinking = $event" />
            </div>
            <div class="editor-setting-row">
              <span class="setting-label">{{ t('settings.subagents.fieldPermission') }}</span>
              <el-select v-model="draft.permissionChoice" :empty-values="[null, undefined]" :loading="loading" :aria-label="t('settings.subagents.permissionAria')">
                <el-option :label="t('settings.subagents.permissionInherit')" value="" />
                <el-option v-if="draft.permissionProblem" :label="t('settings.subagents.permissionInvalidOption')" value="__invalid__" disabled />
                <el-option v-if="draft.originalPermission && !draft.permissionProblem" :label="t('settings.subagents.permissionKeepCustom')" value="__custom__" />
                <el-option v-for="permission in options.permissions" :key="permission.name" :label="permissionPresetDisplay(permission).label" :value="permission.name" />
              </el-select>
            </div>
            <p class="editor-hint">{{ t('settings.subagents.permissionHintEditor') }}</p>
            <p v-if="draft.permissionChoice === '__invalid__'" role="alert" class="editor-error">{{ t('settings.subagents.permissionRepick', { problem: draft.permissionProblem }) }}</p>
          </section>
          <section class="resources-section">
            <h3 class="editor-card-title">{{ t('settings.subagents.resourcesSection') }}</h3>
            <SubagentResourceSelect v-model="draft.tools" :options="options.tools" :label="t('settings.subagents.toolsLabel')" kind="tools" />
            <SubagentResourceSelect v-model="draft.skills" :options="options.skills" :label="t('settings.tabs.skills')" kind="skills" />
            <SubagentResourceSelect v-model="draft.mcps" :options="options.mcps" :label="t('settings.subagents.mcpsLabel')" kind="mcps" />
            <p class="editor-hint">{{ t('settings.subagents.resourcesHint') }}</p>
            <p class="editor-hint">{{ t('settings.subagents.mcpsHint') }}</p>
          </section>
        </div>
      </div>
      <el-alert v-if="catalogError" :title="catalogError" type="warning" :closable="false">
        <el-button text @click="loadOptions">{{ t('settings.subagents.reloadOptions') }}</el-button>
      </el-alert>
      <p v-if="error" role="alert" class="editor-error">{{ error }}</p>
    </el-form>
    <template #footer>
      <el-button :disabled="saving" @click="$emit('close')">{{ t('common.cancel') }}</el-button>
      <el-button type="primary" :loading="saving" @click="save">{{ t('settings.common.save') }}</el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { assertUserScope, userScopeVersion } from '../../utils/userScope'
import { computed, ref, watch } from 'vue'
import { ElMessage } from 'element-plus/es/components/index.mjs'
import { subagentsApi, type SubagentEditorOptions, type SubagentItem } from '../../api'
import { availableModelsCache, subagentsCache } from '../../caches/resources'
import ModelSelect from '../chat/ModelSelect.vue'
import CodeEditor from '../common/CodeEditor.vue'
import MarkdownRenderer from '../chat/MarkdownRenderer.vue'
import { useAppStore } from '../../stores/app'
import SubagentResourceSelect from './SubagentResourceSelect.vue'
import { createSubagentDraft, readSubagentModel, subagentDefinitionModelLabel, subagentDraftError, subagentDraftPayload, subagentModelChoices } from './subagentEditor'
import { useLocale } from '../../composables/useLocale'
import { permissionPresetDisplay } from '../../utils/permissionGroup'

const { t } = useLocale()

const props = defineProps<{ open: boolean; item: SubagentItem | null }>()
const emit = defineEmits<{ close: []; saved: [] }>()
const appStore = useAppStore()
const promptView = ref<'edit' | 'preview'>('edit')
const draft = ref(createSubagentDraft(null))
const options = ref<SubagentEditorOptions>({ tools: [], permissions: [], skills: [], mcps: [] })
const saving = ref(false)
const loading = ref(false)
const error = ref('')
const catalogError = ref('')
const modelChoices = computed(subagentModelChoices)
const definitionModelLabel = computed(() => subagentDefinitionModelLabel(props.item, draft.value.modelId))
const thinkingOptions = computed(() => availableModelsCache.items.value.find((model) => model.id === draft.value.modelId)?.thinking_options ?? [])
// The draft was read before the catalogue arrived; once the models are known, match the definition's model
// reference again so the picker shows the very catalogue entry the Markdown names. Only the model fields are
// re-read: whatever the user has already typed in the other fields stays as typed.
watch([() => props.open, () => availableModelsCache.items.value.map((model) => `${model.id}\u0000${model.model}\u0000${model.provider_name ?? ''}`).join('\n')], ([open]) => {
  if (open && props.item) draft.value = { ...draft.value, ...readSubagentModel(props.item, availableModelsCache.items.value) }
}, { immediate: true })
let loadRevision = 0
async function loadOptions() {
  const revision = ++loadRevision
  loading.value = true
  catalogError.value = ''
  const results = await Promise.allSettled([subagentsApi.options(), availableModelsCache.get(true)])
  if (revision !== loadRevision) return
  const [catalog, models] = results
  if (catalog.status === 'fulfilled') {
    options.value = catalog.value
    catalogError.value = catalog.value.errors?.join(t('settings.errorSeparator')) ?? ''
  }
  else catalogError.value = t('settings.subagents.catalogUnavailable')
  if (models.status === 'rejected') catalogError.value = t('settings.subagents.modelsCatalogFailed')
  loading.value = false
}
watch(() => props.open, (open) => {
  if (open) {
    draft.value = createSubagentDraft(props.item, availableModelsCache.items.value)
    promptView.value = 'edit'
    error.value = ''
    void loadOptions()
  } else ++loadRevision
}, { immediate: true })

function selectModelMode(mode: string) {
  if (mode !== 'automatic' && mode !== 'inheritFixed') return
  draft.value.modelMode = mode
  draft.value.modelId = ''
  draft.value.thinking = 'off'
}

function selectModel(id: string) {
  draft.value.modelMode = 'fixed'
  draft.value.modelId = id
  const choices = thinkingOptions.value
  if (!choices.some((option) => option.value === draft.value.thinking)) draft.value.thinking = choices[0]?.value ?? 'off'
}
async function save() {
  if (saving.value) return
  error.value = subagentDraftError(draft.value)
  if (error.value) return
  if (draft.value.modelMode === 'fixed' && !draft.value.modelId.startsWith('definition:')
    && thinkingOptions.value.length && !thinkingOptions.value.some((option) => option.value === draft.value.thinking)) {
    error.value = t('settings.subagents.errThinkingTier')
    return
  }
  const scope = userScopeVersion()
  saving.value = true
  try {
    const saved = await subagentsApi.upsert(subagentDraftPayload(draft.value, options.value.permissions))
    assertUserScope(scope)
    const current = subagentsCache.items.value
    subagentsCache.set(current.some(item => item.state_key === saved.state_key)
      ? current.map(item => item.state_key === saved.state_key ? saved : item) : [...current, saved])
    ElMessage.success(t('settings.subagents.saved'))
    emit('saved')
  } catch (err) {
    error.value = err instanceof Error ? err.message : t('settings.common.saveFailed')
  } finally { saving.value = false }
}
</script>

<style scoped>
.subagent-editor { height: 100%; min-height: 0; overflow: hidden; padding: 0 var(--space-0-5) var(--space-0-5); box-sizing: border-box; display: flex; flex-direction: column; }
.editor-layout { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: var(--space-5); align-items: stretch; flex: 1; min-height: 0; }
.editor-card { padding: var(--space-4); border: 1px solid var(--color-border-light); border-radius: var(--radius-medium); background: var(--color-bg-primary); min-width: 0; }
.identity-panel { background: color-mix(in srgb, var(--color-bg-secondary) 45%, var(--color-bg-primary)); display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
.identity-panel > :not(.prompt-workspace) { flex-shrink: 0; }
.editor-card-title { margin: 0 0 var(--space-3-5); font-size: var(--font-size-xs); font-weight: 600; color: var(--color-text-primary); }
.editor-identifiers { display: grid; grid-template-columns: 1fr 1fr; gap: var(--space-3); }
.editor-identifiers .el-form-item { min-width: 0; }
.identity-panel :deep(.el-form-item) { margin-bottom: var(--space-3-5); }
.identity-panel :deep(.el-form-item__label) { font-size: var(--font-size-caption); padding-bottom: var(--space-1-25); }
.identity-panel :deep(.el-textarea__inner) { max-height: min(var(--size-33), 18vh); overflow-y: auto; }
.configuration-column { display: flex; flex-direction: column; gap: var(--space-4-5); min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding-right: var(--space-0-5); }
.configuration-column > * { flex-shrink: 0; }
.editor-setting-row { display: grid; grid-template-columns: 8.5em minmax(0, 1fr); align-items: center; gap: var(--space-2-5); padding: var(--space-1-5) 0; font-size: var(--font-size-xs); }
.editor-setting-row > .setting-label { white-space: nowrap; word-break: normal; overflow-wrap: normal; }
.editor-setting-row :deep(.model-trigger.is-outlined) { width: 100%; min-width: 0; max-width: none; height: var(--size-8); padding: 0 var(--space-3); border-radius: var(--radius-sm); background: var(--el-fill-color-blank); }
.editor-setting-row :deep(.model-trigger.is-outlined .model-trigger-name) { font-size: var(--font-size-xs); font-weight: 400; }
.editor-setting-row :deep(.el-select__wrapper) { min-height: var(--size-8); padding: var(--space-1) var(--space-3); font-size: var(--font-size-xs); font-weight: 400; }
.setting-label { color: var(--color-text-secondary); font-size: var(--font-size-xs); }
.resources-section > .editor-card-title { margin: 0 0 var(--space-2-5) var(--space-0-5); }
.editor-hint { margin: var(--space-2-25) 0 0; font-size: var(--font-size-caption); color: var(--color-text-tertiary); line-height: 1.6; }
.prompt-workspace { --prompt-surface: var(--color-bg-primary); --el-fill-color-blank: var(--prompt-surface); flex: 1; min-height: 0; display: flex; flex-direction: column; overflow: hidden; border: 1px solid var(--color-border-light); border-radius: var(--radius-control); background: var(--prompt-surface); }
.prompt-heading { flex-shrink: 0; display: flex; justify-content: space-between; align-items: center; padding: var(--space-1-75) var(--space-2-5); border-bottom: 1px solid var(--color-border-lighter); color: var(--color-text-secondary); font-size: var(--font-size-caption); }
.prompt-tabs { display: flex; gap: var(--space-1); }
.prompt-tabs button { padding: var(--space-0-75) var(--space-1-75); border: 0; border-radius: var(--radius-xs); background: transparent; color: var(--color-text-tertiary); font: inherit; cursor: pointer; }
.prompt-tabs button.active { background: var(--color-bg-secondary); color: var(--color-text-primary); }
.prompt-tabs button:hover { color: var(--color-text-primary); }
.prompt-editor { flex: 1; min-height: 0; overflow: hidden; padding: var(--space-2) 0; background: var(--prompt-surface); }
.prompt-editor :deep(.code-editor) { height: 100%; min-height: 0; }
.prompt-editor :deep(.cm-editor) { font-size: var(--font-size-xs); }
.prompt-editor :deep(.code-editor), .prompt-editor :deep(.cm-editor), .prompt-editor :deep(.cm-scroller), .prompt-editor :deep(.cm-content) { background: transparent; }
.prompt-editor :deep(.cm-gutters) { background: transparent; border-right: 0; color: var(--color-text-placeholder); font-size: var(--font-size-caption); }
.prompt-editor :deep(.cm-placeholder) { color: var(--color-text-placeholder); font-style: normal; }
.prompt-editor :deep(.cm-scroller) { overscroll-behavior: contain; }
.prompt-preview { flex: 1; min-height: 0; padding: var(--space-3); overflow: auto; overscroll-behavior: contain; background: var(--prompt-surface); }
.editor-error { color: var(--color-danger); font-size: var(--font-size-xs); }
@media (max-width: 780px) {
  .editor-layout { grid-template-columns: 1fr; grid-template-rows: minmax(0, 1fr) auto; gap: var(--space-3); }
  .configuration-column { max-height: 26vh; }
  .editor-card { padding: var(--space-3); }
}
</style>
