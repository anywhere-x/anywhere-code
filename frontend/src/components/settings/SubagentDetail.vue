<template>
  <div class="subagent-detail">
    <div class="detail-meta">
      <span class="detail-tag">{{ sourceLabel }}</span>
      <span class="detail-name">{{ item.name }}</span>
      <span v-if="!canEdit" class="readonly-label">{{ t('settings.subagents.readonlyDefinition') }}</span>
    </div>
    <div class="detail-layout">
      <section class="detail-card identity-card">
        <h3>{{ t('settings.subagents.roleSection') }}</h3>
        <h4>{{ t('settings.subagents.fieldDescription') }}</h4>
        <p class="detail-description">{{ item.description || t('settings.subagents.noDescription') }}</p>
        <h4>{{ t('settings.subagents.fieldSystemPrompt') }}</h4>
        <MarkdownRenderer :content="item.system_prompt || t('settings.subagents.noSystemPrompt')" class="detail-prompt" />
      </section>
      <div class="detail-configuration">
        <section class="detail-card">
          <h3>{{ t('settings.subagents.executionSection') }}</h3>
          <div class="detail-setting"><span>{{ t('settings.subagents.fieldModel') }}</span><SubagentModelSelect :subagent="item" /></div>
          <div class="detail-setting"><span>{{ t('settings.subagents.fieldPermission') }}</span><span class="permission-label">{{ permissionLabel }}</span></div>
          <p class="detail-hint">{{ t('settings.subagents.permissionHint') }}</p>
        </section>
        <section class="detail-resources">
          <h3>{{ t('settings.subagents.resourcesSection') }}</h3>
          <section v-for="resource in resources" :key="resource.label" class="resource-summary">
            <details v-if="resource.names?.length">
              <summary><span>{{ resource.label }}</span><span class="resource-mode">{{ resource.countLabel ?? t('settings.subagents.customResourceCount', { n: resource.names.length }) }}</span></summary>
              <div class="resource-names"><span v-for="name in resource.names" :key="name" class="detail-tag">{{ resource.namePrefix ?? '' }}{{ name }}</span></div>
            </details>
            <div v-else class="resource-heading"><span>{{ resource.label }}</span><span class="resource-mode">{{ resource.emptyLabel }}</span></div>
          </section>
        </section>
        <ul v-if="diagnostics.length" class="detail-diagnostics">
          <li v-for="diag in diagnostics" :key="`${diag.code}:${diag.field || ''}`">{{ diag.field ? t('settings.subagents.diagnosticFieldPrefix', { field: diag.field }) : '' }}{{ diag.message }}</li>
        </ul>
      </div>
    </div>
    <div v-if="canEdit" class="detail-actions"><el-button @click="$emit('edit', item)">{{ t('settings.subagents.editDefinition') }}</el-button></div>
  </div>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { SubagentItem } from '../../api'
import MarkdownRenderer from '../chat/MarkdownRenderer.vue'
import SubagentModelSelect from './SubagentModelSelect.vue'
import { isExclusionTools } from './subagentEditor'
import { useLocale } from '../../composables/useLocale'
import { permissionPresetByName } from '../../utils/permissionGroup'

const { t } = useLocale()
const props = defineProps<{ item: SubagentItem }>()
defineEmits<{ edit: [item: SubagentItem] }>()
const canEdit = computed(() => props.item.source === 'local' && props.item.editable)
const diagnostics = computed(() => props.item.diagnostics?.filter((item) => item.code !== 'unmapped_field') ?? [])
const sourceLabel = computed(() => props.item.source === 'builtin' ? t('settings.subagents.builtinGroup')
  : props.item.source === 'local' ? t('settings.subagents.localGroup') : props.item.discovered_from || t('settings.subagents.discoveredSource'))
const permissionLabel = computed(() => {
  if (props.item.diagnostics?.some((diagnostic) => diagnostic.field === 'permission' && diagnostic.code === 'invalid_field')) return t('settings.subagents.permissionInvalid')
  const permission = props.item.definition.permission
  if (!permission) return props.item.permission_policy === 'custom' ? t('settings.subagents.permissionCustomCap') : t('settings.subagents.permissionInherit')
  const label = typeof permission.name === 'string' ? permission.name : typeof permission.description === 'string' && permission.description.trim() ? permission.description : typeof permission.preset === 'string' ? permissionPresetByName(permission.preset)?.label ?? permission.preset : t('settings.subagents.permissionCustom')
  return Array.isArray(permission.rules) && permission.rules.length ? t('settings.subagents.permissionWithRules', { label }) : label
})
interface ResourceSummary {
  label: string
  names: string[] | undefined
  emptyLabel: string
  /** Overrides the default "custom · n items" caption (an exclusion is not a custom selection). */
  countLabel?: string
  /** Shown before each name, e.g. "!" for an excluded tool. */
  namePrefix?: string
}
const resources = computed<ResourceSummary[]>(() => {
  const tools = props.item.definition.tools ?? []
  // A pure-exclusion array means "every built-in tool except these" (TL-37), which is not a custom selection.
  const excluding = isExclusionTools(tools)
  const mcpsSelected = props.item.mcp_mode === 'selected'
  return [
    {
      label: t('settings.subagents.toolsLabel'), names: tools,
      emptyLabel: t('settings.subagents.toolsInherit'),
      ...(excluding ? { countLabel: t('settings.subagents.toolsExcludeCount', { n: tools.length }), namePrefix: '!' } : {}),
    },
    {
      label: t('settings.tabs.skills'),
      names: props.item.definition.skills,
      emptyLabel: props.item.definition.skills === undefined
        ? t('settings.subagents.skillsInherit')
        : t('settings.subagents.noSkills'),
    },
    {
      // MCP service selection is an account-level setting (TL-38); an explicit empty list means no service at all.
      label: t('settings.subagents.mcpsLabel'),
      names: mcpsSelected ? (props.item.mcp_services ?? []) : undefined,
      emptyLabel: mcpsSelected ? t('settings.subagents.mcpsNone') : t('settings.subagents.mcpsInherit'),
    },
  ]
})
</script>

<style scoped>
.subagent-detail { height: 100%; min-height: 0; overflow: hidden; padding: 0 var(--space-0-5) var(--space-0-5); box-sizing: border-box; display: flex; flex-direction: column; }
.detail-meta { display: flex; align-items: center; gap: var(--space-2-25); margin-bottom: var(--space-4); flex-shrink: 0; }
.detail-name { color: var(--color-text-secondary); font-family: var(--font-mono); font-size: var(--font-size-xs); overflow-wrap: anywhere; }
.readonly-label { margin-left: auto; color: var(--color-text-tertiary); font-size: var(--font-size-caption); white-space: nowrap; }
.detail-tag { display: inline-flex; padding: var(--space-0-75) var(--space-1-75); border: 1px solid var(--color-border-light); border-radius: var(--radius-xs); color: var(--color-text-secondary); font-size: var(--font-size-caption); overflow-wrap: anywhere; }
.detail-layout { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); gap: var(--space-5); align-items: stretch; flex: 1; min-height: 0; }
.detail-card { padding: var(--space-4); border: 1px solid var(--color-border-light); border-radius: var(--radius-medium); background: var(--color-bg-primary); min-width: 0; }
.identity-card { background: color-mix(in srgb, var(--color-bg-secondary) 45%, var(--color-bg-primary)); display: flex; flex-direction: column; min-height: 0; overflow: hidden; }
.identity-card > :not(.detail-description):not(.detail-prompt) { flex-shrink: 0; }
h3 { margin: 0 0 var(--space-3-5); font-size: var(--font-size-xs); font-weight: 600; color: var(--color-text-primary); }
h4 { margin: 0 0 var(--space-1-75); font-size: var(--font-size-caption); font-weight: 400; color: var(--color-text-tertiary); }
.detail-description { margin: 0 0 var(--space-5); max-height: min(var(--size-33), 18vh); min-height: 0; flex-shrink: 0; overflow-y: auto; overscroll-behavior: contain; padding-right: var(--space-1); font-size: var(--font-size-sm); color: var(--color-text-secondary); white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.7; }
.detail-prompt { flex: 1; min-height: 0; overflow-y: auto; overscroll-behavior: contain; overflow-wrap: anywhere; padding-right: var(--space-1); }
.detail-configuration { display: flex; flex-direction: column; gap: var(--space-4-5); min-width: 0; min-height: 0; overflow-y: auto; overscroll-behavior: contain; padding-right: var(--space-0-5); }
.detail-configuration > * { flex-shrink: 0; }
.detail-setting { display: grid; grid-template-columns: 8.5em minmax(0, 1fr); align-items: center; gap: var(--space-2-5); padding: var(--space-1-5) 0; font-size: var(--font-size-xs); color: var(--color-text-secondary); }
.detail-setting > span:first-child { white-space: nowrap; word-break: normal; overflow-wrap: normal; }
.permission-label { color: var(--color-text-primary); overflow-wrap: anywhere; }
.detail-hint { margin: var(--space-2-25) 0 0; color: var(--color-text-tertiary); font-size: var(--font-size-caption); line-height: 1.6; }
.detail-resources > h3 { margin-left: var(--space-0-5); }
.resource-summary { border: 1px solid var(--color-border-light); border-radius: var(--radius-sm); background: var(--color-bg-primary); }
.resource-summary + .resource-summary { margin-top: var(--space-2-25); }
.resource-heading, summary { padding: var(--space-3); display: flex; justify-content: space-between; align-items: center; gap: var(--space-2-5); color: var(--color-text-primary); font-size: var(--font-size-xs); }
summary { cursor: pointer; list-style: none; }
summary::-webkit-details-marker { display: none; }
summary > span:first-child::before { content: '›'; display: inline-block; width: var(--size-3); color: var(--color-text-tertiary); }
details[open] summary > span:first-child::before { transform: rotate(90deg); }
.resource-mode { color: var(--color-text-tertiary); font-size: var(--font-size-caption); white-space: nowrap; }
.resource-names { display: flex; flex-wrap: wrap; gap: var(--space-1-5); }
details .resource-names { padding: var(--space-2-5) var(--space-3) var(--space-3); border-top: 1px solid var(--color-border-lighter); }
.detail-diagnostics { margin: 0; padding-left: var(--space-4-5); font-size: var(--font-size-xs); color: var(--color-text-secondary); line-height: 1.7; }
.detail-actions { display: flex; justify-content: flex-end; padding-top: var(--space-4); flex-shrink: 0; }
@media (max-width: 780px) {
  .detail-layout { grid-template-columns: 1fr; grid-template-rows: minmax(0, 1fr) auto; gap: var(--space-3); }
  .detail-configuration { max-height: 28vh; }
}
</style>
