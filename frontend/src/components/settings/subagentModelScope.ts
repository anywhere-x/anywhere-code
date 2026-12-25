import { computed, ref, shallowRef } from 'vue'
import type { SubagentModelScope } from '../../../../contracts/subagent-model-scope'
import { onUserScopeReset } from '../../utils/userScope'

interface ScopeDependencies {
  ownerVersion: () => number
  hasOwner: () => boolean
  getScope: (signal: AbortSignal) => Promise<SubagentModelScope>
  saveScope: (scope: SubagentModelScope, signal: AbortSignal) => Promise<SubagentModelScope>
  getModels: (force?: boolean) => Promise<unknown>
  availableIds: () => ReadonlySet<string>
  isMissingModelError: (error: unknown) => boolean
}

export function createSubagentModelScope(deps: ScopeDependencies) {
  const scope = shallowRef<SubagentModelScope>()
  const rememberedIds = ref<string[]>([])
  const loading = ref(false)
  const loadError = ref(false)
  const modelsLoading = ref(false)
  const modelsError = ref(false)
  const saveStatus = ref<'idle' | 'saving' | 'saved' | 'error'>('idle')
  const selectedIds = computed(() => {
    const available = deps.availableIds()
    return new Set(rememberedIds.value.filter(id => available.has(id)))
  })
  let ownerVersion: number | undefined
  let request: AbortController | undefined
  let modelLoadId = 0
  let needsSave = false

  function isCurrent(active: AbortController) {
    return !active.signal.aborted && ownerVersion === deps.ownerVersion()
  }

  async function loadModels(force = false) {
    const version = deps.ownerVersion()
    if (ownerVersion !== version || !deps.hasOwner() || (modelsLoading.value && !force)) return false
    const id = ++modelLoadId
    const isCurrentLoad = () => id === modelLoadId && version === deps.ownerVersion()
    modelsLoading.value = true
    modelsError.value = false
    try {
      await deps.getModels(force)
      return isCurrentLoad()
    } catch {
      if (isCurrentLoad()) modelsError.value = true
      return false
    } finally {
      if (isCurrentLoad()) modelsLoading.value = false
    }
  }

  function reset() {
    request?.abort()
    request = undefined
    ownerVersion = deps.ownerVersion()
    scope.value = undefined
    rememberedIds.value = []
    needsSave = false
    loading.value = false
    loadError.value = false
    modelsLoading.value = false
    modelsError.value = false
    saveStatus.value = 'idle'
  }

  async function load() {
    if (ownerVersion !== deps.ownerVersion()) reset()
    if (!deps.hasOwner()) return
    if (loading.value || saveStatus.value === 'saving' || saveStatus.value === 'error') return
    void loadModels()

    const active = new AbortController()
    request = active
    loading.value = true
    loadError.value = false
    saveStatus.value = 'idle'
    try {
      const saved = await deps.getScope(active.signal)
      if (!isCurrent(active)) return
      scope.value = saved
      if (saved.mode === 'selected') rememberedIds.value = saved.model_ids
    } catch {
      if (isCurrent(active)) loadError.value = true
    } finally {
      if (isCurrent(active)) loading.value = false
    }
  }

  async function save() {
    if (!scope.value || loading.value || ownerVersion !== deps.ownerVersion()) return
    needsSave = true
    if (saveStatus.value === 'saving') return

    const active = new AbortController()
    request = active
    saveStatus.value = 'saving'
    while (needsSave && isCurrent(active)) {
      needsSave = false
      const sent: SubagentModelScope | undefined = scope.value
      if (!sent) return
      try {
        let saved: SubagentModelScope
        try {
          saved = await deps.saveScope(sent, active.signal)
        } catch (error) {
          if (!isCurrent(active) || sent.mode !== 'selected' || !deps.isMissingModelError(error)) throw error
          if (!await loadModels(true)) throw error
          if (!isCurrent(active)) return
          const available = deps.availableIds()
          if (needsSave) {
            // Apply the refreshed directory to the most recent edit on the next pass.
            if (scope.value.mode === 'selected') scope.value = { mode: 'selected', model_ids: [...selectedIds.value] }
            continue
          }
          const modelIds: string[] = sent.model_ids.filter(id => available.has(id))
          if (modelIds.length === sent.model_ids.length) throw error
          rememberedIds.value = modelIds
          const repairedScope: SubagentModelScope = { mode: 'selected', model_ids: modelIds }
          scope.value = repairedScope
          saved = await deps.saveScope(repairedScope, active.signal)
        }
        if (!isCurrent(active)) return
        if (!needsSave) {
          scope.value = saved
          if (saved.mode === 'selected') rememberedIds.value = saved.model_ids
        }
      } catch {
        if (!isCurrent(active)) return
        if (!needsSave) {
          saveStatus.value = 'error'
          return
        }
      }
    }
    if (isCurrent(active)) saveStatus.value = 'saved'
  }

  function setMode(mode: SubagentModelScope['mode']) {
    if (!scope.value || scope.value.mode === mode || loading.value) return
    const modelIds = modelsLoading.value || modelsError.value ? [...rememberedIds.value] : [...selectedIds.value]
    scope.value = mode === 'all' ? { mode } : { mode, model_ids: modelIds }
    void save()
  }

  function selectModels(modelIds: readonly string[], checked: boolean) {
    if (scope.value?.mode !== 'selected' || loading.value) return
    const available = deps.availableIds()
    const ids = new Set(selectedIds.value)
    const previousSize = ids.size
    for (const id of modelIds) {
      if (checked && available.has(id)) ids.add(id)
      else if (!checked) ids.delete(id)
    }
    if (ids.size === previousSize) return
    rememberedIds.value = [...ids]
    scope.value = { mode: 'selected', model_ids: rememberedIds.value }
    void save()
  }

  return { scope, loading, loadError, modelsLoading, modelsError, saveStatus, selectedIds, load, loadModels, save, setMode, selectModels, reset }
}

// Keep in-flight saves alive across settings tabs, but abort them on account changes.
let accountScope: ReturnType<typeof createSubagentModelScope> | undefined
export function useSubagentModelScope(deps: ScopeDependencies) {
  if (!accountScope) {
    accountScope = createSubagentModelScope(deps)
    onUserScopeReset(accountScope.reset)
  }
  return accountScope
}
