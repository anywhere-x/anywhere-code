<template>
  <div class="settings-section">
    <section class="resource-group model-scope" :aria-labelledby="`${scopeId}-title`" :aria-busy="scopeLoading || scopeSaving">
      <h3 class="model-scope-heading">
        <button type="button" class="model-scope-disclosure" :aria-expanded="scopeExpanded"
          :aria-labelledby="`${scopeId}-title`" :aria-describedby="`${scopeId}-description`"
          :aria-controls="`${scopeId}-body`" @click="scopeExpanded = !scopeExpanded">
          <span class="model-scope-heading-text">
            <span :id="`${scopeId}-title`">{{ t('settings.subagents.modelScopeTitle') }}</span>
            <span :id="`${scopeId}-description`" class="model-scope-subtitle">{{ t('settings.subagents.modelScopeDescription') }}</span>
          </span>
          <ArrowRight class="model-scope-chevron" aria-hidden="true" />
        </button>
      </h3>
      <div :id="`${scopeId}-body`" class="model-scope-body" :hidden="!scopeExpanded">
        <p v-if="scopeLoading" role="status" class="model-scope-message">{{ t('settings.loading') }}</p>
        <div v-else-if="scopeLoadError" class="model-scope-feedback">
          <p role="alert" class="model-scope-message">{{ t('settings.subagents.modelScopeLoadFailed') }}</p>
          <el-button link type="primary" size="small" @click="loadModelScope">{{ t('common.retry') }}</el-button>
        </div>
        <template v-else-if="scope">
          <div class="model-scope-toolbar">
            <el-radio-group :model-value="scope.mode" :aria-labelledby="`${scopeId}-title`" @update:model-value="changeScopeMode">
              <el-radio value="all">{{ t('settings.subagents.modelScopeAll') }}</el-radio>
              <el-radio value="selected">{{ t('settings.subagents.modelScopeSelected') }}</el-radio>
            </el-radio-group>
          </div>
          <div v-if="saveStatus === 'error'" class="model-scope-feedback">
            <p role="alert" class="model-scope-message model-scope-error">{{ t('settings.subagents.modelScopeSaveFailed') }}</p>
            <el-button link type="primary" size="small" @click="saveModelScope">{{ t('common.retry') }}</el-button>
          </div>
          <div v-if="scope.mode === 'selected'" class="model-scope-catalog">
            <p v-if="modelsLoading" role="status" class="model-scope-message">{{ t('settings.loading') }}</p>
            <div v-else-if="modelsError" class="model-scope-feedback">
              <p role="alert" class="model-scope-message">{{ t('settings.subagents.modelsLoadFailed') }}</p>
              <el-button link type="primary" size="small" @click="loadModels(true)">{{ t('common.retry') }}</el-button>
            </div>
            <template v-else>
              <div class="model-scope-catalog-toolbar">
                <el-input v-model="modelSearch" clearable :prefix-icon="Search" class="model-scope-search"
                  :aria-label="t('chat.model.searchAria')" :placeholder="t('settings.subagents.modelScopeSearch')" />
                <span class="model-scope-count" role="status">
                  {{ t('settings.subagents.modelScopeCount', { n: selectedModelSet.size }) }}
                </span>
              </div>
              <div v-if="modelGroups.length" class="model-scope-groups" tabindex="0" role="group" :aria-labelledby="`${scopeId}-title`">
                <section v-for="(group, index) in modelGroups" :key="group.key" class="model-scope-group"
                  :aria-labelledby="`${scopeId}-provider-${index}`">
                  <div class="model-scope-provider-header">
                    <input :id="`${scopeId}-select-provider-${index}`" type="checkbox"
                      :checked="group.allSelected" :indeterminate="group.partiallySelected"
                      :aria-label="t('settings.subagents.modelScopeSelectProvider', { name: group.name })"
                      @change="selectModels(group.modelIds, ($event.target as HTMLInputElement).checked)">
                    <div class="model-scope-provider-title">
                      <h4 :id="`${scopeId}-provider-${index}`" class="model-scope-provider">{{ group.name }}</h4>
                      <label :for="`${scopeId}-select-provider-${index}`" class="model-scope-select-group">
                        {{ t('settings.subagents.modelScopeSelectAll') }}
                      </label>
                    </div>
                  </div>
                  <ul class="model-scope-list" role="list" :aria-labelledby="`${scopeId}-provider-${index}`">
                    <li v-for="model in group.models" :key="model.id">
                      <label class="model-scope-option">
                        <input type="checkbox" :checked="selectedModelSet.has(model.id)"
                          :aria-label="`${model.name} · ${group.name}`"
                          :aria-describedby="model.notes ? `${scopeId}-notes-${model.id}` : undefined"
                          @change="selectModels([model.id], ($event.target as HTMLInputElement).checked)">
                        <span class="model-scope-name" :title="model.name">{{ model.name }}</span>
                        <span :id="`${scopeId}-notes-${model.id}`" class="model-scope-notes"
                          :class="{ 'is-empty': !model.notes }" :title="model.notes || t('settings.subagents.modelScopeNoNotes')">
                          {{ model.notes || '—' }}
                        </span>
                        <span class="model-scope-context" :title="model.windowTitle || undefined">{{ model.contextSize || '—' }}</span>
                        <span class="model-scope-input" :title="model.inputTitle || undefined">{{ model.inputLabel || '—' }}</span>
                      </label>
                    </li>
                  </ul>
                </section>
              </div>
              <p v-else class="model-scope-message model-scope-empty" role="status">
                {{ t(modelSearch.trim() ? 'chat.model.noMatch' : 'settings.subagents.modelScopeNoModels') }}
              </p>
            </template>
          </div>
        </template>
      </div>
    </section>
    <section v-for="group in subagentGroups" :key="group.label" class="resource-group">
      <h3 class="section-subtitle">
        {{ group.label }}<span>{{ group.items.length }}</span>
      </h3>
      <div class="resource-list">
        <ResourceRow
          v-for="row in group.items"
          :key="row.state_key"
          :name="subagentDefinitionLabel(row)"
          :description="row.description"
          :source-path="resourceSourcePath(row)"
          :disabled="!row.enabled"
          @open="openSubagentDetail(row)"
        >
          <template #icon><ChatIcon name="agent" /></template>
          <template v-if="diagnosticCount(row)" #badges
            ><span class="resource-tag">{{ t('settings.subagents.diagnosticCount', { n: diagnosticCount(row) }) }}</span></template
          >
          <template #controls>
            <SubagentModelSelect v-if="row.source === 'local'" :subagent="row" />
            <span v-if="row.source === 'builtin'" class="resource-readonly"
              ><el-icon><Lock /></el-icon>{{ t('settings.common.builtinBadge') }}</span
            >
            <el-switch
              v-else
              :model-value="row.enabled"
              :loading="switchingSubagents.has(row.state_key)"
              :aria-label="t('settings.subagents.enableAria', { name: row.name })"
              @change="(v: boolean) => toggleSubagent(row, v)"
            />
          </template>
          <template #actions>
            <el-button
              v-if="row.source === 'discovered'"
              text
              :icon="Edit"
              :title="t('settings.subagents.addToCustom')"
              :aria-label="t('settings.subagents.addToCustomAria', { name: row.name })"
              @click="promoteDiscovered(row)"
            >{{ t('settings.subagents.addToCustom') }}</el-button>
            <el-button
              v-if="row.editable && row.source !== 'builtin'"
              text
              :icon="Edit"
              :title="t('settings.subagents.edit')"
              :aria-label="t('settings.subagents.editAria', { name: row.name })"
              @click="openEditSubagent(row)"
            />
            <el-button
              v-if="row.editable && row.source !== 'builtin'"
              text
              type="danger"
              :icon="Delete"
              :title="t('settings.subagents.delete')"
              :aria-label="t('settings.subagents.deleteAria', { name: row.name })"
              @click="deleteSubagent(row.name)"
            />
          </template>
        </ResourceRow>
      </div>
    </section>
    <div v-if="!subagentGroups.length" class="empty-state">
      <ChatIcon name="agent" class="empty-icon" />
      <p>{{ t('settings.subagents.emptyHint') }}</p>
    </div>
    <el-dialog
      v-model="showSubagentDetail"
      @close-auto-focus="restoreDetailFocus"
      :title="viewingSubagent ? subagentDefinitionLabel(viewingSubagent) : undefined"
      width="min(var(--size-225), calc(100vw - var(--size-10)))"
      class="settings-resource-dialog subagent-resource-dialog"
      align-center
      destroy-on-close
      append-to-body
    >
      <SubagentDetail v-if="viewingSubagent" :item="viewingSubagent" @edit="editFromDetail" />
    </el-dialog>

    <SubagentEditor :open="showSubagentDialog" :item="editingSubagent"
      @close="showSubagentDialog = false" @saved="showSubagentDialog = false" />
  </div>
</template>

<script setup lang="ts">
/** Subagent settings panel: grouped by source; actions are keyed by server resource identity. */

import { ref, computed, onMounted, onUnmounted, useId, watch } from 'vue'
import ResourceRow from './ResourceRow.vue'
import { useResourceDetail } from './settingsSelection'
import { groupDiscoveredResources, resourceSourcePath } from '../../utils/resourceDisplay'
import { subagentDefinitionLabel } from '../../utils/subagentDisplay'
import { ElMessage, ElMessageBox, ElRadio } from 'element-plus/es/components/index.mjs'
import { ArrowRight, Edit, Delete, Lock, Search } from '../../icons/element'
import { ApiError, subagentsApi, type SubagentItem } from '../../api'
import { subagentsCache, availableModelsCache } from '../../caches/resources'
import ChatIcon from '../chat/ChatIcon.vue'
import SubagentModelSelect from './SubagentModelSelect.vue'
import SubagentEditor from './SubagentEditor.vue'
import SubagentDetail from './SubagentDetail.vue'
import { useLocale } from '../../composables/useLocale'
import { onUserScopeChange, userScopeOwner, userScopeVersion } from '../../utils/userScope'
import { formatTokenCountInput } from '../../utils/contextSize'
import { useSubagentModelScope } from './subagentModelScope'

const { t } = useLocale()
const subagentList = subagentsCache.items
const scopeId = useId()
const scopeExpanded = ref(false)
const modelSearch = ref('')
const availableIds = computed(() => new Set(availableModelsCache.items.value.map(model => model.id)))
const {
  scope, loading: scopeLoading, loadError: scopeLoadError, modelsLoading, modelsError, saveStatus,
  selectedIds: selectedModelSet, load: loadModelScope, loadModels, save: saveModelScope, setMode, selectModels,
} = useSubagentModelScope({
  ownerVersion: userScopeVersion,
  hasOwner: () => !!userScopeOwner(),
  getScope: subagentsApi.getModelScope,
  saveScope: subagentsApi.saveModelScope,
  getModels: (force) => {
    if (force) availableModelsCache.invalidate()
    return availableModelsCache.get(force)
  },
  availableIds: () => availableIds.value,
  isMissingModelError: error => error instanceof ApiError && error.code === 'MODEL_NOT_FOUND',
})
const scopeSaving = computed(() => saveStatus.value === 'saving')

const modelGroups = computed(() => {
  const query = modelSearch.value.trim().toLocaleLowerCase()
  type ModelRow = {
    id: string; name: string; apiFormat: string; notes?: string
    contextSize: string; windowTitle: string; inputLabel: string; inputTitle: string
  }
  const groups = new Map<string, { key: string; name: string; models: ModelRow[] }>()
  for (const model of availableModelsCache.items.value) {
    const name = model.provider_name || t('settings.subagents.modelScopeOtherProvider')
    const key = model.provider_id ? `id:${model.provider_id}` : `name:${model.provider_name ?? ''}`
    let group = groups.get(key)
    if (!group) {
      group = { key, name, models: [] }
      groups.set(key, group)
    }
    const notes = model.definition?.usage_notes?.trim().replace(/\s+/g, ' ')
    const inputTypes = model.input_types ?? []
    const contextSize = formatTokenCountInput(model.context_size)
    const inputLabel = inputTypes.length
      ? t(inputTypes.some(type => !type.startsWith('text/')) ? 'settings.models.multimodal' : 'settings.models.textOnly')
      : ''
    group.models.push({
      id: model.id,
      name: model.model,
      apiFormat: model.api_format === 'responses' ? 'Responses API' : 'Chat Completions',
      notes,
      contextSize,
      windowTitle: contextSize ? t('chat.model.contextWindowAria', { size: contextSize }) : '',
      inputLabel,
      inputTitle: inputLabel ? `${inputLabel} · ${inputTypes.join(', ')}` : '',
    })
  }
  return [...groups.values()].flatMap(group => {
    const modelIds: string[] = []
    const nameCounts = new Map<string, number>()
    let selectedCount = 0
    for (const model of group.models) {
      modelIds.push(model.id)
      nameCounts.set(model.name, (nameCounts.get(model.name) ?? 0) + 1)
      if (selectedModelSet.value.has(model.id)) selectedCount++
    }
    const models = group.models.flatMap(model => {
      const name = (nameCounts.get(model.name) ?? 0) > 1 ? `${model.name} · ${model.apiFormat}` : model.name
      const searchable = `${name} ${group.name} ${model.notes ?? ''}`.toLocaleLowerCase()
      return searchable.includes(query) ? [{ ...model, name }] : []
    })
    if (!models.length) return []
    return [{
      key: group.key,
      name: group.name,
      models,
      modelIds,
      allSelected: selectedCount === modelIds.length,
      partiallySelected: selectedCount > 0 && selectedCount < modelIds.length,
    }]
  })
})

watch(() => scope.value?.mode, () => { modelSearch.value = '' })

function changeScopeMode(mode: unknown) {
  if (mode === 'all' || mode === 'selected') setMode(mode)
}

const unsubscribeScope = onUserScopeChange(loadModelScope)
onMounted(loadModelScope)
onUnmounted(unsubscribeScope)

function diagnosticCount(row: SubagentItem) {
  return row.diagnostics?.filter((item) => item.code !== 'unmapped_field').length ?? 0
}

const builtinSubagents = computed(() =>
  subagentList.value.filter((s) => s.source === 'builtin' && s.name !== 'forkAgent'),
)
const localSubagents = computed(() => subagentList.value.filter((s) => s.source === 'local'))
const subagentGroups = computed(() =>
  [
    { label: t('settings.subagents.builtinGroup'), items: builtinSubagents.value },
    { label: t('settings.subagents.localGroup'), items: localSubagents.value },
    ...groupDiscoveredResources(subagentList.value, 'subagents'),
  ].filter((group) => group.items.length),
)

/** Resource keys whose enable switch is toggling (drives the switch loading state). */
const switchingSubagents = ref<Set<string>>(new Set())

async function toggleSubagent(row: SubagentItem, v: boolean) {
  if (row.source === 'builtin') return
  switchingSubagents.value.add(row.state_key)
  try {
    await subagentsApi.enable(row.state_key, v)
    await subagentsCache.get(true)
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : t('settings.common.toggleFailed'))
  } finally {
    switchingSubagents.value.delete(row.state_key)
  }
}

const {
  visible: showSubagentDetail,
  selected: viewingSubagent,
  open: openSubagentDetail,
  restoreFocus: restoreDetailFocus,
} = useResourceDetail(subagentList, () => ElMessage.info(t('settings.common.resourceGone')))

const showSubagentDialog = ref(false)
const editingSubagent = ref<SubagentItem | null>(null)
function openCreateSubagent() {
  editingSubagent.value = null
  showSubagentDialog.value = true
}
function openEditSubagent(row: SubagentItem) {
  editingSubagent.value = row
  showSubagentDialog.value = true
}
function editFromDetail(row: SubagentItem) {
  showSubagentDetail.value = false
  openEditSubagent(row)
}

async function promoteDiscovered(row: SubagentItem) {
  try {
    const { model_config: modelConfig, ...definition } = row.definition
    await subagentsApi.upsert({
      ...definition,
      name: row.name,
      description: row.description,
      system_prompt: row.system_prompt,
      ...(modelConfig?.id || modelConfig?.model ? { model: modelConfig.id ?? modelConfig.model, ...(modelConfig.thinking_level ? { thinking_level: modelConfig.thinking_level } : {}) } : {}),
      ...(row.mcp_mode === 'selected' ? { mcps: [...(row.mcp_services ?? [])] } : {}),
    })
    await subagentsCache.get(true)
    ElMessage.success(t('settings.subagents.addedToCustom'))
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : t('settings.subagents.addToCustomFailed'))
  }
}

async function deleteSubagent(name: string) {
  try {
    await ElMessageBox.confirm(
      t('settings.subagents.deleteConfirm', { name }),
      t('settings.common.deleteConfirmTitle'),
      { type: 'warning' },
    )
  } catch {
    return
  }
  try {
    await subagentsApi.delete(name)
    await subagentsCache.get(true)
    ElMessage.success(t('settings.common.deleted'))
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : t('settings.common.deleteFailed'))
  }
}

defineExpose({ openCreateSubagent })
</script>

<style scoped src="./resource-styles.css"></style>
<style scoped>
.model-scope {
  container: model-scope / inline-size;
  border: 1px solid var(--color-border-light);
  border-radius: var(--radius-md);
  background: var(--color-bg-secondary);
}
.model-scope-heading { margin: 0; border-radius: inherit; }
.model-scope-disclosure {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
  inline-size: 100%;
  min-block-size: var(--size-11);
  box-sizing: border-box;
  padding: var(--space-3) var(--space-5);
  border: 0;
  border-radius: inherit;
  background: transparent;
  color: var(--color-text-primary);
  font: inherit;
  font-size: var(--font-size-md);
  font-weight: 600;
  text-align: start;
  cursor: pointer;
}
.model-scope-disclosure:hover { background: var(--color-bg-hover); }
.model-scope-disclosure:focus-visible {
  outline: 2px solid var(--el-color-primary);
  outline-offset: -2px;
}
.model-scope-disclosure[aria-expanded='true'] { border-end-start-radius: 0; border-end-end-radius: 0; }
.model-scope-heading-text {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--space-1) var(--space-3);
  min-inline-size: 0;
}
.model-scope-subtitle {
  color: var(--color-text-secondary);
  font-size: var(--font-size-xs);
  font-weight: 400;
}
.model-scope-chevron { flex: none; color: var(--color-text-secondary); }
.model-scope-disclosure[aria-expanded='true'] .model-scope-chevron { transform: rotate(90deg); }
.model-scope-body {
  padding: var(--space-2) var(--space-5);
  border-block-start: 1px solid var(--color-border-light);
}
.model-scope-message {
  margin: 0;
  color: var(--color-text-secondary);
  font-size: var(--font-size-xs);
  line-height: 1.55;
}
.model-scope-feedback {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2) var(--space-4);
}
.model-scope-toolbar { display: flex; }
.model-scope-toolbar :deep(.el-radio-group) { gap: 0 var(--space-5); }
.model-scope-toolbar :deep(.el-radio) { margin: 0; }
.model-scope-catalog {
  display: grid;
  gap: var(--space-3);
  margin-block-start: var(--space-3);
  padding-block: var(--space-3);
  border-block-start: 1px solid var(--color-border-light);
}
.model-scope-catalog-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: var(--space-2) var(--space-4);
}
.model-scope-search { flex: 1 1 var(--size-50); min-inline-size: 0; max-inline-size: var(--size-120); }
.model-scope-count {
  margin-inline-start: auto;
  color: var(--color-text-secondary);
  font-size: var(--font-size-xs);
  font-variant-numeric: tabular-nums;
}
.model-scope-groups {
  --scope-row-indent: var(--space-4);
  --scope-row-gap: var(--space-3);
  --scope-check-size: var(--size-4);
  max-block-size: 300px;
  overflow: auto;
}
.model-scope-groups:focus-visible {
  outline: 2px solid var(--el-color-primary);
  outline-offset: -2px;
  border-radius: var(--radius-sm);
}
.model-scope-group {
  border: 1px solid var(--color-border-light);
  border-radius: var(--radius-medium);
  background: var(--color-bg-primary);
}
.model-scope-group + .model-scope-group { margin-block-start: var(--space-4); }
.model-scope-provider-header {
  display: grid;
  grid-template-columns: var(--scope-check-size) minmax(0, 1fr);
  align-items: center;
  column-gap: var(--scope-row-gap);
  min-block-size: var(--size-12);
  padding: var(--space-2) var(--scope-row-indent);
  border-block-end: 1px solid var(--color-border-light);
}
.model-scope-provider-title {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  gap: var(--space-1) var(--space-2);
}
.model-scope-provider {
  margin: 0;
  color: var(--color-text-primary);
  font-size: var(--font-size-md);
  font-weight: 600;
  overflow-wrap: anywhere;
}
.model-scope-select-group {
  padding: var(--space-1) 0;
  color: var(--color-text-secondary);
  font-size: var(--font-size-xs);
  cursor: pointer;
}
.model-scope-list { list-style: none; margin: 0; padding: var(--space-1) 0; }
.model-scope-option {
  --scope-name-color: var(--color-text-secondary);
  --scope-detail-color: var(--color-text-tertiary);
  display: grid;
  grid-template-columns: var(--scope-check-size) minmax(0, 1fr) minmax(0, 2fr) var(--size-19) var(--size-19);
  align-items: center;
  column-gap: var(--scope-row-gap);
  min-block-size: var(--size-12);
  padding: 0 var(--scope-row-indent);
  cursor: pointer;
  line-height: 1.5;
}
.model-scope-option:has(input:checked) {
  --scope-name-color: var(--color-text-primary);
  --scope-detail-color: var(--color-text-secondary);
}
.model-scope-groups input[type='checkbox'] {
  box-sizing: border-box;
  inline-size: var(--scope-check-size);
  block-size: var(--scope-check-size);
  flex: none;
  margin: 0;
  accent-color: var(--el-color-primary);
  cursor: pointer;
}
.model-scope-groups input[type='checkbox']:focus-visible {
  outline: 2px solid var(--el-color-primary);
  outline-offset: 3px;
}
.model-scope-option > span {
  min-inline-size: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.model-scope-name {
  color: var(--scope-name-color);
  font-size: var(--font-size-sm);
  font-weight: 600;
}
.model-scope-notes,
.model-scope-context,
.model-scope-input { color: var(--scope-detail-color); font-size: var(--font-size-xs); }
.model-scope-context { font-variant-numeric: tabular-nums; }
.model-scope-notes.is-empty { color: var(--color-text-tertiary); }
.model-scope-empty { padding-block: var(--space-2); }
.model-scope-error { color: var(--color-danger); }
@container model-scope (max-width: 32rem) {
  .model-scope-groups { --scope-row-gap: var(--space-2); --scope-row-indent: var(--space-1); }
  .model-scope-option {
    grid-template-columns: var(--scope-check-size) minmax(0, 1fr) minmax(0, 1fr) var(--size-16) var(--size-16);
  }
}
</style>
<style>
.settings-resource-dialog.subagent-resource-dialog {
  height: min(var(--size-190), calc(100dvh - var(--size-16)));
  margin: 0 auto;
}
.settings-resource-dialog.subagent-resource-dialog .el-dialog__header,
.settings-resource-dialog.subagent-resource-dialog .el-dialog__footer { flex-shrink: 0; }
.settings-resource-dialog.subagent-resource-dialog .el-dialog__body { flex: 1; overflow: hidden; }
</style>
