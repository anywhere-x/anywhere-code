import type { SubagentItem, SubagentModelMode, SubagentPermissionOption } from '../../api'
import { PERMISSION_GROUP_IDS } from '../../utils/permissionGroup'
import { thinkingNameLabel } from '../../utils/modelConfig'
import { translate } from '../../composables/useLocale'

const SUBAGENT_MODEL_CHOICES = ['automatic', 'inheritFixed'] as const satisfies readonly SubagentModelMode[]

export function subagentModelChoices() {
  return SUBAGENT_MODEL_CHOICES.map((value) => ({
    value,
    label: translate(`settings.subagents.modelMode.${value}`),
    description: translate(`settings.subagents.modelModeHint.${value}`),
  }))
}

/**
 * How a subagent declares a built-in resource relative to its parent (engine TL-37 / TL-38).
 *  - inherit: nothing is sent; the subagent inherits the parent's effective selection.
 *  - select:  an explicit list. For tools this is the exact set; for MCP services the exact service names.
 *  - exclude: tools only. The whole built-in set minus the listed tools, sent as pure "!Tool" exclusions.
 */
export type ResourceMode = 'inherit' | 'select' | 'exclude'
export interface ResourceChoice { mode: ResourceMode; names: string[] }
/** The engine's exclusion prefix on a built-in tool selection (TL-37). */
const TOOL_EXCLUSION_PREFIX = '!'

/** True when a stored tool selection is a pure-exclusion array (every entry is "!Tool"). */
export function isExclusionTools(tools: readonly string[]): boolean {
  return tools.length > 0 && tools.every((name) => name.startsWith(TOOL_EXCLUSION_PREFIX))
}

/** Restore the tool choice from a stored definition: exclusion, explicit selection or inheritance. */
export function readToolChoice(tools: readonly string[] | undefined): ResourceChoice {
  if (!tools?.length) return { mode: 'inherit', names: [] }
  if (isExclusionTools(tools)) return { mode: 'exclude', names: tools.map((name) => name.slice(TOOL_EXCLUSION_PREFIX.length)) }
  return { mode: 'select', names: [...tools] }
}

export interface SubagentDraft {
  name: string
  label: string
  description: string
  systemPrompt: string
  modelMode: SubagentModelMode
  modelId: string
  thinking: string
  permissionChoice: string
  originalPermission?: Record<string, unknown>
  permissionProblem: string
  tools: ResourceChoice
  skills: ResourceChoice
  /** MCP service selection (TL-38): inherit the parent's services, or name an exact set (possibly empty). */
  mcps: ResourceChoice
}

export function readSubagentModel(item: SubagentItem) {
  return {
    modelMode: item.model_mode,
    modelId: item.model_mode === 'fixed'
      ? item.model_selection?.model_id ?? (item.model_source === 'definition' ? `definition:${item.state_key}` : '')
      : '',
    thinking: item.model_mode === 'fixed' ? item.model_selection?.thinking ?? 'off' : 'off',
  }
}

/** Project only the public model name and explicitly declared thinking level for display. */
export function subagentDefinitionModelLabel(item: SubagentItem | null, modelId: string): string {
  if (!item || item.model_source !== 'definition' || modelId !== `definition:${item.state_key}`) return ''
  const { definition } = item
  const model = definition.model ?? definition.model_config?.model
  const thinking = definition.thinking_level ?? definition.model_config?.thinking_level
  const thinkingLabel = thinking ? translate('chat.model.thinkingAria', { name: thinkingNameLabel(thinking) }) : ''
  const summary = [model, thinkingLabel].filter(Boolean).join(' · ')
  return translate('settings.subagents.definitionModel', { model: summary || translate('settings.subagents.customModel') })
}

export function createSubagentDraft(item: SubagentItem | null): SubagentDraft {
  const definition = item?.definition
  const permission = definition?.permission ? JSON.parse(JSON.stringify(definition.permission)) : undefined
  // preset is a legal spelling (the engine expands it into fragments): keep it aligned with the backend validation list
  const unsupported = permission ? Object.keys(permission).filter((key) => !['preset', 'name', 'paths', 'rules', 'description'].includes(key)) : []
  const invalidPreset = permission?.preset !== undefined && !PERMISSION_GROUP_IDS.includes(permission.preset)
  const permissionProblem = invalidPreset ? translate('settings.subagents.errPresetName') : unsupported.length
    ? translate('settings.subagents.errUnsupportedFields', { fields: unsupported.join(translate('settings.nextItemSeparator')) })
    : item?.diagnostics?.filter((diagnostic) => diagnostic.field === 'permission' && diagnostic.code === 'invalid_field').map((diagnostic) => diagnostic.message).join(translate('settings.errorSeparator')) ?? ''
  return {
    name: item?.name ?? '', label: definition?.label ?? '', description: item?.description ?? '',
    systemPrompt: item?.system_prompt ?? '',
    ...(item ? readSubagentModel(item) : { modelMode: 'automatic', modelId: '', thinking: 'off' }),
    permissionChoice: permissionProblem ? '__invalid__' : permission ? '__custom__' : '',
    permissionProblem,
    originalPermission: permission,
    tools: readToolChoice(definition?.tools),
    // An absent skills field means that the subagent inherits the current skill catalog;
    // an explicit empty array means that it is deliberately restricted to no skills.
    skills: { mode: Array.isArray(definition?.skills) ? 'select' : 'inherit', names: [...(definition?.skills ?? [])] },
    // The service selection is an account-level setting; `inherit` sends nothing and lets the engine inherit.
    mcps: item?.mcp_mode === 'selected'
      ? { mode: 'select', names: [...(item.mcp_services ?? [])] }
      : { mode: 'inherit', names: [] },
  }
}

export function subagentDraftError(draft: SubagentDraft): string {
  if (!draft.name.trim()) return translate('settings.subagents.errName')
  if (!draft.description.trim()) return translate('settings.subagents.errDescription')
  if (!draft.systemPrompt.trim()) return translate('settings.subagents.errSystemPrompt')
  if (draft.modelMode === 'fixed' && !draft.modelId) return translate('settings.subagents.errFixedModel')
  if (draft.permissionChoice === '__invalid__') {
    return translate('settings.subagents.permissionRepickBare', { problem: draft.permissionProblem })
  }
  if (draft.tools.mode !== 'inherit' && draft.tools.mode !== 'select' && draft.tools.mode !== 'exclude') {
    return translate('settings.subagents.errToolsMode')
  }
  if (draft.mcps.mode !== 'inherit' && draft.mcps.mode !== 'select') {
    return translate('settings.subagents.errMcpsMode')
  }
  if (draft.skills.mode !== 'inherit' && draft.skills.mode !== 'select') {
    return translate('settings.subagents.errSkillsMode')
  }
  if (draft.tools.mode === 'select' && !draft.tools.names.length) {
    return translate('settings.subagents.errToolsEmpty')
  }
  // An exclusion that excludes nothing is indistinguishable from inheritance; make the user pick one explicitly.
  if (draft.tools.mode === 'exclude' && !draft.tools.names.length) {
    return translate('settings.subagents.errToolsExcludeEmpty')
  }
  return ''
}

/** The wire value of the tool selection: absent (inherit), an exact set, or a pure-exclusion array. */
export function toolSelectionPayload(tools: ResourceChoice): string[] | null {
  if (tools.mode === 'inherit') return null
  if (tools.mode === 'exclude') return tools.names.map((name) => `${TOOL_EXCLUSION_PREFIX}${name}`)
  return [...tools.names]
}

export function subagentDraftPayload(draft: SubagentDraft, permissions: readonly SubagentPermissionOption[] = []): Record<string, unknown> {
  const error = subagentDraftError(draft)
  if (error) throw new Error(error)
  let permission: Record<string, unknown> | null = null
  if (draft.permissionChoice === '__invalid__') {
    throw new Error(translate('settings.subagents.errPermissionInvalid'))
  }
  if (draft.permissionChoice === '__custom__') permission = draft.originalPermission ?? null
  else if (draft.permissionChoice) {
    const selected = permissions.find((option) => option.name === draft.permissionChoice)
    if (!selected) throw new Error(translate('settings.subagents.errPermissionGone'))
    permission = JSON.parse(JSON.stringify(selected.permission))
  }
  return {
    name: draft.name.trim(), label: draft.label.trim() || null, description: draft.description.trim(),
    system_prompt: draft.systemPrompt.trim(), permission,
    tools: toolSelectionPayload(draft.tools),
    // `mcps` is sent only for an explicit selection; omitting it keeps inheritance (TL-38). An empty list is sent
    // as [] on purpose: it means "no service at all" and must not collapse back into inheritance.
    ...(draft.mcps.mode === 'select' ? { mcps: [...draft.mcps.names] } : {}),
    ...(
      draft.skills.mode === 'select'
        ? { skills: [...draft.skills.names] }
        : {}
    ),
    model_mode: draft.modelMode,
    ...(draft.modelMode === 'fixed'
      ? (draft.modelId.startsWith('definition:') ? {} : { model_selection: { model_id: draft.modelId, thinking: draft.thinking } })
      : { model_selection: null }),
  }
}
