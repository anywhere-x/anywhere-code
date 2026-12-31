<template>
  <section class="provider-model-discovery" role="region" :aria-label="t('settings.discovery.title')">
    <div class="discovery-toolbar">
      <el-input v-if="!manual" v-model="query" :placeholder="t('settings.discovery.search')" :aria-label="t('settings.discovery.search')" clearable :disabled="locked" />
      <span v-else class="discovery-manual-title">{{ t('settings.discovery.manual') }}</span>
      <el-select v-if="providerType === 'openai'" v-model="format" :aria-label="t('settings.models.fieldApiFormat')" :disabled="locked"><el-option label="Chat Completions" value="chat" /><el-option label="Responses API" value="responses" /></el-select>
      <el-button v-if="!manual" :loading="loading" :disabled="locked" @click="loadModels">{{ t('settings.discovery.refresh') }}</el-button>
    </div>
    <el-alert v-if="catalogUnavailable" :title="t('settings.discovery.catalogUnavailable')" type="warning" :closable="false" show-icon>
      <div class="discovery-config-recovery">
        <el-button size="small" :disabled="locked" @click="retryConfigurations">{{ t('settings.discovery.retryConfig') }}</el-button>
      </div>
    </el-alert>
    <el-alert v-if="error" :title="error" type="error" :closable="false" show-icon />
    <el-form v-if="manual" label-position="top" :disabled="locked" @submit.prevent="importSelected">
      <el-form-item :label="t('settings.models.fieldModelId')">
        <el-input v-model="manualModel" :maxlength="512" :placeholder="t('settings.models.modelIdPlaceholder')" />
      </el-form-item>
      <el-form-item :label="t('settings.models.fieldContextWindow')">
        <el-input v-model="manualContext" placeholder="200K" />
      </el-form-item>
    </el-form>
    <div v-else-if="loading" class="discovery-status" role="status">{{ t('settings.discovery.loading') }}</div>
    <div v-else-if="!visibleItems.length" class="discovery-status" role="status">{{ error ? t('settings.discovery.manualAvailable') : query ? t('settings.discovery.noMatch') : t('settings.discovery.empty') }}</div>
    <el-checkbox-group v-else v-model="selected" class="discovery-list" :aria-label="t('settings.discovery.modelList')" :disabled="locked">
      <div v-for="item in visibleItems" :key="item.model" class="discovery-row">
        <el-checkbox :value="item.model" :disabled="!canSelect(item)">{{ item.model }}</el-checkbox>
        <span v-if="item.already_added" class="discovery-badge">{{ t('settings.discovery.existing') }}</span>
        <div v-if="item.catalog_match === 'ambiguous' && canSelect(item)" class="discovery-source" @click.stop>
          <el-select v-model="configurationSources[item.model]" :aria-label="t('settings.discovery.sourceFor', { model: item.model })" :placeholder="t('settings.discovery.chooseSource')" :disabled="locked || loading">
            <el-option v-for="candidate in item.candidates ?? []" :key="candidate.id" :value="candidate.id" :label="`${candidate.provider_name} · ${formatTokenCount(candidate.context_size)}`" />
          </el-select>
          <span v-if="selected.includes(item.model) && !configurationSelected(item)" class="discovery-source-required" role="status">{{ t('settings.discovery.chooseSource') }}</span>
        </div>
        <span v-else-if="!item.already_added" class="discovery-badge">{{ t(catalogSource === 'unavailable' ? 'settings.discovery.catalogUnavailable' : item.catalog_match === 'ambiguous' ? 'settings.discovery.unmatched' : `settings.discovery.${item.catalog_match}`) }}</span>
      </div>
    </el-checkbox-group>
    <footer class="discovery-footer">
      <el-checkbox v-if="!manual" v-model="allSelected" :indeterminate="partlySelected" :disabled="locked || loading || !selectable.length">{{ t('settings.discovery.selectAll') }}</el-checkbox>
      <el-button text :disabled="locked" @click="toggleManual">{{ t(manual ? 'settings.discovery.fetch' : 'settings.discovery.manual') }}</el-button>
      <el-button v-if="!selecting" type="primary" :loading="importing" :disabled="!receipt && (!selectionValid || (manual ? !manualValid : !selected.length))" @click="importSelected">{{ receipt ? t('settings.discovery.retryRefresh') : manual ? t('settings.models.addModel') : t('settings.discovery.import', { count: selected.length }) }}</el-button>
    </footer>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { providers as providersApi, type ProviderItem, type ApiFormat } from '../../api'
import { refreshModelListsAfterWrite } from '../../caches/resources'
import type { DiscoveredProviderModel, ProviderConnectionDraft, ProviderModelsResult, ProviderModelsImportRequest, ProviderModelsImportResult } from '../../../../contracts/model-definition'
import { useLocale } from '../../composables/useLocale'
import { blankModelDefinition } from '../../utils/modelEditor'
import { DEFAULT_CONTEXT_SIZE, MIN_CONTEXT_SIZE, formatTokenCount, formatTokenCountInput, parseTokenCount } from '../../utils/contextSize'
const props = withDefaults(defineProps<{ provider?: ProviderItem; draft?: ProviderConnectionDraft; selecting?: boolean; active?: boolean }>(), { selecting: false, active: true })
const emit = defineEmits<{ complete: [result: ProviderModelsImportResult]; busy: [value: boolean]; selection: [request: ProviderModelsImportRequest, valid: boolean] }>()
const { t } = useLocale()
const providerType = computed(() => props.provider?.provider_type ?? props.draft?.provider_type)
const format = ref<ApiFormat>('chat')
const items = ref<DiscoveredProviderModel[]>([])
const query = ref('')
const selected = ref<string[]>([])
const configurationSources = ref<Record<string, string>>({})
function configurationSelected(item: DiscoveredProviderModel) {
  const source = configurationSources.value[item.model]
  return !!item.candidates?.some(candidate => candidate.id === source)
}
function canSelect(item: DiscoveredProviderModel) {
  return !item.already_added && catalogSource.value !== 'unavailable' && (item.catalog_match === 'matched' || item.catalog_match === 'ambiguous' && !!item.candidates?.length)
}
const manual = ref(false)
const manualModel = ref('')
const manualContext = ref(formatTokenCountInput(DEFAULT_CONTEXT_SIZE))
const manualContextSize = computed(() => parseTokenCount(manualContext.value))
const manualValid = computed(() => !!manualModel.value.trim() && [...manualModel.value].every(char => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127) && Number.isSafeInteger(manualContextSize.value) && manualContextSize.value! >= MIN_CONTEXT_SIZE)
const loading = ref(false), importing = ref(false), error = ref('')
const catalogSource = ref<ProviderModelsResult['catalog_source'] | null>(null)
const catalogUnavailable = computed(() => !manual.value && !loading.value && !!items.value.length && catalogSource.value === 'unavailable')
const selectionValid = computed(() => !loading.value && (manual.value ? manualValid.value : selected.value.every(model => {
  const item = items.value.find(item => item.model === model)
  return !!item && canSelect(item) && (item.catalog_match !== 'ambiguous' || configurationSelected(item))
})))
const receipt = ref<ProviderModelsImportResult | null>(null)
const locked = computed(() => importing.value || receipt.value !== null)
let epoch = 0, mounted = true, loadedKey = '', connectionKey = ''
const currentConnectionKey = computed(() => props.provider ? JSON.stringify([props.provider.id, props.provider.provider_type, props.provider.base_url, props.provider.updated_at]) : JSON.stringify(props.draft))
const currentLoadKey = computed(() => `${currentConnectionKey.value}:${format.value}`)
const visibleItems = computed(() => items.value.filter(item => item.model.toLocaleLowerCase().includes(query.value.trim().toLocaleLowerCase())))
const selectable = computed(() => visibleItems.value.filter(canSelect))
const selectedItems = computed(() => manual.value
  ? manualValid.value ? [{ model: manualModel.value.trim(), context_size: manualContextSize.value!, definition: blankModelDefinition() }] : []
  : items.value.filter(item => selected.value.includes(item.model) && canSelect(item)).flatMap(item => {
    const candidate = item.catalog_match === 'ambiguous' ? item.candidates?.find(entry => entry.id === configurationSources.value[item.model]) : undefined
    if (item.catalog_match === 'ambiguous' && !candidate) return []
    const { context_size, definition } = candidate ?? item
    return [{ model: item.model, context_size, definition }]
  }))
const selectionDraft = computed<ProviderModelsImportRequest>(() => ({ api_format: format.value, items: selectedItems.value }))
watch([selectionDraft, selectionValid], () => emit('selection', selectionDraft.value, selectionValid.value), { immediate: true, flush: 'sync' })
const allSelected = computed({
  get: () => !!selectable.value.length && selectable.value.every(item => selected.value.includes(item.model)),
  set: value => { const visible = new Set(selectable.value.map(item => item.model)); selected.value = value ? [...new Set([...selected.value, ...visible])] : selected.value.filter(model => !visible.has(model)) },
})
const partlySelected = computed(() => !allSelected.value && selectable.value.some(item => selected.value.includes(item.model)))
watch(importing, value => emit('busy', value), { flush: 'sync' })
function toggleManual() {
  if (locked.value) return
  epoch++
  manual.value = !manual.value
  loading.value = false
  error.value = ''
  if (!manual.value && currentLoadKey.value !== loadedKey) void loadModels()
}
function retryConfigurations() {
  void loadModels(true)
}
async function loadModels(preserveSelection: boolean | Event = false) {
  if (locked.value || manual.value || !props.active || (!props.provider && !props.draft)) return
  const previousSelection = preserveSelection === true ? [...selected.value] : []
  const requestEpoch = ++epoch, provider = props.provider, draft = props.draft, apiFormat = format.value, requestKey = currentLoadKey.value
  loading.value = true; error.value = ''; loadedKey = ''
  if (preserveSelection !== true) { catalogSource.value = null; selected.value = []; items.value = []; configurationSources.value = {} }
  try {
    const response = provider
      ? await providersApi.discoverModels(provider.id, apiFormat)
      : await providersApi.previewModels({ ...draft!, api_format: apiFormat })
    if (!mounted || requestEpoch !== epoch) return
    catalogSource.value = response.catalog_source
    items.value = response.items
    configurationSources.value = Object.fromEntries(response.items.filter(item => item.catalog_match === 'ambiguous' && canSelect(item) && configurationSelected(item)).map(item => [item.model, configurationSources.value[item.model]!]))
    const selectableModels = new Set(response.items.filter(canSelect).map(item => item.model))
    selected.value = previousSelection.filter(model => selectableModels.has(model))
    loadedKey = requestKey
  } catch (reason) { if (mounted && requestEpoch === epoch) error.value = reason instanceof Error ? reason.message : t('settings.discovery.failed') }
  finally { if (mounted && requestEpoch === epoch) loading.value = false }
}
async function importSelected() {
  if (props.selecting || !props.provider || importing.value || (!receipt.value && (!selectionValid.value || !selectedItems.value.length))) return
  importing.value = true; error.value = ''
  try {
    if (!receipt.value) {
      const response = await providersApi.importModels(props.provider.id, selectionDraft.value)
      if (!mounted) return
      receipt.value = response
    }
    await refreshModelListsAfterWrite()
    if (mounted) emit('complete', receipt.value)
  } catch (reason) { if (mounted) error.value = receipt.value ? t('settings.discovery.refreshFailed') : reason instanceof Error ? reason.message : t('settings.discovery.failed') }
  finally { if (mounted) importing.value = false }
}
watch(() => [props.active, currentConnectionKey.value, format.value], () => {
  if (!props.active) { epoch++; loading.value = false; return }
  if (connectionKey !== currentConnectionKey.value) {
    connectionKey = currentConnectionKey.value
    loadedKey = ''
    selected.value = []; items.value = []; configurationSources.value = {}; query.value = ''; manual.value = false; manualModel.value = ''
    if (providerType.value !== 'openai') format.value = 'chat'
  }
  if (!manual.value && currentLoadKey.value !== loadedKey) void loadModels()
}, { immediate: true })
onBeforeUnmount(() => { mounted = false; epoch++; emit('busy', false) })
</script>

<style scoped>
.provider-model-discovery { min-width: 0; }
.discovery-config-recovery { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); margin-top: var(--space-2); }
.discovery-manual-title { flex: 1; color: var(--color-text-secondary); font-size: var(--font-size-sm); }
.discovery-footer > .el-button:last-child { margin-left: auto; }
.discovery-toolbar,.discovery-footer { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); }
.discovery-toolbar { margin-bottom: var(--space-3); }
.discovery-toolbar :deep(.el-input) { flex: 1; min-width: 0; }
.discovery-toolbar :deep(.el-select) { width: 175px; flex-shrink: 0; }
.discovery-list { display: block; max-height: min(252px, 30dvh); overflow-y: auto; overscroll-behavior: contain; scrollbar-gutter: stable; border-top: 1px solid var(--color-border-light); border-bottom: 1px solid var(--color-border-light); }
.discovery-row { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); min-height: 42px; padding: var(--space-1) 0; }
.discovery-row :deep(.el-checkbox) { flex: 1; min-width: 0; margin-right: 0; }
.discovery-row :deep(.el-checkbox__label) { overflow: hidden; text-overflow: ellipsis; }
.discovery-source { width: min(230px, 52%); flex-shrink: 0; }
.discovery-source :deep(.el-select) { width: 100%; }
.discovery-source-required { display: block; margin-top: var(--space-1); color: var(--color-warning); font-size: var(--font-size-xs); line-height: 1.5; }
.discovery-badge { color: var(--color-text-tertiary); font-size: var(--font-size-xs); line-height: 1.5; flex-shrink: 0; }
.discovery-status { color: var(--color-text-secondary); padding: var(--space-5) 0; font-size: var(--font-size-sm); }
.discovery-footer { margin-top: var(--space-4); }
@media(max-width: 800px) { .discovery-toolbar,.discovery-footer { flex-wrap: wrap; } .discovery-toolbar :deep(.el-input) { flex-basis: 100%; } .discovery-list { max-height: min(210px, 22dvh); } }
</style>
