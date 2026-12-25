<template>
  <div class="settings-page" :class="{ 'settings-resource-page': isResourceTab, 'settings-preferences-page': settingsTab === 'appearance' || settingsTab === 'agent' }">
    <div class="settings-layout">
      <!-- Grouped navigation; blank space remains the desktop window drag region. -->
      <aside class="settings-sidenav">
        <button class="nav-back" @click="goBack">
          <el-icon><ArrowLeft /></el-icon>
          <span>{{ t('settings.nav.back') }}</span>
        </button>
        <nav class="nav-menu" :aria-label="t('settings.nav.title')" @focusin="revealNavigationFocus">
          <section v-for="group in menuGroups" :key="group.id" class="nav-group" :aria-labelledby="`settings-group-${group.id}`">
            <h3 :id="`settings-group-${group.id}`" class="nav-group-title">{{ t(group.label) }}</h3>
            <button
              v-for="item in group.items"
              :key="item.tab"
              class="nav-item"
              :data-testid="`btn-settings-${item.tab}`"
              :class="{ active: settingsTab === item.tab }"
              :aria-current="settingsTab === item.tab ? 'page' : undefined"
              @click="navigateSettingsTab(item.tab)"
            >
              <el-icon v-if="item.iconType === 'chat'"><ChatIcon :name="item.icon as any" /></el-icon>
              <el-icon v-else><component :is="item.icon" /></el-icon>
              <span>{{ t(item.label) }}</span>
            </button>
          </section>
        </nav>
        <div class="nav-bottom">
          <!-- Desktop system notification switch (desktop only; raises an OS notification on task completion / when a decision is needed) -->
          <div v-if="isDesktop" class="notify-toggle">
            <span class="notify-toggle-label">{{ t('settings.nav.desktopNotify') }}</span>
            <el-switch
              :model-value="notifyOn"
              size="small"
              :title="t('settings.nav.desktopNotifyHint')"
              @change="onNotifyToggle"
            />
          </div>
        </div>
      </aside>

      <!-- Right content area -->
      <main class="settings-main" :tabindex="isResourceTab ? -1 : undefined">
        <div class="settings-content">
          <div v-if="showSharedHeader" class="settings-header">
            <h2 v-if="!isResourceTab">{{ tabTitle }}</h2>
            <div v-else class="settings-heading">
              <h2>{{ tabTitle }}</h2>
              <p>{{ tabDescription }}</p>
            </div>
            <div class="settings-header-fill" v-drag-region></div>
            <el-button
              v-if="settingsTab === 'agent'"
              :icon="RefreshLeft"
              :loading="runtimeRef?.savingAgent"
              :disabled="!runtimeRef?.initialized"
              @click="runtimeRef?.restoreDefaults()"
            >{{ t('settings.runtime.restoreDefaults') }}</el-button>
            <el-button
              v-if="isResourceTab"
              :icon="Refresh"
              :loading="settingsLoading"
              circle
              :aria-label="t('settings.nav.refreshAria')"
              :title="t('settings.nav.refresh')"
              @click="loadCurrentSettings"
            />
            <el-button
              :disabled="isResourceTab && (initialLoading || (!!settingsError && !hasSettingsData))"
              v-if="hasCreate"
              type="primary"
              :icon="Plus"
              data-testid="btn-create"
              @click="openCreate"
            >
              {{ createLabel }}
            </el-button>
          </div>

          <el-alert
            v-if="isResourceTab && settingsError"
            class="settings-load-error"
            type="error"
            :closable="false"
            show-icon
          >
            <template #title>{{ settingsError }}</template
            ><el-button text @click="loadCurrentSettings">{{ t('settings.retry') }}</el-button>
          </el-alert>
          <div v-if="initialLoading" class="settings-loading" role="status">
            {{ t('settings.loading') }}
          </div>
          <div
            v-if="isResourceTab"
            v-show="!initialLoading && (!settingsError || hasSettingsData)"
            class="settings-panels"
            :aria-busy="settingsLoading"
          >
            <ModelsSettings v-if="settingsTab === 'models'" ref="modelsRef" />
            <ToolsSettings v-else-if="settingsTab === 'tools'" ref="toolsRef" />
            <SkillsSettings v-else-if="settingsTab === 'skills'" ref="skillsRef" />
            <RulesSettings v-else-if="settingsTab === 'rules'" ref="rulesRef" />
            <SubagentSettings v-else-if="settingsTab === 'subagents'" ref="subagentsRef" />
          </div>
          <EnginesSettings v-if="settingsTab === 'engines'" ref="enginesRef" />
          <RuntimeSettings v-else-if="settingsTab === 'agent'" ref="runtimeRef" />
          <DevicesSettings v-else-if="settingsTab === 'devices'" ref="devicesRef" />
          <PublicEnvironmentSettings v-else-if="settingsTab === 'environment'" />
          <AppearanceSettings v-else-if="settingsTab === 'appearance'" />
          <!-- On the web the browser settings deep link returns to the default models page; on desktop the browser menu and page are kept. -->
          <BrowserSettings v-else-if="settingsTab === 'browser' && isDesktop" />
          <ArchivedSessions v-else-if="settingsTab === 'archived'" />
        </div>
      </main>
    </div>
  </div>
</template>

<script setup lang="ts">
/**
 * Settings root layout — a whole-page switching settings page.
 * The tab is derived from the route; directory data is loaded on demand from caches per tab.
 */
import { ref, computed, watch } from 'vue'
import {
  Plus,
  ArrowLeft,
  FolderRemove,
  EnvironmentSetting,
  MagicStick,
  Appearance,
  Monitor,
  Compass,
  Refresh,
  RefreshLeft,
} from '../../icons/element'
import { ElMessage } from 'element-plus/es/components/index.mjs'
import EnginesSettings from './EnginesSettings.vue'
import RuntimeSettings from './RuntimeSettings.vue'
import ModelsSettings from './ModelsSettings.vue'
import ToolsSettings from './ToolsSettings.vue'
import SkillsSettings from './SkillsSettings.vue'
import RulesSettings from './RulesSettings.vue'
import SubagentSettings from './SubagentSettings.vue'
import DevicesSettings from './DevicesSettings.vue'
import PublicEnvironmentSettings from './PublicEnvironmentSettings.vue'
import AppearanceSettings from './AppearanceSettings.vue'
import BrowserSettings from './BrowserSettings.vue'
import ArchivedSessions from '../../views/ArchivedSessionsView.vue'
import ChatIcon from '../chat/ChatIcon.vue'
import { useAppStore } from '../../stores/app'
import { router, currentSettingsTab, navigateSettingsTab } from '../../router'
import {
  agentsCache,
  modelsCache,
  providersCache,
  toolsCache,
  skillsCache,
  rulesCache,
  subagentsCache,
} from '../../caches/resources'
import { loadManagedDevices } from '../../caches/devices'
import { desktopNotifyEnabled, setDesktopNotifyEnabled } from '../../composables/desktopNotify'
import { useLocale } from '../../composables/useLocale'

const { t } = useLocale()
const store = useAppStore()
const settingsTab = computed(() => currentSettingsTab())
const isResourceTab = computed(() =>
  ['models', 'tools', 'skills', 'rules', 'subagents'].includes(settingsTab.value),
)
const tabDescription = computed(() => {
  const key = (
    ({
      models: 'settings.tabDescription.models',
      tools: 'settings.tabDescription.tools',
      skills: 'settings.tabDescription.skills',
      rules: 'settings.tabDescription.rules',
      subagents: 'settings.tabDescription.subagents',
    }) as Record<string, string>
  )[settingsTab.value]
  // A tab without a description keeps the header single-line; an empty key must not reach `t()`.
  return key ? t(key) : ''
})
// The web hides the browser menu and the deep link returns to the models page; desktop bridge mode keeps the entry.
const isDesktop = typeof window !== 'undefined' && !!window.anywhereDesktop

// Desktop notification switch (an application preference, persisted in the desktop KV store).
const notifyOn = ref(desktopNotifyEnabled())
function onNotifyToggle(value: string | number | boolean): void {
  const on = Boolean(value)
  setDesktopNotifyEnabled(on)
  notifyOn.value = on
}

const menuGroups = [
  { id: 'general', label: 'settings.groups.general', items: [
    { tab: 'models' as const, label: 'settings.tabs.models', icon: 'model', iconType: 'chat' },
    { tab: 'appearance' as const, label: 'settings.tabs.appearance', icon: Appearance, iconType: 'el' },
    { tab: 'agent' as const, label: 'settings.tabs.agent', icon: 'runtime-config', iconType: 'chat' },
  ] },
  { id: 'extensions', label: 'settings.groups.extensions', items: [
    { tab: 'tools' as const, label: 'settings.tabs.tools', icon: 'mcp', iconType: 'chat' },
    { tab: 'skills' as const, label: 'settings.tabs.skills', icon: MagicStick, iconType: 'el' },
    { tab: 'rules' as const, label: 'settings.tabs.rules', icon: 'rules', iconType: 'chat' },
    { tab: 'subagents' as const, label: 'settings.tabs.subagents', icon: 'agent', iconType: 'chat' },
  ] },
  { id: 'environment', label: 'settings.groups.environment', items: [
    { tab: 'engines' as const, label: 'engines.title', icon: 'engine', iconType: 'chat' },
    { tab: 'devices' as const, label: 'settings.tabs.devices', icon: Monitor, iconType: 'el' },
    { tab: 'environment' as const, label: 'settings.tabs.environment', icon: EnvironmentSetting, iconType: 'el' },
    ...(isDesktop ? [{ tab: 'browser' as const, label: 'settings.tabs.browser', icon: Compass, iconType: 'el' }] : []),
  ] },
  { id: 'chats', label: 'settings.groups.chats', items: [
    { tab: 'archived' as const, label: 'settings.tabs.archived', icon: FolderRemove, iconType: 'el' },
  ] },
]

function revealNavigationFocus(event: FocusEvent) {
  const menu = event.currentTarget
  const button = event.target instanceof Element ? event.target.closest('button.nav-item') : null
  if (!(menu instanceof HTMLElement) || !(button instanceof HTMLButtonElement) || !menu.contains(button)) return
  if (!window.matchMedia('(max-width: 760px)').matches || menu.scrollWidth <= menu.clientWidth + 1) return
  // Chromium may leave a focused button partially clipped. Scroll only this
  // horizontal strip, keeping the page and its independent content scroll still.
  const viewport = menu.getBoundingClientRect()
  const bounds = button.getBoundingClientRect()
  if (bounds.left >= viewport.left && bounds.right <= viewport.right) return
  if (bounds.width > menu.clientWidth || bounds.left < viewport.left) {
    menu.scrollLeft += bounds.left - viewport.left
  } else if (bounds.right > viewport.right) {
    menu.scrollLeft += bounds.right - viewport.right
  }
}

function goBack() {
  if (store.currentSessionId) {
    router.push({ name: 'chat', params: { sessionId: store.currentSessionId } })
  } else {
    router.push({ name: 'home' })
  }
}

const showSharedHeader = computed(
  () =>
    settingsTab.value === 'models' ||
    settingsTab.value === 'tools' ||
    settingsTab.value === 'skills' ||
    settingsTab.value === 'rules' ||
    settingsTab.value === 'subagents' ||
    settingsTab.value === 'devices' ||
    settingsTab.value === 'environment' ||
    settingsTab.value === 'browser' ||
    settingsTab.value === 'agent' ||
    settingsTab.value === 'appearance' ||
    settingsTab.value === 'engines',
)
const tabTitle = computed(() => {
  const key = (
    ({
      models: 'settings.tabs.models',
      tools: 'settings.tabs.tools',
      skills: 'settings.tabs.skills',
      rules: 'settings.tabs.rules',
      subagents: 'settings.tabs.subagents',
      devices: 'settings.tabs.devices',
      environment: 'settings.tabs.environment',
      archived: 'settings.tabs.archived',
      browser: 'settings.tabs.browser',
      agent: 'settings.tabs.agent',
      appearance: 'settings.tabs.appearance',
      engines: 'engines.title',
    }) as Record<string, string>
  )[settingsTab.value]
  return t(key ?? 'settings.tabs.default')
})
const createLabel = computed(() => {
  const key = (
    ({
      models: 'settings.create.models',
      tools: 'settings.create.tools',
      skills: 'settings.create.skills',
      rules: 'settings.create.rules',
      subagents: 'settings.create.subagents',
      devices: 'settings.create.devices',
      engines: 'engines.add',
    }) as Record<string, string>
  )[settingsTab.value]
  return t(key ?? 'settings.create.default')
})

const modelsRef = ref<InstanceType<typeof ModelsSettings> | null>(null)
const toolsRef = ref<InstanceType<typeof ToolsSettings> | null>(null)
const skillsRef = ref<InstanceType<typeof SkillsSettings> | null>(null)
const rulesRef = ref<InstanceType<typeof RulesSettings> | null>(null)
const subagentsRef = ref<InstanceType<typeof SubagentSettings> | null>(null)
const devicesRef = ref<InstanceType<typeof DevicesSettings> | null>(null)
const runtimeRef = ref<InstanceType<typeof RuntimeSettings> | null>(null)
const enginesRef = ref<InstanceType<typeof EnginesSettings> | null>(null)

/**Whether the current tab has a "new" action (pure form pages such as runtime config do not). */
const hasCreate = computed(() =>
  ['models', 'tools', 'skills', 'rules', 'subagents', 'devices', 'engines'].includes(
    settingsTab.value,
  ),
)

function openCreate() {
  if (settingsTab.value === 'models') modelsRef.value?.openCreateProvider()
  else if (settingsTab.value === 'tools') toolsRef.value?.openCreateTool()
  else if (settingsTab.value === 'skills') skillsRef.value?.openCreateSkill()
  else if (settingsTab.value === 'rules') rulesRef.value?.openCreateRule()
  else if (settingsTab.value === 'subagents') subagentsRef.value?.openCreateSubagent()
  else if (settingsTab.value === 'devices') devicesRef.value?.openCreateDevice()
  else if (settingsTab.value === 'engines') enginesRef.value?.openCreateEngine()
}

function loadSettingsData(task: Promise<unknown>, label: string) {
  void task.catch((err) => {
    ElMessage.error(
      err instanceof Error ? err.message : t('settings.loadFailedNamed', { label }),
    )
  })
}

const settingsSources = computed(() => {
  switch (settingsTab.value) {
    case 'models':
      return [providersCache, modelsCache]
    case 'tools':
      return [toolsCache]
    case 'skills':
      return [skillsCache]
    case 'rules':
      return [rulesCache]
    case 'subagents':
      return [subagentsCache]
    default:
      return []
  }
})
const settingsLoading = ref(false)
const settingsError = ref('')
const hasSettingsData = computed(() =>
  settingsSources.value.some((cache) => cache.items.value.length > 0),
)
const initialLoading = computed(
  () => isResourceTab.value && settingsLoading.value && !hasSettingsData.value,
)
let loadRevision = 0

async function loadCurrentSettings() {
  if (!isResourceTab.value) return
  const revision = ++loadRevision
  settingsLoading.value = true
  settingsError.value = ''
  const results = await Promise.allSettled(settingsSources.value.map((cache) => cache.get(true)))
  if (revision !== loadRevision) return
  const errors = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected' && !(result.reason instanceof DOMException && result.reason.name === 'AbortError'))
  settingsError.value = errors
    .map((result) =>
      result.reason instanceof Error
        ? result.reason.message
        : t('settings.loadFailedRetry'),
    )
    .join(t('settings.errorSeparator'))
  settingsLoading.value = false
}

watch(
  settingsTab,
  (tab) => {
    ++loadRevision
    settingsLoading.value = false
    settingsError.value = ''
    if (tab === 'browser' && !isDesktop) {
      void router.replace({ name: 'settings-models' })
      return
    }
    if (isResourceTab.value) void loadCurrentSettings()
    if (tab === 'agent') void agentsCache.get(true)
    if (tab === 'devices') loadSettingsData(loadManagedDevices(), t('settings.tabs.devices'))
  },
  { immediate: true },
)
</script>

<style scoped src="./SettingsLayout.css"></style>
<style>
.settings-resource-dialog.el-dialog {
  max-width: calc(100vw - var(--size-8));
  max-height: calc(100dvh - var(--size-16));
  margin-top: min(10vh, var(--space-18));
  padding: var(--space-6);
  border: 1px solid var(--color-border-light);
  border-radius: var(--radius-md);
  background: var(--color-bg-primary);
  display: flex;
  flex-direction: column;
  overflow: hidden;
}
.settings-resource-dialog .el-dialog__header {
  margin: 0;
  padding: 0 var(--space-8) var(--space-5) 0;
}
.settings-resource-dialog .el-dialog__title {
  font-size: 1.0625rem;
  font-weight: 600;
}
.settings-resource-dialog .el-dialog__body {
  min-height: 0;
  overflow-y: auto;
  padding: 0;
  color: var(--color-text-secondary);
}
.settings-resource-dialog .el-dialog__footer {
  padding-top: var(--space-5);
}
.settings-resource-dialog .el-form-item__label {
  font-size: var(--font-size-sm);
  color: var(--color-text-secondary);
}
.settings-resource-dialog .el-dialog__headerbtn {
  right: 12px;
  top: 12px;
}
@media (max-width: 600px) {
  .settings-resource-dialog.el-dialog {
    padding: var(--space-4-5);
    max-height: calc(100dvh - var(--size-8));
    margin-top: var(--space-4);
  }
}
</style>
