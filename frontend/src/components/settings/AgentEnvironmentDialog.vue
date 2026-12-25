<template>
  <component :is="inline ? 'div' : ElDialog" :model-value="modelValue" :title="title" width="min(760px, calc(100vw - 32px))" append-to-body destroy-on-close
    :close-on-click-modal="false" class="environment-editor" @update:model-value="setOpen">
    <div class="environment-context">
      <span>{{ t(scope === 'public' ? 'settings.deviceEnv.publicBrief' : 'settings.deviceEnv.deviceBrief') }}</span>
      <el-tooltip :content="t('settings.deviceEnv.hint')" placement="top" :show-after="250">
        <button type="button" class="environment-help" :aria-label="t('settings.deviceEnv.help')"><el-icon><InfoFilled /></el-icon></button>
      </el-tooltip>
    </div>
    <p class="environment-inherited">{{ t('settings.deviceEnv.secretBrief') }}</p>
    <el-alert v-if="error" :title="error" type="error" :closable="false" show-icon class="environment-error" />
    <div v-if="loading" class="environment-loading" role="status">{{ t('common.loading') }}</div>
    <div v-else-if="loadFailed" class="environment-loading"><el-button @click="load">{{ t('common.retry') }}</el-button></div>
    <template v-else>
      <div class="environment-table">
        <header class="environment-toolbar">
          <div class="environment-table-title">{{ t('settings.devices.tabEnvironment') }}<span class="environment-count">{{ rows.length }}</span></div>
          <el-button v-if="rows.length" text :icon="Plus" :disabled="saving" @click="add">{{ t('chat.deviceEnv.add') }}</el-button>
        </header>
        <div v-if="!rows.length" class="environment-empty">
          <p>{{ t(scope === 'public' ? 'settings.deviceEnv.publicEmpty' : 'settings.deviceEnv.empty') }}</p>
          <el-button :icon="Plus" :disabled="saving" @click="add">{{ t('chat.deviceEnv.add') }}</el-button>
        </div>
        <template v-else>
          <div class="environment-columns" aria-hidden="true">
            <span>{{ t('settings.deviceEnv.nameColumn') }}</span><span>{{ t('settings.deviceEnv.valueColumn') }}</span>
            <el-tooltip :content="t('settings.deviceEnv.secretBrief')" placement="top"><span class="environment-secret-heading">{{ t('settings.deviceEnv.secretColumn') }}<el-icon><InfoFilled /></el-icon></span></el-tooltip><span></span>
          </div>
          <div class="environment-list">
            <div v-for="(row, index) in rows" :key="row.id" class="environment-row">
              <el-input v-model="row.name" :aria-label="t('chat.deviceEnv.name', { n: index + 1 })" :placeholder="t('chat.deviceEnv.namePlaceholder')" :disabled="saving" autocomplete="off" />
              <div class="environment-value">
                <el-input v-model="row.value" :type="row.secret ? 'password' : 'text'" :show-password="row.secret && row.replace"
                  :aria-label="t('chat.deviceEnv.value', { n: index + 1 })" :placeholder="row.secret && !row.replace ? t('chat.deviceEnv.secretSet') : t('chat.deviceEnv.valuePlaceholder')"
                  :disabled="saving || (row.secret && !row.replace)" autocomplete="new-password" />
                <el-button v-if="row.secret && !row.replace" text @click="row.replace = true" :disabled="saving">{{ t('chat.deviceEnv.replace') }}</el-button>
              </div>
              <el-checkbox v-model="row.secret" :aria-label="t('settings.deviceEnv.encryptAria', { n: index + 1 })" :disabled="saving" @change="toggleSecret(row)" />
              <el-button text :icon="Delete" :aria-label="t('chat.deviceEnv.remove', { n: index + 1 })" :disabled="saving" @click="rows.splice(index, 1)" />
            </div>
          </div>
        </template>
      </div>
      <p v-if="scope === 'device' && inheritedNames.length" class="environment-inherited">{{ t('settings.deviceEnv.inherited', { names: inheritedNames.join(', ') }) }}</p>
    </template>
    <div v-if="inline && !hideActions" class="environment-inline-actions">
      <el-button :disabled="saving || loading" text @click="load">{{ t('settings.deviceEnv.reset') }}</el-button>
      <el-button type="primary" :loading="saving" :disabled="loading || loadFailed" @click="save">{{ t('common.save') }}</el-button>
    </div>
    <template v-if="!inline" #footer>
      <el-button @click="setOpen(false)">{{ t('common.cancel') }}</el-button>
      <el-button type="primary" :loading="saving" :disabled="loading || loadFailed" @click="save">{{ t('common.save') }}</el-button>
    </template>
  </component>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, watch } from "vue";
import { ElDialog, ElMessage } from "element-plus/es/components/index.mjs";
import { Delete, Plus, InfoFilled } from "../../icons/element";
import { useLocale } from "../../composables/useLocale";
import { agentDeviceEnvApi } from "../../api/agentDeviceEnv";
import { deviceEnvDraftError, deviceEnvPayload, deviceEnvRows, type DeviceEnvDraftRow } from "../../utils/deviceEnvDraft";
import { onUserScopeReset, userScopeOwner, userScopeVersion } from "../../utils/userScope";
const props = defineProps<{ modelValue: boolean; scope: "public" | "device"; deviceId?: string; deviceName?: string; inline?: boolean; hideActions?: boolean }>();
const emit = defineEmits<{ 'update:modelValue': [value: boolean]; saved: [] }>();
const { t } = useLocale();
const title = computed(() => props.scope === 'public' ? t('settings.deviceEnv.publicTitle') : t('settings.deviceEnv.deviceTitle', { name: props.deviceName || props.deviceId || '' }));
const rows = ref<DeviceEnvDraftRow[]>([]), inheritedNames = ref<string[]>([]);
const loading = ref(false), saving = ref(false), loadFailed = ref(false), error = ref("");
let generation = 0, controller: AbortController | undefined, nextId = 0;
function reset(): void {
  generation++; controller?.abort(); controller = undefined;
  rows.value = []; inheritedNames.value = []; loading.value = false; saving.value = false; loadFailed.value = false; error.value = "";
}
function setOpen(open: boolean): void { if (!open) reset(); emit('update:modelValue', open); }
function current(version: number, owner: number): boolean { return version === generation && owner === userScopeVersion() && props.modelValue; }
async function load(): Promise<void> {
  reset(); if (!props.modelValue) return;
  if (props.inline && props.scope === 'public' && !userScopeOwner()) { loadFailed.value = true; return; }
  const version = generation, owner = userScopeVersion();
  controller = new AbortController(); loading.value = true;
  try {
    const response = await agentDeviceEnvApi.get(controller.signal);
    if (!current(version, owner)) return;
    const env = props.scope === 'public' ? response.public_env : response.devices.find(device => device.device_id === props.deviceId)?.env || {};
    rows.value = deviceEnvRows(env).map(row => ({ ...row, id: nextId++ }));
    inheritedNames.value = Object.keys(response.public_env);
  } catch (cause) {
    if (!current(version, owner)) return;
    loadFailed.value = true; error.value = cause instanceof Error ? cause.message : String(cause);
  } finally { if (current(version, owner)) loading.value = false; }
}
function add(): void { rows.value.push({ id: nextId++, name: '', value: '', secret: false, replace: true }); }
function toggleSecret(row: DeviceEnvDraftRow): void { if (!row.replace) row.value = ''; row.replace = true; }
async function save(): Promise<void> {
  if (saving.value || loading.value || loadFailed.value) return;
  const validation = deviceEnvDraftError(rows.value);
  if (validation) { error.value = t(`chat.deviceEnv.validation.${validation}`); return; }
  const version = generation, owner = userScopeVersion();
  saving.value = true; error.value = '';
  try {
    const env = deviceEnvPayload(rows.value);
    if (props.scope === 'public') await agentDeviceEnvApi.save({ scope: 'public', env }, controller?.signal);
    else {
      if (!props.deviceId) throw new Error(t('settings.deviceEnv.deviceMissing'));
      await agentDeviceEnvApi.save({ scope: 'device', device_id: props.deviceId, env }, controller?.signal);
    }
    if (!current(version, owner)) return;
    emit('saved');
    if (props.inline) { ElMessage.success(t('settings.deviceEnv.saved')); await load(); }
    else setOpen(false);
  } catch (cause) { if (current(version, owner)) error.value = cause instanceof Error ? cause.message : String(cause); }
  finally { if (current(version, owner)) saving.value = false; }
}
watch(() => [props.modelValue, props.scope, props.deviceId] as const, () => { if (props.modelValue) void load(); else reset(); }, { immediate: true });
const stopOwner = onUserScopeReset(() => {
  reset();
  // A standalone inline page remains mounted with modelValue=true. Block empty-table saves until the new
  // identity's masked configuration has loaded; device dialogs are closed by their owning settings panel.
  loadFailed.value = true;
  if (props.inline && props.scope === 'public') {
    void nextTick(() => { if (props.modelValue && userScopeOwner()) void load(); });
  } else emit('update:modelValue', false);
});
defineExpose({ save, reload: load, saving, loading, loadFailed });
onBeforeUnmount(() => { stopOwner(); reset(); });
</script>

<style scoped>
.environment-context { display: flex; align-items: center; gap: var(--space-2); color: var(--color-text-secondary); font-size: var(--font-size-sm); line-height: 1.6; margin-bottom: var(--space-4); }
.environment-help { display: inline-flex; flex: 0 0 auto; padding: 0; border: 0; background: transparent; color: var(--color-text-tertiary); cursor: help; }
.environment-table { border: 1px solid var(--color-border-light); border-radius: var(--radius-md); overflow: hidden; background: var(--color-bg-primary); }
.environment-toolbar { min-height: 48px; display: flex; justify-content: space-between; align-items: center; gap: var(--space-3); padding: var(--space-2) var(--space-4); border-bottom: 1px solid var(--color-border-light); }
.environment-table-title { display: flex; align-items: center; gap: var(--space-2); font-size: var(--font-size-sm); font-weight: 600; color: var(--color-text-primary); }
.environment-count { font-size: var(--font-size-xs); color: var(--color-text-tertiary); font-weight: 400; font-variant-numeric: tabular-nums; }
.environment-empty { display: flex; flex-direction: column; align-items: center; justify-content: center; gap: var(--space-4); padding: var(--space-10) var(--space-4); }
.environment-empty p { margin: 0; color: var(--color-text-tertiary); font-size: var(--font-size-sm); }
.environment-columns, .environment-row { display: grid; grid-template-columns: minmax(120px, 1fr) minmax(160px, 1.5fr) 52px 32px; align-items: center; gap: var(--space-3); padding: var(--space-2) var(--space-4); }
.environment-columns { background: var(--color-bg-secondary); color: var(--color-text-secondary); font-size: var(--font-size-xs); }
.environment-secret-heading { display: inline-flex; align-items: center; gap: var(--space-1); }
.environment-row { padding-top: var(--space-3); padding-bottom: var(--space-3); border-top: 1px solid var(--color-border-lighter); }
.environment-row:first-child { border-top: 0; }
.environment-row > * { min-width: 0; }
.environment-row > .el-checkbox { justify-self: center; margin-right: 0; }
.environment-row > .el-button { margin-left: 0; padding-left: 8px; padding-right: 8px; }
.environment-value { display: flex; min-width: 0; align-items: center; gap: var(--space-1); }
.environment-value .el-button { margin-left: 0; }
.environment-loading { color: var(--color-text-tertiary); font-size: var(--font-size-sm); padding: var(--space-8) var(--space-4); text-align: center; }
.environment-error { margin-bottom: var(--space-3); }
.environment-inherited { color: var(--color-text-tertiary); font-size: var(--font-size-xs); line-height: 1.6; overflow-wrap: anywhere; margin: var(--space-3) 0 0; }
.environment-inline-actions { display: flex; justify-content: space-between; align-items: center; gap: var(--space-2); margin-top: var(--space-5); }
@media (max-width: 600px) {
  .environment-columns { display: none; }
  .environment-row { grid-template-columns: minmax(0, 1fr) 32px; gap: var(--space-2); }
  .environment-row > :first-child, .environment-row > .environment-value { grid-column: 1; }
  .environment-row > .el-checkbox { grid-column: 2; grid-row: auto; }
  .environment-row > .el-button { grid-column: 2; }
}
</style>
