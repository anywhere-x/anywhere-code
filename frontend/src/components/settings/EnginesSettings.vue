<template>
  <div class="engines-settings">

    <div class="engines-overview">
      <p>{{ t('engines.description') }}</p>
      <span v-if="items.length">{{ t('engines.summary', { total: items.length, remote: remoteCount }) }}</span>
    </div>

    <p v-if="directory?.status.value === 'loading'" class="engines-note" role="status">
      {{ t('engines.loading') }}
    </p>
    <div v-else-if="directory?.status.value === 'error'" class="engines-alert" role="alert">
      <span>{{ t(engineErrorMessageKey(directory.error.value?.code ?? '')) }}</span>
      <el-button text @click="directory.load()">{{ t('engines.retry') }}</el-button>
    </div>
    <p v-else-if="operationError" class="engines-alert" role="alert">{{ t(engineErrorMessageKey(operationError)) }}</p>

    <div v-if="items.length" class="engines-grid" role="group" :aria-label="t('engines.title')" :aria-busy="directory?.status.value === 'loading'">
      <article
        v-for="connection in items"
        :key="connection.connection_id"
        class="engine-card"
        :aria-label="engineDisplayName(connection)"
        :class="{ 'is-unavailable': !isAvailable(connection) }"
      >
        <header class="engine-card-header">
          <button
            type="button"
            class="engine-icon-well"
            :aria-label="t('engines.appearance.changeColor', { name: engineDisplayName(connection) })"
            :aria-expanded="appearanceConnectionId === connection.connection_id"
            :aria-controls="appearanceConnectionId === connection.connection_id ? paletteId : undefined"
            :title="t('engines.appearance.color')"
            @click="toggleColorPalette(connection.connection_id, $event)"
          >
            <EngineRunIcon :kind="connection.kind" :color="engineIconColor(connection)" />
          </button>
          <div class="engine-card-heading">
            <h3 :title="engineDisplayName(connection)">{{ engineDisplayName(connection) }}</h3>
            <span>{{ connection.kind === 'builtin_local' ? t('engines.runsOnThisComputer') : t('engines.kindRemote') }}</span>
          </div>
          <div class="engine-header-controls">
            <span class="engine-presence" :class="{ 'is-online': isReadyForUse(connection) }">
              <i aria-hidden="true"></i>{{ t(presenceLabel(connection)) }}
            </span>
          </div>
        </header>

        <div v-if="appearanceConnectionId === connection.connection_id" :id="paletteId" class="engine-color-palette"
          @keydown.esc.stop.prevent="closeColorPalette(true)"
        >
          <div class="engine-color-options" role="group" :aria-label="t('engines.appearance.color')">
            <button type="button" class="engine-color-auto" :aria-pressed="activeColorPreference === 'auto'"
              @click="changeColor(connection, 'auto')">{{ t('engines.appearance.auto') }}</button>
            <button v-for="option in engineIconPalette" :key="option.id" type="button" class="engine-color-swatch"
              :aria-pressed="activeColorPreference === option.id"
              :aria-label="t(`engines.appearance.colors.${option.id}`)"
              :title="t(`engines.appearance.colors.${option.id}`)"
              @click="changeColor(connection, option.id)"
            ><span :style="{ backgroundColor: option.color }" aria-hidden="true"></span></button>
          </div>
          <p v-if="colorSaveFailed || activeColorPreference === undefined" class="engine-color-error" role="alert">
            {{ t(colorSaveFailed ? 'engines.appearance.saveFailed' : 'engines.appearance.readFailed') }}
          </p>
        </div>

        <div class="engine-connection">
          <span class="engine-connection-label">{{ t('engines.endpoint') }}</span>
          <code :title="connection.endpoint">{{ connection.endpoint }}</code>
        </div>

        <dl class="engine-meta">
          <dt>{{ t('engines.productId') }}</dt>
          <dd :title="connection.product_id">{{ connection.product_id }}</dd>
        </dl>

        <!-- 此电脑接入该引擎：默认开启。关闭后本机在该引擎下不可作为设备使用，不影响已在本机运行的任务。 -->
        <div v-if="connection.kind === 'manual_remote' && connection.state === 'active'" class="engine-local-device">
          <el-switch :model-value="connection.local_device_allowed" :disabled="!!operation"
            :aria-label="t('engines.localDevice.label')" :id="`engine-local-device-${connection.connection_id}`"
            @change="setLocalDevice(connection, $event === true)" />
          <div class="engine-local-device-text">
            <label :for="`engine-local-device-${connection.connection_id}`">{{ t('engines.localDevice.label') }}</label>
            <p>{{ t(connection.local_device_allowed ? 'engines.localDevice.onHint' : 'engines.localDevice.offHint') }}</p>
            <div v-if="localDevices.status(connection).state !== 'idle'" class="engine-device-status" role="status">
              <span>{{ t(localStatusLabel(connection)) }}</span>
              <el-button v-if="connection.local_device_allowed && canRetryDeviceHostConnection(localDevices.status(connection))" link type="primary"
                :disabled="!!operation" @click="retryLocalDevice(connection)">{{ t('engines.retryDevice') }}</el-button>
              <el-button v-else-if="localDevices.status(connection).state === 'ready'" link type="primary"
                :disabled="!!operation" @click="copyLocalDevice(connection)">{{ t('settings.devices.share.copy') }}</el-button>
            </div>
          </div>
        </div>

        <p class="engine-hint">{{ t('engines.restored') }}</p>

        <footer class="engine-card-footer">
          <!-- 内置本地连接由桌面宿主托管：可查看，但不可编辑/移除 -->
          <span v-if="connection.kind === 'builtin_local'" class="engine-managed-note">
            <el-icon aria-hidden="true"><Lock /></el-icon>{{ t('engines.managed') }}
          </span>
          <template v-else>
            <el-button v-if="connection.state === 'active' && connection.configuration_sharing_allowed" size="small"
              class="engine-action" :disabled="!!operation" @click="deactivate(connection)"
            >{{ t('engines.deactivate') }}</el-button>
            <el-button size="small" class="engine-action" :disabled="!!operation" @click="openEditor(connection)">
              {{ t('engines.edit') }}
            </el-button>
            <el-button size="small" class="engine-action is-danger" :disabled="!!operation" @click="remove(connection)">
              {{ t('engines.remove') }}
            </el-button>
          </template>
        </footer>
      </article>
    </div>

    <div v-else-if="directory?.status.value === 'ready'" class="engines-empty">
      <div class="engines-empty-icon"><el-icon><Engine /></el-icon></div>
      <h3>{{ t('engines.emptyTitle') }}</h3>
      <p>{{ t('engines.emptyHint') }}</p>
      <el-button type="primary" plain @click="openEditor()">{{ t('engines.add') }}</el-button>
    </div>

    <!-- 新增与编辑共用同一个弹窗：关闭即清草稿，避免私钥草稿留在页面上 -->
    <el-dialog
      v-model="showEditor"
      :title="editor.draft.value?.original ? t('engines.editTitle') : t('engines.add')"
      width="min(var(--size-140), calc(100vw - var(--size-8)))"
      class="engine-editor-dialog"
      top="8vh"
      :close-on-click-modal="!editor.busy.value"
      :close-on-press-escape="!editor.busy.value"
      :show-close="!editor.busy.value"
      destroy-on-close
      @closed="closeEditor"
    >
      <EngineConnectionForm v-if="showEditor" :editor="editor" @saved="saved" @cancel="showEditor = false" />
    </el-dialog>
  </div>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useId } from "vue";
import { ElMessage, ElMessageBox } from "element-plus/es/components/index.mjs";
import { Engine, Lock } from "../../icons/element";
import * as api from "../../api";
import type { EngineConnectionDTO } from "../../../../contracts/engine-connections";
import { engineDirectory, ensureEngineDirectory, retryDeviceHostConnection, useLocalDeviceStatuses } from "../../services/engineSelection";
import { canRetryDeviceHostConnection, deviceHostErrorMessageKey } from "../../services/deviceHostSelection";
import { engineShareRevision, writeDeviceShare } from "./deviceShare";
import { engineColorPreference, engineIconColor, engineIconPalette, setEngineColorPreference, type EngineColorPreference } from "../../stores/engineAppearance";
import { createEngineConnectionEditor } from "../../stores/engineConnectionEditor";
import { engineDirectoryError } from "../../stores/engineDirectory";
import { engineErrorMessageKey } from "../../utils/engineErrorMessage";
import { engineDisplayName } from "../../utils/engineDisplay";
import { onUserScopeReset, userScopeVersion } from "../../utils/userScope";
import { useLocale } from "../../composables/useLocale";
import EngineRunIcon from "../common/EngineRunIcon.vue";
import EngineConnectionForm from "./EngineConnectionForm.vue";

const { t } = useLocale();
const directory = computed(() => engineDirectory.value);
const items = computed<readonly Readonly<EngineConnectionDTO>[]>(() => directory.value?.items.value ?? []);
const remoteCount = computed(() => items.value.filter((item) => item.kind === "manual_remote").length);

const paletteId = useId();
const appearanceConnectionId = ref<string | null>(null);
const colorSaveFailed = ref(false);
let paletteTrigger: HTMLButtonElement | null = null;
const activeColorPreference = computed(() => {
  const connection = items.value.find(item => item.connection_id === appearanceConnectionId.value);
  return connection && engineColorPreference(connection);
});

function toggleColorPalette(connectionId: string, event: MouseEvent) {
  if (appearanceConnectionId.value === connectionId) {
    closeColorPalette();
    return;
  }
  appearanceConnectionId.value = connectionId;
  colorSaveFailed.value = false;
  paletteTrigger = event.currentTarget as HTMLButtonElement;
}
function closeColorPalette(restoreFocus = false) {
  appearanceConnectionId.value = null;
  colorSaveFailed.value = false;
  if (restoreFocus) paletteTrigger?.focus();
  paletteTrigger = null;
}
function changeColor(connection: Readonly<EngineConnectionDTO>, preference: EngineColorPreference) {
  colorSaveFailed.value = !setEngineColorPreference(connection, preference);
}

/** 只有已启用且已配置凭证的连接才能承接新会话。 */
function isAvailable(connection: Readonly<EngineConnectionDTO>): boolean {
  return connection.state === "active" && connection.credential_configured;
}
function isReadyForUse(connection: Readonly<EngineConnectionDTO>): boolean {
  return isAvailable(connection) && (connection.kind === "builtin_local" || connection.configuration_sharing_allowed);
}
function presenceLabel(connection: Readonly<EngineConnectionDTO>): string {
  if (!isAvailable(connection)) return "engines.presenceUnavailable";
  return isReadyForUse(connection) ? "engines.presenceAvailable" : "engines.presenceSelectable";
}
const localDevices = useLocalDeviceStatuses(() => items.value);
function localStatusLabel(connection: Readonly<EngineConnectionDTO>): string {
  const state = localDevices.status(connection);
  if (state.state === "error") return deviceHostErrorMessageKey(state.code);
  return state.state === "ready" ? "engines.deviceTransport.ready" : "engines.deviceTransport.connecting";
}
async function retryLocalDevice(connection: Readonly<EngineConnectionDTO>) {
  if (operation.value) return;
  const scope = userScopeVersion();
  operation.value = "localDevice";
  operationError.value = "";
  try {
    if (await retryDeviceHostConnection(connection) && alive && scope === userScopeVersion()) localDevices.restart(connection);
  } catch (error) {
    if (alive && scope === userScopeVersion()) operationError.value = engineDirectoryError(error).code;
  } finally {
    if (alive && scope === userScopeVersion()) operation.value = null;
  }
}
async function copyLocalDevice(connection: Readonly<EngineConnectionDTO>) {
  if (operation.value || localDevices.status(connection).state !== "ready") return;
  const scope = userScopeVersion();
  const revision = engineShareRevision(connection);
  const controller = new AbortController();
  const current = () => alive && scope === userScopeVersion() && !controller.signal.aborted
    && revision === engineShareRevision(items.value.find(item => item.connection_id === connection.connection_id))
    && localDevices.status(connection).state === "ready";
  copyController = controller;
  operation.value = "copy";
  try {
    await writeDeviceShare(() => api.devices.exportLocalShare({ connection_id: connection.connection_id }, controller.signal), current);
    if (current()) ElMessage.success(t('settings.devices.share.copied'));
  } catch {
    if (current()) ElMessage.error(t('settings.devices.share.copyFailed'));
  } finally {
    if (copyController === controller) copyController = undefined;
    if (alive && scope === userScopeVersion()) operation.value = null;
  }
}

const editor = createEngineConnectionEditor({
  ...api.engineConnections,
  create: (input) => acceptMutation(() => api.engineConnections.create(input)),
  edit: (id, input) => acceptMutation(() => api.engineConnections.edit(id, input)),
});
async function acceptMutation(work: () => Promise<EngineConnectionDTO>) {
  const scope = userScopeVersion(); const state = directory.value;
  const connection = await work();
  if (scope === userScopeVersion() && state === directory.value) state?.acceptConnection(connection);
  return connection;
}
const operation = ref<"deactivate" | "remove" | "localDevice" | "copy" | null>(null);
const operationError = ref("");
let alive = true;
let copyController: AbortController | undefined;
onMounted(() => { const state = ensureEngineDirectory(); if (state.status.value === "idle") void state.load(); });
const removeReset = onUserScopeReset(() => {
  copyController?.abort();
  closeEditor();
  closeColorPalette();
  operation.value = null;
  operationError.value = "";
});
onBeforeUnmount(() => { alive = false; copyController?.abort(); removeReset(); closeEditor(); closeColorPalette(); });

/** 弹窗与编辑器草稿同生共死：关闭一律清草稿，私钥不留在内存里过夜。 */
const showEditor = ref(false);
function openEditor(connection?: Readonly<EngineConnectionDTO>) {
  if (connection) editor.open(connection); else editor.open();
  showEditor.value = true;
}
function closeEditor() {
  showEditor.value = false;
  editor.close();
}
function openCreateEngine() { if (!showEditor.value) openEditor(); }
defineExpose({ openCreateEngine });
async function saved() {
  showEditor.value = false;
  await directory.value?.load();
}
async function confirm(message: string, action = "engines.confirm", title = "engines.title") {
  try {
    await ElMessageBox.confirm(t(message), t(title), {
      confirmButtonText: t(action),
      cancelButtonText: t("engines.cancel"),
      type: "warning",
      autofocus: false,
    });
    return true;
  } catch { return false; }
}
async function deactivate(connection: Readonly<EngineConnectionDTO>) {
  if (operation.value) return;
  const scope = userScopeVersion();
  const state = directory.value;
  operation.value = "deactivate";
  operationError.value = "";
  try {
    const accepted = await confirm("engines.deactivateConfirm", "engines.deactivate", "engines.deactivate");
    if (!accepted || !alive || scope !== userScopeVersion() || state !== directory.value) return;
    await acceptMutation(() => api.engineConnections.deactivate(connection.connection_id, connection.connection_revision));
  } catch (error) {
    if (alive && scope === userScopeVersion()) operationError.value = engineDirectoryError(error).code;
  } finally {
    if (alive && scope === userScopeVersion()) operation.value = null;
  }
}
/**
 * Lets this computer act as a device for one remote Engine, or stops that. On by default for every remote
 * connection, so the user only comes here to isolate. It is reversible and the switch states its effect, so it
 * needs no confirmation. Turning it off does not stop work already running on this computer.
 */
async function setLocalDevice(connection: Readonly<EngineConnectionDTO>, allow: boolean) {
  if (operation.value || connection.kind !== "manual_remote" || connection.local_device_allowed === allow) return;
  const scope = userScopeVersion();
  operation.value = "localDevice";
  operationError.value = "";
  try {
    await acceptMutation(() => api.engineConnections.setLocalDevice(connection.connection_id,
      { expected_revision: connection.connection_revision, allow }));
  } catch (error) {
    if (alive && scope === userScopeVersion()) operationError.value = engineDirectoryError(error).code;
  } finally {
    if (alive && scope === userScopeVersion()) operation.value = null;
  }
}
async function remove(connection: Readonly<EngineConnectionDTO>) {
  if (operation.value) return;
  const scope = userScopeVersion();
  const state = directory.value;
  operation.value = "remove";
  operationError.value = "";
  try {
    if (!await confirm("engines.removeConfirm") || !alive || scope !== userScopeVersion() || state !== directory.value) return;
    await api.engineConnections.remove(connection.connection_id, connection.connection_revision);
    if (scope === userScopeVersion() && state === directory.value) await state?.load();
  } catch (error) {
    if (alive && scope === userScopeVersion()) operationError.value = engineDirectoryError(error).code;
  } finally {
    if (alive && scope === userScopeVersion()) operation.value = null;
  }
}
</script>

<style scoped src="./EnginesSettings.css"></style>