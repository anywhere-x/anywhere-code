<template>
  <el-dialog
    :model-value="true"
    :title="t(copy.title)"
    width="min(var(--size-120), calc(100vw - var(--size-8)))"
    align-center
    :show-close="!submitting"
    :close-on-click-modal="!submitting"
    :close-on-press-escape="!submitting"
    @update:model-value="(visible: boolean) => !visible && close()"
  >
    <p :id="actionHintId" :class="{ 'runtime-action-warning': upgrading || action === 'stop' }">
      {{ t(copy.hint, { name: deviceDisplayName(device) }) }}
    </p>
    <el-form label-position="top" :disabled="!!pending" @submit.prevent>
      <p v-if="savedSsh" class="ssh-address">
        {{ sshDeviceAddress(savedSsh) }}
      </p>
      <el-form-item v-if="confirmation && !confirmation.password_remembered" :label="t('settings.devices.ssh.password')" required>
        <el-input v-model="password" type="password" autocomplete="current-password" />
      </el-form-item>
      <el-checkbox v-if="confirmation && !confirmation.password_remembered && savedSsh?.username !== 'root'" v-model="rememberPassword">
        {{ t('settings.devices.ssh.rememberPassword') }}
      </el-checkbox>
      <!-- A remembered password is why no password is asked for. Saying so, and offering to forget it, keeps
           the user in charge of what this product keeps supplying on their behalf. -->
      <div v-else-if="confirmation?.password_remembered && savedSsh" class="remembered-password">
        <p class="editor-hint" role="status">{{ t('settings.devices.ssh.passwordRemembered', { username: savedSsh.username }) }}</p>
        <el-button text :disabled="!!pending" @click="forgetPassword">{{ t('settings.devices.ssh.forgetPassword') }}</el-button>
      </div>
      <p v-if="pending === 'check'" role="status">{{ t('settings.devices.status.checking') }}</p>
      <p v-if="error" class="start-error" role="alert">{{ error }}</p>
      <!-- What the device said, when it said anything. The message names the rule; only the device knows
           which of its inputs broke it, and a user cannot fix what they cannot see. -->
      <p v-if="detail" class="start-detail">{{ t('settings.devices.httpsStart.deviceSaid', { detail }) }}</p>
    </el-form>
    <template #footer>
      <el-button :disabled="submitting" @click="close()">{{ t('common.cancel') }}</el-button>
      <!-- The package on the device is not the one this build carries, so start refuses it. Updating is the
           one action that fixes that, and this dialog already knows the host: offering it here is what turns
           the refusal into a single click rather than a trip back to the card menu. -->
      <el-button v-if="mismatchedPackage && !action" type="primary" :loading="pending === 'submit'" @click="updateInstead">
        {{ t('settings.devices.httpsUpgrade.update') }}
      </el-button>
      <el-button v-if="confirmation" type="primary" :loading="pending === 'submit'" :disabled="!password && !confirmation.password_remembered" :aria-describedby="actionHintId" @click="submit">
        {{ t(copy.submit) }}
      </el-button>
      <el-button v-else-if="savedSsh && pending !== 'check'" type="primary" :aria-describedby="actionHintId" @click="checkHost">
        {{ t('settings.devices.httpsInstall.check') }}
      </el-button>
    </template>
  </el-dialog>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, shallowRef, useId, watch } from "vue";
import { ApiError, devices as devicesApi, type HttpsDeviceRuntimeAction, type HttpsDeviceStartHostCheckResult, type HttpsDeviceStartRequest, type HttpsDeviceStartResult, type ManagedDevice } from "../../api";
import { useLocale } from "../../composables/useLocale";
import { builtinEngine, engineDirectory } from "../../services/engineSelection";
import { useAppStore } from "../../stores/app";
import { deviceDisplayName } from "../../utils/deviceDisplay";
import { onUserScopeReset, userScopeOwner, userScopeVersion } from "../../utils/userScope";
import { sshDeviceErrorMessage } from "../../utils/deviceErrorMessage";
import { sshDeviceAddress } from "./deviceSettingsForm";

type DialogAction = Extract<HttpsDeviceRuntimeAction, "stop" | "upgrade" | "uninstall">;
const props = defineProps<{ device: ManagedDevice; action?: DialogAction }>();
const emit = defineEmits<{ close: []; completed: [result: HttpsDeviceStartResult] }>();
const { t } = useLocale();
const store = useAppStore();
const { action } = props;
const uninstalling = action === "uninstall";
const { id, device_id: deviceId, updated_at: deviceVersion, base_url: endpoint } = props.device;
const upgrading = action === "upgrade";
const actionHintId = useId();
const prefix = `settings.devices.${uninstalling ? "httpsUninstall" : action === "stop" ? "httpsStop" : upgrading ? "httpsUpgrade" : "httpsStart"}`;
const submitKey = uninstalling ? "uninstall" : action === "stop" ? "stop" : upgrading ? "update" : "start";
const copy = {
  title: `${prefix}.title`,
  submit: `${prefix}.${submitKey}`,
  hint: `${prefix}.${uninstalling ? "warning" : upgrading ? "manualWarning" : "hint"}`,
  failed: `${prefix}.failed`,
};
const savedSsh = props.device.ssh_management ? { ...props.device.ssh_management } : undefined;
const password = ref("");
/** On by default: one password should carry a whole install, start, stop and upgrade session. */
const rememberPassword = ref(true);
const error = ref("");
/** The remote's own explanation of a refusal, shown under the message and cleared with it. */
const detail = ref("");
/**
 * The last refusal was about the package, not the host: this build's Runtime package is not the one the device
 * was installed from. Start refuses it by design, so the dialog offers the update that replaces it and records
 * the new identity — after which start has a matching package to run.
 */
const mismatchedPackage = ref(false);
const pending = ref<"check" | "submit" | "forget" | null>(null);
const submitting = computed(() => pending.value === "submit");
const confirmation = shallowRef<HttpsDeviceStartHostCheckResult | null>(null);
const engine = builtinEngine.value;
const directory = engineDirectory.value;
const owner = userScopeVersion();
let alive = true;

function active(): boolean {
  if (!alive || !savedSsh || userScopeVersion() !== owner || builtinEngine.value !== engine || engineDirectory.value !== directory) return false;
  const current = store.managedDevices.find(device => device.id === id);
  if (!current?.enabled || current.type !== "http" || current.https_installed !== true
    || current.device_id !== deviceId || current.updated_at !== deviceVersion || current.base_url !== endpoint
    || current.https_runtime_mode !== "manual" || current.managed_by || !store.sshDevicesAvailable) return false;
  const ssh = current.ssh_management;
  return ssh?.host === savedSsh.host && ssh.port === savedSsh.port && ssh.username === savedSsh.username;
}

function clearCredentials(): void {
  password.value = "";
  confirmation.value = null;
  // A previous refusal says nothing about the next attempt. It leaves with the credentials it was about.
  error.value = "";
  detail.value = "";
  mismatchedPackage.value = false;
}

function close(): void {
  if (!alive) return;
  alive = false;
  clearCredentials();
  emit("close");
}

watch(active, current => { if (!current) close(); }, { flush: "sync" });
const stopReset = onUserScopeReset(close);
onBeforeUnmount(() => {
  stopReset();
  window.removeEventListener("pagehide", close);
  alive = false;
  clearCredentials();
});

function matchesActionReceipt(result: HttpsDeviceStartResult): boolean {
  if (!result || result.id !== id || result.device_id !== deviceId) return false;
  if (uninstalling) return "uninstalled" in result && (result as { uninstalled?: unknown }).uninstalled === true;
  const keys = Object.keys(result).length;
  if (action === "upgrade") return keys === 4 && "updated" in result && result.updated === true && typeof result.running === "boolean";
  if (action === "stop") return keys === 3 && "stopped" in result && result.stopped === true;
  return keys === 3 && "started" in result && result.started === true;
}

/** The remote's own explanation, when the refusal carried one. It is shown, never branched on. */
function causeDetail(cause: unknown): string {
  return cause instanceof ApiError && cause.detail ? cause.detail : "";
}

function failureMessage(cause: unknown, fallback: string): string {
  const code = cause instanceof ApiError ? cause.code : undefined;
  switch (code) {
    case "HTTPS_START_CONFIRMATION_EXPIRED": return t("settings.devices.httpsStart.expired");
    case "HTTPS_START_UNREACHABLE": return t("settings.devices.https.installedUnreachable");
    case "HTTPS_START_DIRECTORY_UNAVAILABLE": return t("settings.devices.httpsStart.directoryUnavailable");
    case "DEVICE_SETTINGS_CHANGED": return t("settings.devices.ssh.changed");
    case "HTTPS_UPGRADE_ENGINE_UNVERIFIED": return t("settings.devices.httpsUpgrade.engineUnverified");
    case "HTTPS_UPGRADE_DIRECTORY_UNAVAILABLE": return t("settings.devices.httpsUpgrade.directoryUnavailable");
    // The saved record, not the host: it cannot name the package on the device, so no amount of checking the
    // connection or re-entering the password can change the answer.
    case "HTTPS_UPGRADE_RECORD_DAMAGED": return t("settings.devices.httpsUpgrade.recordDamaged");
    case "HTTPS_START_HOST_DENIED": return t("settings.devices.httpsInstall.hostDenied");
    case "HTTPS_START_ENDPOINT_CHANGED": return t("settings.devices.httpsStart.endpointChanged");
    case "SSH_DEVICE_INSTALL_CONFLICT": return t("settings.devices.httpsStart.installConflict");
    case "SSH_DEVICE_RUNTIME_ARTIFACT_MISMATCH": return t("settings.devices.httpsStart.artifactMismatch");
    case "SSH_DEVICE_RUNTIME_PREREQUISITES_UNAVAILABLE": return t("settings.devices.https.runtimePrerequisites");
    case "SSH_DEVICE_SYSTEMD_USER_UNAVAILABLE": return t("settings.devices.httpsInstall.systemdUnavailable");
    case "SSH_DEVICE_INSTALL_PATH_UNSAFE": return t("settings.devices.httpsInstall.pathUnsafe");
    case "SSH_DEVICE_SYSTEMD_REGISTRY_UNAVAILABLE": return t("settings.devices.httpsInstall.registryUnavailable");
    case "SSH_DEVICE_RUNTIME_STORAGE_UNSAFE": return t("settings.devices.httpsInstall.storageUnsafe");
    case "SSH_DEVICE_INSTALL_ARTIFACT_CONFLICT": return t("settings.devices.httpsInstall.artifactConflict");
    case "SSH_DEVICE_ARTIFACT_INCOMPATIBLE": return t("settings.devices.https.artifactIncompatible");
    case "SSH_DEVICE_RUNTIME_UPGRADE_CONTRACT_MISMATCH": return t("settings.devices.httpsUpgrade.contractMismatch");
    case "SSH_DEVICE_RUNTIME_UPGRADE_TARGET_MISMATCH": return t("settings.devices.httpsUpgrade.targetMismatch");
    case "SSH_DEVICE_RUNTIME_UPGRADE_TOKEN_MISMATCH": return t("settings.devices.httpsUpgrade.tokenMismatch");
    case "SSH_DEVICE_RUNTIME_UPGRADE_BUSY": return t("settings.devices.httpsUpgrade.busy");
    case "SSH_DEVICE_RUNTIME_UPGRADE_IDENTITY_UNVERIFIED": return t("settings.devices.httpsUpgrade.identityUnverified");
    case "SSH_DEVICE_RUNTIME_UPGRADE_AUTH_FAILED": return t("settings.devices.httpsUpgrade.authFailed");
    case "SSH_DEVICE_RUNTIME_UPGRADE_SERVICE_FAILED": return t("settings.devices.httpsUpgrade.serviceFailed");
    case "SSH_DEVICE_RUNTIME_UPGRADE_UNREPORTED": return t("settings.devices.httpsUpgrade.unreported");
    case "SSH_DEVICE_RUNTIME_UPGRADE_FAILED": return t("settings.devices.httpsUpgrade.failed");
    case "SSH_DEVICE_RUNTIME_UPGRADE_RECOVERY_REQUIRED": return t("settings.devices.httpsUpgrade.recoveryRequired");
    case "SSH_DEVICE_RUNTIME_UPGRADE_DEPENDENCIES": return t("settings.devices.httpsUpgrade.dependencies");
    case "SSH_DEVICE_NOT_INSTALLED": return t("settings.devices.httpsStart.missing");
    case "DEVICE_PROTOCOL_INCOMPATIBLE": return t("settings.devices.protocolIncompatible");
    case "DEVICE_TLS_VERIFICATION_FAILED": return t("settings.devices.https.tlsFailed");
    case "DEVICE_TOKEN_UNAVAILABLE": return t("settings.devices.httpsUpgrade.tokenUnavailable");
    case "ENGINE_RESOURCE_SHARING_REQUIRED": return t("settings.devices.httpsStart.sharingRequired");
    default: return sshDeviceErrorMessage(code) || t(fallback);
  }
}

async function checkHost(): Promise<void> {
  if (pending.value || !savedSsh || !active()) return;
  if (!engine || engine.owner_user_id !== userScopeOwner()) {
    error.value = t("settings.devices.httpsStart.selectEngine");
    return;
  }
  error.value = "";
  detail.value = "";
  pending.value = "check";
  try {
    const result = await devicesApi.checkHttpsStartHost({
      id,
      connection_id: engine.connection_id,
      expected_connection_revision: engine.connection_revision,
      expected_updated_at: deviceVersion,
      ...(action ? { action } : {}),
    });
    if (!active()) return;
    if (result.trusted !== true || result.host !== savedSsh.host || result.port !== savedSsh.port
      || !result.confirmation_id || !/^SHA256:[A-Za-z0-9+/]{43}$/.test(result.fingerprint)) {
      throw new Error("Invalid SSH host check response");
    }
    confirmation.value = result;
  } catch (cause) {
    if (active()) { error.value = failureMessage(cause, "settings.devices.httpsInstall.checkFailed"); detail.value = causeDetail(cause); }
  } finally {
    pending.value = null;
  }
}

/** Stop the server supplying the remembered password, then ask for it again: the host is checked once more. */
async function forgetPassword(): Promise<void> {
  if (pending.value || !savedSsh || confirmation.value?.password_remembered !== true || !active()) return;
  error.value = "";
  detail.value = "";
  pending.value = "forget";
  try {
    const result = await devicesApi.forgetSshPassword({ host: savedSsh.host, port: savedSsh.port, username: savedSsh.username });
    if (result?.forgotten !== true) throw new Error("Invalid forget password response");
    if (!active()) return;
    clearCredentials();
    // The host check refuses to start while something else is pending, and forgetting is still pending here.
    // Release it first, or the dialog would sit at "check the host" and make the user click again for the
    // password box they were just promised.
    pending.value = null;
    await checkHost();
  } catch (cause) {
    if (active()) { error.value = failureMessage(cause, "settings.devices.ssh.forgetFailed"); detail.value = causeDetail(cause); }
  } finally {
    // `checkHost` owns the pending state from here on; only clear it if the re-check never took over.
    if (pending.value === "forget") pending.value = null;
  }
}

async function submit(): Promise<void> {
  const confirmed = confirmation.value;
  const remembered = confirmed?.password_remembered === true;
  if (pending.value || !engine || !confirmed || (!password.value && !remembered) || !active()) return;
  error.value = "";
  detail.value = "";
  pending.value = "submit";
  const input: HttpsDeviceStartRequest = {
    id, connection_id: engine.connection_id, confirmation_id: confirmed.confirmation_id,
    // A remembered password is supplied by the server; sending one would be a second copy of the same secret.
    ...(remembered ? {} : { password: password.value }),
    // Only the user can ask to keep a password, and the form offers no such choice for root: root is never
    // kept. Sending the flag for root would declare a choice nobody made.
    ...(savedSsh?.username === "root" ? {} : { remember_password: rememberPassword.value }),
    ...(action ? { action } : {}),
  };
  password.value = "";
  try {
    const request = devicesApi.startHttpsDevice(input);
    input.password = "";
    const result = await request;
    if (!matchesActionReceipt(result)) throw new Error("Invalid Runtime action response");
    if (active()) {
      alive = false;
      clearCredentials();
      emit("completed", result);
    }
  } catch (cause) {
    if (!active()) return;
    const code = cause instanceof ApiError ? cause.code : undefined;
    mismatchedPackage.value = !action && code === "SSH_DEVICE_RUNTIME_ARTIFACT_MISMATCH";
    error.value = failureMessage(cause, copy.failed);
    detail.value = causeDetail(cause);
    // One confirmation carries one attempt: the backend consumed it whether the action succeeded or failed.
    // Keeping it would offer a submit that can only be refused, with no way back to a fresh check — so the
    // confirmation is dropped and the dialog returns to "check the host", ready for the retry its message names.
    confirmation.value = null;
  } finally {
    input.password = "";
    pending.value = null;
  }
}

/**
 * Ask for the confirmation an upgrade needs and run it, using the password already entered for this host. The
 * update is the whole fix here, so it is one action rather than a redirect to another dialog.
 */
async function updateInstead(): Promise<void> {
  if (pending.value || !savedSsh || !engine || !active()) return;
  const remembered = confirmation.value?.password_remembered === true;
  if (!password.value && !remembered) { error.value = t("settings.devices.ssh.passwordRequired"); return; }
  error.value = "";
  detail.value = "";
  pending.value = "submit";
  try {
    const checked = await devicesApi.checkHttpsStartHost({ id, connection_id: engine.connection_id,
      expected_connection_revision: engine.connection_revision, expected_updated_at: deviceVersion, action: "upgrade" });
    if (!active()) return;
    if (checked?.trusted !== true || !checked.confirmation_id) throw new Error("Invalid SSH host check response");
    const input: HttpsDeviceStartRequest = { id, connection_id: engine.connection_id, confirmation_id: checked.confirmation_id,
      ...(remembered ? {} : { password: password.value }),
      ...(savedSsh?.username === "root" ? {} : { remember_password: rememberPassword.value }), action: "upgrade" };
    password.value = "";
    const result = await devicesApi.startHttpsDevice(input);
    input.password = "";
    if (!matchesActionReceipt(result)) throw new Error("Invalid Runtime action response");
    if (!active()) return;
    alive = false;
    clearCredentials();
    emit("completed", result);
  } catch (cause) {
    if (!active()) return;
    password.value = "";
    error.value = failureMessage(cause, copy.failed);
    detail.value = causeDetail(cause);
  } finally { pending.value = null; }
}

onMounted(() => {
  window.addEventListener("pagehide", close);
  if (savedSsh) void checkHost();
});
</script>

<style scoped>
/* A remembered password: the reason no password is asked for, with the way to forget it beside it. */
.remembered-password {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-2) var(--space-3);
  margin-bottom: var(--space-4);
}
.remembered-password .editor-hint {
  margin: 0;
}
.runtime-action-warning {
  margin: 0 0 var(--space-4);
  padding: var(--space-3) var(--space-4);
  border-inline-start: 2px solid var(--el-color-warning);
  border-radius: var(--radius-sm);
  background: var(--el-color-warning-light-9);
  color: var(--color-text-primary);
  line-height: 1.6;
  overflow-wrap: anywhere;
}
.ssh-address { overflow-wrap: anywhere; }
.start-error { color: var(--el-color-danger); }
</style>
