<template>
  <el-dialog
    :model-value="modelValue"
    :title="project ? $t('chat.project.edit') : $t('chat.project.create')"
    width="var(--size-140)"
    append-to-body
    class="pd-dialog"
    :close-on-click-modal="false"
    :close-on-press-escape="!busy"
    :show-close="!busy"
    @update:model-value="updateVisibility"
  >
    <div class="pd-body">
      <el-input
        :id="`${formId}-title`"
        v-model="title"
        class="pd-project-name"
        :aria-label="$t('chat.project.nameAria')"
        :placeholder="$t('chat.project.namePlaceholder')"
        maxlength="40"
        clearable
        :disabled="busy"
      >
        <template #prefix><el-icon><Folder /></el-icon></template>
      </el-input>

      <div class="pd-section">
        <span class="pd-field-label">{{ $t('chat.project.directories') }}</span>

        <div class="pd-directories">
          <section
            v-for="(row, index) in rows"
            :key="row.key"
            class="pd-row"
            :aria-label="$t('chat.project.workspaceNth', { n: index + 1 })"
          >
            <el-icon class="pd-folder" aria-hidden="true"><Folder /></el-icon>
            <el-input
              :id="`${formId}-${row.key}-name`"
              v-model="row.name"
              class="pd-name"
              :placeholder="directoryName(row.path)"
              :aria-label="$t('chat.project.workspaceNameNth', { n: index + 1 })"
              :title="row.path"
              :disabled="busy"
              maxlength="20"
            />
            <button
              type="button"
              class="pd-change pd-hover-action"
              :aria-label="$t('chat.project.changeDirectoryNth', { n: index + 1 })"
              :title="$t('chat.project.changeDirectoryAria', { path: row.path })"
              :disabled="busy || !pickerDeviceIds.includes(row.device_id)"
              @click="openPicker(index)"
            ><el-icon aria-hidden="true"><FolderOpened /></el-icon></button>
            <div class="pd-primary-slot">
              <span v-if="row.key === primaryKey" class="pd-primary" role="img" :aria-label="$t('chat.project.primaryWorkspace')" :title="$t('chat.project.primaryWorkspace')"><el-icon aria-hidden="true"><StarFilled /></el-icon></span>
              <button
                v-else
                type="button"
                class="pd-primary-action pd-hover-action"
                :aria-label="$t('chat.project.setPrimaryWorkspace')"
                :title="$t('chat.project.setPrimaryWorkspace')"
                :disabled="busy"
                @click="setPrimary(index)"
              ><el-icon aria-hidden="true"><Star /></el-icon></button>
            </div>
            <span class="pd-device-label" :title="deviceName(row.device_id)">
              <DeviceTypeIcon :type="deviceOptions.find((d) => d.device_id === row.device_id)?.type" />
              <span class="pd-device-name">{{ deviceName(row.device_id) }}</span>
              <span class="pd-status-dot" :class="`dot-${getDevicePresence(row.device_id)}`" role="img" :aria-label="$t(devicePresenceLabelKey(row.device_id))" :title="$t(devicePresenceLabelKey(row.device_id))" />
            </span>
            <button
              type="button"
              class="pd-remove"
              :disabled="busy"
              :aria-label="$t('chat.project.removeDirectoryAria', { n: index + 1 })"
              :title="$t('chat.project.removeDirectory')"
              @click="removeRow(index)"
            ><el-icon aria-hidden="true"><Close /></el-icon></button>
          </section>

          <button type="button" class="pd-add" :disabled="busy || !pickerDeviceIds.length" @click="addRow">
            <el-icon><FolderAdd /></el-icon>
            <span>{{ $t('chat.project.addDirectory') }}</span>
          </button>
        </div>
      </div>

      <p v-if="error" class="pd-error" role="alert">{{ error }}</p>
    </div>

    <template #footer>
      <div class="pd-footer">
        <el-button
          v-if="project"
          class="pd-delete"
          :loading="removing"
          :disabled="saving"
          @click="removeProject"
          >{{ $t('chat.project.removeProject') }}</el-button
        >
        <div class="pd-footer-actions">
          <el-button class="pd-cancel" :disabled="busy" @click="updateVisibility(false)"
            >{{ $t('common.cancel') }}</el-button
          >
          <el-button
            class="pd-save"
            type="primary"
            :loading="saving"
            :disabled="removing"
            @click="submit"
          >
            {{ project ? $t('common.save') : $t('chat.project.createAction') }}
          </el-button>
        </div>
      </div>
    </template>

    <el-dialog
      v-model="picking"
      :title="$t('chat.project.chooseDirectory')"
      width="var(--size-205)"
      append-to-body
      :close-on-click-modal="true"
    >
      <FilePicker
        v-if="picking"
        :device-id="pickerDeviceId"
        :model-value="pickerStartPath"
        :select-dir="true"
        :switchable="!rows[pickerIndex]?.id"
        :allowed-device-ids="pickerDeviceIds"
        @switch-device="switchPickerDevice"
        @confirm="onPathPicked"
        @cancel="picking = false"
        :resolve-workspace="store.getDeviceWorkspace"
        :resolve-workspace-root="store.getDeviceWorkspaceRoot"
      />
    </el-dialog>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, useId, watch } from 'vue'
import { Close, Folder, FolderAdd, FolderOpened, Star, StarFilled } from '../../icons/element'
import { getDevicePresence, devicePresenceLabelKey } from '../../caches/devices'
import { ElMessageBox } from 'element-plus/es/components/index.mjs'
import * as api from '../../api'
import type { ProjectItem } from '../../api'
import { useAppStore } from '../../stores/app'
import FilePicker from '../common/FilePicker.vue'
import DeviceTypeIcon from '../common/DeviceTypeIcon.vue'
import { t } from "../../composables/useLocale"
import { deviceDisplayName } from '../../utils/deviceDisplay'
import { isProductDeviceType } from '../../utils/productDevice'
import { onUserScopeReset } from '../../utils/userScope'
import { captureProjectScope, selectedProjectScopeKey, type ProjectScopeCapture } from '../../services/projectScope'

interface Row {
  /** Stable local key: new rows use the index, existing rows use the workspace id (used when diffing in edit mode). */
  key: string
  /** Workspace id already stored in the database (empty for a new row). */
  id?: string
  device_id: string
  path: string
  name: string
}

const props = withDefaults(
  defineProps<{
    modelValue: boolean
    /** Passing it means editing an existing project; omitting it means creating one. */
    project?: ProjectItem | null
  }>(),
  { project: null },
)

const emit = defineEmits<{
  'update:modelValue': [visible: boolean]
  saved: [project: ProjectItem, options: { primaryChanged: boolean }]
}>()

const store = useAppStore()
const title = ref('')
const rows = ref<Row[]>([])
const primaryKey = ref<string>()
const orderedRows = computed(() => {
  const primary = rows.value.find(row => row.key === primaryKey.value)
  return primary ? [primary, ...rows.value.filter(row => row !== primary)] : rows.value
})
const saving = ref(false)
const removing = ref(false)
const busy = computed(() => saving.value || removing.value)
const error = ref('')
const formId = useId()
const pickerIndex = ref(-1)
// Successful writes advance this baseline so retries do not repeat additions or removals.
const persistedProject = ref<ProjectItem | null>(null)
let initialPrimaryKey: string | undefined
let reconcileBeforeSave = false
let creationAnchor: { device_id: string; path: string } | null = null
let trackedWorkspaceIds = new Set<string>()
const pendingAdds = new Map<string, { device_id: string; path: string; knownIds: Set<string> }>()
let operationGeneration = 0
let dialogOrigin: ProjectScopeCapture | null = null
let alive = true
let seq = 0

function operation() {
  const origin = dialogOrigin
  if (!origin?.current()) return null
  const generation = ++operationGeneration
  const projectId = props.project?.id
  const current = () => alive && props.modelValue && generation === operationGeneration
    && origin.current() && projectId === props.project?.id
  const assertCurrent = () => {
    if (!current()) throw new DOMException('Project dialog changed, request aborted', 'AbortError')
  }
  return {
    origin,
    current,
    assertCurrent,
    async run<T>(action: () => Promise<T>): Promise<T> {
      assertCurrent()
      const result = await action()
      assertCurrent()
      return result
    },
  }
}

function retireDialog() {
  dialogOrigin = null
  reset()
  title.value = ''
  rows.value = []
  persistedProject.value = null
  if (props.modelValue) emit('update:modelValue', false)
}
const stopUserScope = onUserScopeReset(retireDialog)
watch(selectedProjectScopeKey, retireDialog, { flush: 'sync' })
onBeforeUnmount(() => { alive = false; operationGeneration++; stopUserScope() })

function updateVisibility(visible: boolean): void {
  if (!busy.value) emit('update:modelValue', visible)
}

function directoryName(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).at(-1) || path
}

function deviceName(deviceId: string): string {
  return deviceDisplayName(deviceOptions.value.find((item) => item.device_id === deviceId), deviceId)
}

async function removeProject(): Promise<void> {
  if (!props.project || busy.value || !props.modelValue) return
  const request = operation()
  if (!request) return
  const projectId = props.project.id
  removing.value = true
  error.value = ''
  try {
    try {
      await request.run(() => ElMessageBox.confirm(
        t('chat.project.removeConfirm', { name: props.project!.title }),
        t('chat.project.removeProject'),
        {
          confirmButtonText: t('chat.project.remove'),
          cancelButtonText: t('common.cancel'),
          type: 'warning',
        },
      ))
    } catch {
      return
    }
    await request.run(() => store.removeProject(projectId, request.origin))
    request.assertCurrent()
    emit('update:modelValue', false)
  } catch (err) {
    if (request.current()) error.value = err instanceof Error ? err.message : t('chat.project.removeFailed')
  } finally {
    if (request.current()) removing.value = false
  }
}

/** Enabled devices of the product catalogue (same source as the device menu). */
const deviceOptions = computed(() => {
  const seen = new Set<string>()
  const result: Array<{ device_id: string; name: string; type?: string; managed_by?: string }> = []
  for (const item of store.deviceCatalog) {
    if (seen.has(item.device_id)) continue
    seen.add(item.device_id)
    result.push(item)
  }
  for (const item of store.managedDevices) {
    if (!item.enabled || !isProductDeviceType(item.type)) continue
    if (seen.has(item.device_id)) continue
    seen.add(item.device_id)
    result.push(item)
  }
  return result
})

const pickerDeviceIds = computed(() => store.standaloneDeviceOptions.map(device => device.device_id))

function defaultDeviceId(): string {
  const preferred = store.currentDeviceId || store.defaultDeviceId || ''
  return pickerDeviceIds.value.includes(preferred) ? preferred : pickerDeviceIds.value[0] || ''
}

function newRow(overrides: Partial<Row> = {}): Row {
  seq += 1
  return {
    key: `row-${seq}`,
    device_id: defaultDeviceId(),
    path: '',
    ...overrides,
    name: overrides.name || directoryName(overrides.path || ''),
  }
}

function reset(): void {
  operationGeneration++
  pendingAdds.clear()
  title.value = props.project?.title || ''
  persistedProject.value = props.project
    ? { ...props.project, workspaces: (props.project.workspaces || []).map((workspace) => ({ ...workspace })) }
    : null
  rows.value = props.project
    ? [...(props.project.workspaces || [])].sort((a, b) => a.sort_order - b.sort_order).map((w) => ({
        key: w.id,
        id: w.id,
        device_id: w.device_id,
        path: w.path,
        name: w.name || directoryName(w.path),
      }))
    : []
  initialPrimaryKey = rows.value[0]?.key
  primaryKey.value = initialPrimaryKey
  reconcileBeforeSave = false
  creationAnchor = null
  trackedWorkspaceIds = new Set(rows.value.flatMap((row) => row.id ? [row.id] : []))
  saving.value = false
  removing.value = false
  error.value = ''
  pickerIndex.value = -1
}

function setPrimary(index: number): void {
  if (busy.value || !rows.value[index]) return
  primaryKey.value = rows.value[index]!.key
}

watch(
  () => [props.modelValue, props.project?.id] as const,
  ([visible]) => {
    dialogOrigin = visible ? captureProjectScope() : null
    reset()
    if (dialogOrigin) {
      store.loadProjects(dialogOrigin).catch(() => {})
      store.refreshDeviceStatus()
    }
  },
  { immediate: true, flush: 'sync' },
)

function addRow(): void {
  openPicker(rows.value.length)
}

function removeRow(index: number): void {
  if (busy.value) return
  rows.value = rows.value.filter((_, i) => i !== index)
  if (!rows.value.some(row => row.key === primaryKey.value)) primaryKey.value = rows.value[0]?.key
}

/** Directory picker: one open entry per row, with the index pointing back to that row. */
const picking = computed({
  get: () => pickerIndex.value >= 0 && pickerDeviceIds.value.includes(pickerDeviceId.value),
  set: (visible: boolean) => {
    if (!visible) pickerIndex.value = -1
  },
})
const pickerDeviceId = ref('local')
const pickerStartPath = computed(() => {
  const row = rows.value[pickerIndex.value]
  if (!row) return ''
  return row.device_id === pickerDeviceId.value ? row.path : ''
})

watch(pickerDeviceIds, ids => {
  if (pickerIndex.value >= 0 && !ids.includes(pickerDeviceId.value)) pickerIndex.value = -1
}, { flush: 'sync' })

function openPicker(index: number): void {
  if (busy.value) return
  const deviceId = rows.value[index]?.device_id || defaultDeviceId()
  if (!pickerDeviceIds.value.includes(deviceId)) return
  pickerDeviceId.value = deviceId
  pickerIndex.value = index
}

function switchPickerDevice(deviceId: string): void {
  if (!busy.value && picking.value && !rows.value[pickerIndex.value]?.id && pickerDeviceIds.value.includes(deviceId)) pickerDeviceId.value = deviceId
}

function onPathPicked(path: string): void {
  if (busy.value || !picking.value) return
  const row = rows.value[pickerIndex.value]
  if (row && path) {
    rows.value = rows.value.map((item, i) => (i === pickerIndex.value
      ? { ...item, path, device_id: item.id ? item.device_id : pickerDeviceId.value }
      : item))
  } else if (path) {
    rows.value = [...rows.value, newRow({ path, device_id: pickerDeviceId.value })]
    primaryKey.value ??= rows.value[0]?.key
  }
  pickerIndex.value = -1
}

function validate(): string {
  if (!rows.value.length && !props.project) return t('chat.project.needOneDirectory')
  const seen = new Set<string>()
  for (const [index, row] of rows.value.entries()) {
    if (!row.device_id) return t('chat.project.directoryNeedsDevice', { n: index + 1 })
    // A directory picked under another Engine is still a valid project reference.
    if (!row.id && !deviceOptions.value.some(device => device.device_id === row.device_id)) return t('chat.deviceBar.deviceUnavailable')
    if (!row.path.trim()) return t('chat.project.directoryNeedsPath', { n: index + 1 })
    const key = `${row.device_id}\u0000${normalizedPath(row.path)}`
    if (seen.has(key)) return t('chat.project.directoryDuplicated', { n: index + 1 })
    seen.add(key)
  }
  return ''
}

/** Match the service's path normalization when reconciling a write with a lost response. */
function normalizedPath(path: string): string {
  const value = path.trim().replace(/\\/g, '/')
  return value === '/' || /^[A-Za-z]:\/?$/.test(value) ? value : value.replace(/\/+$/, '')
}

function bindSavedRows(project: ProjectItem, reconciled = false): void {
  // Keep sent add intents even when the user removes or changes the draft after a lost ACK.
  for (const [key, intent] of pendingAdds) {
    const workspace = project.workspaces.find((item) => !intent.knownIds.has(item.id)
      && item.device_id === intent.device_id && normalizedPath(item.path) === normalizedPath(intent.path))
    if (workspace) {
      trackedWorkspaceIds.add(workspace.id)
      const row = rows.value.find((item) => item.key === key)
      if (row && row.device_id === workspace.device_id) row.id = workspace.id
      pendingAdds.delete(key)
    } else if (reconciled) {
      pendingAdds.delete(key)
    }
  }
  const bound = new Set(rows.value.flatMap((row) => row.id ? [row.id] : []))
  for (const row of rows.value) {
    if (row.id) continue
    const workspace = project.workspaces.find((item) => !bound.has(item.id)
      && item.device_id === row.device_id && normalizedPath(item.path) === normalizedPath(row.path))
    if (workspace) {
      row.id = workspace.id
      bound.add(workspace.id)
      trackedWorkspaceIds.add(workspace.id)
    }
  }
}

async function submit(): Promise<void> {
  if (busy.value || picking.value || !props.modelValue) return
  error.value = validate()
  if (error.value) return
  const request = operation()
  if (!request) return
  saving.value = true
  try {
    if (reconcileBeforeSave) {
      const { items } = await request.run(() => api.projects.list())
      const current = persistedProject.value
        ? items.find((item) => item.id === persistedProject.value!.id)
        : items.find((item) => creationAnchor && item.workspaces.some((workspace) =>
          workspace.device_id === creationAnchor!.device_id
          && normalizedPath(workspace.path) === normalizedPath(creationAnchor!.path)))
      if (persistedProject.value && !current) throw new Error(t('chat.project.saveUnconfirmed'))
      if (current) {
        persistedProject.value = current
        bindSavedRows(current, true)
      } else {
        pendingAdds.clear()
      }
      reconcileBeforeSave = false
    }
    if (!persistedProject.value) {
      const payload = orderedRows.value.map((row) => ({ device_id: row.device_id, path: row.path.trim(), name: row.name.trim() }))
      creationAnchor = payload[0]!
      for (const row of rows.value) pendingAdds.set(row.key, { device_id: row.device_id, path: row.path, knownIds: new Set() })
      persistedProject.value = await request.run(() => api.projects.create({
        ...(title.value.trim() ? { title: title.value.trim() } : {}),
        workspaces: payload,
      }))
      bindSavedRows(persistedProject.value)
    }
    const projectId = persistedProject.value.id
    let keptIds = new Set(rows.value.flatMap((row) => row.id ? [row.id] : []))
    const desiredPaths = new Set(rows.value.map((row) => `${row.device_id}\u0000${normalizedPath(row.path)}`))
    // Release only paths that the final draft reuses before additions or path changes claim
    // them; the database enforces per-project (device,path) uniqueness per request.
    for (const workspace of [...persistedProject.value.workspaces]) {
      const location = `${workspace.device_id}\u0000${normalizedPath(workspace.path)}`
      if (trackedWorkspaceIds.has(workspace.id) && !keptIds.has(workspace.id)
          && desiredPaths.has(location)) {
        await request.run(() => api.projects.removeWorkspace(projectId, workspace.id))
        persistedProject.value = { ...persistedProject.value,
          workspaces: persistedProject.value.workspaces.filter((item) => item.id !== workspace.id) }
        trackedWorkspaceIds.delete(workspace.id)
      }
    }
    for (const row of rows.value) {
      if (row.id) continue
      pendingAdds.set(row.key, { device_id: row.device_id, path: row.path,
        knownIds: new Set(persistedProject.value.workspaces.map((workspace) => workspace.id)) })
      persistedProject.value = await request.run(() => api.projects.addWorkspace(projectId, {
        device_id: row.device_id, path: row.path.trim(), name: row.name.trim(),
      }))
      bindSavedRows(persistedProject.value)
      if (!row.id) throw new Error(t('chat.project.saveUnconfirmed'))
    }
    keptIds = new Set(rows.value.flatMap((row) => row.id ? [row.id] : []))
    // A create can reuse an existing project. Preserve its undisplayed directories after the draft.
    const extras = persistedProject.value.workspaces.filter((workspace) => !trackedWorkspaceIds.has(workspace.id) && !keptIds.has(workspace.id))
    const desiredIds = [...orderedRows.value.map((row) => row.id!), ...extras.map((workspace) => workspace.id)]
    for (const [index, id] of desiredIds.entries()) {
      const before = persistedProject.value.workspaces.find((workspace) => workspace.id === id)
      const row = rows.value.find((item) => item.id === id)
      if (!before || (row && before.device_id !== row.device_id)) throw new Error(t('chat.project.saveUnconfirmed'))
      if (before.sort_order !== index + 1 || (row && (before.name !== row.name.trim() || normalizedPath(before.path) !== normalizedPath(row.path)))) {
        persistedProject.value = await request.run(() => api.projects.updateWorkspace(projectId, id, {
          ...(row ? { name: row.name.trim(), path: row.path.trim() } : {}), sort_order: index + 1,
        }))
      }
    }
    for (const workspace of [...persistedProject.value.workspaces]) {
      if (trackedWorkspaceIds.has(workspace.id) && !keptIds.has(workspace.id)) {
        await request.run(() => api.projects.removeWorkspace(projectId, workspace.id))
        persistedProject.value = { ...persistedProject.value,
          workspaces: persistedProject.value.workspaces.filter((item) => item.id !== workspace.id) }
        trackedWorkspaceIds.delete(workspace.id)
      }
    }
    if (title.value.trim() && title.value.trim() !== persistedProject.value.title) {
      persistedProject.value = await request.run(() => api.projects.update(projectId, { title: title.value.trim() }))
    }
    const refreshed = await request.run(() => api.projects.list())
    const saved = refreshed.items.find((item) => item.id === projectId)
    if (!saved || saved.workspaces.length !== desiredIds.length || saved.workspaces.some((workspace, index) =>
      workspace.id !== desiredIds[index] || workspace.sort_order !== index + 1)
      || rows.value.some((row) => !saved.workspaces.some((workspace) =>
        workspace.id === row.id && workspace.device_id === row.device_id
        && normalizedPath(workspace.path) === normalizedPath(row.path) && workspace.name === row.name.trim()))) {
      throw new Error(t('chat.project.saveUnconfirmed'))
    }
    persistedProject.value = saved
    await request.run(() => store.loadProjects(request.origin, true))
    request.assertCurrent()
    emit('saved', saved, { primaryChanged: !props.project || orderedRows.value[0]?.id !== initialPrimaryKey })
    if (request.current()) emit('update:modelValue', false)
  } catch (err) {
    if (request.current()) {
      reconcileBeforeSave = true
      error.value = err instanceof Error ? err.message : t('chat.project.saveFailed')
    }
  } finally {
    if (request.current()) saving.value = false
  }
}
</script>

<style scoped>
:global(.pd-dialog.el-dialog) {
  max-width: calc(100vw - var(--size-8));
  padding: var(--space-6);
  border-radius: var(--radius-lg);
  background: var(--color-bg-secondary);
  --el-dialog-title-font-size: var(--size-5);
}
:global(.pd-dialog .el-dialog__header) {
  padding-bottom: var(--space-4-5);
}
:global(.pd-dialog .el-dialog__title) {
  font-weight: 600;
}
:global(.pd-dialog .el-dialog__footer) {
  padding-top: var(--space-5-5);
}
.pd-body {
  display: flex;
  flex-direction: column;
  gap: var(--space-4);
}
.pd-project-name,
.pd-name {
  width: 100%;
  min-width: 0;
}
.pd-project-name :deep(.el-input__wrapper),
.pd-name :deep(.el-input__wrapper) {
  min-height: var(--size-10-5);
  padding: 0 var(--space-3);
  border-radius: var(--radius-compact);
  background: transparent;
  box-shadow: 0 0 0 1px var(--color-border) inset;
}
.pd-project-name :deep(.el-input__wrapper:hover),
.pd-name :deep(.el-input__wrapper:hover) {
  box-shadow: 0 0 0 1px var(--color-border) inset;
}
.pd-project-name :deep(.el-input__wrapper.is-focus),
.pd-name :deep(.el-input__wrapper.is-focus) {
  box-shadow: 0 0 0 1px var(--color-text-tertiary) inset;
  outline: none;
}
.pd-field-label {
  font-size: var(--font-size-sm);
  font-weight: 500;
  color: var(--color-text-secondary);
}
.pd-section {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: var(--space-2-5);
}
.pd-directories {
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  overflow: hidden;
}
.pd-row {
  display: flex;
  align-items: center;
  gap: var(--space-1-5);
  min-width: 0;
  min-height: var(--size-13-5);
  padding: var(--space-1-5) var(--space-3);
  border-bottom: 1px solid var(--color-border-light);
}
.pd-row:hover, .pd-row:focus-within { background: var(--color-bg-hover); }
.pd-folder { flex: none; color: var(--color-text-tertiary); font-size: var(--font-size-lg); }
.pd-name { flex: 1 1 80px; min-width: 48px; width: 0; }
.pd-name :deep(.el-input__wrapper) {
  min-height: var(--size-8);
  padding-inline: var(--space-1);
  background: transparent;
  box-shadow: none;
}
.pd-name :deep(.el-input__wrapper:hover) { box-shadow: 0 0 0 1px var(--color-border) inset; }
.pd-name :deep(.el-input__wrapper.is-focus) {
  box-shadow: 0 0 0 1px var(--color-text-tertiary) inset;
  outline: none;
}
.pd-name :deep(.el-input__inner) { font-size: var(--font-size-sm); }
.pd-device-label {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  flex: 0 1 auto;
  max-width: var(--size-28);
  min-width: 0;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-xs);
  white-space: nowrap;
}
.pd-device-label > svg { flex: none; width: 1em; height: 1em; }
.pd-device-name { overflow: hidden; text-overflow: ellipsis; }
.pd-status-dot { flex: none; width: 5px; height: 5px; border-radius: 50%; background: var(--color-text-tertiary); }
.pd-status-dot.dot-online, .pd-status-dot.dot-enabled { background: var(--color-success); }
.pd-status-dot.dot-unreachable, .pd-status-dot.dot-error { background: var(--color-warning); }
.pd-status-dot.dot-unknown, .pd-status-dot.dot-loading { opacity: .5; }
.pd-primary-slot { display: flex; flex: none; align-items: center; justify-content: flex-end; }
.pd-primary, .pd-primary-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: var(--size-7);
  height: var(--size-7);
  padding: 0;
  border: 0;
  border-radius: var(--radius-sm);
  color: var(--color-text-secondary);
  font-size: var(--font-size-md);
}
.pd-primary { color: var(--color-text-tertiary); }
.pd-hover-action, .pd-remove {
  min-height: var(--size-7);
  border: 0;
  border-radius: var(--radius-compact);
  background: transparent;
  color: var(--color-text-secondary);
  font: inherit;
  font-size: var(--font-size-xs);
  cursor: pointer;
}
.pd-change { flex: none; display: inline-flex; align-items: center; justify-content: center; width: var(--size-7); padding: 0; font-size: var(--font-size-md); }
.pd-primary-action { background: transparent; font-size: var(--font-size-md); }
.pd-hover-action { opacity: 0; pointer-events: none; }
.pd-row:hover .pd-hover-action, .pd-row:focus-within .pd-hover-action { opacity: 1; pointer-events: auto; }
.pd-hover-action:hover:not(:disabled), .pd-remove:hover:not(:disabled) { color: var(--color-text-primary); background: var(--color-bg-active); }
.pd-remove { flex: none; display: inline-flex; align-items: center; justify-content: center; width: var(--size-6); padding: 0; font-size: var(--font-size-md); }
.pd-hover-action:disabled, .pd-remove:disabled, .pd-add:disabled { opacity: .45; cursor: not-allowed; }
@media (hover: none) { .pd-hover-action { opacity: 1; pointer-events: auto; } }
.pd-add {
  display: flex;
  align-items: center;
  gap: var(--space-2-5);
  width: 100%;
  min-height: var(--size-12);
  padding: 0 var(--space-4-5);
  border: 0;
  background: transparent;
  color: var(--color-text-primary);
  font-size: var(--font-size-md);
  cursor: pointer;
  text-align: left;
}
.pd-add .el-icon {
  font-size: var(--font-size-xl);
  color: var(--color-text-tertiary);
}
.pd-add:hover:not(:disabled) {
  background: var(--color-bg-hover);
}
.pd-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-3);
}
.pd-footer-actions {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  margin-left: auto;
}
.pd-footer .el-button {
  margin: 0;
  border-radius: var(--radius-medium);
  height: var(--size-8-5);
}
.pd-delete.el-button {
  padding: 0 var(--space-3);
  border-color: transparent;
  background: color-mix(in srgb, var(--color-danger) 12%, transparent);
  color: var(--color-danger);
}
.pd-cancel.el-button {
  border-color: transparent;
  background: transparent;
  color: var(--color-text-secondary);
}
.pd-save.el-button {
  min-width: var(--size-17-5);
  border-color: transparent;
  background: var(--color-text-primary);
  color: var(--color-bg-primary);
}
.pd-save.el-button:hover {
  opacity: 0.85;
}
.pd-error {
  margin: 0;
  color: var(--color-danger);
  font-size: var(--font-size-sm);
}
.pd-hover-action:focus-visible,
.pd-remove:focus-visible,
.pd-add:focus-visible {
  outline: 2px solid var(--color-border-focus);
  outline-offset: 2px;
}
@media (max-width: 480px) {
  :global(.pd-dialog.el-dialog) {
    max-width: calc(100vw - var(--size-4));
    padding: var(--space-4);
  }
  .pd-row { padding-inline: var(--space-1-5); gap: var(--space-1); }
  .pd-name { min-width: 0; }
  .pd-device-label { max-width: var(--size-18); }
  .pd-hover-action { opacity: 1; pointer-events: auto; }
  .pd-footer,
  .pd-footer-actions {
    flex-wrap: wrap;
    gap: var(--space-2);
  }
  .pd-delete.el-button {
    padding: 0 var(--space-2);
  }
}
</style>
