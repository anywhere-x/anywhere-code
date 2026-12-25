/** Authenticated engine declarations are distinct from a failed attempt to read them.
 * Capability is not a physical-device liveness probe. No credentials or raw exceptions cross this DTO. */
export type LocalCapabilityFailureCode =
  | "ENGINE_CONTEXT_MISSING" | "ENGINE_CONNECTION_MISSING" | "LOCAL_DECLARATION_MISSING"
  | "ENGINE_UNREACHABLE" | "ENGINE_AUTHENTICATION_FAILED" | "ENGINE_IDENTITY_INVALID"
  | "ENGINE_IDENTITY_UNAVAILABLE" | "ENGINE_CREDENTIAL_READ_FAILED" | "ENGINE_SIGNING_FAILED"
  | "LOCAL_CAPABILITY_READ_FAILED";
export type LocalDeviceCapability = {
  state: "enabled" | "disabled";
  allowed: boolean;
  runtime_bound: boolean;
  available: boolean;
  /** Embedded usability uses the three Engine-host facts. Remote eligibility uses the independent local_device grant and explicit product host scope. */
  product_available: boolean;
} | {
  state: "unknown" | "unreachable" | "error";
  allowed: null;
  runtime_bound: null;
  available: null;
  product_available: null;
  error_code: LocalCapabilityFailureCode;
};

/**
 * Which Engine's view one device is read from, in a catalogue status request.
 *
 * Every device belongs to exactly one view. A WebSocket device is answered only by the Engine that issued it;
 * every other kind — the local machine, HTTPS and plain HTTP devices — is read through the connection named
 * here. Naming a view for a device that is not that Engine's to answer is refused per device, never silently
 * answered from somewhere else.
 */
export interface DeviceStatusView {
  device_id: string;
  connection_id: string;
}

/**
 * `POST /api/devices/status` with an explicit list of views.
 *
 * One request reads any number of Engines. Each entry names the device and the Engine connection it is read
 * through, so a catalogue page can learn the state of every device — including WebSocket devices issued by
 * remote Engines — in a single request instead of one request per Engine.
 */
export interface DeviceStatusViewsRequest {
  devices: DeviceStatusView[];
}
