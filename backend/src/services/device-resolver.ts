/** Resolve full device definitions only from the product's trusted catalogue. */
import type { WsDeviceConfig } from "../../../contracts/device-catalog";
import { productConfig, type ProductDeviceDefinition } from "../config";
import { getDb } from "../db";
import { loadDeviceDirectoryPermissions } from "./device-directory-permissions";
import { publicSshDeviceAddress, type SshDeviceConfig } from "./ssh-device-config";
import { hasWsDeviceToken } from "./engine/credential-vault";
import { isInstalledHttpsConfig, isStoredHttpDeviceToken, readHttpsInstallSsh, readHttpsRuntimeDeviceId, readManualHttpsRuntimeConfig } from "./http-device-config";
import { readWsDeviceConfig } from "./ws-device-config";

export interface DeviceDetail {
  device_id: string;
  name: string;
  description: string;
  type: string;
  config?: Record<string, unknown>;
  endpoints?: { base_url: string; headers?: Record<string, string>; root_path?: string; tls_ca_pem?: string };
  /** Owned row snapshot, kept internal and checked before sending protected credentials. */
  httpRow?: { ownerUserId: string; rowId: string; config: string; headers: string };
  installedHttps?: boolean;
  /** Expected physical identity, independent of the owning catalogue row's device_id. */
  httpsRuntimeDeviceId?: string;
  ssh?: SshDeviceConfig;
  sshOwner?: string;
  sshRowId?: string;
  ws?: WsDeviceConfig;
  wsOwner?: string;
  wsRowId?: string;
}

export { isEngineHostedDevice } from "./engine-hosted-device-config";

export const BUILTIN_LOCAL_DEVICE_ID = "local";
export const BUILTIN_LOCAL_DEVICE_ROW_ID = "builtin:local";

/** The local environment is intrinsic; only its product data root is configured. */
function builtinLocalDevice(): ProductDeviceDefinition {
  return {
    device_id: BUILTIN_LOCAL_DEVICE_ID, name: "Local device", description: "Built-in local file and execution environment",
    type: "local", config: { root_path: productConfig.localDeviceDataRoot },
  };
}

function parseJson<T>(value: unknown, fallback: T): T {
  if (!value) return fallback;
  const parsed: unknown = JSON.parse(String(value));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("Device config has the wrong shape");
  return parsed as T;
}

export function deploymentDevice(deviceId: string): ProductDeviceDefinition | undefined {
  if (deviceId === BUILTIN_LOCAL_DEVICE_ID) return builtinLocalDevice();
  return productConfig.deviceInstances.find((item) => item.device_id === deviceId);
}

export function resolveDeviceForEngine(deviceId: string, userId: string): DeviceDetail | null {
  if (deviceId === BUILTIN_LOCAL_DEVICE_ID) return builtinLocalDevice() as DeviceDetail;
  const row = getDb().prepare("SELECT * FROM devices WHERE device_id = ? AND owner_user_id = ?")
    .get(deviceId, userId) as Record<string, unknown> | undefined;
  if (row) {
    if (!row.enabled) return null;
    const common = { device_id: String(row.device_id), name: String(row.name), description: String(row.description || "") };
    if (row.type === "http") {
      const headers = String(row.headers), rawConfig = String(row.config);
      const config = parseJson<Record<string, unknown>>(rawConfig, {});
      const { root_path: root, tls_ca_pem: ca } = config;
      return { ...common, type: "http", httpRow: { ownerUserId: userId, rowId: String(row.id), config: rawConfig, headers },
        installedHttps: isInstalledHttpsConfig(config), httpsRuntimeDeviceId: readHttpsRuntimeDeviceId(config, common.device_id),
        endpoints: {
          base_url: String(row.base_url),
          ...(!isStoredHttpDeviceToken(headers) ? { headers: parseJson(headers, {}) } : {}),
          ...(root ? { root_path: String(root) } : {}),
          ...(typeof ca === "string" ? { tls_ca_pem: ca } : {}),
        } };
    }
    if (row.type === "ssh") return { ...common, type: "ssh", sshOwner: userId };
    if (row.type === "ws") {
      const { ws, ...config } = readWsDeviceConfig(row.config);
      return { ...common, type: "ws", config, ws, wsOwner: userId, wsRowId: String(row.id) };
    }
    return { ...common, type: String(row.type), config: parseJson(row.config, {}) };
  }
  const configured = deploymentDevice(deviceId);
  if (!configured) return null;
  const definition = structuredClone(configured);
  return { ...definition, description: configured.description || "" } as DeviceDetail;
}

/** The catalogue answer for a device this request cannot address: absent, disabled or not the user's. */
export function deviceNotAvailable(): Error {
  return Object.assign(new Error("Device does not exist, is disabled, or the current user may not use it"), {
    status: 400, code: "DEVICE_NOT_AVAILABLE", retryable: false,
  });
}

export function requireDeviceForEngine(deviceId: string, userId: string): DeviceDetail {
  const detail = resolveDeviceForEngine(deviceId, userId);
  if (!detail) throw deviceNotAvailable();
  return detail;
}

export function serializeDevice(row: Record<string, unknown>) {
  const { headers, config, enabled, sandbox_enabled: _storedSandbox, timeouts: _retiredTimeouts,
    https_installed: _declaredHttpsInstalled, ssh_management: _declaredSshManagement, https_install_ssh: _declaredHttpsInstallSsh,
    https_runtime_mode: _declaredRuntimeMode, https_install_root: _declaredInstallRoot, https_autostart: _declaredAutostart, ...rest } = row;
  if (row.type === "ws") {
    const { ws, ...publicConfig } = readWsDeviceConfig(config);
    return {
      ...rest, base_url: null, enabled: Boolean(enabled), sandbox_enabled: true, config: publicConfig,
      ...(ws ? { ws } : {}), device_token_configured: hasWsDeviceToken(headers),
      headers_configured: false, credentials_configured: false,
    };
  }
  const parsed = parseJson<Record<string, unknown>>(config, {});
  const { credentials, ssh: _retiredSsh, resources_read_only: _retiredReadonly, tls_ca_pem: tlsCaPem, https_installed: _httpsInstalled,
    https_runtime_device_id: _runtimePin, https_install_request_id: _installId, https_install_connection_id: _installConnection,
    https_install_target_hash: _installTarget, https_install_decision: _installDecision, https_install_ssh: installSsh,
    https_runtime_mode: _runtimeMode, https_install_root: _installRoot, https_autostart: _autostart,
    https_runtime_implementation: _runtimeImplementation, https_runtime_artifact_digest: _runtimeArtifactDigest,
    https_runtime_device_sha256: _runtimeDeviceSha256, https_runtime_protocol_version: runtimeProtocolVersion,
    ...publicConfig } = parsed;
  const httpConfigured = row.type === "http" && Object.keys(parseJson(headers, {})).length > 0;
  const installedHttps = row.type === "http" && row.managed_by !== "deployment" && isInstalledHttpsConfig(parsed);
  const managementSsh = installedHttps && readHttpsInstallSsh(installSsh);
  const manual = installedHttps && readManualHttpsRuntimeConfig(parsed);
  return { ...rest, enabled: Boolean(enabled), sandbox_enabled: true,
    ...(installedHttps ? { https_installed: true as const } : {}),
    ...(managementSsh ? { ssh_management: publicSshDeviceAddress(managementSsh) } : {}),
    ...(manual ? { https_runtime_mode: "manual" as const, https_autostart: manual.autostart } : {}),
    // The protocol version the installation was last put on, as the product recorded it. A fact about the
    // record, so it is there whether or not the device answers; the version the device REPORTS is read by
    // the status probe. A record from before Runtimes were paired by protocol has none, and none is invented.
    ...(manual && typeof runtimeProtocolVersion === "number" ? { https_runtime_protocol_version: runtimeProtocolVersion } : {}),
    ...(row.type === "http" ? { ...(typeof tlsCaPem === "string" ? { tls_ca_pem: tlsCaPem } : {}),
      device_token_configured: typeof headers === "string" && isStoredHttpDeviceToken(headers) } : {}),
    headers_configured: httpConfigured,
    config: publicConfig, credentials_configured: Boolean(credentials),
  };
}

export function catalogueDevices(userId: string): Array<Record<string, unknown>> {
  const rows = getDb().prepare("SELECT * FROM devices WHERE owner_user_id = ? ORDER BY created_at DESC")
    .all(userId) as Array<Record<string, unknown>>;
  const items: Array<Record<string, unknown>> = [serializeDevice({
    ...builtinLocalDevice(), id: BUILTIN_LOCAL_DEVICE_ROW_ID, managed_by: "builtin",
    config: JSON.stringify(builtinLocalDevice().config), headers: "{}", enabled: 1,
  }), ...rows.filter((row) => row.device_id !== BUILTIN_LOCAL_DEVICE_ID).map((row) => serializeDevice(row))];
  const owned = new Set(rows.map((r) => r.device_id));
  for (const definition of productConfig.deviceInstances) {
    if (definition.device_id === BUILTIN_LOCAL_DEVICE_ID) continue;
    if (owned.has(definition.device_id)) continue;
    items.push(serializeDevice({ ...resolveDeviceForEngine(definition.device_id, userId), id: `config:${definition.device_id}`,
      config: JSON.stringify(definition.config || (definition.endpoints?.root_path ? { root_path: definition.endpoints.root_path } : {})), headers: JSON.stringify(definition.endpoints?.headers || {}),
      base_url: definition.endpoints?.base_url, endpoints: undefined,
      enabled: 1, sandbox_enabled: 1, managed_by: "deployment" }));
  }
  return items.map(item => ({ ...item, directory_permissions: loadDeviceDirectoryPermissions(userId, String(item.device_id)) }));
}
