import type { SshDeviceErrorCode } from "../../../contracts/device-catalog";
import { t } from "../composables/useLocale";

const SSH_ERRORS = {
  SSH_DEVICE_DISCONNECTED: "settings.devices.ssh.error.disconnected",
  SSH_DEVICE_UNSUPPORTED: "settings.devices.ssh.error.unsupported",
  SSH_DEVICE_NOT_INSTALLED: "settings.devices.ssh.error.notInstalled",
  SSH_DEVICE_INSTALL_FAILED: "settings.devices.ssh.error.installFailed",
  SSH_DEVICE_AUTH_REQUIRED: "settings.devices.ssh.error.authRequired",
  SSH_DEVICE_HOST_KEY_MISMATCH: "settings.devices.ssh.error.hostKeyMismatch",
  SSH_DEVICE_HOST_TRUST_REQUIRED: "settings.devices.ssh.error.hostTrustRequired",
  SSH_DEVICE_HOST_CONFIRMATION_EXPIRED: "settings.devices.ssh.error.hostConfirmationExpired",
  SSH_DEVICE_CONNECT_FAILED: "settings.devices.ssh.error.connectFailed",
  SSH_DEVICE_HANDSHAKE_FAILED: "settings.devices.ssh.error.handshakeFailed",
  SSH_DEVICE_REMOTE_EXEC_FAILED: "settings.devices.ssh.error.remoteExecFailed",
  SSH_DEVICE_REMOTE_ROOT_INVALID: "settings.devices.ssh.error.remoteRootInvalid",
  SSH_DEVICE_RUNTIME_START_FAILED: "settings.devices.ssh.error.runtimeStartFailed",
  SSH_DEVICE_FORWARD_FAILED: "settings.devices.ssh.error.forwardFailed",
  SSH_DEVICE_ARTIFACT_UNAVAILABLE: "settings.devices.ssh.error.artifactUnavailable",
  SSH_DEVICE_TARGET_UNSUPPORTED: "settings.devices.ssh.error.targetUnsupported",
} satisfies Record<SshDeviceErrorCode, string>;

export function sshDeviceErrorMessage(code?: string): string {
  return code && Object.hasOwn(SSH_ERRORS, code) ? t(SSH_ERRORS[code as SshDeviceErrorCode]) : "";
}

/** Only producer-declared codes choose device wording; result text is opaque. */
export function deviceErrorMessage(error: { code?: string } | undefined, fallback: string): string {
  const ssh = sshDeviceErrorMessage(error?.code);
  if (ssh) return ssh;
  if (error?.code === "DEVICE_UNREACHABLE" || error?.code === "DEVICE_UNAVAILABLE") return t("device.error.unreachable");
  if (error?.code === "DEVICE_NOT_FOUND") return t("device.error.identityUnavailable");
  if (error?.code === "PROCESS_LOG_UNAVAILABLE") return t("device.error.processLogUnavailable");
  return fallback;
}
