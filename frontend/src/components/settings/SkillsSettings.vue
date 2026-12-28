<template>
  <div class="settings-section">
    <section v-for="group in skillGroups" :key="group.label" class="resource-group">
      <h3 class="section-subtitle">
        {{ group.label }}<span>{{ group.items.length }}</span>
      </h3>
      <div class="resource-list">
        <ResourceRow
          v-for="row in group.items"
          :key="row.state_key"
          :name="row.name"
          :description="row.description"
          :source-path="resourceSourcePath(row)"
          :disabled="!row.enabled"
          @open="openSkillDetail(row)"
        >
          <template #icon
            ><el-icon><MagicStick /></el-icon
          ></template>
          <template v-if="row.version" #badges
            ><span class="resource-tag">{{ row.version }}</span></template
          >
          <template #controls>
            <el-tooltip v-if="row.source === 'builtin'" :content="t('settings.skills.builtinTooltip')"
              ><span class="resource-readonly"
                ><el-icon><Lock /></el-icon>{{ t('settings.common.builtinBadge') }}</span
              ></el-tooltip
            >
            <el-switch
              v-else
              :model-value="row.enabled"
              :loading="switchingSkills.has(row.state_key)"
              :aria-label="t('settings.skills.enableSkillAria', { name: row.name })"
              @change="(v: boolean) => toggleSkill(row, v)"
            />
          </template>
          <template #actions
            ><el-button
              v-if="row.editable && row.source !== 'builtin'"
              text
              type="danger"
              :icon="Delete"
              :title="t('settings.skills.deleteSkill')"
              :aria-label="t('settings.skills.deleteSkillAria', { name: row.name })"
              @click="deleteSkill(row.name)"
          /></template>
        </ResourceRow>
      </div>
    </section>
    <div v-if="!skillList.length" class="empty-state">
      <el-icon class="empty-icon"><MagicStick /></el-icon>
      <p>{{ t('settings.skills.emptyHint') }}</p>
    </div>
    <ResourcePreviewDialog
      v-if="showSkillDetail"
      :visible="showSkillDetail"
      :target="skillPreview.target"
      :error="skillPreview.error"
      @close="showSkillDetail = false"
      @retry="reloadSkills"
      @close-auto-focus="restoreDetailFocus"
    />

    <!-- Skill upload dialog (upload a single .md file or a .zip skill package) -->
    <el-dialog class="settings-resource-dialog" v-model="showSkillDialog" :title="t('settings.skills.uploadTitle')" width="var(--size-130)">
      <el-form label-position="top">
        <el-form-item :label="t('settings.skills.fieldName')">
          <el-input
            v-model="skillForm.name"
            :placeholder="t('settings.skills.namePlaceholder')"
          />
        </el-form-item>
        <el-form-item :label="t('settings.skills.fieldFile')">
          <el-upload
            ref="uploadRef"
            :auto-upload="false"
            :limit="1"
            :on-change="onSkillFileChange"
            :on-exceed="onSkillFileExceed"
            :on-remove="onSkillFileRemove"
            :file-list="skillFileList"
            accept=".md,.zip"
            drag
          >
            <el-icon class="el-icon--upload"><UploadFilled /></el-icon>
            <div class="el-upload__text">{{ t('settings.skills.dropHint') }}<em>{{ t('settings.skills.clickToChoose') }}</em></div>
            <template #tip>
              <div class="el-upload__tip">
                {{ t('settings.skills.uploadTip') }}
              </div>
            </template>
          </el-upload>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="showSkillDialog = false">{{ t('common.cancel') }}</el-button>
        <el-button
          type="primary"
          :loading="savingSkill"
          :disabled="!skillSelectedFile"
          @click="saveSkill"
          >{{ t('settings.skills.upload') }}</el-button
        >
      </template>
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
/**Skill settings panel: grouped by source, and operations act on the server-side resource identity. */

import { ref, computed, onScopeDispose } from 'vue'
import ResourceRow from './ResourceRow.vue'
import { useResourceDetail } from './settingsSelection'
import { groupDiscoveredResources, resourceSourcePath } from '../../utils/resourceDisplay'
import { ElMessage, ElMessageBox } from 'element-plus/es/components/index.mjs'
import type { UploadFile, UploadInstance, UploadRawFile, UploadUserFile } from 'element-plus'
import { MagicStick, UploadFilled, Delete, Lock } from '../../icons/element'
import { skillsApi, SKILL_UPLOAD_LIMIT_BYTES } from '../../api'
import { skillsCache } from '../../caches/resources'
import { applyResourceToggle } from '../../views/resourceSettings'
import ResourcePreviewDialog from '../common/ResourcePreviewDialog.vue'
import { skillPreviewTarget } from '../common/resourcePreview'
import { onEngineSelectionChange } from '../../services/engineSelection'
import { useLocale } from '../../composables/useLocale'

const { t } = useLocale()
const skillList = skillsCache.items
const reloadSkills = () => skillsCache.get(true)

const localSkills = computed(() =>
  skillList.value.filter((s) => s.source === 'local' || s.source === 'market'),
)
/**Built-in skills: shipped with the product, always enabled and never disableable or deletable; shown in a separate read-only group. */
const builtinSkills = computed(() => skillList.value.filter((s) => s.source === 'builtin'))
const skillGroups = computed(() =>
  [
    { label: t('settings.skills.mySkills'), items: localSkills.value },
    { label: t('settings.skills.builtinSkills'), items: builtinSkills.value },
    ...groupDiscoveredResources(skillList.value, 'skills'),
  ].filter((group) => group.items.length),
)

/**Keys of the resources whose start/stop is in flight (for the switch loading state). */
const switchingSkills = ref<Set<string>>(new Set())

async function toggleSkill(row: { state_key: string }, v: boolean) {
  switchingSkills.value.add(row.state_key)
  try {
    await applyResourceToggle(row.state_key, v, skillsApi.enable, reloadSkills)
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : t('settings.common.toggleFailed'))
  } finally {
    switchingSkills.value.delete(row.state_key)
  }
}

const {
  visible: showSkillDetail,
  selected: viewingSkill,
  open: openSkillDetail,
  restoreFocus: restoreDetailFocus,
} = useResourceDetail(skillList, () => ElMessage.info(t('settings.common.resourceGone')))
const skillPreview = computed(() => {
  if (!viewingSkill.value) return { target: undefined, error: '' }
  try {
    return { target: skillPreviewTarget(viewingSkill.value), error: '' }
  } catch (error) {
    return { target: undefined, error: error instanceof Error ? error.message : String(error) }
  }
})
onScopeDispose(onEngineSelectionChange(() => { showSkillDetail.value = false }))

/**Skill upload dialog. */
const showSkillDialog = ref(false)
/** The server refuses a larger body with 413; refusing it here spares the user the upload. */
const withinSkillUploadLimit = (file: File): boolean => file.size <= SKILL_UPLOAD_LIMIT_BYTES
const skillForm = ref({ name: '' })
/**The selected raw file (el-upload is controlled: file-list is only for display). */
const skillSelectedFile = ref<File | null>(null)
const skillFileList = ref<UploadUserFile[]>([])
const uploadRef = ref<UploadInstance>()
function openCreateSkill() {
  skillForm.value = { name: '' }
  skillSelectedFile.value = null
  skillFileList.value = []
  showSkillDialog.value = true
}
/**Records the raw File when a file is picked (el-upload wraps it in an UploadFile and only raw is the native File). */
function onSkillFileChange(file: UploadFile) {
  if (!file.raw) return
  const lower = file.name.toLowerCase()
  if (!lower.endsWith('.md') && !lower.endsWith('.zip')) {
    ElMessage.warning(t('settings.skills.errFileType'))
    skillFileList.value = []
    return
  }
  if (!withinSkillUploadLimit(file.raw)) {
    ElMessage.warning(t('settings.skills.errFileTooLarge', { limit: SKILL_UPLOAD_LIMIT_BYTES / (1024 * 1024) }))
    skillFileList.value = []
    return
  }
  skillSelectedFile.value = file.raw as UploadRawFile
  // The name defaults to the filename without its extension, and the user can change it.
  if (!skillForm.value.name.trim()) {
    skillForm.value.name = file.name.replace(/\.(md|zip)$/i, '')
  }
}
function onSkillFileExceed(files: File[]) {
  // limit=1: replaces the previous choice with the newest file.
  uploadRef.value?.clearFiles()
  const f = files[0]
  if (!f) return
  uploadRef.value?.handleStart(f as UploadRawFile)
}
function onSkillFileRemove() {
  skillSelectedFile.value = null
  skillFileList.value = []
}
const savingSkill = ref(false)
async function saveSkill() {
  const file = skillSelectedFile.value
  if (!file) {
    ElMessage.warning(t('settings.skills.errNoFile'))
    return
  }
  // Checked again here, not only when the file was picked: the upload button is what sends the
  // body, and a file that grew since it was chosen is refused before it leaves this machine.
  if (!withinSkillUploadLimit(file)) {
    ElMessage.warning(t('settings.skills.errFileTooLarge', { limit: SKILL_UPLOAD_LIMIT_BYTES / (1024 * 1024) }))
    return
  }
  savingSkill.value = true
  try {
    await skillsApi.upload(skillForm.value.name.trim(), file)
    await reloadSkills()
    showSkillDialog.value = false
    ElMessage.success(t('settings.skills.uploaded'))
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : t('settings.skills.uploadFailed'))
  } finally {
    savingSkill.value = false
  }
}
async function deleteSkill(name: string) {
  try {
    await ElMessageBox.confirm(
      t('settings.skills.deleteConfirm', { name }),
      t('settings.common.deleteConfirmTitle'),
      { type: 'warning' },
    )
  } catch {
    return
  }
  try {
    await skillsApi.delete(name)
    await reloadSkills()
    ElMessage.success(t('settings.common.deleted'))
  } catch (err) {
    ElMessage.error(err instanceof Error ? err.message : t('settings.common.deleteFailed'))
  }
}

defineExpose({ openCreateSkill })
</script>

<style scoped src="./resource-styles.css"></style>
