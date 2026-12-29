<template>
  <div class="subagent-model-select" :aria-busy="saving">
    <ModelSelect :model-value="modelId" :options="availableModelsCache.items.value" variant="outlined"
      :special-options="modelChoices" :special-value="modelMode === 'fixed' ? undefined : modelMode"
      :unlisted-label="definitionLabel" :thinking-value="thinking" :thinking-options="thinkingOptions"
      :disabled="saving || availableModelsCache.loading.value"
      @update:special-value="selectMode" @update:model-value="selectModel" @update:thinking-value="saveFixed(modelId, $event)" />
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElMessage } from 'element-plus/es/components/index.mjs'
import { subagentsApi, type SubagentItem, type SubagentModelMode, type SubagentModelUpdate } from '../../api'
import { availableModelsCache, subagentsCache } from '../../caches/resources'
import { useLocale } from '../../composables/useLocale'
import { assertUserScope, userScopeVersion } from '../../utils/userScope'
import ModelSelect from '../chat/ModelSelect.vue'
import { readSubagentModel, subagentDefinitionModelLabel, subagentModelChoices } from './subagentEditor'

const { t } = useLocale()
const modelChoices = computed(subagentModelChoices)
const props = defineProps<{ subagent: SubagentItem }>()
const modelMode = ref<SubagentModelMode>()
const modelId = ref('')
const thinking = ref('off')
const saving = ref(false)
const definitionLabel = computed(() => subagentDefinitionModelLabel(props.subagent, modelId.value))
const thinkingOptions = computed(() => availableModelsCache.items.value
  .find((model) => model.id === modelId.value)?.thinking_options ?? [])

function restore() {
  const model = readSubagentModel(props.subagent, availableModelsCache.items.value)
  modelMode.value = model.modelMode
  modelId.value = model.modelId
  thinking.value = model.thinking
}
watch([
  () => props.subagent.state_key,
  () => props.subagent.model_mode,
  () => props.subagent.model_selection?.model_id,
  () => props.subagent.model_selection?.thinking,
  () => props.subagent.model_source,
  // The catalogue is loaded separately: a definition's reference can only be matched once the models are known.
  () => availableModelsCache.items.value.map((model) => `${model.id}\u0000${model.model}\u0000${model.provider_name ?? ''}\u0000${(model.thinking_options ?? []).map((option) => option.value).join(',')}`).join('\n'),
], restore, { immediate: true })

function selectMode(mode: string) {
  if (mode !== 'automatic' && mode !== 'inheritFixed') return
  if (mode !== modelMode.value) {
    void save({ key: props.subagent.state_key, mode, selection: null })
  }
}

function selectModel(id: string) {
  const options = availableModelsCache.items.value.find((model) => model.id === id)?.thinking_options ?? []
  const tier = options.some((option) => option.value === thinking.value) ? thinking.value : options[0]?.value ?? 'off'
  saveFixed(id, tier)
}

function saveFixed(id: string, tier: string) {
  if (!id || id === `definition:${props.subagent.state_key}`) return
  if (modelMode.value === 'fixed' && modelId.value === id && thinking.value === tier) return
  void save({ key: props.subagent.state_key, mode: 'fixed', selection: { model_id: id, thinking: tier } })
}

async function save(update: SubagentModelUpdate) {
  if (saving.value) return
  const scope = userScopeVersion()
  saving.value = true
  try {
    const result = await subagentsApi.setModel(update)
    assertUserScope(scope)
    subagentsCache.patch((items) => items.map((item) => item.state_key === result.key
      ? { ...item, model_mode: result.mode, model_selection: result.selection } : item))
    // The receipt confirms mode and selection. The list alone declares the source.
    subagentsCache.invalidate()
    try {
      await subagentsCache.get(true)
    } catch (err) {
      if (scope === userScopeVersion() && !(err instanceof DOMException && err.name === 'AbortError')) {
        ElMessage.warning(t('settings.subagents.modelRefreshFailed'))
      }
    }
  } catch (err) {
    if (scope === userScopeVersion() && props.subagent.state_key === update.key) {
      restore()
      ElMessage.error(err instanceof Error ? err.message : t('settings.subagents.modelSaveFailed'))
    }
  } finally {
    saving.value = false
  }
}
</script>

<style scoped>
.subagent-model-select { display: grid; gap: var(--space-1); min-width: 0; width: var(--size-35); max-width: var(--size-70); }
.subagent-model-select :deep(.model-trigger) { width: 100%; min-width: 0; }
</style>
