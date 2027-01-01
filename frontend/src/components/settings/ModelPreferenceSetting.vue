<template>
  <div class="review-setting" :aria-busy="saving">
    <div v-if="unavailable || !loaded" class="review-status">
      <strong>{{ heading }}</strong>
      <button v-if="unavailable" type="button" @click="refresh()">
        {{ t(isTitle ? 'settings.models.titleLoadFailed' : 'settings.models.reviewerLoadFailed') }} · {{ t('common.retry') }}
      </button>
      <span v-else>{{ t('chat.context.loading') }}</span>
    </div>
    <ModelSelect v-else
      placement="right-end" popper-class="review-model-popper" close-on-select
      :list-title="heading" :list-hint="t(isTitle ? 'settings.models.titleScope' : 'settings.models.reviewScope')"
      :model-value="preference.model_id ?? ''" :options="options" :disabled="saving"
      :special-options="followOption" :special-value="preference.model_id === null ? 'follow' : undefined"
      @update:special-value="save(null)" @update:model-value="save"
    >
      <template #trigger="{ label, ghost }">
        <span class="review-copy">
          <strong>{{ heading }}</strong>
          <span v-if="saving">{{ t('settings.models.reviewSaving') }}</span>
          <span v-else-if="ghost" class="review-stale">{{ t('settings.models.reviewerStale') }}</span>
          <span v-else>{{ label }}</span>
        </span>
        <el-icon><ArrowRight /></el-icon>
      </template>
    </ModelSelect>
  </div>
</template>

<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { ElMessage } from 'element-plus/es/components/index.mjs'
import { ArrowRight } from '../../icons/element'
import type { ModelItem, ProviderItem } from '../../api'
import { modelPreferences } from '../../caches/modelPreferences'
import { useLocale } from '../../composables/useLocale'
import ModelSelect from '../chat/ModelSelect.vue'

const props = defineProps<{ purpose: keyof typeof modelPreferences; models: ModelItem[]; providers: ProviderItem[] }>()
const { t } = useLocale()
const { preference, loaded, unavailable, refresh, apply } = modelPreferences[props.purpose]
const isTitle = props.purpose === 'title'
const heading = computed(() => t(isTitle ? 'settings.models.titleModel' : 'settings.models.reviewer'))
const saving = ref(false)
const followOption = computed(() => [{
  value: 'follow', label: t('settings.models.followSession'), description: t(isTitle ? 'settings.models.titleFollowHint' : 'settings.models.followHint'),
}])
// Eligibility comes from the preference endpoint, independent of the provider currently being edited.
const options = computed(() => {
  const models = new Map(props.models.map(model => [model.id, model]))
  const providers = new Map(props.providers.map(provider => [provider.id, provider.name]))
  return preference.value.available.map(option => {
    const model = models.get(option.id)
    return {
      ...option, provider_name: model?.provider_name ?? providers.get(model?.provider_id ?? ''),
      context_size: model?.context_size, multimodal: model?.multimodal,
    }
  })
})

watch([() => props.providers, () => props.models], () => {
  if (!saving.value) void refresh()
}, { immediate: true })

async function save(id: string | null) {
  if (saving.value || id === preference.value.model_id) return
  saving.value = true
  try {
    await apply(id)
  } catch (error) {
    if ((error as Error).name !== 'AbortError') {
      ElMessage.error(t(isTitle ? 'settings.models.titleSaveFailed' : 'settings.models.reviewerSaveFailed'))
      void refresh()
    }
  } finally { saving.value = false }
}
</script>

<style scoped>
.review-setting { margin: 0 var(--space-2-5); padding: var(--space-2-5) 0; border-top: 1px solid var(--color-border-light); }
.review-setting :deep(.model-trigger), .review-status {
  display: flex; align-items: center; justify-content: space-between;
  width: 100%; max-width: none; height: auto; min-height: 62px;
  padding: var(--space-2-5); border-radius: var(--radius-control);
  color: var(--color-text-secondary); font-size: var(--font-size-xs); text-align: left;
}
.review-setting :deep(.model-trigger.is-open) { background: var(--color-bg-active); }
.review-copy, .review-status { display: grid; gap: 3px; min-width: 0; }
.review-copy strong, .review-status strong { color: var(--color-text-primary); font-size: var(--font-size-sm); font-weight: 550; }
.review-copy span { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.review-stale { color: var(--color-warning-dark); }
.review-status button { color: var(--color-primary); font: inherit; border: 0; background: none; padding: 0; text-align: left; cursor: pointer; }
</style>

<style>
.review-model-popper.el-popover { border-radius: var(--radius-md); }
.review-model-popper .model-picker-header { background: transparent; padding: 6px 10px 2px; }
.review-model-popper .model-search { margin-bottom: 8px; }
.review-model-popper .inherit-option { margin-top: 5px; }
.review-model-popper .inherit-copy small { color: var(--color-text-secondary); }
</style>
