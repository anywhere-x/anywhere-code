<template>
  <section class="resource-panel" :class="{ 'is-expanded': expanded && modelValue.mode !== 'inherit' }">
    <div class="resource-panel-header">
      <button type="button" class="resource-panel-title" :disabled="modelValue.mode === 'inherit'"
        :aria-expanded="expanded && modelValue.mode !== 'inherit'" :aria-controls="panelId" @click="expanded = !expanded">
        <span class="panel-chevron" aria-hidden="true"></span>{{ label }}
        <span v-if="modelValue.mode !== 'inherit'" class="selection-count">{{ t('settings.subagents.selectionCount', { n: modelValue.names.length }) }}</span>
      </button>
      <el-radio-group :model-value="modelValue.mode" size="small" class="resource-mode" :aria-label="t('settings.subagents.modeAria', { label })" @update:model-value="setMode">
        <el-radio-button value="inherit">{{ inheritLabel }}</el-radio-button>
        <el-radio-button value="select">{{ selectLabel }}</el-radio-button>
        <el-radio-button v-if="kind === 'tools'" value="exclude">{{ t('settings.subagents.toolsExclude') }}</el-radio-button>
      </el-radio-group>
    </div>
    <div v-if="modelValue.mode !== 'inherit' && expanded" :id="panelId" class="resource-panel-body">
      <!-- In exclusion mode a ticked box REMOVES the tool; say so, because the same control means "use" otherwise. -->
      <p v-if="modelValue.mode === 'exclude'" class="resource-mode-hint">{{ t('settings.subagents.toolsExcludeHint') }}</p>
      <el-checkbox-group :model-value="modelValue.names" class="resource-checklist" :aria-label="checkboxAria" @update:model-value="setNames">
        <el-checkbox v-for="item in choices" :key="item.name" :value="item.name" :title="item.description || item.label">{{ item.label }}</el-checkbox>
      </el-checkbox-group>
      <p v-if="!choices.length" class="empty-resources">{{ t('settings.subagents.noOptions') }}</p>
      <p v-else-if="kind === 'mcps'" class="resource-mode-hint">{{ t('settings.subagents.mcpsSelectHint') }}</p>
    </div>
  </section>
</template>

<script setup lang="ts">
/** One resource row of the subagent editor: inherit, select an exact set, or (built-in tools only) exclude some. */
import { computed, ref, useId, watch } from 'vue'
import type { SubagentResourceOption } from '../../api'
import type { ResourceChoice, ResourceMode } from './subagentEditor'
import { useLocale } from '../../composables/useLocale'
const { t } = useLocale()
const props = defineProps<{ modelValue: ResourceChoice; options: SubagentResourceOption[]; label: string; kind: 'tools' | 'skills' | 'mcps' }>()
const emit = defineEmits<{ 'update:modelValue': [value: ResourceChoice] }>()
const panelId = useId()
const expanded = ref(false)
watch(() => props.modelValue.mode, (mode) => { expanded.value = mode !== 'inherit' }, { immediate: true })
const inheritLabel = computed(() => ({
  tools: t('settings.subagents.toolsInherit'), skills: t('settings.subagents.skillsInherit'), mcps: t('settings.subagents.mcpsInherit'),
})[props.kind])
const selectLabel = computed(() => ({
  tools: t('settings.subagents.toolsSelect'), skills: t('settings.subagents.skillsSelect'), mcps: t('settings.subagents.mcpsSelect'),
})[props.kind])
const checkboxAria = computed(() => props.modelValue.mode === 'exclude'
  ? t('settings.subagents.toolsExcludeAria', { label: props.label }) : props.label)
const choices = computed(() => {
  const items = new Map(props.options.map((item) => [item.name, item]))
  for (const name of props.modelValue.names) if (!items.has(name)) items.set(name, { name, label: t('settings.subagents.missingResource', { name }) })
  return [...items.values()]
})
function setMode(mode: string | number | boolean | undefined) {
  if (mode !== 'select' && mode !== 'inherit' && !(mode === 'exclude' && props.kind === 'tools')) return
  emit('update:modelValue', { mode: mode as ResourceMode, names: [...props.modelValue.names] })
}
function setNames(names: (string | number | boolean)[]) {
  emit('update:modelValue', { mode: props.modelValue.mode, names: names.filter((name): name is string => typeof name === 'string') })
}
</script>

<style scoped>
.resource-panel { border: 1px solid var(--color-border-light); border-radius: var(--radius-sm); background: var(--color-bg-primary); overflow: hidden; }
.resource-panel + .resource-panel { margin-top: var(--space-2-25); }
.resource-panel-header { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2-5); padding: var(--space-2-5) var(--space-3); }
.resource-panel-title { display: inline-flex; align-items: center; gap: var(--space-1-75); padding: 0; border: 0; background: transparent; color: var(--color-text-primary); font: inherit; font-size: var(--font-size-xs); font-weight: 500; cursor: pointer; white-space: nowrap; }
.resource-panel-title:disabled { cursor: default; }
.panel-chevron { width: var(--size-1); height: var(--size-1); border-right: 1px solid var(--color-text-tertiary); border-bottom: 1px solid var(--color-text-tertiary); transform: rotate(-45deg); }
.is-expanded .panel-chevron { transform: rotate(45deg); }
.selection-count { color: var(--color-text-tertiary); font-size: var(--font-size-xxs); font-weight: 400; }
.resource-mode :deep(.el-radio-button__inner) { padding: var(--space-1-25) var(--space-1-75); font-size: var(--font-size-caption); }
.resource-mode :deep(.el-radio-button.is-active .el-radio-button__inner) { color: var(--color-primary); background: color-mix(in srgb, var(--color-primary) 8%, var(--color-bg-primary)); border-color: color-mix(in srgb, var(--color-primary) 25%, var(--color-border-light)); box-shadow: none; }
.resource-panel-body { border-top: 1px solid var(--color-border-lighter); padding: var(--space-2) var(--space-3) var(--space-2-5); }
.resource-checklist { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-0-25) var(--space-2-5); }
.resource-checklist :deep(.el-checkbox) { margin-right: 0; min-width: 0; }
.resource-checklist :deep(.el-checkbox__label) { overflow: hidden; text-overflow: ellipsis; font-size: var(--font-size-xs); }
.empty-resources { margin: var(--space-1) 0; color: var(--color-text-tertiary); font-size: var(--font-size-xs); }
.resource-mode-hint { margin: 0 0 var(--space-1-5); color: var(--color-text-secondary); font-size: var(--font-size-caption); line-height: 1.6; }
</style>
