/** Device availability from one Engine connection's point of view. A pure decision: no database, request scope or network. */
import { BUILTIN_LOCAL_DEVICE_ID, type DeviceDetail } from "./device-resolver";
import { validateEngineEndpoint } from "./engine/identity";

export type DeviceUnavailableCode = "DEVICE_ENGINE_MISMATCH" | "LOCAL_DEVICE_NOT_SHARED";

export type DeviceAvailability = { available: true } | { available: false; code: DeviceUnavailableCode };

/** The connection facts the decision needs. Nothing here is a credential or an address secret. */
export interface AvailabilityConnection {
  readonly connection_id: string;
  readonly kind: "builtin_local" | "manual_remote";
  readonly endpoint: string;
  readonly product_id: string;
  /** Whether the user lets this Engine use the product host's own devices (local and SSH bridges). */
  readonly local_device_allowed?: boolean;
}

export interface WsDeviceTarget { engine_url: string; product_id: string }

export const DEVICE_UNAVAILABLE_MESSAGES: Readonly<Record<DeviceUnavailableCode, string>> = {
  DEVICE_ENGINE_MISMATCH: "The device belongs to a different Engine connection",
  LOCAL_DEVICE_NOT_SHARED: "This computer is not connected to that Engine",
};

/** The connection whose product issued a real WebSocket device's endpoint; undefined for every other device type. */
export function wsDeviceBoundConnectionId(target: WsDeviceTarget | undefined, connections: readonly AvailabilityConnection[]): string | undefined {
  if (!target) return undefined;
  let endpoint: string;
  try { endpoint = validateEngineEndpoint(target.engine_url); } catch { return undefined; }
  return connections.find(connection => connection.kind === "manual_remote" && connection.endpoint === endpoint
    && connection.product_id === target.product_id)?.connection_id;
}

function normalizeEndpoint(endpoint: string): string {
  try { return validateEngineEndpoint(endpoint); } catch { return endpoint.replace(/\/+$/, ""); }
}

/** Products the product host reaches through an Engine channel: the local machine and SSH devices. */
export function usesConnectionChannel(type: string): boolean {
  return type === "local" || type === "ssh";
}

/**
 * Whether `detail` can be used by sessions bound to `connection`.
 *
 * Real WebSocket devices are issued by one Engine's product and are unusable elsewhere. The local machine and SSH
 * devices are reached through a channel to the connection, which the user may have turned off. HTTP(S) devices are
 * addressed directly and do not depend on the Engine.
 */
export function deviceAvailability(detail: Pick<DeviceDetail, "device_id" | "type" | "ws">, connection: AvailabilityConnection): DeviceAvailability {
  if (detail.type === "ws") {
    const target = detail.ws;
    if (!target) return { available: false, code: "DEVICE_ENGINE_MISMATCH" };
    // The built-in Engine never issues WebSocket endpoints; only a remote connection can match.
    const bound = connection.kind === "manual_remote" && normalizeEndpoint(connection.endpoint) === normalizeEndpoint(target.engine_url)
      && connection.product_id === target.product_id;
    return bound ? { available: true } : { available: false, code: "DEVICE_ENGINE_MISMATCH" };
  }
  if (usesConnectionChannel(detail.type) && connection.kind === "manual_remote" && connection.local_device_allowed !== true) {
    return { available: false, code: "LOCAL_DEVICE_NOT_SHARED" };
  }
  return { available: true };
}

/** Read the user's catalogue through one connection: unavailable devices are reported, never silently dropped. */
export function catalogueAvailability(
  details: readonly Pick<DeviceDetail, "device_id" | "type" | "ws">[],
  connection: AvailabilityConnection,
  connections: readonly AvailabilityConnection[] = [connection],
): Map<string, DeviceAvailability & { bound_connection_id?: string }> {
  const result = new Map<string, DeviceAvailability & { bound_connection_id?: string }>();
  for (const detail of details) {
    const bound = detail.type === "ws" ? wsDeviceBoundConnectionId(detail.ws, connections) : undefined;
    result.set(detail.device_id, { ...deviceAvailability(detail, connection), ...(bound !== undefined ? { bound_connection_id: bound } : {}) });
  }
  return result;
}

/** The local machine is always addressed as `local` in product data; it exists in every owner's catalogue. */
export function isLocalDeviceReference(deviceId: unknown): boolean {
  return typeof deviceId === "string" && deviceId === BUILTIN_LOCAL_DEVICE_ID;
}
