<template>
  <div class="settings-section">
    <div class="model-workspace">
      <div class="model-sidebar">
        <nav class="provider-directory" :aria-label="t('settings.models.providers')">
          <div class="directory-heading">
            {{ t('settings.models.providers') }}<span>{{ providerList.length }}</span>
          </div>
          <button
            v-for="provider in providerList"
            :key="provider.id"
            type="button"
            class="provider-entry"
            :class="{ active: selectedProviderId === provider.id }"
            :aria-pressed="selectedProviderId === provider.id"
            :disabled="providerImportBusy"
            @click="selectedProviderId = provider.id"
          >
            <span class="provider-mark"><ChatIcon name="model" /></span>
            <span class="provider-entry-name">{{ provider.name }}</span>
            <span
              class="provider-state"
              :class="{ enabled: provider.enabled }"
              :title="provider.enabled ? t('settings.common.enabled') : t('settings.common.disabled')"
            >
              <span class="sr-only">{{ provider.enabled ? t('settings.common.enabled') : t('settings.common.disabled') }}</span>
            </span>
          </button>
        </nav>
        <ModelPreferenceSetting purpose="review" :models="modelList" :providers="providerList" />
        <ModelPreferenceSetting purpose="title" :models="modelList" :providers="providerList" />
      </div>
      <div v-if="!providerList.length" class="empty-state">
        <ChatIcon name="model" class="empty-icon" />
        <p>{{ t('settings.models.emptyHint') }}</p>
        <el-button :icon="Plus" @click="openCreateProvider">{{ t('settings.create.models') }}</el-button>
      </div>
      <section v-else-if="selectedProvider" class="provider-detail" :aria-label="selectedProvider.name">
        <header class="provider-heading">
          <div class="provider-identity">
            <span class="provider-mark provider-mark-large"><ChatIcon name="model" /></span>
            <h3 :title="selectedProvider.name">{{ selectedProvider.name }}</h3>
          </div>
          <div class="provider-actions">
            <span class="provider-type">{{
              providerTypeLabel(selectedProvider.provider_type)
            }}</span>
            <button
              type="button"
              class="icon-btn"
              :title="t('settings.models.editProvider')"
              :aria-label="t('settings.models.editProvider')"
              :disabled="providerImportBusy"
              @click="openEditProvider(selectedProvider)"
            >
              <el-icon><Edit /></el-icon>
            </button>
            <button
              type="button"
              class="icon-btn danger"
              :title="t('settings.models.deleteProvider')"
              :aria-label="t('settings.models.deleteProvider')"
              :disabled="providerImportBusy"
              @click="deleteProvider(selectedProvider.id)"
            >
              <el-icon><Delete /></el-icon>
            </button>
          </div>
        </header>
        <div class="provider-summary">
          <div class="provider-summary-line">
            <span class="summary-label">{{ t('settings.models.connectionConfig') }}</span>
            <span
              class="connection-state"
              :class="{ configured: selectedProvider.api_key_configured }"
            >
              <span class="connection-dot" />{{
                selectedProvider.api_key_configured ? t('settings.models.keyConfigured') : t('settings.models.keyNotConfigured')
              }}
            </span>
            <el-switch
              :model-value="!!selectedProvider.enabled"
              :disabled="providerImportBusy"
              :loading="switchingProviders.has(selectedProvider.id)"
              :aria-label="t('settings.models.enableProviderAria', { name: selectedProvider.name })"
              @change="(v: boolean) => toggleProvider(selectedProvider!.id, v)"
            />
          </div>
          <div class="provider-address">
            <span>{{ t('settings.models.baseUrlLabel') }}</span
            ><code>{{ selectedProvider.base_url || t('settings.models.defaultBaseUrl') }}</code>
          </div>
          <p v-if="!selectedProvider.enabled" class="provider-note">
            {{ t('settings.models.providerDisabledNote') }}
          </p>
        </div>
          <div class="model-list-heading">
            <h4>
              {{ t('settings.models.modelList') }}<span>{{ selectedModels.length }}</span>
            </h4>
            <div class="model-list-actions"><el-button size="small" @click="discoveryProviderId = selectedProvider.id">{{ t('settings.discovery.fetch') }}</el-button><el-button
              class="model-add-btn"
              size="small"
              :icon="Plus"
              @click="openCreateModel(selectedProvider.id)"
              >{{ t('settings.models.addModel') }}</el-button></div>
          </div>
          <div v-if="selectedModels.length" class="model-list">
            <div v-for="row in selectedModels" :key="row.id" class="model-row">
              <div class="model-row-info">
                <span class="model-row-name">{{ row.model }}</span>
                <span class="model-badge" :title="contextHover(row)">{{ contextText(row) }}</span>
                <span v-if="row.multimodal" class="model-badge">{{ t('settings.models.multimodal') }}</span>
              </div>
              <div class="model-row-actions">
                <button
                  type="button"
                  class="icon-btn"
                  :title="t('settings.models.testConnectivity')"
                  :aria-label="t('settings.models.testConnectivityAria', { model: row.model })"
                  :disabled="testingModelId !== null"
                  @click="testConnectivity(row.id)"
                >
                  <el-icon :class="{ 'is-testing': testingModelId === row.id }">
                    <Loading v-if="testingModelId === row.id" />
                    <Link v-else />
                  </el-icon>
                </button>
                <button
                  type="button"
                  class="icon-btn"
                  :title="t('settings.models.editModel')"
                  :aria-label="t('settings.models.editModelAria', { model: row.model })"
                  @click="openEditModel(row)"
                >
                  <el-icon><Edit /></el-icon>
                </button>
                <button
                  type="button"
                  class="icon-btn"
                  :title="t('settings.models.duplicateModel')"
                  :aria-label="t('settings.models.duplicateModelAria', { model: row.model })"
                  @click="duplicateModel(row.id)"
                >
                  <el-icon><CopyDocument /></el-icon>
                </button>
                <button
                  type="button"
                  class="icon-btn danger"
                  :title="t('settings.models.deleteModel')"
                  :aria-label="t('settings.models.deleteModelAria', { model: row.model })"
                  @click="deleteModel(row.id)"
                >
                  <el-icon><Delete /></el-icon>
                </button>
              </div>
            </div>
          </div>
          <div v-else class="model-row-empty">
            <p>{{ t('settings.models.emptyModelList') }}</p>
            <el-button text :icon="Plus" @click="openCreateModel(selectedProvider.id)"
              >{{ t('settings.models.addFirstModel') }}</el-button
            >
          </div>
      </section>
    </div>

    <el-dialog :model-value="!!discoveryProvider" :title="t('settings.discovery.title')"
      class="provider-discovery-dialog" width="min(720px, calc(100vw - 32px))" append-to-body destroy-on-close align-center
      :close-on-click-modal="false" :close-on-press-escape="!providerImportBusy" :show-close="!providerImportBusy"
      @update:model-value="closeDiscovery">
      <ProviderModelsPanel v-if="discoveryProvider" :key="discoveryProvider.id" :provider="discoveryProvider"
        @busy="providerImportBusy = $event" @complete="completeDiscovery" />
      <template #footer><el-button :disabled="providerImportBusy" @click="closeDiscovery">{{ t('common.cancel') }}</el-button></template>
    </el-dialog>

    <!-- Provider creation guidance is independent of the existing edit dialog. -->
    <ProviderCreateWizard ref="providerWizardRef" v-model="showCreateProviderWizard"
      v-model:form="providerForm" :provider-type-options="providerTypeOptions" :saving="savingProvider"
      :error="providerError" :selection="providerSelection" :selection-valid="providerSelectionValid"
      :saved="!!providerCreateReceipt" @submit="saveNewProvider">
      <template #models="{ active }">
        <ProviderModelsPanel v-if="showCreateProviderWizard" :key="providerCreateRequestId" :draft="providerDraft"
          selecting :active="active" @selection="updateProviderSelection" />
      </template>
    </ProviderCreateWizard>
    <!-- Provider dialog -->
    <el-dialog
      v-if="!showCreateProviderWizard"
      class="settings-resource-dialog"
      v-model="showProviderDialog"
      :close-on-click-modal="!savingProvider"
      :close-on-press-escape="!savingProvider"
      :show-close="!savingProvider"
      :title="editingProviderId ? t('settings.models.editProvider') : t('settings.create.models')"
      width="var(--size-130)"
    >
      <el-form label-position="top" :disabled="savingProvider">
        <el-form-item :label="t('settings.models.fieldName')">
          <el-input v-model="providerForm.name" :placeholder="t('settings.models.fieldNamePlaceholder')" />
        </el-form-item>
        <el-form-item :label="t('settings.models.fieldProviderType')">
          <el-select v-model="providerForm.provider_type" style="width: 100%">
            <el-option
              v-for="opt in providerTypeOptions"
              :key="opt.value"
              :label="opt.label"
              :value="opt.value"
            />
          </el-select>
        </el-form-item>
        <el-form-item label="Base URL">
          <el-input
            v-model="providerForm.base_url"
            :placeholder="t('settings.models.baseUrlPlaceholder')"
          />
        </el-form-item>
        <el-form-item label="API Key">
          <el-input
            v-model="providerForm.api_key"
            type="password"
            show-password
            :placeholder="editingProviderId ? t('settings.common.keepUnchanged') : 'sk-...'"
          />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button :disabled="savingProvider" @click="showProviderDialog = false">{{ t('common.cancel') }}</el-button>
        <el-button type="primary" :loading="savingProvider" @click="saveProvider">
          {{ editingProviderId ? t('settings.common.save') : t('settings.common.add') }}
        </el-button>
      </template>
    </el-dialog>

    <el-dialog
      v-model="showModelEditor" class="model-editor-dialog" append-to-body destroy-on-close
      :title="editingModelId ? t('settings.models.editModel') : t('settings.models.addModel')"
      width="860px" align-center :before-close="beforeCloseModelDialog"
      :close-on-click-modal="false" :close-on-press-escape="!savingModel" :show-close="!savingModel"
    >
    <section class="model-editor" role="region" :aria-label="t('settings.modelEditor.workspace')">
      <div class="editor-content" :inert="savingModel">
        <el-tabs v-model="editTab">
          <el-tab-pane :label="t('settings.modelEditor.group.basic')" name="basic">
            <el-form label-position="left" label-width="110px" class="model-basic-form">
              <el-form-item :label="t('settings.models.fieldModelId')">
                <div class="model-id-controls"><el-autocomplete v-model="modelForm.model" :placeholder="t('settings.models.modelIdPlaceholder')" :fetch-suggestions="searchCatalog" @select="selectCatalog" style="width:100%"><template #default="{ item }"><span>{{ item.label }}</span></template></el-autocomplete><el-button :disabled="!modelForm.model.trim()" :title="`OpenCode · ${catalogStatus}`" :aria-label="t('settings.models.applyDefaults')" @click="applyRecommended">{{ t('settings.modelEditor.catalogDefaults') }}</el-button></div>
              </el-form-item>
              <el-form-item :label="t('settings.models.fieldProvider')"><el-select v-model="modelForm.provider_id" style="width:100%"><el-option v-for="p in providerList" :key="p.id" :label="p.name" :value="p.id" /></el-select></el-form-item>
              <el-form-item :label="t('settings.models.fieldApiFormat')">
                <div class="model-api-controls">
                  <el-select v-model="modelForm.api_format" :aria-label="t('settings.models.fieldApiFormat')">
                    <el-option label="Chat Completions" value="chat" />
                    <el-option label="Responses API" value="responses" :disabled="selectedProviderType !== 'openai'" />
                  </el-select>
                  <el-checkbox v-if="modelForm.api_format === 'responses'" v-model="supportsCustomTools">{{ t('settings.modelEditor.supportsCustomTools') }}</el-checkbox>
                </div>
              </el-form-item>
              <el-form-item :label="t('settings.models.fieldContextWindow')"><el-input v-model="modelForm.context_size" placeholder="200K" /></el-form-item>
              <el-form-item :label="t('settings.models.usageNotes')">
                <el-input v-model="modelForm.usage_notes" type="textarea" :rows="2"
                  :aria-label="t('settings.models.usageNotes')" :placeholder="t('settings.models.usageNotesPlaceholder')" />
              </el-form-item>
              <el-form-item :label="t('settings.modelEditor.modalities')">
                <div role="group" :aria-label="t('settings.modelEditor.modalities')">
                  <el-checkbox :model-value="true" disabled>{{ t('settings.modelEditor.textModality') }}</el-checkbox>
                  <el-checkbox v-model="imageInput">{{ t('settings.modelEditor.imageModality') }}</el-checkbox>
                </div>
              </el-form-item>
            </el-form>
          </el-tab-pane>
          <el-tab-pane :label="t('settings.modelEditor.group.thinking')" name="thinking">
            <section class="thinking-editor" :aria-label="t('settings.modelEditor.group.thinking')">
              <div class="thinking-controls">
                <div class="thinking-tags" role="group" :aria-label="t('settings.modelEditor.levels')">
                  <button v-for="entry in thinkingEntries" :key="entry.id" type="button" class="thinking-tag"
                    :class="{ 'is-dragging': draggingThinkingId === entry.id }" :draggable="!savingModel"
                    :aria-pressed="selectedLevel === entry.level" :title="entry.name"
                    @click="selectLevel(entry.level)" @dragstart="startThinkingDrag($event, entry.id)" @dragend="draggingThinkingId = null"
                    @dragover.prevent @drop.prevent="dropThinkingConfig(entry.id)"
                    @keydown.alt.left.prevent="moveThinkingEntry(entry.id, -1)" @keydown.alt.right.prevent="moveThinkingEntry(entry.id, 1)">
                    {{ entry.name }}
                  </button>
                </div>
                <div class="thinking-actions">
                  <el-button text size="small" :icon="ArrowLeft" :disabled="selectedThinkingPosition <= 0" :aria-label="t('settings.modelEditor.moveLeft')" :title="t('settings.modelEditor.moveLeft')" @click="moveSelectedThinking(-1)" />
                  <el-button text size="small" :icon="ArrowRight" :disabled="selectedThinkingPosition < 0 || selectedThinkingPosition >= thinkingEntries.length - 1" :aria-label="t('settings.modelEditor.moveRight')" :title="t('settings.modelEditor.moveRight')" @click="moveSelectedThinking(1)" />
                  <el-button v-if="!hasNoThinkingConfig" text size="small" @click="addNoThinking">{{ t('settings.modelEditor.addOff') }}</el-button>
                  <el-button size="small" :icon="Plus" @click="addLevel">{{ t('settings.modelEditor.addConfig') }}</el-button>
                </div>
              </div>
              <div v-if="selectedLevel !== null" class="level-detail">
                <div class="level-header"><label class="level-name"><span>{{ t('settings.modelEditor.configName') }}</span><el-input v-if="selectedThinkingLevel" v-model="selectedThinkingLevel.name" :aria-label="t('settings.modelEditor.levelName')" /><el-input v-else :model-value="t('settings.modelEditor.offLevel')" readonly :aria-label="t('settings.modelEditor.levelName')" /></label><el-button text type="danger" :disabled="thinkingConfigCount === 1" :aria-label="t('settings.modelEditor.removeTag', { name: selectedConfigName })" @click="deleteSelectedConfig">{{ t('settings.modelEditor.deleteConfigLabel') }}</el-button></div>
                <section class="model-json" role="region" :aria-label="t('settings.modelEditor.thinkingJson')">
                  <div class="json-toolbar"><span>JSON</span><el-button text size="small" @click="formatJson('thinking')">{{ t('settings.modelEditor.format') }}</el-button></div>
                  <CodeEditor :key="selectedEditorId" v-model="selectedJson" language="json" :theme="appStore.resolvedTheme" :readonly="savingModel" :error="!!selectedJsonError" :min-height="12" />
                </section>
                <p v-if="selectedJsonError" role="alert" class="editor-error">{{ selectedJsonError }}</p>
              </div>
            </section>
          </el-tab-pane>
          <el-tab-pane :label="t('settings.modelEditor.group.request')" name="request">
            <section class="model-json" role="region" :aria-label="t('settings.modelEditor.advancedJson')">
              <div class="json-toolbar"><span>JSON</span><el-button text size="small" @click="formatJson('request')">{{ t('settings.modelEditor.format') }}</el-button></div>
              <CodeEditor v-model="baseJson" language="json" :theme="appStore.resolvedTheme" :readonly="savingModel" :error="!!baseJsonError" :min-height="12" />
            </section>
            <p v-if="baseJsonError" role="alert" class="editor-error">{{ baseJsonError }}</p>
          </el-tab-pane>
        </el-tabs>
      </div>
      <footer class="model-editor-footer">
        <span v-if="modelDirty && !savingModel" class="editor-save-status" role="status">{{ t('settings.modelEditor.unsaved') }}</span>
        <div class="editor-actions">
          <el-button :disabled="savingModel" :aria-label="t('settings.modelEditor.back')" @click="closeModelEditor">{{ t('common.cancel') }}</el-button>
          <el-button type="primary" :loading="savingModel" @click="saveModel">{{ t('settings.common.save') }}</el-button>
        </div>
      </footer>
    </section>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
/**Model settings: models are managed with providers as the catalogue, and configuration facts are refreshed through the cache. */

import { ref, computed, watch } from 'vue'
import { onBeforeRouteLeave, onBeforeRouteUpdate } from 'vue-router'
import { ElMessage, ElMessageBox } from 'element-plus/es/components/index.mjs'
import {
  Plus,
  ArrowRight,
  ArrowLeft,
  Edit,
  Delete,
  CopyDocument,
  Link,
  Loading,
} from '../../icons/element'
import {
  models as modelsApi,
  providers as providersApi,
  type ProviderItem,
  type ModelItem,
} from '../../api'
import { modelsCache, providersCache, refreshModelListsAfterWrite, refreshProviderListsAfterWrite } from '../../caches/resources'
import modelDefaults from '../../../../backend/src/data/model-defaults.json'
import { blankModelDefinition, copyModelDefinition, addThinkingLevel, removeThinkingLevel, modelWireJson, parseModelWireJson, thinkingConfigOrder, addOffThinkingConfiguration, moveThinkingConfiguration } from '../../utils/modelEditor'
import type { ModelThinkingLevel } from '../../../../contracts/model-definition'
import type { ModelCatalogEntry, ModelDefinition } from '../../api'
import {
  DEFAULT_CONTEXT_SIZE,
  MIN_CONTEXT_SIZE,
  formatTokenCount,
  formatTokenCountInput,
  parseTokenCount,
} from '../../utils/contextSize'
import ChatIcon from '../chat/ChatIcon.vue'
import CodeEditor from '../common/CodeEditor.vue'
import ProviderModelsPanel from './ProviderModelsPanel.vue'
import ModelPreferenceSetting from './ModelPreferenceSetting.vue'
import ProviderCreateWizard from './ProviderCreateWizard.vue'
import type { ProviderConnectionDraft, ProviderCreateWithModelsResult, ProviderModelsImportRequest, ProviderModelsImportResult } from '../../../../contracts/model-definition'
import { useAppStore } from '../../stores/app'
import { useProviderSelection } from './settingsSelection'
import { useLocale } from '../../composables/useLocale'

const { t } = useLocale()
const appStore = useAppStore()
const providerList = providersCache.items
const modelList = modelsCache.items
const { selectedId: selectedProviderId, selected: selectedProvider } =
  useProviderSelection(providerList)
const selectedModels = computed(() =>
  modelList.value.filter((model) => model.provider_id === selectedProviderId.value),
)
const discoveryProviderId = ref<string | null>(null)
const discoveryProvider = computed(() => providerList.value.find(provider => provider.id === discoveryProviderId.value))
const providerImportBusy = ref(false)
watch(selectedProviderId, id => { if (discoveryProviderId.value !== id) discoveryProviderId.value = null })
function closeDiscovery() {
  if (!providerImportBusy.value) discoveryProviderId.value = null
}
function completeDiscovery(result: ProviderModelsImportResult) {
  discoveryProviderId.value = null
  ElMessage.success(t('settings.discovery.imported', { created: result.created.length, skipped: result.skipped.length }))
}
const switchingProviders = ref(new Set<string>())

const providerTypeOptions = [
  { value: 'openai', label: 'OpenAI' },
  { value: 'anthropic', label: 'Anthropic' },
]

function providerTypeLabel(p: string): string {
  return providerTypeOptions.find((o) => o.value === p)?.label || p
}

// === Provider CRUD ===
const showProviderDialog = ref(false)
const showCreateProviderWizard = ref(false)
const providerCreateRequestId = ref('')
const providerCreateReceipt = ref<ProviderCreateWithModelsResult | null>(null)
const providerSelection = ref<ProviderModelsImportRequest>({ api_format: 'chat', items: [] })
const providerSelectionValid = ref(true)
const editingProviderId = ref<string | null>(null)
const savingProvider = ref(false)
const providerError = ref('')
const providerWizardRef = ref<InstanceType<typeof ProviderCreateWizard>>()
const providerForm = ref({
  name: '',
  provider_type: 'openai',
  base_url: '',
  api_key: '',
})

const providerDraft = computed<ProviderConnectionDraft>(() => ({
  provider_type: providerForm.value.provider_type as ProviderConnectionDraft['provider_type'],
  base_url: providerForm.value.base_url.trim(),
  api_key: providerForm.value.api_key,
}))
function updateProviderSelection(selection: ProviderModelsImportRequest, valid: boolean) {
  providerSelection.value = selection
  providerSelectionValid.value = valid
}
function openCreateProvider() {
  if (savingProvider.value || providerImportBusy.value || showCreateProviderWizard.value) return
  providerCreateRequestId.value = crypto.randomUUID()
  providerCreateReceipt.value = null
  providerSelection.value = { api_format: 'chat', items: [] }
  providerSelectionValid.value = true
  providerError.value = ''
  editingProviderId.value = null
  providerForm.value = { name: '', provider_type: 'openai', base_url: '', api_key: '' }
  showCreateProviderWizard.value = true
}
function openEditProvider(row: ProviderItem) {
  if (savingProvider.value || providerImportBusy.value) return
  editingProviderId.value = row.id
  providerForm.value = {
    name: row.name || '',
    provider_type: row.provider_type || 'openai',
    base_url: row.base_url || '',
    api_key: '',
  }
  showProviderDialog.value = true
}
async function saveNewProvider() {
  if (savingProvider.value || !showCreateProviderWizard.value || !providerSelectionValid.value) return
  savingProvider.value = true
  providerError.value = ''
  try {
    if (!providerCreateReceipt.value) {
      providerCreateReceipt.value = await providersApi.createWithModels({
        name: providerForm.value.name.trim(),
        ...providerDraft.value,
        models: providerSelection.value,
        request_id: providerCreateRequestId.value,
      })
    }
    await refreshProviderListsAfterWrite()
    await refreshModelListsAfterWrite()
    selectedProviderId.value = providerCreateReceipt.value.id
    showCreateProviderWizard.value = false
    ElMessage.success(t('settings.common.saved'))
  } catch (err) {
    providerError.value = err instanceof Error ? err.message : t('settings.common.saveFailed')
    ElMessage.error(providerError.value)
  } finally {
    savingProvider.value = false
  }
}
async function saveProvider() {
  if (savingProvider.value || !editingProviderId.value) return
  if (!providerForm.value.name.trim()) {
    ElMessage.warning(t('settings.models.errProviderName'))
    return
  }
  savingProvider.value = true
  try {
    const form = providerForm.value
    await providersApi.update({
      id: editingProviderId.value,
      name: form.name.trim(), provider_type: form.provider_type, base_url: form.base_url || null,
      ...(form.api_key ? { api_key: form.api_key } : {}),
    })
    await refreshProviderListsAfterWrite()
    showProviderDialog.value = false
    ElMessage.success(t('settings.common.saved'))
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : t('settings.common.saveFailed'))
  } finally {
    savingProvider.value = false
  }
}
async function deleteProvider(id: string) {
  try {
    await ElMessageBox.confirm(
      t('settings.models.deleteProviderConfirm'),
      t('settings.common.warningTitle'),
      { type: 'warning' },
    )
  } catch {
    return
  }
  try {
    await providersApi.delete(id)
    await refreshProviderListsAfterWrite()
    ElMessage.success(t('settings.common.deleted'))
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : t('settings.common.deleteFailed'))
  }
}

/**Enable/disable a provider. */
async function toggleProvider(id: string, enabled: boolean) {
  if (switchingProviders.value.has(id)) return
  switchingProviders.value.add(id)
  try {
    await providersApi.enable(id, enabled)
    await refreshProviderListsAfterWrite()
    ElMessage.success(enabled ? t('settings.models.providerEnabled') : t('settings.models.providerDisabled'))
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : t('settings.models.actionFailed'))
  } finally {
    switchingProviders.value.delete(id)
  }
}

// === Model CRUD: saved values never depend on an online lookup. ===
const showModelEditor = ref(false)
const editingModelId = ref<string | null>(null)
const savingModel = ref(false)
const testingModelId = ref<string | null>(null)
const catalogSelection = ref<ModelCatalogEntry | null>(null)
const catalogStatus = ref('OpenCode')
let catalogEpoch = 0
function emptyModelForm(providerId = '') {
  const definition = blankModelDefinition()
  return { provider_id: providerId, model: '', api_format: 'chat' as 'chat' | 'responses', context_size: formatTokenCountInput(DEFAULT_CONTEXT_SIZE),
    usage_notes: '', definition }
}
const modelForm = ref(emptyModelForm())
const supportsCustomTools = computed({
  get: () => modelForm.value.definition.capabilities.custom_tools ?? modelDefaults.supports_custom_tools,
  set: (value: boolean) => { modelForm.value.definition.capabilities.custom_tools = value },
})
const imageInput = computed({
  get: () => modelForm.value.definition.input_types.some(type => type.startsWith('image/')),
  set: (enabled: boolean) => {
    const types = modelForm.value.definition.input_types
    if (!enabled) modelForm.value.definition.input_types = types.filter(type => !type.startsWith('image/'))
    else if (!types.some(type => type.startsWith('image/'))) types.push('image/jpeg', 'image/png', 'image/webp')
  },
})
// JSON text is a draft: keep even invalid text when selecting a different tag.
const selectedLevel = ref<number | 'off' | null>(null)
const baseJson = ref('')
const offJson = ref('')
let nextEditorId = 0
const offEditorId = ref(0)
const levelDrafts = ref<Array<{ id: number; text: string }>>([])
const initialDraft = ref('')
const modelDirty = computed(() => showModelEditor.value && draftSnapshot() !== initialDraft.value)
const editTab = ref<'basic' | 'thinking' | 'request'>('basic')
const selectedThinkingLevel = computed<ModelThinkingLevel | undefined>(() => typeof selectedLevel.value === 'number' ? modelForm.value.definition.thinking.levels[selectedLevel.value] : undefined)
const selectedConfigName = computed(() => selectedLevel.value === 'off' ? t('settings.modelEditor.offLevel') : selectedThinkingLevel.value?.name ?? '')
const selectedEditorId = computed(() => selectedLevel.value === 'off' ? offEditorId.value : typeof selectedLevel.value === 'number' ? levelDrafts.value[selectedLevel.value]?.id : undefined)
const selectedJson = computed({
  get: () => selectedLevel.value === 'off' ? offJson.value : typeof selectedLevel.value === 'number' ? levelDrafts.value[selectedLevel.value]?.text ?? '{}' : '{}',
  set: value => { if (selectedLevel.value === 'off') offJson.value = value; else if (typeof selectedLevel.value === 'number') levelDrafts.value[selectedLevel.value]!.text = value },
})
function jsonError(text: string): string {
  try { parseModelWireJson(text); return '' } catch { return t('settings.modelEditor.invalidJson') }
}
const selectedJsonError = computed(() => jsonError(selectedJson.value))
const baseJsonError = computed(() => jsonError(baseJson.value))
function resetJsonDrafts() {
  const definition = modelForm.value.definition
  if (!definition.input_types.includes('text/plain')) definition.input_types.unshift('text/plain')
  baseJson.value = modelWireJson(definition)
  offJson.value = modelWireJson(definition.thinking.off)
  levelDrafts.value = definition.thinking.levels.map(level => ({ id: ++nextEditorId, text: modelWireJson(level) }))
  offEditorId.value = ++nextEditorId
  selectedLevel.value = firstThinkingConfig()
  editTab.value = 'basic'
}
const thinkingConfigCount = computed(() => modelForm.value.definition.thinking.levels.length + Number(modelForm.value.definition.thinking.supports_off))
function firstThinkingConfig(): number | 'off' | null {
  const first = thinkingConfigOrder(modelForm.value.definition)[0]
  return first ?? null
}
function selectLevel(level: number | 'off') { selectedLevel.value = level }
const hasNoThinkingConfig = computed(() => modelForm.value.definition.thinking.supports_off)
const thinkingEntries = computed(() => thinkingConfigOrder(modelForm.value.definition).map(level => ({
  level,
  id: level === 'off' ? offEditorId.value : levelDrafts.value[level]!.id,
  name: level === 'off' ? t('settings.modelEditor.offLevel') : modelForm.value.definition.thinking.levels[level]!.name || t('settings.modelEditor.unnamedLevel'),
})))
const selectedThinkingPosition = computed(() => thinkingEntries.value.findIndex(entry => entry.id === selectedEditorId.value))
const draggingThinkingId = ref<number | null>(null)
function reorderThinkingEntry(id: number, to: number) {
  if (savingModel.value) return
  const from = thinkingEntries.value.findIndex(entry => entry.id === id)
  const selectedId = selectedEditorId.value
  const previousDrafts = levelDrafts.value
  const moved = moveThinkingConfiguration(modelForm.value.definition, from, to)
  modelForm.value.definition = moved.definition
  levelDrafts.value = moved.levelIndices.map(index => previousDrafts[index]!)
  selectedLevel.value = selectedId === offEditorId.value ? 'off' : levelDrafts.value.findIndex(draft => draft.id === selectedId)
}
function moveThinkingEntry(id: number, direction: number) {
  const from = thinkingEntries.value.findIndex(entry => entry.id === id)
  reorderThinkingEntry(id, from + direction)
}
function moveSelectedThinking(direction: number) {
  if (selectedEditorId.value !== undefined) moveThinkingEntry(selectedEditorId.value, direction)
}
function startThinkingDrag(event: DragEvent, id: number) {
  draggingThinkingId.value = id
  event.dataTransfer?.setData('text/plain', String(id))
  if (event.dataTransfer) event.dataTransfer.effectAllowed = 'move'
}
function dropThinkingConfig(targetId: number) {
  const id = draggingThinkingId.value
  draggingThinkingId.value = null
  if (id !== null) reorderThinkingEntry(id, thinkingEntries.value.findIndex(entry => entry.id === targetId))
}
function addNoThinking() {
  if (savingModel.value) return
  modelForm.value.definition = addOffThinkingConfiguration(modelForm.value.definition)
  selectedLevel.value = 'off'
}
function deleteOff() {
  if (thinkingConfigCount.value === 1) return
  modelForm.value.definition.thinking.supports_off = false
  delete modelForm.value.definition.thinking.off_position
  modelForm.value.definition.thinking.off = {}
  offJson.value = '{}'
  if (selectedLevel.value === 'off') selectedLevel.value = firstThinkingConfig()
}
function addLevel() {
  modelForm.value.definition = addThinkingLevel(modelForm.value.definition)
  const level = modelForm.value.definition.thinking.levels.at(-1)!
  levelDrafts.value.push({ id: ++nextEditorId, text: modelWireJson(level) })
  selectedLevel.value = levelDrafts.value.length - 1
}
function deleteLevel(index: number) {
  if (thinkingConfigCount.value === 1) return
  modelForm.value.definition = removeThinkingLevel(modelForm.value.definition, index)
  levelDrafts.value.splice(index, 1)
  if (selectedLevel.value === index) selectedLevel.value = modelForm.value.definition.thinking.levels.length ? Math.min(index, modelForm.value.definition.thinking.levels.length - 1) : firstThinkingConfig()
  else if (typeof selectedLevel.value === 'number' && selectedLevel.value > index) selectedLevel.value--
}
function draftSnapshot() { return JSON.stringify([modelForm.value, baseJson.value, offJson.value, levelDrafts.value.map(draft => draft.text)]) }
const selectedProviderType = computed(() => providerList.value.find(p => p.id === modelForm.value.provider_id)?.provider_type ?? 'openai')
watch(selectedProviderType, kind => { catalogEpoch++; if (kind !== 'openai') modelForm.value.api_format = 'chat' })
watch(() => modelForm.value.api_format, () => { catalogEpoch++ })
watch(() => [modelForm.value.provider_id, providerList.value.find(provider => provider.id === modelForm.value.provider_id)?.base_url], () => { catalogEpoch++ })
function applyDefinition(definition: ModelDefinition, context: number) {
  const copy = copyModelDefinition(definition)
  modelForm.value.definition = copy
  resetJsonDrafts()
  modelForm.value.context_size = formatTokenCountInput(context)
}
async function searchCatalog(query: string, callback: (items: Array<Record<string, unknown>>) => void) {
  const epoch = ++catalogEpoch
  try {
    const result = await modelsApi.catalog(query, modelForm.value.api_format, selectedProviderType.value, false, modelForm.value.provider_id)
    if (epoch !== catalogEpoch) return
    catalogStatus.value = t(`settings.models.catalog.${result.source}`)
    callback(result.items.map(entry => ({ value: entry.model, label: `${entry.provider_name} / ${entry.name}`, entry })))
  } catch { if (epoch === catalogEpoch) { catalogStatus.value = t('settings.models.catalog.unavailable'); callback([]) } }
}
function selectCatalog(item: Record<string, unknown>) {
  if (!item.entry) return
  const entry = item.entry as ModelCatalogEntry
  catalogSelection.value = entry
  modelForm.value.model = entry.model
  applyDefinition(entry.definition, entry.context_size)
}
async function applyRecommended() {
  const epoch = ++catalogEpoch
  const draft = draftSnapshot()
  if (modelDirty.value) {
    try { await ElMessageBox.confirm(t('settings.modelEditor.replaceDefaults'), t('settings.modelEditor.catalogDefaults'), { confirmButtonText: t('settings.modelEditor.replace'), cancelButtonText: t('common.cancel'), type: 'warning' }) }
    catch { return }
    if (epoch !== catalogEpoch || !showModelEditor.value || draftSnapshot() !== draft) return
  }
  try {
    const result = await modelsApi.catalog(modelForm.value.model, modelForm.value.api_format, selectedProviderType.value, true, modelForm.value.provider_id)
    if (epoch !== catalogEpoch || !showModelEditor.value || draftSnapshot() !== draft) return
    const entry = result.recommendation
    if (!entry) {
      const hasCandidates = result.items.some(candidate => candidate.model === modelForm.value.model.trim())
      ElMessage.warning(t(result.source === 'unavailable' ? 'settings.models.catalog.unavailable' : hasCandidates ? 'settings.models.catalog.noUniqueMatch' : 'settings.models.catalog.noMatch'))
      return
    }
    catalogSelection.value = entry
    applyDefinition(entry.definition, entry.context_size)
  } catch { if (epoch === catalogEpoch && showModelEditor.value && draftSnapshot() === draft) ElMessage.warning(t('settings.models.catalog.unavailable')) }
}
function openCreateModel(providerId?: string) {
  if (savingModel.value || discardPending || showModelEditor.value) return
  discoveryProviderId.value = null
  catalogEpoch++; catalogSelection.value = null; editingModelId.value = null
  modelForm.value = emptyModelForm(providerId ?? '')
  resetJsonDrafts()
  initialDraft.value = draftSnapshot()
  showModelEditor.value = true
}
function openEditModel(row: ModelItem) {
  if (savingModel.value || discardPending || showModelEditor.value) return
  catalogEpoch++; catalogSelection.value = null; editingModelId.value = row.id
  modelForm.value = { ...emptyModelForm(row.provider_id ?? ''), model: row.model, api_format: row.api_format ?? 'chat' }
  modelForm.value.usage_notes = row.definition?.usage_notes ?? ''
  applyDefinition(row.definition ?? blankModelDefinition(), parseTokenCount(row.context_size) ?? DEFAULT_CONTEXT_SIZE)
  initialDraft.value = draftSnapshot()
  showModelEditor.value = true
}
function deleteSelectedConfig() {
  if (selectedLevel.value === 'off') deleteOff()
  else if (typeof selectedLevel.value === 'number') deleteLevel(selectedLevel.value)
}
function formatJson(kind: 'thinking' | 'request') {
  const text = kind === 'thinking' ? selectedJson.value : baseJson.value
  try {
    const formatted = JSON.stringify(parseModelWireJson(text), null, 2)
    if (kind === 'thinking') selectedJson.value = formatted
    else baseJson.value = formatted
  } catch { /* The editor keeps the invalid draft and its inline error. */ }
}
let discardPending: Promise<boolean> | null = null
async function canLeaveEditor(): Promise<boolean> {
  if (savingModel.value || savingProvider.value || providerImportBusy.value) return false
  if (showCreateProviderWizard.value && !(await providerWizardRef.value?.canLeave())) return false
  if (!modelDirty.value) return true
  if (!discardPending) discardPending = ElMessageBox.confirm(t('settings.modelEditor.discardQuestion'), t('settings.modelEditor.unsaved'), { confirmButtonText: t('settings.modelEditor.discard'), cancelButtonText: t('settings.modelEditor.keepEditing'), type: 'warning' }).then(() => true, () => false).finally(() => { discardPending = null })
  return discardPending
}
async function closeModelEditor() {
  if (await canLeaveEditor()) { catalogEpoch++; showModelEditor.value = false }
}
async function beforeCloseModelDialog(done: () => void) {
  if (await canLeaveEditor()) { catalogEpoch++; done() }
}
onBeforeRouteLeave(canLeaveEditor)
onBeforeRouteUpdate(canLeaveEditor)
async function saveModel() {
  if (savingModel.value || discardPending) return
  if (!modelForm.value.model.trim() || !modelForm.value.provider_id) { editTab.value = 'basic'; ElMessage.warning(t('settings.models.errModelId')); return }
  const size = parseTokenCount(modelForm.value.context_size)
  if (!size || size < MIN_CONTEXT_SIZE) { editTab.value = 'basic'; ElMessage.error(t('settings.models.contextPrefix', { text: t('settings.models.fieldContextWindow') })); return }
  const thinking = modelForm.value.definition.thinking
  const names = thinking.levels.map(level => level.name)
  const invalidName = names.findIndex((name, index) => !name.trim() || name === 'off' || names.indexOf(name) !== index)
  if ((!thinking.supports_off && !names.length) || invalidName !== -1) {
    editTab.value = 'thinking'
    if (invalidName !== -1) selectedLevel.value = invalidName
    ElMessage.error(t('settings.modelEditor.invalidLevels')); return
  }
  if (baseJsonError.value) { editTab.value = 'request'; ElMessage.error(baseJsonError.value); return }
  if (thinking.supports_off && jsonError(offJson.value)) {
    editTab.value = 'thinking'
    selectedLevel.value = 'off'
    ElMessage.error(t('settings.modelEditor.invalidJson')); return
  }
  const invalidIndex = levelDrafts.value.findIndex(draft => jsonError(draft.text))
  if (invalidIndex !== -1) { editTab.value = 'thinking'; selectedLevel.value = invalidIndex; ElMessage.error(t('settings.modelEditor.invalidJson')); return }
  catalogEpoch++
  savingModel.value = true
  try {
    const f = modelForm.value
    const definition = copyModelDefinition(f.definition)
    const notes = f.usage_notes.trim()
    if (notes) definition.usage_notes = notes
    else delete definition.usage_notes
    // Replace the complete buckets; omitting one in JSON explicitly clears it.
    const base = parseModelWireJson(baseJson.value)
    definition.parameters = base.parameters ?? {}
    definition.extra_body = base.extra_body ?? {}
    definition.extra_headers = base.extra_headers ?? {}
    definition.response_header_forwarding = base.response_header_forwarding ?? {}
    definition.thinking.off = parseModelWireJson(offJson.value)
    definition.thinking.levels = definition.thinking.levels.map((level, index) => ({ name: level.name, ...parseModelWireJson(levelDrafts.value[index]!.text) }))
    const data = { ...(editingModelId.value ? { id: editingModelId.value } : {}), provider_id: f.provider_id,
      model: f.model.trim(), api_format: f.api_format, context_size: size,
      definition }
    if (editingModelId.value) await modelsApi.update(data)
    else { const created = await modelsApi.create(data); editingModelId.value = created.id }
    await refreshModelListsAfterWrite()
    showModelEditor.value = false
    ElMessage.success(t('settings.common.saved'))
  } catch(error) { ElMessage.error(error instanceof Error ? error.message : t('settings.common.saveFailed')) }
  finally { savingModel.value = false }
}
function contextText(row: ModelItem) { return formatTokenCount(parseTokenCount(row.context_size) ?? DEFAULT_CONTEXT_SIZE) }
function contextHover(row: ModelItem) {
  return t('settings.models.contextHover', { detail: t('settings.models.fieldContextWindow'), size: contextText(row),
    count: parseTokenCount(row.context_size) ?? DEFAULT_CONTEXT_SIZE })
}
async function duplicateModel(id: string) {
  try { await modelsApi.duplicate(id); await refreshModelListsAfterWrite() }
  catch(error) { ElMessage.error(error instanceof Error ? error.message : t('settings.common.saveFailed')) }
}
async function deleteModel(id: string) {
  try {
    await ElMessageBox.confirm(t('settings.models.deleteModelConfirm'), t('settings.common.delete'), { type: 'warning' })
    await modelsApi.delete(id); await refreshModelListsAfterWrite()
  } catch(error) { if (error instanceof Error) ElMessage.error(error.message) }
}
async function testConnectivity(id: string) {
  testingModelId.value = id
  try {
    const result = await modelsApi.testConnectivity(id)
    if (result.ok) ElMessage.success(`${t('settings.models.testConnectivity')} · ${result.latency_ms}ms`)
    else ElMessage.error(result.error ?? t('settings.common.saveFailed'))
  } catch(error) { ElMessage.error(error instanceof Error ? error.message : t('settings.common.saveFailed')) }
  finally { testingModelId.value = null }
}
defineExpose({ openCreate: openCreateProvider, openCreateProvider })
</script>

<style scoped src="./ModelsSettings.css"></style>
<style scoped>
.model-format-hint {
  margin-top: var(--space-1-25);
  font-size: var(--font-size-caption);
  color: var(--color-text-tertiary);
}
.model-cap-preview {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin: calc(-1 * var(--space-1)) 0 var(--space-3-5);
}
.model-cap-hint {
  font-size: var(--font-size-xs);
  color: var(--color-text-tertiary);
}
.context-size-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  margin-top: var(--space-0-5);
}
.context-size-hint {
  font-size: var(--font-size-caption);
  color: var(--color-text-tertiary);
}
.context-advice {
  margin-top: var(--space-1);
  font-size: var(--font-size-xs);
  line-height: 1.4;
}
.context-advice.is-error {
  color: var(--color-danger, #c45c4a);
}
.context-advice.is-warning {
  color: var(--color-warning, #b7791f);
}
.context-advice.is-info {
  color: var(--color-text-tertiary);
}
.is-testing {
  animation: models-settings-spin 0.8s linear infinite;
}
@keyframes models-settings-spin {
  to {
    transform: rotate(360deg);
  }
}
</style>
