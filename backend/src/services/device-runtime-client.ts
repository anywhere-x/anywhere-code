import { isDeepStrictEqual } from 'node:util';
import { connectDevice, type AuthAuthContext, type Device, type DeviceCapabilities, type DeviceClient, type DeviceFacts, type LocalDeviceReady } from '@anywhere-x/engine-sdk';
import { assertHttpDeviceCurrent, httpCredentialForDevice } from './http-device-config';
import { normalizeDeviceTlsCa } from './device-tls-config';
import { requireDeviceForEngine, type DeviceDetail } from './device-resolver';
import { normalizeDeviceRoot } from './device-data-root';
import { rejectRetiredSshDevice } from './device-definition';
import { localProductDevice, ProductLocalDevice } from './local-device-runtime';

export interface ProductDeviceIntent {
  /** Backend producer identity of this authenticated user's explicit selection.
   * Terminals reuse their persisted product terminal ID; never borrow an Agent. */
  authorizationContextId: string;
  timeoutMs?: number;
  expectedIdentity?: { stableDeviceId: string; runtimeInstanceId: string };
}
function required(value: unknown, name: string): string {
  if (typeof value !== 'string' || !value.trim() || Array.from(value).some(char => { const code = char.charCodeAt(0); return code <= 0x1f || code === 0x7f; })) {
    throw Object.assign(new Error('Explicit ' + name + ' is required'), { code: 'INVALID_ARGUMENT', status: 400, retryable: false });
  }
  return value;
}
function failure(code: string, message: string, status = 409): never {
  throw Object.assign(new Error(message), { code, status, retryable: false });
}

function verifiedCapabilities(device: Device): DeviceClient['verifiedCapabilities'] {
  return (device as Device & Pick<DeviceClient, 'verifiedCapabilities'>).verifiedCapabilities;
}

/**
 * What the transport will vouch for about this Device. Three shapes come back, and callers narrow with `in`:
 * the verified `DeviceFacts` of a paired transport, the Local IPC `LocalDeviceReady` (partial, by design), or —
 * when nothing was verified yet — the friendly `DeviceCapabilities` the Device declares on its own, whose
 * `runtime_instance_id` is optional. A caller that needs the instance id checks for it; one that only reads
 * `device_id` or `os` may read either.
 */
export async function terminalDeviceFacts(device: Device, options?: { probeSandbox?: boolean }): Promise<DeviceFacts | DeviceCapabilities | LocalDeviceReady> {
  if (device instanceof ProductLocalDevice) return device.localCapabilities(options);
  return verifiedCapabilities(device) ?? device.capabilities();
}

interface DeviceConnectionOptions {
  authContext: AuthAuthContext;
  timeoutMs?: number;
  expectedIdentity?: ProductDeviceIntent['expectedIdentity'];
}

/** Lower-level adapter only accepts an already-produced explicit source context. */
export async function connectDeviceDetail(detail: DeviceDetail, root: string, options: DeviceConnectionOptions): Promise<Device> {
  return connectResolvedDevice(detail.type === 'http' ? structuredClone(detail) : detail, root, options);
}

async function connectResolvedDevice(detail: DeviceDetail, root: string, options: DeviceConnectionOptions & {
  assertCurrent?: () => void;
  terminalStableDeviceId?: string;
  signal?: AbortSignal;
}): Promise<Device> {
  if (detail.type === 'ssh') return rejectRetiredSshDevice();
  const captured = { ...options, authContext: structuredClone(options.authContext),
    expectedIdentity: options.expectedIdentity && { ...options.expectedIdentity } };
  const base = normalizeDeviceRoot(root);
  let device: Device;
  if (detail.type === 'local') {
    device = await localProductDevice(base, captured.authContext);
  } else if (detail.type === 'http') {
    const endpoint = detail.endpoints?.base_url;
    if (!endpoint) return failure('INVALID_ARGUMENT', 'Device Runtime endpoint is missing', 400);
    const tlsCaPem = normalizeDeviceTlsCa(detail.endpoints?.tls_ca_pem, endpoint);
    const assertCurrent = () => {
      captured.signal?.throwIfAborted();
      if (captured.assertCurrent) captured.assertCurrent();
      else assertHttpDeviceCurrent(detail);
    };
    assertCurrent();
    const pin = detail.httpsRuntimeDeviceId;
    const expected = captured.terminalStableDeviceId ?? captured.expectedIdentity?.stableDeviceId;
    if (pin !== undefined && expected !== undefined && pin !== expected) {
      return failure('RUNTIME_INSTANCE_MISMATCH', 'Selected resource belongs to a different stable Device');
    }
    const credential = httpCredentialForDevice(detail);
    if (!credential) return failure('INVALID_ARGUMENT', 'Device Runtime credential is missing', 400);
    device = await connectDevice({ endpoint, credential, root: base, authContext: captured.authContext,
      stableDeviceId: pin ?? expected,
      timeoutMs: captured.timeoutMs, ...(captured.signal ? { signal: captured.signal } : {}),
      ...(tlsCaPem ? { tlsCaPem } : {}), assertCurrent });
    assertCurrent();
  } else return failure('DEVICE_UNSUPPORTED', 'This selected Device transport is not implemented', 400);
  if (captured.expectedIdentity) {
    const facts = await terminalDeviceFacts(device);
    if (facts.device_id !== captured.expectedIdentity.stableDeviceId
      || !('runtime_instance_id' in facts)
      || facts.runtime_instance_id !== captured.expectedIdentity.runtimeInstanceId) {
      return failure('RUNTIME_INSTANCE_MISMATCH', 'Selected resource belongs to another Device Runtime instance');
    }
  }
  return device;
}

interface ProductDeviceSelection {
  reference: string;
  owner: string;
  contextId: string;
  detail: DeviceDetail;
  assertCurrent?: () => void;
}

function sameHttpDevice(a: DeviceDetail, b: DeviceDetail): boolean {
  return a.type === 'http' && b.type === 'http' && a.device_id === b.device_id
    && a.httpsRuntimeDeviceId === b.httpsRuntimeDeviceId && isDeepStrictEqual(a.httpRow, b.httpRow)
    && isDeepStrictEqual(a.endpoints, b.endpoints) && isDeepStrictEqual(a.config, b.config);
}

function selectProductDevice(deviceRef: string, ownerUserId: string, authorizationContextId: string): ProductDeviceSelection {
  const owner = required(ownerUserId, 'authenticated user');
  const reference = required(deviceRef, 'device selection');
  const contextId = required(authorizationContextId, 'device authorization selection');
  const resolved = requireDeviceForEngine(reference, owner);
  if (resolved.type !== 'http') return { owner, reference, contextId, detail: resolved };
  const detail = structuredClone(resolved);
  const assertCurrent = () => {
    assertHttpDeviceCurrent(detail);
    // Deployment HTTP definitions do not have a row guard. Re-resolve the
    // owner's selection in case a definition changed or an owned row shadows it.
    if (!detail.httpRow && !sameHttpDevice(detail, requireDeviceForEngine(reference, owner))) {
      failure('DEVICE_SETTINGS_CHANGED', 'The HTTP device settings changed during this request');
    }
  };
  return { owner, reference, contextId, detail, assertCurrent };
}

const productHttpConnections = new WeakMap<Device, { selection: ProductDeviceSelection; root: string }>();

/** Native Device operations have no Engine identity/session. User identity is
 * supplied by trusted route auth, then catalogue ownership is checked BEFORE
 * constructing a current user's explicit direct context. No default target. */
export async function connectProductDevice(deviceRef: string, ownerUserId: string, root: string,
  intent: ProductDeviceIntent): Promise<Device> {
  const selection = selectProductDevice(deviceRef, ownerUserId, intent?.authorizationContextId);
  const { timeoutMs, expectedIdentity } = intent;
  const device = await connectResolvedDevice(selection.detail, root, {
    authContext: { kind: 'direct_device', authorization_context_id: selection.contextId },
    timeoutMs, expectedIdentity, assertCurrent: selection.assertCurrent,
  });
  if (selection.assertCurrent && timeoutMs === undefined && !productHttpConnections.has(device)) {
    productHttpConnections.set(device, { selection, root });
  }
  return device;
}

export interface ProductTerminalDeviceRow {
  id: string;
  owner_user_id: string;
  /** Existing column is the product catalogue ref, not stable Device identity. */
  device_id: string;
  stable_device_id: string | null;
  runtime_instance_id: string | null;
  runtime_terminal_id: string;
  root: string;
}

const TERMINAL_HTTP_CAPACITY = 128;
const TERMINAL_HTTP_IDLE_MS = 60_000;
interface TerminalHttpConnection {
  provenance: string;
  detail: DeviceDetail;
  result: Promise<Device>;
  device?: Device;
  expiresAt?: number;
  expiration?: ReturnType<typeof setTimeout>;
}
const terminalHttpConnections = new Map<string, TerminalHttpConnection>();

function terminalKey(row: Readonly<ProductTerminalDeviceRow>): string {
  return JSON.stringify([row.owner_user_id, row.id]);
}
function terminalProvenance(row: Readonly<ProductTerminalDeviceRow>): string {
  return JSON.stringify([row.device_id, row.stable_device_id, row.runtime_instance_id, row.runtime_terminal_id, row.root]);
}
function isCurrentTerminalConnection(key: string, entry: TerminalHttpConnection): boolean {
  return terminalHttpConnections.get(key) === entry && (entry.expiresAt ?? 0) > performance.now();
}
function terminalConnectionInvalidated(): never {
  return failure('DEVICE_UNAVAILABLE', 'The terminal Device connection was invalidated while connecting', 503);
}
function removeTerminalConnection(key: string, entry: TerminalHttpConnection): void {
  if (terminalHttpConnections.get(key) !== entry) return;
  terminalHttpConnections.delete(key);
  clearTimeout(entry.expiration);
}
function retainTerminalConnection(key: string, entry: TerminalHttpConnection): void {
  terminalHttpConnections.delete(key);
  terminalHttpConnections.set(key, entry);
  entry.expiresAt = performance.now() + TERMINAL_HTTP_IDLE_MS;
  if (entry.expiration) entry.expiration.refresh();
  else {
    entry.expiration = setTimeout(() => removeTerminalConnection(key, entry), TERMINAL_HTTP_IDLE_MS);
    entry.expiration.unref();
  }
  if (terminalHttpConnections.size > TERMINAL_HTTP_CAPACITY) {
    const oldest = terminalHttpConnections.entries().next().value!;
    removeTerminalConnection(...oldest);
  }
}

/** Consume the HTTP connection originally authorized for this open after its row is committed. */
export function rememberOpenedTerminalDevice(row: Readonly<ProductTerminalDeviceRow>, device: Device): void {
  const captured = productHttpConnections.get(device);
  if (!captured) return;
  const { selection, root } = captured;
  if (row.owner_user_id !== selection.owner || row.id !== selection.contextId || row.device_id !== selection.reference
    || row.root !== root || !row.stable_device_id || !row.runtime_instance_id || !row.runtime_terminal_id) return;
  const facts = verifiedCapabilities(device);
  if (facts && (facts.device_id !== row.stable_device_id || facts.runtime_instance_id !== row.runtime_instance_id)) return;
  productHttpConnections.delete(device);
  const key = terminalKey(row);
  if (terminalHttpConnections.has(key)) return;
  try { selection.assertCurrent?.(); }
  catch { return; } // A committed tab can reconnect using the current settings on its next request.
  retainTerminalConnection(key, { provenance: terminalProvenance(row), detail: selection.detail,
    result: Promise.resolve(device), device });
}

/** A caller can only retire the connection it used. A late error from an old
 * Device (or from a request that never obtained a Device) cannot evict a replacement. */
export function forgetTerminalDevice(row: Readonly<ProductTerminalDeviceRow>, device?: Device): void {
  if (!device) return;
  const key = terminalKey(row);
  const entry = terminalHttpConnections.get(key);
  if (entry?.device === device && entry.provenance === terminalProvenance(row)) removeTerminalConnection(key, entry);
}

async function readTerminalDevice(selection: ProductDeviceSelection, row: Readonly<ProductTerminalDeviceRow>,
  identity: NonNullable<ProductDeviceIntent['expectedIdentity']>, timeoutMs?: number): Promise<Device> {
  const { stableDeviceId, runtimeInstanceId } = identity;
  const { detail, assertCurrent } = selection;
  const signal = detail.type === 'http' && timeoutMs !== undefined ? AbortSignal.timeout(timeoutMs) : undefined;
  let device: Device;
  try {
    device = await connectResolvedDevice(detail, row.root, {
      authContext: { kind: 'direct_device', authorization_context_id: selection.contextId },
      timeoutMs, assertCurrent, signal, terminalStableDeviceId: stableDeviceId,
    });
    const facts = await terminalDeviceFacts(device);
    signal?.throwIfAborted();
    assertCurrent?.();
    if (facts.device_id !== stableDeviceId) {
      return failure('RUNTIME_INSTANCE_MISMATCH', 'Selected terminal belongs to a different stable Device');
    }
    if (!('runtime_instance_id' in facts) || !facts.runtime_instance_id) {
      return failure('TERMINAL_IDENTITY_UNRESOLVED', 'Device Runtime did not declare its identity');
    }
    if (facts.runtime_instance_id === runtimeInstanceId) return device;
  } catch (error) {
    // Discovery and capabilities have no authenticated fact about this PTY.
    if ((error as { code?: string } | null)?.code === 'TERMINAL_NOT_FOUND') {
      return failure('RUNTIME_INSTANCE_MISMATCH', 'Original terminal Runtime ownership could not be confirmed');
    }
    throw error;
  }
  if (device instanceof ProductLocalDevice) {
    if (device.hasReplacedTerminalRuntime(stableDeviceId, runtimeInstanceId)) {
      return failure('TERMINAL_NOT_FOUND', 'The original Local terminal Runtime ended; its exit status is unavailable', 404);
    }
    return failure('RUNTIME_INSTANCE_MISMATCH', 'Local terminal Runtime identity changed during discovery');
  }
  // Ask the currently authorized Device for an explicit original-instance fact before retiring metadata.
  let original: Awaited<ReturnType<Device['terminalRuntimeStatus']>>;
  try {
    original = await device.terminalRuntimeStatus(row.runtime_terminal_id, identity);
    signal?.throwIfAborted();
    assertCurrent?.();
  } catch (error) {
    if ((error as { code?: string } | null)?.code !== 'TERMINAL_NOT_FOUND') throw error;
    return failure('RUNTIME_INSTANCE_MISMATCH', 'Original terminal Runtime ownership could not be confirmed');
  }
  if ('reason' in original && original.reason === 'runtime_ended' && original.state === 'lost'
    && original.terminal_id === row.runtime_terminal_id && original.device_id === stableDeviceId
    && original.runtime_instance_id === runtimeInstanceId) {
    return failure('TERMINAL_NOT_FOUND', 'The original terminal Runtime ended; its exit status is unavailable', 404);
  }
  return failure('RUNTIME_INSTANCE_MISMATCH', 'Original terminal Runtime ownership could not be confirmed');
}

/** A legacy NULL pair is explicit unresolved provenance, never current-runtime fallback. */
export async function connectTerminalDevice(row: Readonly<ProductTerminalDeviceRow>, timeoutMs?: number): Promise<Device> {
  const key = terminalKey(row), provenance = terminalProvenance(row);
  let entry = terminalHttpConnections.get(key);
  const { stable_device_id: stableDeviceId, runtime_instance_id: runtimeInstanceId } = row;
  let selection: ProductDeviceSelection;
  try {
    if (!stableDeviceId || !runtimeInstanceId) {
      return failure('TERMINAL_IDENTITY_UNRESOLVED', 'Terminal identity was not verified; old metadata cannot be rebound to the current Runtime');
    }
    selection = selectProductDevice(row.device_id, row.owner_user_id, row.id);
  } catch (error) {
    if (entry?.provenance === provenance) removeTerminalConnection(key, entry);
    throw error;
  }
  if (entry && (entry.provenance !== provenance || !sameHttpDevice(entry.detail, selection.detail)
    || !isCurrentTerminalConnection(key, entry))) {
    removeTerminalConnection(key, entry);
    entry = undefined;
  }
  const identity = { stableDeviceId, runtimeInstanceId };
  const currentRow = { ...row };
  if (selection.detail.type !== 'http' || timeoutMs !== undefined) {
    // Recovery probes carry shorter transport deadlines and neither borrow nor seed the interactive connection.
    return readTerminalDevice(selection, currentRow, identity, timeoutMs);
  }
  if (entry?.device) {
    // The synchronous catalogue read matched the captured snapshot above. The
    // client's dispatch guard checks again if settings change after this point.
    retainTerminalConnection(key, entry);
    return entry.device;
  }
  if (!entry) {
    entry = { provenance, detail: selection.detail, result: readTerminalDevice(selection, currentRow, identity) };
  }
  retainTerminalConnection(key, entry);
  try {
    const device = await entry.result;
    selection.assertCurrent?.();
    if (!isCurrentTerminalConnection(key, entry)) return terminalConnectionInvalidated();
    entry.device = device;
    retainTerminalConnection(key, entry);
    return device;
  } catch (error) {
    const current = isCurrentTerminalConnection(key, entry);
    removeTerminalConnection(key, entry);
    // An original-instance fact from a superseded dial cannot retire this tab generation.
    if (!current && (error as { code?: string } | null)?.code === 'TERMINAL_NOT_FOUND') {
      return terminalConnectionInvalidated();
    }
    throw error;
  }
}
