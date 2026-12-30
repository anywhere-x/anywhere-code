/**
 * Device catalog + online-status cache (shared by chat / settings / FilePicker).
 * Binding choices (currentDeviceId / workspaces) still live in the runtime store.
 */

import { ref, shallowReactive, watch } from "vue";
import { activeEngineSession, currentEngine, deviceHostState, engineDirectory } from "../services/engineSelection";
import * as api from "../api";
import { onUserScopeReset, userScopeOwner, userScopeVersion, assertUserScope } from "../utils/userScope";
import { createListCache } from "../utils/listCache";
import { isProductDeviceType, resolveWsDeviceConnection } from "../utils/productDevice";
import type { DeviceStatusView } from "../../../contracts/device-status";

interface DeviceCatalogEntry {
  device_id: string;
  name: string;
  type?: api.ProductDeviceType;
  managed_by?: api.ManagedDevice["managed_by"];
}

export const managedDevicesCache = createListCache<api.ManagedDevice>(
  "managedDevices",
  async () => (await api.devices.managed()).items,
);
let managedRequestSequence = 0;
let publishedManagedDirectory: { sequence: number; directory: api.ManagedDeviceList } | undefined;

const defaultDeviceId = ref<string | null>(null);
const sshDevicesAvailable = ref(false);
const deviceCatalog = ref<DeviceCatalogEntry[]>([]);
const deviceInfo = ref<Record<string, api.DeviceStatusItem>>({});
/** The device protocol version the server said this product build requires. Stated by the server in every
 * status read, so the client never keeps a copy of the number; undefined until one has answered. */
const requiredProtocolVersion = ref<number | undefined>(undefined);
const deviceStatusLoading = ref(false);
const deviceStatusError = ref("");
let deviceStatusFetchedAt = 0;
let deviceStatusGeneration = 0;
let statusSequence = 0;
let publishedBulkStatus = 0;
const publishedSelectedStatus = new Map<string, number>();
const selectedStatusRequests = shallowReactive(new Map<string, Promise<void>>());
let statusRequest: { version: number; generation: number; promise: Promise<void> } | undefined;
function statusTarget() {
  const session = activeEngineSession.value;
  if (session && !session.archived) return { sessionId: session.id };
  return { connectionId: currentEngine.value?.connection_id };
}

/**
 * Which Engine's view this is. A session names an Engine to ask — it is the credential the request travels
 * under, not part of the answer. Two sessions bound to the same Engine are told the same thing about the same
 * device, so the verdict is kept across a session switch and the switch neither probes the devices again nor
 * queues behind a device that takes seconds to answer. Only a change of Engine (or of its credential
 * generations) retires the picture: that is the one thing that can make the next answer different.
 */
function statusViewKey(): string {
  const connection = currentEngine.value;
  const { sessionId } = statusTarget();
  // The view is which Engine the page is on. It deliberately does not include the device catalogue: which Engine
  // answers for a WebSocket device is worked out when a read is sent (see deviceStatusViews), so loading or
  // refreshing the catalogue changes what the next read asks about without retiring what is already known.
  return JSON.stringify([sessionId ? "session" : "home", connection?.owner_user_id, connection?.connection_id, connection?.product_id,
    connection?.endpoint, connection?.connection_revision, connection?.product_auth_version, connection?.product_key_version,
    connection?.configuration_sharing_allowed, connection?.local_device_allowed]);
}

/**
 * Which Engine's view answers for each device when the page is not a session. Every device has exactly one: a
 * WebSocket device is answered by the Engine that issued it, and every other kind by the Engine the page is on.
 * The whole list travels in one request, so a catalogue page learns every device's state at once — including the
 * WebSocket devices of remote Engines — instead of sending one request per Engine and merging the answers.
 *
 * A session reads nothing this way: it runs on one Engine and is answered through its own binding.
 * A WebSocket device whose Engine this account no longer holds is named under the page's own view. The server then
 * refuses it as not that Engine's, which is the truthful state, rather than the device vanishing from the page.
 */
function deviceStatusViews(): DeviceStatusView[] | undefined {
  const { sessionId, connectionId } = statusTarget();
  if (sessionId) return undefined;
  const owner = userScopeOwner();
  const connections = engineDirectory.value?.items.value ?? [];
  const primary = { device_id: "", connection_id: connectionId ?? "" };
  const views = managedDevicesCache.items.value.filter(device => device.enabled && isProductDeviceType(device.type))
    .map(device => ({ device_id: device.device_id, connection_id: device.type === "ws"
      ? resolveWsDeviceConnection(device.ws, connections, owner ?? "")?.connection_id ?? primary.connection_id
      : primary.connection_id }));
  // Before the catalogue has loaded there is nothing to name a view for. The plain read still goes out: it is
  // what learns the Local machine's state, and an empty list of views is not a request.
  return views.length ? views : undefined;
}

export const devicesState = {
  defaultDeviceId,
  sshDevicesAvailable,
  deviceCatalog,
  deviceInfo,
  deviceStatusLoading,
  deviceStatusError,
  managedDevices: managedDevicesCache.items,
  requiredProtocolVersion,
};

export async function loadDefaultDevice() {
  await loadDevices();
  return deviceCatalog.value.find((d) => d.device_id === defaultDeviceId.value) || null;
}

export async function loadDevices() {
  await loadManagedDevices();
  refreshDeviceStatus().catch(() => {});
  return deviceCatalog.value;
}

export async function loadManagedDevices() {
  const version = userScopeVersion();
  const sequence = ++managedRequestSequence;
  const result = await api.devices.managed();
  assertUserScope(version);
  // Callers also use the returned directory to confirm mutations, so return the published snapshot on a late response.
  if (publishedManagedDirectory && sequence < publishedManagedDirectory.sequence) return publishedManagedDirectory.directory;
  publishedManagedDirectory = { sequence, directory: result };
  managedDevicesCache.set(result.items);
  defaultDeviceId.value = result.default_device_id;
  sshDevicesAvailable.value = result.ssh_devices_available === true;
  deviceCatalog.value = result.items
    .filter((d): d is api.ManagedDevice & { type: api.ProductDeviceType } => d.enabled && isProductDeviceType(d.type))
    .map((d) => ({ device_id: d.device_id, name: d.name, type: d.type, ...(d.managed_by ? { managed_by: d.managed_by } : {}) }));
  return result;
}

export async function refreshDeviceStatus(opts?: { force?: boolean; afterPending?: boolean }): Promise<void> {
  const version = userScopeVersion(), generation = deviceStatusGeneration, viewKey = statusViewKey();
  // Each read names the session the page is on right now; that is the server's credential, not this cache's key.
  const { connectionId, sessionId } = statusTarget();
  const views = deviceStatusViews();
  const isCurrent = () => version === userScopeVersion() && generation === deviceStatusGeneration && viewKey === statusViewKey();
  if (statusRequest?.version === version && statusRequest.generation === generation) {
    if (!opts?.afterPending) return statusRequest.promise;
    await statusRequest.promise;
    if (isCurrent()) return refreshDeviceStatus({ force: true });
    return;
  }
  const hasData = Object.keys(deviceInfo.value).length > 0;
  if (!opts?.force && !deviceStatusError.value && hasData && Date.now() - deviceStatusFetchedAt < 10000) return;
  const sequence = ++statusSequence;
  deviceStatusLoading.value = true;
  deviceStatusError.value = "";
  const promise = (async () => {
    try {
      const response = views ? await api.devices.statusByViews(views) : await api.devices.status(connectionId, sessionId);
      assertUserScope(version);
      if (!isCurrent()) return;
      const map = new Map(response.devices.map(item => [item.device_id, item]));
      // A slower bulk request can still refresh other devices after a newer single-device result.
      for (const [id, selectedSequence] of publishedSelectedStatus) {
        if (selectedSequence <= sequence) {
          publishedSelectedStatus.delete(id);
        } else if (Object.hasOwn(deviceInfo.value, id)) {
          map.set(id, deviceInfo.value[id]);
        } else {
          map.delete(id);
        }
      }
      publishedBulkStatus = sequence;
      deviceInfo.value = Object.fromEntries(map);
      if (typeof response.protocol_version === "number") requiredProtocolVersion.value = response.protocol_version;
      deviceStatusFetchedAt = Date.now();
    } catch (error) {
      if (!isCurrent()) return;
      // A transport failure does not prove physical offline; keep only the current connection's facts.
      deviceStatusError.value = error instanceof Error ? error.message : String(error);
      deviceStatusFetchedAt = 0;
    } finally {
      if (isCurrent()) deviceStatusLoading.value = false;
    }
  })();
  const pending = { version, generation, promise };
  statusRequest = pending;
  // The slot belongs to this read and is released when this read ends, whether or not it is still the
  // current view: a read that outlived its view would otherwise stay in the slot as a settled promise and
  // every later call would hand back that dead promise instead of reading again. Only this read's own slot
  // is released, so a slow read that outlived its view cannot clear the slot a newer read now holds.
  void promise.finally(() => { if (statusRequest === pending) statusRequest = undefined; });
  return promise;
}

/** Refresh one selected device independently of the bulk status request. */
export async function refreshSelectedDeviceStatus(deviceId: string): Promise<void> {
  if (!deviceId || managedDevicesCache.items.value.some(device => device.device_id === deviceId && device.type === "ssh")) return;
  const pending = selectedStatusRequests.get(deviceId);
  if (pending) return pending;
  const version = userScopeVersion(), generation = deviceStatusGeneration, viewKey = statusViewKey();
  // Asked through the session the page is on now, of the one Engine this view is.
  const { connectionId, sessionId } = statusTarget();
  // Asked of the one view that answers for this device: its issuing Engine for a WebSocket device.
  const view = deviceStatusViews()?.find(view => view.device_id === deviceId);
  const isCurrent = () => version === userScopeVersion() && generation === deviceStatusGeneration && viewKey === statusViewKey();
  const sequence = ++statusSequence;
  const promise = (async () => {
    try {
      const response = view ? await api.devices.statusByViews([view]) : await api.devices.status(connectionId, sessionId, deviceId);
      if (!isCurrent() || sequence < publishedBulkStatus) return;
      const item = response.devices.find(item => item.device_id === deviceId);
      const next = { ...deviceInfo.value };
      delete next[deviceId];
      publishedSelectedStatus.set(deviceId, sequence);
      deviceInfo.value = item ? { ...next, [deviceId]: item } : next;
    } catch {
      // Transport failures do not change confirmed facts or the bulk refresh's diagnostics.
    } finally {
      if (isCurrent()) selectedStatusRequests.delete(deviceId);
    }
  })();
  selectedStatusRequests.set(deviceId, promise);
  return promise;
}

function resetDeviceStatus() {
  deviceStatusGeneration++;
  statusRequest = undefined;
  selectedStatusRequests.clear();
  publishedBulkStatus = 0;
  publishedSelectedStatus.clear();
  deviceInfo.value = {};
  deviceStatusFetchedAt = 0;
  deviceStatusError.value = "";
  deviceStatusLoading.value = false;
  requiredProtocolVersion.value = undefined;
}

watch(statusViewKey, () => {
  resetDeviceStatus();
  if (currentEngine.value || statusTarget().sessionId) void refreshDeviceStatus({ force: true });
}, { flush: "sync" });

export function getDeviceWorkspaceRoot(deviceId: string): string {
  return deviceInfo.value[deviceId]?.root_path || "";
}

export function getDeviceCapability(deviceId: string, cap: string): boolean {
  return Boolean(deviceInfo.value[deviceId]?.capabilities?.[cap]);
}

/**For the runtime binding to merge the device list. */
export function listBindingDevices(): Array<{ device_id: string; name: string; type?: api.ProductDeviceType }> {
  // Keep display provenance and localized labels out of the emitted engine binding.
  return deviceCatalog.value.filter(device => device.type !== "ssh").map(({ device_id, name, type }) => ({ device_id, name, type }));
}

export type DevicePresence = "online" | "offline" | "disconnected" | "notInstalled" | "enabled" | "disabled" | "unreachable" | "error" | "unknown" | "loading";

/** Preserve the distinction between an authenticated capability and a physical-device probe. */
export function getDevicePresence(deviceId: string): DevicePresence {
  const info = deviceInfo.value[deviceId];
  if (!info && (deviceStatusLoading.value || selectedStatusRequests.has(deviceId))) return "loading";
  if (!info) return "unknown";
  if (info.error_code === "DEVICE_ENGINE_MISMATCH" || info.error_code === "WS_DEVICE_ENGINE_MISMATCH") return "unknown";
  if (info.error_code === "LOCAL_DEVICE_NOT_SHARED") return "disabled";
  if (info.error_code === "ENGINE_UNREACHABLE") return "unreachable";
  if (info.local_capability) return info.local_capability.state;
  if (info.type === "ssh" && info.online !== true) {
    if (info.error_code === "SSH_DEVICE_DISCONNECTED") return "disconnected";
    if (info.error_code === "SSH_DEVICE_NOT_INSTALLED") return "notInstalled";
  }
  if (info.type === "local" || info.online === null) return "unknown";
  return info.online === true ? "online" : "offline";
}

export function isDeviceOffline(deviceId: string): boolean {
  return getDevicePresence(deviceId) === "offline";
}

export function isDeviceUnavailable(deviceId: string): boolean {
  if (managedDevicesCache.items.value.some(device => device.device_id === deviceId && device.type === "ssh")) return true;
  const info = deviceInfo.value[deviceId];
  if (info?.local_capability) return info.local_capability.product_available !== true;
  if (info?.type === "local") return true;
  return info?.online !== true;
}

/** The catalogue keeps local device identity; the selected engine determines its transport. */
export function currentEngineDeviceTransport(deviceId: string): { kind: "websocket"; state: "connecting" | "ready" | "error" } | undefined {
  const engine = currentEngine.value;
  if (deviceId !== "local" || engine?.kind !== "manual_remote") return undefined;
  if (engine.local_device_allowed !== true) return undefined;
  const state = deviceHostState.value.state;
  return { kind: "websocket", state: state === "idle" ? "connecting" : state };
}

/** Workspace availability depends on the live engine transport when the device is projected. */
export function isEngineDeviceUnavailable(deviceId: string): boolean {
  const engine = currentEngine.value;
  if (deviceId === "local" && engine?.kind === "manual_remote" && engine.local_device_allowed !== true) return true;
  const transport = currentEngineDeviceTransport(deviceId);
  return transport ? transport.state !== "ready" : isDeviceUnavailable(deviceId);
}

/** Shared labels for settings, picker and workspace consumers. */
export function devicePresenceLabelKey(deviceId: string): string {
  const presence = getDevicePresence(deviceId);
  return `settings.devices.status.${presence === "loading" ? "checking" : presence}`;
}

/**
 * Label for a device in pickers. A projected local device reports the engine channel as a plain
 * connection state; the transport itself is an engine-setting concern and is not named here.
 */
export function deviceStatusLabelKey(deviceId: string): string {
  const transport = currentEngineDeviceTransport(deviceId);
  if (transport?.state === "connecting") return "settings.devices.status.connecting";
  if (transport?.state === "error") return "settings.devices.status.connectionFailed";
  return devicePresenceLabelKey(deviceId);
}

export interface PickerDeviceOption {
  device_id: string;
  name: string;
  type?: string;
  managed_by?: api.ManagedDevice["managed_by"];
  presence: DevicePresence;
}

/**
 * Device list for the file panel / FilePicker: catalog + enabled managed devices, online first and offline sunk to the bottom.
 * Offline entries are still shown but disabled by the caller; the composer chip likewise cannot select them.
 */
export function listPickerDevices(): PickerDeviceOption[] {
  const knownIds = new Set<string>();
  const result: PickerDeviceOption[] = [];
  const owner = userScopeOwner();
  const current = currentEngine.value;
  const connections = engineDirectory.value?.items.value ?? [];
  const managed = managedDevicesCache.items.value;
  const wsSources = new Map(managed.filter(device => device.enabled && device.type === "ws").map(device => [device.device_id, device.ws]));
  function add(item: DeviceCatalogEntry) {
    if (knownIds.has(item.device_id) || item.type === "ssh") return;
    if (item.type === "ws" && (!owner || !current
      || resolveWsDeviceConnection(wsSources.get(item.device_id), connections, owner)?.connection_id !== current.connection_id)) return;
    knownIds.add(item.device_id);
    result.push({
      device_id: item.device_id,
      name: item.name,
      type: item.type,
      ...(item.managed_by ? { managed_by: item.managed_by } : {}),
      presence: getDevicePresence(item.device_id),
    });
  }
  for (const item of deviceCatalog.value) add(item);
  for (const item of managed) {
    if (item.enabled && isProductDeviceType(item.type)) add({ ...item, type: item.type });
  }
  return result.sort((a, b) => Number(a.presence === "offline") - Number(b.presence === "offline"));
}

onUserScopeReset(() => {
  resetDeviceStatus();
  publishedManagedDirectory = undefined;
  managedDevicesCache.clear();
  defaultDeviceId.value = null;
  sshDevicesAvailable.value = false;
  deviceCatalog.value = [];
});
