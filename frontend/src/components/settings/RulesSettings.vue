<template>
  <div class="settings-section">
    <section v-for="group in ruleGroups" :key="group.label" class="resource-group">
      <h3 class="section-subtitle">
        {{ group.label }}<span>{{ group.items.length }}</span>
      </h3>
      <div class="resource-list">
        <ResourceRow
          v-for="row in group.items"
          :key="row.state_key"
          :name="row.name"
          :description="row.content.slice(0, 180)"
          :source-path="resourceSourcePath(row)"
          :disabled="!row.enabled"
          @open="openRuleDetail(row)"
        >
          <template #icon
            ><el-icon><Document /></el-icon
          ></template>
          <template #controls
            ><el-switch
              :model-value="row.enabled"
              :loading="switchingRules.has(row.state_key)"
              :aria-label="t('settings.rules.enableRuleAria', { name: row.name })"
              @change="(v: boolean) => toggleRule(row, v)"
          /></template>
          <template #actions
            ><el-button
              v-if="row.editable"
              text
              type="danger"
              :icon="Delete"
              :title="t('settings.rules.deleteRule')"
              :aria-label="t('settings.rules.deleteRuleAria', { name: row.name })"
              @click="deleteRule(row.name)"
          /></template>
        </ResourceRow>
      </div>
    </section>
    <div v-if="!ruleList.length" class="empty-state">
      <el-icon class="empty-icon"><Document /></el-icon>
      <p>{{ t('settings.rules.emptyHint') }}</p>
    </div>
    <!-- Rule detail: Markdown rendering -->
    <el-dialog
      v-model="showRuleDetail"
      @close-auto-focus="restoreDetailFocus"
      :title="viewingRule?.name"
      width="var(--size-190)"
      class="settings-resource-dialog"
      append-to-body
    >
      <div v-if="viewingRule" class="rule-detail">
        <div v-if="viewingRule.location?.path" class="rule-detail-path mono">
          {{ viewingRule.location.path }}
        </div>
        <MarkdownRenderer :content="viewingRule.content" class="rule-detail-body" />
      </div>
    </el-dialog>

    <!-- Rule creation dialog (name + body) -->
    <el-dialog
      class="settings-resource-dialog"
      v-model="showRuleDialog"
      :title="editingRuleName ? t('settings.rules.editRule') : t('settings.create.rules')"
      width="var(--size-140)"
    >
      <el-form label-position="top">
        <el-form-item :label="t('settings.rules.fieldName')">
          <el-input
            v-model="ruleForm.name"
            :placeholder="t('settings.rules.namePlaceholder')"
          />
        </el-form-item>
        <el-form-item :label="t('settings.rules.fieldContent')">
          <el-input
            v-model="ruleForm.content"
            type="textarea"
            :rows="8"
            :placeholder="t('settings.rules.contentPlaceholder')"
          />
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="showRuleDialog = false">{{ t('common.cancel') }}</el-button>
        <el-button
          type="primary"
          :loading="savingRule"
          :disabled="!ruleForm.name.trim() || !ruleForm.content.trim()"
          @click="saveRule"
          >{{ t('settings.common.save') }}</el-button
        >
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
/** Rules settings panel: grouped by source; actions are keyed by server resource identity. */

import { ref, computed } from 'vue'
import ResourceRow from './ResourceRow.vue'
import { useResourceDetail } from './settingsSelection'
import { groupDiscoveredResources, resourceSourcePath } from '../../utils/resourceDisplay'
import { ElMessage, ElMessageBox } from 'element-plus/es/components/index.mjs'
import { Document, Delete } from '../../icons/element'
import { rulesApi } from '../../api'
import { rulesCache } from '../../caches/resources'
import { applyResourceToggle } from '../../views/resourceSettings'
import MarkdownRenderer from '../chat/MarkdownRenderer.vue'
import { useLocale } from '../../composables/useLocale'

const { t } = useLocale()
const ruleList = rulesCache.items
const reloadRules = () => rulesCache.get(true)

const localRules = computed(() => ruleList.value.filter((r) => r.source === 'local'))
const ruleGroups = computed(() =>
  [
    { label: t('settings.rules.myRules'), items: localRules.value },
    ...groupDiscoveredResources(ruleList.value, 'rules'),
  ].filter((group) => group.items.length),
)

/** Resource keys whose enable switch is toggling (drives the switch loading state). */
const switchingRules = ref<Set<string>>(new Set())

async function toggleRule(row: { state_key: string }, v: boolean) {
  switchingRules.value.add(row.state_key)
  try {
    await applyResourceToggle(row.state_key, v, rulesApi.enable, reloadRules)
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : t('settings.common.toggleFailed'))
  } finally {
    switchingRules.value.delete(row.state_key)
  }
}

const {
  visible: showRuleDetail,
  selected: viewingRule,
  open: openRuleDetail,
  restoreFocus: restoreDetailFocus,
} = useResourceDetail(ruleList, () => ElMessage.info(t('settings.common.resourceGone')))

/** Rule creation/edit dialog. */
const showRuleDialog = ref(false)
const savingRule = ref(false)
const editingRuleName = ref('')
const ruleForm = ref({ name: '', content: '' })
function openCreateRule() {
  editingRuleName.value = ''
  ruleForm.value = { name: '', content: '' }
  showRuleDialog.value = true
}
async function saveRule() {
  savingRule.value = true
  try {
    await rulesApi.create({ name: ruleForm.value.name, content: ruleForm.value.content })
    await reloadRules()
    showRuleDialog.value = false
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : t('settings.common.saveFailed'))
  } finally {
    savingRule.value = false
  }
}
async function deleteRule(name: string) {
  try {
    await ElMessageBox.confirm(
      t('settings.rules.deleteConfirm', { name }),
      t('settings.common.deleteConfirmTitle'),
      { type: 'warning' },
    )
  } catch {
    return
  }
  try {
    await rulesApi.delete(name)
    await reloadRules()
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : t('settings.common.deleteFailed'))
  }
}

defineExpose({ openCreateRule })
</script>

<style scoped src="./resource-styles.css"></style>
<style scoped>
.rule-detail {
  display: flex;
  flex-direction: column;
  gap: var(--space-3);
}
.rule-detail-path {
  font-size: var(--font-size-caption);
  color: var(--color-text-tertiary);
  font-family: var(--font-mono, 'SF Mono', Menlo, monospace);
  word-break: break-all;
}
.rule-detail-body {
  max-height: 60vh;
  overflow-y: auto;
  padding-right: var(--space-1);
}
</style>
