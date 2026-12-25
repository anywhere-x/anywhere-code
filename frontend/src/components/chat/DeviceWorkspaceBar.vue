<template>
  <div class="device-workspace-bar" :class="{ 'device-workspace-bar--entry': props.variant === 'entry' }">
    <span v-if="props.readOnly" class="dw-chip dw-directory-chip is-static" :title="controlledDirectoryPath">
      <el-icon class="dw-chip-icon" aria-hidden="true"><FolderOpened /></el-icon>
      <span class="dw-chip-label">{{ controlledDirectoryLabel }}</span>
    </span>
    <template v-else-if="props.controlledWorkspace">
      <el-popover
        v-model:visible="controlledDirectoryOpen"
        placement="bottom-start"
        :width="360"
        trigger="click"
        popper-class="dw-picker-popper"
        :hide-after="0"
        :show-arrow="false"
        :disabled="props.loading"
      >
        <template #reference>
          <button
            type="button"
            class="dw-chip dw-directory-chip"
            :class="{ open: controlledDirectoryOpen }"
            :disabled="props.loading"
            :aria-label="$t('chat.deviceBar.switchDirectoryAria', { name: controlledDirectoryLabel })"
            :aria-expanded="controlledDirectoryOpen"
            aria-haspopup="dialog"
            :title="controlledDirectoryPath"
          >
            <el-icon class="dw-chip-icon"><FolderOpened /></el-icon>
            <span class="dw-chip-label">{{ controlledDirectoryLabel }}</span>
            <span class="dw-status-dot" :class="statusDotClass(controlledDeviceId)" :title="statusDotTitle(controlledDeviceId)" />
            <el-icon class="dw-caret"><ArrowDown /></el-icon>
          </button>
        </template>
        <section class="dw-menu" role="dialog" :aria-label="$t('chat.deviceBar.switchDirectory')">
          <h3 class="dw-menu-header">{{ $t('chat.deviceBar.switchWorkspaceTitle') }}</h3>
          <div class="dw-options dw-directory-options" :aria-label="$t('chat.deviceBar.directoryList')">
            <button
              v-for="workspace in props.workspaceBindings"
              :key="workspace.id"
              type="button"
              class="dw-option dw-directory-option"
              :class="{ active: workspace.id === props.activeWorkspaceId }"
              :aria-pressed="workspace.id === props.activeWorkspaceId"
              :title="workspace.path"
              :disabled="directoryUnavailable(workspace.device_id || '')"
              @click="chooseControlledWorkspace(workspace)"
            >
              <span class="dw-directory-heading">
                <span class="dw-device-tag" :title="`${deviceName(workspace.device_id || '')} · ${statusDotTitle(workspace.device_id || '')}`">
                  <DeviceTypeIcon :type="deviceType(workspace.device_id || '')" />
                  <span class="dw-device-name">{{ deviceName(workspace.device_id || '') }}</span>
                  <span class="dw-status-dot" :class="statusDotClass(workspace.device_id || '')" role="img" :aria-label="statusDotTitle(workspace.device_id || '')" :title="statusDotTitle(workspace.device_id || '')" />
                </span>
                <span class="dw-option-name">{{ workspace.name || workspaceBasename(workspace.path) }}</span>
              </span>
              <span class="dw-option-path" dir="rtl" :title="workspace.path"><span class="dw-path-text" dir="ltr">{{ workspace.path }}</span></span>
            </button>
            <div v-if="!props.workspaceBindings.length" class="dw-empty">{{ $t('chat.deviceBar.noSwitchableDirectories') }}</div>
          </div>
        </section>
      </el-popover>
    </template>
    <template v-else>
    <!-- Project chip: switchable on the home page (the initial choice for a new session); read-only
         on the conversation page (lockProject) — the session-project binding is fixed on entry and
         cannot be switched afterwards, so it only shows the current association. -->
    <el-popover
      v-if="!props.lockProject && !props.hideProject"
      v-model:visible="showProjectMenu"
      placement="bottom-start"
      :width="280"
      trigger="click"
      popper-class="dw-picker-popper"
      :hide-after="0"
      :show-arrow="false"
      :disabled="props.loading"
      @before-enter="onProjectMenuOpen"
    >
      <template #reference>
        <button
          ref="projectTrigger"
          type="button"
          class="dw-chip dw-project-chip"
          :class="{ open: showProjectMenu }"
          :disabled="props.loading"
          :aria-label="$t('chat.deviceBar.chooseProjectAria', { name: projectLabel })"
          :aria-expanded="showProjectMenu"
          aria-haspopup="dialog"
          :title="projectLabel"
          @keydown.esc.stop.prevent="closeMenus('project')"
        >
          <el-icon class="dw-chip-icon"><Folder /></el-icon>
          <span class="dw-chip-label">{{ projectLabel }}</span>
          <span
            v-if="isSessionIndependent && !props.loading"
            class="dw-status-dot"
            :class="statusDotClass(store.currentDeviceId)"
            :title="statusDotTitle(store.currentDeviceId)"
          ></span>
          <el-icon class="dw-caret"><ArrowDown /></el-icon>
        </button>
      </template>
      <section
        class="dw-menu dw-project-menu"
        role="dialog"
        :aria-label="$t('chat.deviceBar.chooseProject')"
        @keydown.esc.stop.prevent="closeMenus('project')"
      >
        <h3 class="dw-menu-header">{{ $t('chat.deviceBar.switchProjectTitle') }}</h3>
        <div class="dw-standalone-row" :class="{ active: isSessionIndependent }">
          <el-popover
            v-model:visible="showDeviceMenu"
            placement="right-start"
            :width="260"
            trigger="click"
            popper-class="dw-picker-popper"
            :hide-after="0"
            :show-arrow="false"
            @before-enter="loadStandaloneDevices"
          >
            <template #reference>
              <button
                type="button"
                class="dw-standalone-device"
                :class="{ open: showDeviceMenu }"
                :aria-label="$t('chat.deviceBar.chooseDeviceAria', { name: standaloneDeviceName })"
                :aria-expanded="showDeviceMenu"
                aria-haspopup="dialog"
                @keydown.esc.stop.prevent="showDeviceMenu = false"
              >
                <DeviceTypeIcon class="dw-option-icon" :type="deviceType(store.standaloneDeviceId)" />
                <span class="dw-standalone-device-name">{{ standaloneDeviceName }}</span>
                <span class="dw-device-indicator" aria-hidden="true">
                  <span class="dw-status-dot" :class="statusDotClass(store.standaloneDeviceId)" />
                  <el-icon class="dw-caret"><ArrowDown /></el-icon>
                </span>
              </button>
            </template>
            <section class="dw-menu" role="dialog" :aria-label="$t('chat.deviceBar.chooseDevice')" @keydown.esc.stop.prevent="showDeviceMenu = false">
              <div v-if="devicesError" class="dw-feedback" role="alert">
                <span>{{ devicesError }}</span>
                <button type="button" class="dw-text-action" @click="loadStandaloneDevices">{{ $t('common.retry') }}</button>
              </div>
              <div v-if="devicesLoading" class="dw-empty" role="status">{{ $t('chat.deviceBar.loading') }}</div>
              <div v-else-if="!store.standaloneDeviceOptions.length" class="dw-empty">{{ $t('chat.deviceBar.noCompatibleDevices') }}</div>
              <div class="dw-options dw-device-options">
                <button
                  v-for="device in store.standaloneDeviceOptions"
                  :key="device.device_id"
                  type="button"
                  class="dw-option"
                  :class="{ active: device.device_id === store.standaloneDeviceId }"
                  :aria-pressed="device.device_id === store.standaloneDeviceId"
                  :disabled="isEngineDeviceUnavailable(device.device_id)"
                  @click="pickStandaloneDevice(device.device_id)"
                >
                  <DeviceTypeIcon class="dw-option-icon" :type="deviceType(device.device_id)" />
                  <span class="dw-option-copy">
                    <span class="dw-option-name">{{ deviceName(device.device_id) }}</span>
                    <span v-if="isEngineDeviceUnavailable(device.device_id)" class="dw-option-detail">{{ statusDotTitle(device.device_id) }}</span>
                  </span>
                  <span class="dw-status-dot" :class="statusDotClass(device.device_id)" role="img" :aria-label="statusDotTitle(device.device_id)" :title="statusDotTitle(device.device_id)" />
                </button>
              </div>
            </section>
          </el-popover>
          <button
            type="button"
            class="dw-option dw-standalone-choice"
            :class="{ active: isSessionIndependent }"
            :aria-pressed="isSessionIndependent"
            :aria-label="standaloneLabel"
            :disabled="!standaloneDeviceAvailable"
            @click="clearWorkspace"
          >
            <span class="dw-option-name">{{ $t('chat.deviceBar.standaloneWorkspace') }}</span>
          </button>
        </div>
        <div v-if="projectError" class="dw-feedback" role="alert">
          <span>{{ projectError }}</span>
          <button type="button" class="dw-text-action" @click="loadProjects">{{ $t('common.retry') }}</button>
        </div>
        <div v-if="projectsLoading && !projectList.length" class="dw-empty" role="status">
          {{ $t('chat.deviceBar.loadingProjects') }}
        </div>
        <div v-else-if="!projectList.length && !projectError" class="dw-empty">
          {{ $t('chat.deviceBar.noProjects') }}
        </div>
        <div class="dw-options" :aria-label="$t('chat.deviceBar.projectList')">
          <div
            v-for="project in projectList"
            :key="project.id"
            class="dw-project-row"
            :class="{ active: currentProject?.id === project.id && !isSessionIndependent }"
          >
            <button
              type="button"
              class="dw-option"
              :class="{ active: currentProject?.id === project.id && !isSessionIndependent }"
              :aria-pressed="currentProject?.id === project.id && !isSessionIndependent"
              :disabled="!canPickProject(project)"
              :title="project.title"
              @click="pickProject(project)"
            >
              <el-icon class="dw-option-icon"><Folder /></el-icon>
              <span class="dw-option-copy">
                <span class="dw-option-name">{{ project.title }}</span>
                <span v-if="!canPickProject(project)" class="dw-option-detail">{{ $t(props.variant === 'entry' ? 'chat.deviceBar.primaryDirectoryUnavailable' : 'chat.deviceBar.noCompatibleDirectories') }}</span>
              </span>
              <span class="dw-project-count">{{ $t('chat.deviceBar.directoryCount', { n: project.workspaces?.length || 0 }) }}</span>
            </button>
            <button
              type="button"
              class="dw-edit"
              :aria-label="$t('chat.deviceBar.editProjectAria', { name: project.title })"
              :title="$t('chat.deviceBar.editProject')"
              @click="openProjectDialog(project)"
            >
              <el-icon><Edit /></el-icon>
            </button>
          </div>
        </div>
        <div class="dw-menu-footer">
          <button type="button" class="dw-footer-action" @click="openProjectDialog(null)">
            <el-icon><Plus /></el-icon>
            <span>{{ $t('chat.deviceBar.newProject') }}</span>
          </button>
        </div>
      </section>
    </el-popover>
    <button
      v-else-if="!props.hideProject || isSessionIndependent"
      type="button"
      class="dw-chip dw-project-chip is-static"
      :disabled="props.loading"
      :aria-label="$t('chat.deviceBar.currentProjectAria', { name: projectLabel })"
      :title="projectLabel"
    >
      <el-icon class="dw-chip-icon"><Folder /></el-icon>
      <span class="dw-chip-label">{{ projectLabel }}</span>
      <span
        v-if="isSessionIndependent && !props.loading"
        class="dw-status-dot"
        :class="statusDotClass(store.currentDeviceId)"
        :title="statusDotTitle(store.currentDeviceId)"
      ></span>
    </button>

    <template v-if="props.variant !== 'entry' && !props.loading && !isSessionIndependent">
      <span v-if="!props.hideProject" class="dw-chip-divider" aria-hidden="true"></span>
      <el-popover
        v-model:visible="showDirectoryMenu"
        placement="bottom-start"
        :width="360"
        trigger="click"
        popper-class="dw-picker-popper"
        :hide-after="0"
        :show-arrow="false"
        @before-enter="onDirectoryMenuOpen"
      >
        <template #reference>
          <button
            ref="directoryTrigger"
            type="button"
            class="dw-chip dw-directory-chip"
            :class="{ open: showDirectoryMenu }"
            :aria-label="$t('chat.deviceBar.switchDirectoryAria', { name: directoryDisplay.label })"
            :aria-expanded="showDirectoryMenu"
            aria-haspopup="dialog"
            :title="`${directoryDisplay.deviceName} · ${directoryDisplay.path}`"
            @keydown.esc.stop.prevent="closeMenus('directory')"
          >
            <el-icon class="dw-chip-icon"><FolderOpened /></el-icon>
            <span class="dw-chip-label">{{ directoryDisplay.label }}</span>
            <span
              class="dw-status-dot"
              :class="statusDotClass(directoryDisplay.deviceId)"
              :title="`${directoryDisplay.deviceName} · ${statusDotTitle(directoryDisplay.deviceId)}`"
            ></span>
            <el-icon class="dw-caret"><ArrowDown /></el-icon>
          </button>
        </template>
        <section
          class="dw-menu"
          role="dialog"
          :aria-label="$t('chat.deviceBar.switchDirectory')"
          @keydown.esc.stop.prevent="closeMenus('directory')"
        >
          <h3 class="dw-menu-header">{{ $t('chat.deviceBar.switchWorkspaceTitle') }}</h3>
          <div v-if="props.directoryLoading" class="dw-empty" role="status">{{ $t('chat.deviceBar.loading') }}</div>
          <div v-else-if="props.directoryError" class="dw-empty" role="alert">
            {{ props.directoryError }}
            <button type="button" class="dw-retry" @click="emit('refresh:directories')">{{ $t('common.retry') }}</button>
          </div>
          <div v-else class="dw-options dw-directory-options" :aria-label="$t('chat.deviceBar.directoryList')">
            <button
              v-for="workspace in directoryOptions"
              :key="workspace.id"
              type="button"
              class="dw-option dw-directory-option"
              :class="{ active: workspace.id === selectedDirectoryId }"
              :aria-pressed="workspace.id === selectedDirectoryId"
              :title="workspace.path"
              :disabled="directoryUnavailable(workspace.device_id || '')"
              @click="pickDirectory(workspace)"
            >
              <span class="dw-directory-heading">
                <span class="dw-device-tag" :title="`${deviceName(workspace.device_id || '')} · ${statusDotTitle(workspace.device_id || '')}`">
                  <DeviceTypeIcon :type="deviceType(workspace.device_id || '')" />
                  <span class="dw-device-name">{{ deviceName(workspace.device_id || '') }}</span>
                  <span class="dw-status-dot" :class="statusDotClass(workspace.device_id || '')" role="img" :aria-label="statusDotTitle(workspace.device_id || '')" :title="statusDotTitle(workspace.device_id || '')" />
                </span>
                <span class="dw-option-name">{{ workspace.name || workspaceBasename(workspace.path) }}</span>
              </span>
              <span class="dw-option-path" dir="rtl" :title="workspace.path"><span class="dw-path-text" dir="ltr">{{ workspace.path }}</span></span>
            </button>
            <div v-if="!directoryOptions.length" class="dw-empty">{{ $t(store.currentProjectId ? 'chat.deviceBar.noCompatibleDirectories' : 'chat.deviceBar.noSwitchableDirectories') }}</div>
          </div>
        </section>
      </el-popover>
    </template>

    <ProjectDialog v-model="showProjectDialog" :project="editingProject" @saved="onProjectSaved" />
    <el-dialog
      v-model="showFilePicker"
      :title="$t('chat.deviceBar.chooseFile')"
      width="var(--size-225)"
      append-to-body
      class="file-picker-dialog"
    >
      <FilePicker
        v-for="request in filePickerRequest ? [filePickerRequest] : []"
        :key="request.id"
        :device-id="filePickerDeviceId"
        :select-dir="false"
        :switchable="true"
        :resolve-workspace="store.getDeviceWorkspace"
        :resolve-workspace-root="store.getDeviceWorkspaceRoot"
        @confirm="(path, isDir) => onFileSelected(request, path, isDir)"
        @cancel="cancelFilePicker(request)"
        @switch-device="filePickerDeviceId = $event"
      />
    </el-dialog>
    </template>
  </div>
</template>

<script setup lang="ts">
import { ref, computed, nextTick, onBeforeUnmount, onMounted, shallowRef, watch } from 'vue'
import { ArrowDown, Edit, Folder, FolderOpened, Plus } from '../../icons/element'
import { useAppStore } from '../../stores/app'
import { projectCatalogFor, projectsCache } from '../../caches/resources'
import { captureProjectScope, selectedProjectScopeKey, sessionProjectScope } from '../../services/projectScope'
import { currentEngineDeviceTransport, getDevicePresence, isEngineDeviceUnavailable, deviceStatusLabelKey } from '../../caches/devices'
import DeviceTypeIcon from '../common/DeviceTypeIcon.vue'
import FilePicker from '../common/FilePicker.vue'
import ProjectDialog from './ProjectDialog.vue'
import { type ProjectItem, type WorkspaceEntry } from '../../api'
import { onUserScopeReset, userScopeVersion } from '../../utils/userScope'
import { t } from '../../composables/useLocale'
import { deviceDisplayName } from '../../utils/deviceDisplay'

const props = withDefaults(defineProps<{
  loading?: boolean
  /** Lightweight controls above the home composer; conversations keep the compact layout. */
  variant?: 'compact' | 'entry'
  /**
   * Project lock (used by the conversation page): the session-project binding is fixed when
   * the session is created and cannot be switched after entering — the project chip is
   * read-only and only the directory can be switched. The home page (the initial choice for
   * a new session) does not pass it, so the project dropdown stays usable.
   */
  lockProject?: boolean
  /** Hide the project identity when directories provide context; standalone sessions retain their device/no-project label. */
  hideProject?: boolean
  directoryLoading?: boolean
  directoryError?: string
  /** Uses the same directory chip and popover with workspace data supplied by an isolated caller. */
  controlledWorkspace?: boolean
  /** Display only the supplied active workspace, without menus or catalog reads. */
  readOnly?: boolean
  workspaceBindings?: WorkspaceEntry[]
  activeWorkspaceId?: string
}>(), { loading: false, variant: 'compact', lockProject: false, hideProject: false, controlledWorkspace: false, workspaceBindings: () => [], activeWorkspaceId: "" })
const emit = defineEmits<{
  'attach-file': [deviceId: string, path: string, isDir: boolean]
  'update:device': [deviceId: string]
  'update:project': [projectId: string]
  'update:workspace': [workspaceId: string]
  'refresh:directories': []
}>()
const store = useAppStore()
const projectList = projectsCache.items
const projectsLoading = projectsCache.loading
const projectError = ref('')
const showProjectMenu = ref(false)
const showDirectoryMenu = ref(false)
const controlledDirectoryOpen = ref(false)
const controlledWorkspace = computed(() => props.workspaceBindings.find(workspace => workspace.id === props.activeWorkspaceId)
  ?? (props.readOnly ? undefined : props.workspaceBindings[0]))
const controlledDeviceId = computed(() => controlledWorkspace.value?.device_id || "")
const controlledDirectoryLabel = computed(() => {
  const workspace = controlledWorkspace.value
  return workspace?.name || workspaceBasename(workspace?.path || t('chat.deviceBar.currentDirectoryFallback'))
})
const controlledDirectoryPath = computed(() => controlledWorkspace.value?.path || t('chat.deviceBar.currentDirectoryFallback'))
const projectTrigger = ref<HTMLButtonElement>()
const directoryTrigger = ref<HTMLButtonElement>()
const showProjectDialog = ref(false)
const editingProject = ref<ProjectItem | null>(null)
const showFilePicker = ref(false)
interface FilePickerRequest {
  id: number
  sessionId: string | null
  scopeVersion: number
  deliver(deviceId: string, path: string, isDir: boolean): void
}
let filePickerVersion = 0
const filePickerRequest = shallowRef<FilePickerRequest | null>(null)
const filePickerDeviceId = ref(store.currentDeviceId)

const isSessionIndependent = computed(() => !props.loading && store.isSessionIndependent)
const standaloneDeviceName = computed(() => deviceName(store.standaloneDeviceId))
const standaloneLabel = computed(() => `${standaloneDeviceName.value} · ${t('chat.deviceBar.standaloneWorkspace')}`)
const standaloneDeviceAvailable = computed(() => store.standaloneDeviceOptions.some(device => device.device_id === store.standaloneDeviceId)
  && !isEngineDeviceUnavailable(store.standaloneDeviceId))
const showDeviceMenu = ref(false)
const devicesLoading = ref(false)
const devicesError = ref('')
let devicesRequestVersion = 0
let retired = false
async function loadStandaloneDevices() {
  const version = ++devicesRequestVersion
  const scopeVersion = userScopeVersion()
  devicesLoading.value = true
  devicesError.value = ''
  try {
    await Promise.all([store.loadDevices(), store.refreshDeviceStatus({ force: true })])
  } catch {
    if (!retired && version === devicesRequestVersion && scopeVersion === userScopeVersion()) devicesError.value = t('home.deviceCatalogFailed')
  } finally {
    if (!retired && version === devicesRequestVersion && scopeVersion === userScopeVersion()) devicesLoading.value = false
  }
}

const currentProject = computed(() => {
  if (props.loading || isSessionIndependent.value) return undefined
  const items = props.lockProject
    ? projectCatalogFor(sessionProjectScope(store.currentSessionId))?.items.value ?? []
    : projectList.value
  return (
    items.find((project) => project.id === store.currentProjectId) ||
    items.find((project) =>
      project.workspaces?.some(
        (workspace) =>
          workspace.device_id === store.currentDeviceId &&
          workspace.path.replace(/\/+$/, '') === store.currentWorkspace.replace(/\/+$/, ''),
      ),
    )
  )
})
const projectLabel = computed(() =>
  props.loading
    ? t('chat.deviceBar.loading')
    : isSessionIndependent.value
      ? `${currentDeviceName.value} · ${t('chat.deviceBar.standaloneWorkspace')}`
      : currentProject.value?.title || t('chat.deviceBar.noProject'),
)
const directoryOptions = computed(() => store.workspaceChoices.filter(workspace => workspace.id && workspace.path))
const selectedDirectoryId = computed(() => store.hasSessionProject ? store.nextProjectWorkspace?.id : store.currentWorkspaceId)
const directoryDisplay = computed(() => {
  // The selector previews a valid local choice while execution still follows the engine.
  const selected = store.hasSessionProject && store.workspacePending ? store.nextProjectWorkspace : undefined
  const path = selected?.path ?? store.currentWorkspace
  const deviceId = selected?.device_id ?? store.currentDeviceId
  const active = store.sessionWorkspaces.find(workspace => workspace.id === store.currentWorkspaceId)
  const registered = currentProject.value?.workspaces.find(workspace => workspace.id === active?.id
    && workspace.device_id === active?.device_id && workspace.path === active?.path)
  const label = (selected ?? registered ?? active)?.name || workspaceBasename(path) || t('chat.deviceBar.currentDirectoryFallback')
  return { label, path, deviceId, deviceName: deviceName(deviceId) }
})
const currentDeviceName = computed(() => deviceName(store.currentDeviceId))

function deviceName(deviceId: string): string {
  const device =
    store.deviceCatalog.find((item) => item.device_id === deviceId) ||
    store.managedDevices.find((item) => item.device_id === deviceId)
  return deviceDisplayName(device, deviceId || t('chat.deviceBar.unknownDevice'))
}
function deviceType(deviceId: string): string | undefined {
  return store.deviceCatalog.find((item) => item.device_id === deviceId)?.type
    || store.managedDevices.find((item) => item.device_id === deviceId)?.type
}
function statusDotClass(deviceId: string): string {
  const transport = currentEngineDeviceTransport(deviceId)
  if (transport) return transport.state === 'ready' ? 'dot-online' : transport.state === 'error' ? 'dot-error' : 'dot-loading'
  return `dot-${getDevicePresence(deviceId)}`
}
function statusDotTitle(deviceId: string): string {
  return t(deviceStatusLabelKey(deviceId))
}
function workspaceBasename(raw = ''): string {
  const trimmed = raw.replace(/[/\\]+$/, '')
  const index = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  return trimmed.slice(index + 1) || raw
}
async function loadProjects() {
  const origin = captureProjectScope()
  if (!origin) return
  projectError.value = ''
  try {
    await projectsCache.get(true)
  } catch (error) {
    if (!retired && origin.current() && (error as Error)?.name !== 'AbortError') projectError.value = t('chat.deviceBar.projectLoadFailed')
  }
}
watch(selectedProjectScopeKey, () => {
  projectError.value = ''
  showProjectMenu.value = false
  showProjectDialog.value = false
  editingProject.value = null
}, { flush: 'sync' })
function onProjectMenuOpen() {
  showDirectoryMenu.value = false
  void loadProjects()
  void loadStandaloneDevices()
}
function onDirectoryMenuOpen() {
  showProjectMenu.value = false
  if (store.hasSessionProject) emit('refresh:directories')
  void store.refreshDeviceStatus()
}
async function closeMenus(focus?: 'project' | 'directory') {
  showProjectMenu.value = false
  showDirectoryMenu.value = false
  showDeviceMenu.value = false
  if (focus) {
    await nextTick()
    const trigger = focus === 'project' ? projectTrigger.value : directoryTrigger.value
    trigger?.focus()
  }
}
function canPickProject(project: ProjectItem): boolean {
  return store.canSelectProject(project)
    && (props.variant !== 'entry' || !directoryUnavailable(project.workspaces?.[0]?.device_id ?? ''))
}
function pickProject(project: ProjectItem) {
  if (!canPickProject(project) || !store.selectProject(project)) return
  emit('update:project', project.id)
  void closeMenus('project')
}
function directoryUnavailable(deviceId: string): boolean {
  return !store.standaloneDeviceOptions.some(device => device.device_id === deviceId) || isEngineDeviceUnavailable(deviceId)
}
function pickDirectory(workspace: WorkspaceEntry) {
  if (!workspace.id || props.directoryLoading || props.directoryError || directoryUnavailable(workspace.device_id || '')) return
  if (selectedDirectoryId.value !== workspace.id) {
    store.setActiveWorkspace(workspace.id)
    emit('update:project', store.currentProjectId || '')
  }
  void closeMenus('directory')
}
function chooseControlledWorkspace(workspace: WorkspaceEntry) {
  if (!workspace.id || directoryUnavailable(workspace.device_id || '')) return
  emit('update:workspace', workspace.id)
  controlledDirectoryOpen.value = false
}
function clearWorkspace() {
  if (!standaloneDeviceAvailable.value) return
  store.selectStandaloneDevice(store.standaloneDeviceId)
  emit('update:device', store.standaloneDeviceId)
  emit('update:project', '')
  void closeMenus('project')
}
function pickStandaloneDevice(deviceId: string) {
  if (!store.standaloneDeviceOptions.some(device => device.device_id === deviceId) || isEngineDeviceUnavailable(deviceId)) return
  store.selectStandaloneDevice(deviceId)
  emit('update:device', deviceId)
  emit('update:project', '')
  void closeMenus('project')
}
function openProjectDialog(project: ProjectItem | null) {
  void closeMenus()
  editingProject.value = project
  showProjectDialog.value = true
}
function onProjectSaved(project: ProjectItem, changes?: { primaryChanged: boolean }) {
  // Compare the selected identity directly: the project may temporarily have no registered directories.
  const selectForHome = !store.currentSessionId && (!editingProject.value || store.currentProjectId === project.id)
  if (selectForHome && store.selectProject(project, { preferPrimary: changes?.primaryChanged })) {
    emit('update:project', project.id)
  } else if (changes?.primaryChanged) {
    store.rememberProjectPrimary(project)
  }
}
function openFilePicker(deliver?: FilePickerRequest['deliver']) {
  if (props.readOnly) return
  void closeMenus()
  filePickerRequest.value = {
    id: ++filePickerVersion, sessionId: store.currentSessionId, scopeVersion: userScopeVersion(),
    deliver: deliver ?? ((deviceId, path, isDir) => emit('attach-file', deviceId, path, isDir)),
  }
  filePickerDeviceId.value = store.currentDeviceId
  showFilePicker.value = true
}
function cancelFilePicker(request?: FilePickerRequest) {
  if (request && request !== filePickerRequest.value) return
  filePickerRequest.value = null
  showFilePicker.value = false
}
function onFileSelected(request: FilePickerRequest, path: string, isDir: boolean) {
  if (request !== filePickerRequest.value || !showFilePicker.value
    || request.scopeVersion !== userScopeVersion() || request.sessionId !== store.currentSessionId) return
  const deviceId = filePickerDeviceId.value
  cancelFilePicker(request)
  if (path) request.deliver(deviceId, path, isDir)
}
watch(showFilePicker, (open) => { if (!open) filePickerRequest.value = null }, { flush: 'sync' })
watch(() => store.currentSessionId, () => cancelFilePicker(), { flush: 'sync' })
const stopFilePickerScope = onUserScopeReset(() => cancelFilePicker())
onBeforeUnmount(() => { retired = true; devicesRequestVersion++; cancelFilePicker(); stopFilePickerScope() })
watch(showProjectMenu, (open) => { if (!open) showDeviceMenu.value = false })
watch(
  () => [props.loading, store.currentSessionId],
  () => {
    void closeMenus()
  },
)
watch(isSessionIndependent, (independent) => {
  if (independent) showDirectoryMenu.value = false
})
onMounted(() => {
  if (props.readOnly) return
  void store.refreshDeviceStatus()
  void loadProjects()
})
defineExpose({ openFilePicker })
</script>

<style scoped>
.device-workspace-bar {
  display: inline-flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-1);
  min-width: 0;
  max-width: 100%;
  user-select: none;
}
.dw-chip {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1-5);
  min-width: 0;
  max-width: var(--size-50);
  height: var(--size-7);
  padding: 0 var(--space-2);
  border: 0;
  border-radius: var(--radius-compact);
  background: transparent;
  color: var(--color-text-secondary);
  font: inherit;
  font-size: var(--font-size-xs);
  cursor: pointer;
}
.device-workspace-bar--entry {
  gap: var(--space-2);
}
.device-workspace-bar--entry .dw-chip {
  height: var(--size-8);
  padding-inline: var(--space-1-5);
  font-size: var(--font-size-sm);
}
.dw-directory-chip {
  max-width: var(--size-42-5);
}
.dw-chip:hover,
.dw-chip.open {
  background: var(--color-bg-hover);
  color: var(--color-text-primary);
}
.dw-chip:disabled {
  cursor: wait;
  color: var(--color-text-tertiary);
}
/* Conversation project association is read-only; home project selection stays switchable. */
.dw-chip.is-static {
  cursor: default;
  color: var(--color-text-secondary);
}
.dw-chip.is-static:disabled {
  cursor: default;
  color: var(--color-text-secondary);
}
.dw-chip.is-static:hover {
  background: transparent;
  color: var(--color-text-secondary);
}
.dw-chip-label {
  /* Use the system UI face for Latin labels and keep the app stack as fallback. */
  font-family: system-ui, var(--font-family, sans-serif);
  line-height: 1.4;
  /* Trim the leading above the text while keeping space for descenders. */
  text-box-trim: trim-start;
  text-box-edge: text;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dw-chip-icon {
  flex-shrink: 0;
  font-size: var(--font-size-md);
}
.dw-caret {
  flex-shrink: 0;
  font-size: var(--font-size-xxs);
  color: var(--color-text-tertiary);
}
.dw-chip-divider {
  width: var(--size-0-25);
  height: var(--size-3-5);
  background: var(--color-border-light);
}
.dw-status-dot {
  width: var(--size-1-5);
  height: var(--size-1-5);
  flex-shrink: 0;
  border-radius: 50%;
  background: var(--color-text-tertiary);
}
.dw-status-dot.dot-online,
.dw-status-dot.dot-enabled {
  background: var(--color-success);
}
.dw-status-dot.dot-unreachable,
.dw-status-dot.dot-error {
  background: var(--color-warning);
}
.dw-status-dot.dot-loading,
.dw-status-dot.dot-unknown {
  opacity: 0.5;
}
.dw-menu {
  color: var(--color-text-primary);
  user-select: none;
}
.dw-menu-header {
  margin: 0;
  padding: var(--space-2) var(--space-2-5);
  color: var(--color-text-tertiary);
  font-size: var(--font-size-xs);
  font-weight: 400;
  line-height: 1.5;
}
.dw-project-menu,
.dw-project-menu > .dw-options {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.dw-project-menu > .dw-options { flex: none; }
.dw-device-options {
  /* Keep adjacent hover and selection highlights from touching. */
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.dw-options {
  max-height: min(var(--size-80), 45vh);
  overflow-y: auto;
  overflow-x: hidden;
}
.dw-option {
  display: flex;
  align-items: center;
  gap: var(--space-2-5);
  width: 100%;
  min-width: 0;
  padding: var(--space-2) var(--space-2-5);
  border: 0;
  border-radius: var(--radius-control);
  background: transparent;
  color: var(--color-text-primary);
  font: inherit;
  text-align: left;
  cursor: pointer;
}
.dw-option:hover {
  background: var(--color-bg-hover);
}
.dw-option.active {
  background: var(--color-bg-selected);
  color: var(--color-text-primary);
}
.dw-option.active:hover {
  background: var(--color-bg-active);
}
.dw-option:disabled {
  cursor: not-allowed;
  color: var(--color-text-tertiary);
}
.dw-option:disabled:hover {
  background: transparent;
}
.dw-option.active:disabled,
.dw-option.active:disabled:hover {
  background: var(--color-bg-hover);
}
.dw-option-icon {
  flex-shrink: 0;
  font-size: var(--font-size-lg);
  color: var(--color-text-tertiary);
}
.dw-option-copy {
  display: flex;
  flex: 1;
  flex-direction: column;
  gap: var(--space-0-75);
  min-width: 0;
}
.dw-option-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--font-size-sm);
  font-weight: 500;
}
.dw-option-detail,
.dw-option-path {
  color: var(--color-text-tertiary);
  font-size: var(--font-size-xs);
}
.dw-option-path {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dw-standalone-row {
  display: flex;
  align-items: stretch;
  min-width: 0;
  border-radius: var(--radius-control);
}
.dw-standalone-row.active {
  background: var(--color-bg-selected);
}
.dw-standalone-row:hover,
.dw-standalone-row:focus-within {
  background: var(--color-bg-hover);
}
.dw-standalone-choice {
  /* The device has its own action; all remaining row space selects No project. */
  flex: 1 0 auto;
  justify-content: flex-start;
  width: auto;
  min-width: 0;
  padding-left: 0;
}
.dw-standalone-row > .dw-standalone-choice,
.dw-standalone-row > .dw-standalone-choice:hover,
.dw-standalone-row > .dw-standalone-choice.active,
.dw-standalone-row > .dw-standalone-choice.active:hover {
  background: transparent;
}
.dw-standalone-device {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  flex: 0 1 auto;
  min-width: 0;
  padding: var(--space-2) var(--space-1) var(--space-2) var(--space-2-5);
  border: 0;
  border-radius: var(--radius-compact);
  background: transparent;
  color: var(--color-text-primary);
  font: inherit;
  font-size: var(--font-size-sm);
  font-weight: 500;
  cursor: pointer;
}
.dw-standalone-device:hover,
.dw-standalone-device.open {
  background: transparent;
}
.dw-standalone-device-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dw-device-indicator {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: 0 0 var(--size-4);
  width: var(--size-4);
  height: var(--size-4);
}
.dw-device-indicator .dw-status-dot,
.dw-device-indicator .dw-caret {
  position: absolute;
}
.dw-device-indicator .dw-caret {
  opacity: 0;
}
.dw-standalone-device:hover .dw-status-dot,
.dw-standalone-device:focus-visible .dw-status-dot,
.dw-standalone-device.open .dw-status-dot {
  opacity: 0;
}
.dw-standalone-device:hover .dw-caret,
.dw-standalone-device:focus-visible .dw-caret,
.dw-standalone-device.open .dw-caret {
  opacity: 1;
}
.dw-standalone-device:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 2px;
}
.dw-project-row {
  display: flex;
  align-items: center;
  border-radius: var(--radius-control);
}
.dw-project-row.active {
  background: var(--color-bg-selected);
}
.dw-project-row:hover,
.dw-project-row:focus-within {
  background: var(--color-bg-hover);
}
.dw-project-row .dw-option {
  flex: 1;
}
.dw-project-row > .dw-option,
.dw-project-row > .dw-option:hover,
.dw-project-row > .dw-option.active,
.dw-project-row > .dw-option.active:hover {
  background: transparent;
}
.dw-project-count {
  flex-shrink: 0;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-caption);
}
.dw-edit {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  width: var(--size-7-5);
  height: var(--size-7-5);
  margin-right: var(--space-1);
  border: 0;
  border-radius: var(--radius-compact);
  background: transparent;
  color: var(--color-text-tertiary);
  cursor: pointer;
}
.dw-edit:hover {
  color: var(--color-text-primary);
}
.dw-menu-footer {
  border-top: 1px solid var(--color-border-light);
  margin-top: var(--space-1-25);
  padding-top: var(--space-1);
}
.dw-footer-action {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  width: 100%;
  padding: var(--space-2-25) var(--space-2-5);
  border: 0;
  border-radius: var(--radius-compact);
  background: transparent;
  color: var(--color-text-secondary);
  font: inherit;
  font-size: var(--font-size-xs);
  cursor: pointer;
}
.dw-footer-action:hover {
  color: var(--color-text-primary);
  background: var(--color-bg-hover);
}
.dw-directory-options {
  display: flex;
  flex-direction: column;
  gap: var(--space-1);
}
.dw-directory-option {
  flex-shrink: 0;
  flex-direction: column;
  align-items: stretch;
  gap: var(--space-1);
  padding: var(--space-2) var(--space-2-5);
  line-height: 1.4;
}
.dw-directory-option.active {
  background: var(--color-bg-selected);
}
.dw-directory-option.active:hover {
  background: var(--color-bg-active);
}
.dw-directory-heading {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-width: 0;
}
.dw-directory-option .dw-option-name {
  flex: 1;
  min-width: 0;
  font-weight: 400;
}
.dw-directory-option > .dw-option-path {
  display: block;
  width: 100%;
  min-width: 0;
  text-align: left;
}
.dw-path-text {
  display: inline-block;
  unicode-bidi: isolate;
}
.dw-device-tag {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  flex: 0 1 auto;
  width: auto;
  max-width: 45%;
  min-width: 0;
  padding: var(--space-0-5) var(--space-1);
  box-sizing: border-box;
  border-radius: var(--radius-compact);
  background: var(--color-bg-hover);
  color: var(--color-text-secondary);
  font-size: var(--font-size-caption);
}
.dw-device-tag .device-type-icon {
  flex-shrink: 0;
}
.dw-device-tag .dw-status-dot {
  width: var(--size-1-25);
  height: var(--size-1-25);
}
.dw-device-name {
  flex: 0 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.dw-empty {
  padding: var(--space-4) var(--space-2-5);
  font-size: var(--font-size-xs);
  color: var(--color-text-tertiary);
}
.dw-feedback {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2);
  padding: var(--space-2) var(--space-2-5);
  font-size: var(--font-size-xs);
  color: var(--color-text-secondary);
}
.dw-text-action {
  padding: var(--space-1);
  border: 0;
  background: transparent;
  color: var(--color-primary);
  font: inherit;
  cursor: pointer;
}
.dw-chip:focus-visible,
.dw-option:focus-visible,
.dw-edit:focus-visible,
.dw-footer-action:focus-visible,
.dw-text-action:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: -2px;
}
@media (pointer: coarse) {
  .dw-chip,
  .dw-edit,
  .dw-footer-action,
  .dw-text-action {
    min-height: var(--size-11);
  }
  .dw-edit {
    width: var(--size-11);
  }
}
</style>

<style>
.dw-picker-popper.el-popper.el-popover {
  max-width: calc(100vw - var(--size-6));
  padding: var(--space-2);
  border-radius: var(--radius-md);
  border-color: var(--color-border-light);
  background: var(--color-bg-primary);
  box-shadow: var(--shadow-lg);
  overflow: hidden;
}
</style>
