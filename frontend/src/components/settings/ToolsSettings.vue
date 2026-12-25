<template>
  <div class="settings-section">
    <el-alert
      v-if="lockedBrowserMcps.length"
      type="warning"
      :closable="false"
      show-icon
      class="browser-mcp-alert"
    >
      <template #title>
        {{ t('settings.tools.lockedAlert', { names: lockedBrowserMcps.map((row) => row.name).join(t('settings.browser.mcpNameSeparator')) }) }}
        <router-link to="/settings/browser">{{ t('settings.tools.goBrowserSettings') }}</router-link>
      </template>
    </el-alert>
    <section v-for="group in toolGroups" :key="group.label" class="resource-group">
      <h3 class="section-subtitle">
        {{ group.label }}<span>{{ group.items.length }}</span>
      </h3>
      <div class="resource-list">
        <ResourceRow
          v-for="row in group.items"
          :key="row.state_key"
          :name="row.name"
          :description="row.config.transport === 'stdio' ? row.config.command : row.config.url"
          :source-path="resourceSourcePath(row)"
          :disabled="!row.enabled"
          @open="openToolDetail(row)"
        >
          <template #icon><ChatIcon name="mcp" /></template>
          <template #badges>
            <span class="resource-tag">{{ row.config.transport }}</span>
          </template>
          <template #controls>
            <el-tooltip
              :disabled="!row.browser_locked"
              :content="t('settings.tools.lockedTooltip')"
              placement="top"
            >
              <span class="resource-switch"
                ><el-switch
                  :model-value="row.enabled"
                  :loading="switchingTools.has(row.state_key)"
                  :disabled="row.browser_locked"
                  :aria-label="t('settings.tools.enableToolAria', { name: row.name })"
                  @change="(v: boolean) => toggleTool(row, v)"
              /></span>
            </el-tooltip>
          </template>
          <template #actions>
            <el-button
              v-if="row.editable"
              text
              :icon="Edit"
              :title="t('settings.tools.editTool')"
              :aria-label="t('settings.tools.editToolAria', { name: row.name })"
              @click="openEditTool(row)"
            />
            <el-button
              v-if="row.editable"
              text
              type="danger"
              :icon="Delete"
              :title="t('settings.tools.deleteTool')"
              :aria-label="t('settings.tools.deleteToolAria', { name: row.name })"
              @click="deleteTool(row.name)"
            />
          </template>
        </ResourceRow>
      </div>
    </section>
    <div v-if="toolList.length === 0" class="empty-state">
      <ChatIcon name="mcp" class="empty-icon" />
      <p>{{ t('settings.tools.emptyHint') }}</p>
    </div>
    <!-- Tool dialog: whole-config JSON editing -->
    <el-dialog
      class="settings-resource-dialog"
      v-model="showToolDialog"
      :title="editingToolName ? t('settings.tools.editTool') : t('settings.create.tools')"
      width="var(--size-150)"
      :close-on-click-modal="false"
    >
      <div class="tool-dialog-body">
        <p class="tool-dialog-hint">
          {{ t('settings.tools.dialogHint') }}<span v-if="editingToolName"
            >{{ t('settings.tools.dialogHintEdit') }}</span
          >
          <span v-else
            >{{ t('settings.tools.hintRequiredPrefix') }}<code>name</code>{{ t('settings.tools.hintListSeparator') }}<code>transport</code>{{ t('settings.tools.hintRequiredSuffix') }}</span
          >
        </p>
        <CodeEditor
          v-model="toolConfigJson"
          language="json"
          :theme="appStore.resolvedTheme"
          :error="!!jsonError"
          :min-height="14"
          placeholder='{ "name": "filesystem", "transport": "stdio", "command": "npx", "args": ["-y","@model/mcp-server"] }'
        />
        <p v-if="jsonError" class="tool-dialog-error">{{ jsonError }}</p>
      </div>
      <template #footer>
        <el-button @click="showToolDialog = false">{{ t('common.cancel') }}</el-button>
        <el-button type="primary" :loading="savingTool" @click="saveTool">{{
          editingToolName ? t('settings.common.save') : t('settings.common.add')
        }}</el-button>
      </template>
    </el-dialog>

    <!-- The parameter-schema popover must sit above the details, so the explicit level is passed to the details component. -->
    <el-dialog
      v-model="showToolDetail"
      @close-auto-focus="restoreDetailFocus"
      :title="selectedTool?.name || t('settings.tools.mcpDetailTitle')"
      width="var(--size-190)"
      class="settings-resource-dialog"
      append-to-body
      :z-index="detailZ"
    >
      <McpDetailPanel
        v-if="selectedTool"
        :key="`${selectedTool.state_key}:${JSON.stringify(selectedTool.config)}`"
        :mcp="{
          name: selectedTool.name,
          resource_key: selectedTool.resource_key,
          transport: selectedTool.config.transport || 'stdio',
        }"
        :z-index="detailZ"
        @back="showToolDetail = false"
      />
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
/**Tool settings panel: grouped by source, and operations act on the server-side resource identity. */

import { ref, computed } from 'vue'
import ResourceRow from './ResourceRow.vue'
import { useResourceDetail } from './settingsSelection'
import { groupDiscoveredResources, resourceSourcePath } from '../../utils/resourceDisplay'
import { ElMessage, ElMessageBox } from 'element-plus/es/components/index.mjs'
import { Edit, Delete } from '../../icons/element'
import { tools as toolsApi, type ToolItem } from '../../api'
import { toolsCache } from '../../caches/resources'
import { useAppStore } from '../../stores/app'
import ChatIcon from '../chat/ChatIcon.vue'
import McpDetailPanel from '../chat/McpDetailPanel.vue'
import CodeEditor from '../common/CodeEditor.vue'
import { applyResourceToggle } from '../../views/resourceSettings'
import { useLocale } from '../../composables/useLocale'

const { t } = useLocale()
const toolList = toolsCache.items
const reloadTools = () => toolsCache.get(true)
const appStore = useAppStore()

const localTools = computed(() => toolList.value.filter((t) => t.source === 'local'))
/**Browser MCPs locked by the built-in browser mutex (shared by the hint bar and the disabled switch). */
const lockedBrowserMcps = computed(() => toolList.value.filter((t) => t.browser_locked))
const {
  visible: showToolDetail,
  selected: selectedTool,
  open: openToolDetail,
  restoreFocus: restoreDetailFocus,
} = useResourceDetail(toolList, () => ElMessage.info(t('settings.common.resourceGone')))
/**The tool parameter popover uses the details level + 300 and must sit above the details itself. */
const detailZ = 2000

const toolGroups = computed(() =>
  [
    { label: t('settings.tools.myTools'), items: localTools.value },
    ...groupDiscoveredResources(toolList.value, 'tools'),
  ].filter((group) => group.items.length),
)

/**Keys of the resources whose start/stop is in flight (for the switch loading state). */
const switchingTools = ref<Set<string>>(new Set())

/**Resource start/stop submits the backend-generated canonical state_key directly. */
async function toggleTool(row: { state_key: string }, v: boolean) {
  switchingTools.value.add(row.state_key)
  try {
    await applyResourceToggle(row.state_key, v, toolsApi.enable, reloadTools)
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : t('settings.common.toggleFailed'))
  } finally {
    switchingTools.value.delete(row.state_key)
  }
}

// === Tool CRUD (based on mcp.json, whole-config JSON editing) ===
const showToolDialog = ref(false)
const editingToolName = ref<string | null>(null)
const savingTool = ref(false)
const toolConfigJson = ref('')
const jsonError = ref('')

const NEW_TOOL_TEMPLATE = {
  name: '',
  transport: 'stdio',
  command: 'npx',
  args: ['-y', '@model/mcp-server-filesystem'],
}

function openCreateTool() {
  editingToolName.value = null
  jsonError.value = ''
  toolConfigJson.value = JSON.stringify(NEW_TOOL_TEMPLATE, null, 2)
  showToolDialog.value = true
}
function openEditTool(row: ToolItem) {
  editingToolName.value = row.name
  jsonError.value = ''
  const c = row.config || {}
  // When editing, only non-sensitive fields are echoed back; the real env/headers values are not returned, and omitting them keeps the original.
  const editable: Record<string, unknown> = {
    name: row.name,
    transport: c.transport || 'stdio',
  }
  if (c.command) editable.command = c.command
  if (Array.isArray(c.args) && c.args.length) editable.args = c.args
  if (c.url) editable.url = c.url
  // Hint that the user can add to env/headers (which overwrite).
  if (c.env && Object.keys(c.env).length)
    editable.env = Object.fromEntries(Object.keys(c.env).map((k) => [k, '']))
  if (c.headers && Object.keys(c.headers).length)
    editable.headers = Object.fromEntries(Object.keys(c.headers).map((k) => [k, '']))
  toolConfigJson.value = JSON.stringify(editable, null, 2)
  showToolDialog.value = true
}
async function saveTool() {
  jsonError.value = ''
  let parsed: Record<string, unknown>
  try {
    parsed = JSON.parse(toolConfigJson.value)
  } catch (e) {
    jsonError.value = t('settings.tools.jsonSyntaxError', { message: e instanceof Error ? e.message : String(e) })
    return
  }
  if (!parsed.name || typeof parsed.name !== 'string') {
    jsonError.value = t('settings.tools.errMissingName')
    return
  }
  // Drop env/headers entries whose value is an empty string (the edit-echo placeholder) so they are not overwritten with blanks.
  for (const field of ['env', 'headers'] as const) {
    if (parsed[field] && typeof parsed[field] === 'object') {
      const cleaned: Record<string, string> = {}
      for (const [k, v] of Object.entries(parsed[field] as Record<string, unknown>)) {
        if (typeof v === 'string' && v) cleaned[k] = v
      }
      if (Object.keys(cleaned).length) parsed[field] = cleaned
      else delete parsed[field]
    } else if (parsed[field] === '') {
      delete parsed[field]
    }
  }
  savingTool.value = true
  try {
    if (editingToolName.value) await toolsApi.update(parsed)
    else await toolsApi.create(parsed)
    await reloadTools()
    showToolDialog.value = false
    ElMessage.success(t('settings.common.saved'))
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('settings.common.saveFailed'))
  } finally {
    savingTool.value = false
  }
}
async function deleteTool(name: string) {
  try {
    await ElMessageBox.confirm(
      t('settings.tools.deleteConfirm', { name }),
      t('settings.common.warningTitle'),
      { type: 'warning' },
    )
  } catch {
    return
  }
  try {
    await toolsApi.delete(name)
    await reloadTools()
    ElMessage.success(t('settings.common.deleted'))
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('settings.common.deleteFailed'))
  }
}

defineExpose({ openCreateTool })
</script>

<style scoped src="./resource-styles.css"></style>
<style scoped>
/* Built-in browser mutex hint bar (shown while a browser MCP is locked) */
.browser-mcp-alert {
  margin-bottom: var(--space-3);
}
.tool-dialog-body {
  display: flex;
  flex-direction: column;
  gap: var(--space-2);
}
.tool-dialog-hint {
  margin: 0 0 var(--space-1) 0;
  font-size: var(--font-size-xs);
  color: var(--color-text-tertiary, #8b9098);
  line-height: 1.5;
}
.tool-dialog-hint code {
  font-family: var(--font-mono, monospace);
  background: var(--color-bg-tertiary, #ececea);
  padding: 0 var(--space-1);
  border-radius: var(--radius-tight);
  font-size: var(--font-size-caption);
}
.tool-dialog-error {
  margin: 0;
  font-size: var(--font-size-xs);
  color: var(--color-danger, #c45c4a);
}
/* The editor needs a fixed height inside the dialog */
.tool-dialog-body :deep(.code-editor) {
  height: var(--size-80);
}
</style>
