/** On-demand health uses the Device interface for direct devices and the authorized Engine for hosted devices.
 * The send/accept path never waits on these live probes. */

import { assertDeviceFactsV11, DeviceContractError, EngineError, ProtocolError, TransportError, signProductJwt,
  fetchProductIdentity, newRequestId, type ProbeResponse, type V11Facts } from "@anywhere-x/engine-sdk";
import type { LocalDeviceCapability, LocalCapabilityFailureCode } from "../../../contracts/device-status";
export type { LocalDeviceCapability } from "../../../contracts/device-status";
import { prepareHttpDeviceDefinition, toWorkspaceDefinition } from "./device-definition";
import { checkDeviceBaseUrl } from "./device-url";
import { isHttpsRuntimeDeviceId } from "./http-device-config";
import { engineContextKey } from "./engine/context";
import { assertDeviceDefinitionCurrent, assertEngineConfigurationSharing, currentEngineRequest, type EngineRequestScope } from "./engine/request-context";
import { engineBackendServices } from "./engine/backend-context";

import { isEngineHostedDevice, type DeviceDetail } from "./device-resolver";
import { EngineNotRegisteredError, engineBaseUrl } from "./engine/connection";
import { mapWithConcurrency } from "./concurrency";
import { connectDeviceDetail, terminalDeviceFacts } from "./device-runtime-client";
import { productLocalRuntimeScope } from "./local-device-runtime";

/** Upper bound on devices probed in parallel in one batch (product-side protection).
 *
  * The old engine's `MAX_DEVICES_PER_REQUEST = 32` meant "at most 32 devices per request"; the new engine probes one at a
  * time, so the same number now caps **concurrency**, avoiding hundreds of outbound connections at once. */
export const ENGINE_PROBE_BATCH_LIMIT = 32;

/** Probe verdict for one device (`/api/devices/status` consumes it directly). */
export interface ProbedDevice {
  device_id: string;
  online: boolean;
  direct?: boolean;
    /** The device root (the real root the device returns in the probe response, used to pre-allocate a workspace). */
  root_path?: string;
  capabilities?: Record<string, unknown>;
  system_info?: Record<string, unknown>;
    /** Failure reason (human-readable; do not branch on it). */
  error?: string;
  error_code?: string;
}

const hostedProbeMessages = {
  ENGINE_CONTEXT_REQUIRED: "Select an authorized Engine connection to test the device",
  ENGINE_CONTEXT_STALE: "The Engine connection changed during the device probe",
  ENGINE_OWNER_MISMATCH: "The device does not belong to the current product user",
  ENGINE_RESOURCE_SHARING_REQUIRED: "The selected Engine connection requires configuration sharing authorization",
  ENGINE_UNREACHABLE: "The selected Engine is unreachable",
  ENGINE_AUTHENTICATION_FAILED: "The selected Engine rejected product authentication",
  WS_DEVICE_TARGET_INVALID: "The saved WebSocket device target is invalid",
  WS_DEVICE_ENGINE_MISMATCH: "WebSocket device requires its source Engine address and product",
  WS_DEVICE_TOKEN_UNAVAILABLE: "The saved WebSocket device token is unavailable",
  WS_DEVICE_CHANGED: "The WebSocket device changed or was removed",
  WS_DEVICE_UNREACHABLE: "The selected Engine could not reach the WebSocket device with the saved settings",
  WS_DEVICE_PROBE_FAILED: "The WebSocket device probe failed",
  HTTPS_DEVICE_UNREACHABLE: "The selected Engine could not reach the HTTPS device",
  HTTPS_DEVICE_PROBE_FAILED: "The HTTPS device probe failed",
  DEVICE_TLS_CA_INVALID: "The configured device CA is not valid",
  DEVICE_TLS_VERIFICATION_FAILED: "The Engine could not verify the HTTPS device certificate",
  DEVICE_TOKEN_UNAVAILABLE: "The saved device token could not be used",
  CREDENTIAL_INVALID: "The Runtime rejected its access token",
  DEVICE_SETTINGS_CHANGED: "The HTTPS device settings changed during the probe",
  DEVICE_IDENTITY_MISMATCH: "The HTTPS endpoint returned a different Device Runtime identity",
  DEVICE_PROTOCOL_INCOMPATIBLE: "The HTTPS Device Runtime protocol does not match this version of Anywhere",
};

export function isDeviceProtocolMismatch(code: unknown): boolean {
  return code === "DEVICE_PROTOCOL_INCOMPATIBLE" || code === "DEVICE_PROTOCOL_TOO_OLD";
}

/** Check Engine observations against the SDK contract used for direct file operations. */
export function requireDeviceProbeFacts(result: ProbeResponse): V11Facts {
  const facts: unknown = result.capabilities;
  assertDeviceFactsV11(facts);
  if (result.protocol_version !== facts.protocol_version) {
    throw new DeviceContractError("DEVICE_PROTOCOL_INCOMPATIBLE", "The Device probe returned an incompatible protocol version");
  }
  return facts;
}

export const requireHttpsProbeFacts = requireDeviceProbeFacts;

function knownDeviceOs(os: unknown): boolean {
  return os === "linux" || os === "darwin" || os === "windows" || os === "posix";
}

export function usesEngineDeviceProbe(detail: DeviceDetail): boolean {
  return isEngineHostedDevice(detail) || (detail.type === "http" && /^https:\/\//i.test(detail.endpoints?.base_url ?? ""));
}

// A collected verdict can outlive its authority while other probes finish. Keep its
// original connection and device fences in process and recheck before publishing it.
const hostedProbePublication = new WeakMap<ProbedDevice, () => ProbedDevice>();

export function currentDeviceProbe(result: ProbedDevice): ProbedDevice {
  return hostedProbePublication.get(result)?.() ?? result;
}

/** The selected engine measures reachability for HTTPS and imported WS devices. */
export async function probeEngineHostedDevice(detail: DeviceDetail, options?: { capabilitiesOnly?: boolean }): Promise<ProbedDevice> {
  const unavailable = (code: keyof typeof hostedProbeMessages): ProbedDevice => ({
    device_id: detail.device_id, online: false, direct: false, error: hostedProbeMessages[code], error_code: code,
  });
  const request = currentEngineRequest(), context = request?.context;
  if (!context) return unavailable("ENGINE_CONTEXT_REQUIRED");
  const ws = detail.type === "ws";
  const failed = ws ? "WS_DEVICE_PROBE_FAILED" : "HTTPS_DEVICE_PROBE_FAILED";
  if (!usesEngineDeviceProbe(detail)) return unavailable(failed);
  const rejected = (error: unknown): ProbedDevice => {
    if (error instanceof TransportError) return unavailable("ENGINE_UNREACHABLE");
    if (error instanceof EngineError && (error.status === 401 || error.status === 403)) return unavailable("ENGINE_AUTHENTICATION_FAILED");
    const code = (error as { code?: unknown } | null)?.code;
    if (!ws && isDeviceProtocolMismatch(code)) return unavailable("DEVICE_PROTOCOL_INCOMPATIBLE");
    if (typeof code === "string" && Object.hasOwn(hostedProbeMessages, code)) return unavailable(code as keyof typeof hostedProbeMessages);
    return unavailable(failed);
  };
  try {
    assertEngineConfigurationSharing();
    await request.assertPrincipalCurrent?.();
    const workspace = await toWorkspaceDefinition(detail);
    const assertDeviceCurrent = () => assertDeviceDefinitionCurrent(workspace.device, context);
    const assertCurrent = () => { request.clients.assert(context); assertDeviceCurrent(); };
    assertDeviceCurrent();
    const result = await request.clients.forDirectDevice(context, newRequestId(), { assertDeviceCurrent }).probeDevice(workspace, options);
    await request.assertPrincipalCurrent?.();
    assertCurrent();
    if (result.reachable === false) {
      // The Engine reached the Runtime and the Runtime answered; its protocol is merely too old to talk to. An
      // answer proves the Runtime is installed and running, so it stays online with its refusal code: that is
      // exactly the state an upgrade is for, and hiding it behind `online: false` left the oldest Runtime the
      // only one with no way forward.
      if (!ws && isDeviceProtocolMismatch(result.error)) {
        return { device_id: detail.device_id, online: true, direct: false, error: hostedProbeMessages.DEVICE_PROTOCOL_INCOMPATIBLE,
          error_code: "DEVICE_PROTOCOL_INCOMPATIBLE" };
      }
      if (!ws && (result.error === "DEVICE_TLS_VERIFICATION_FAILED" || result.error === "CREDENTIAL_INVALID")) {
        return unavailable(result.error);
      }
      return unavailable(ws ? "WS_DEVICE_UNREACHABLE" : "HTTPS_DEVICE_UNREACHABLE");
    }
    if (result.reachable !== true) return unavailable(failed);
    const verdict: ProbedDevice = { device_id: detail.device_id, online: true, direct: !ws, root_path: workspace.device.root };
    const systemInfo = options?.capabilitiesOnly ? undefined : result.system_info;
    if (ws) {
      if (knownDeviceOs(result.capabilities?.os)) verdict.capabilities = { os: result.capabilities!.os };
      if (knownDeviceOs(systemInfo?.os)) verdict.system_info = { os: systemInfo!.os };
    } else {
      const facts = requireHttpsProbeFacts(result);
      if (detail.httpsRuntimeDeviceId && facts.device_id !== detail.httpsRuntimeDeviceId) return unavailable("DEVICE_IDENTITY_MISMATCH");
      verdict.capabilities = { ...facts };
      if (systemInfo) verdict.system_info = systemInfo;
    }
    hostedProbePublication.set(verdict, () => {
      try { assertCurrent(); return verdict; }
      catch (error) { return rejected(error); }
    });
    return verdict;
  } catch (error) { return rejected(error); }
}

/** Best-effort observation for a targeted, directly verified plain HTTP Device. */
async function warmPlainHttpDevice(detail: DeviceDetail, facts: unknown): Promise<void> {
  const request = currentEngineRequest(), context = request?.context;
  const baseUrl = detail.endpoints?.base_url;
  if (!context || detail.type !== "http" || !baseUrl || !/^http:\/\//i.test(baseUrl) || checkDeviceBaseUrl(baseUrl)) return;
  try {
    assertEngineConfigurationSharing();
    assertDeviceFactsV11(facts);
    if (!isHttpsRuntimeDeviceId(facts.device_id)) return;
    await request.assertPrincipalCurrent?.();
    request.clients.assert(context);
    const device = await prepareHttpDeviceDefinition(detail, true)();
    // Preserve the guarded definition object. The Engine checks this stable ID before sending
    // the token, including when a loopback URL addresses a different host from the Engine.
    device.device_id = facts.device_id;
    const assertDeviceCurrent = () => assertDeviceDefinitionCurrent(device, context);
    await request.assertPrincipalCurrent?.();
    assertDeviceCurrent();
    await request.clients.forDirectDevice(context, newRequestId(), { assertDeviceCurrent, timeoutMs: 5000 })
      .probeDevice({ id: device.id, path: device.root, device }, { capabilitiesOnly: true });
  } catch {
    // The optional Engine observation has no bearing on the direct status verdict.
  }
}

/** Slice by the limit. */
function chunkDevices<T>(devices: T[]): T[][] {
  const chunks: T[][] = [];
  for (let i = 0; i < devices.length; i += ENGINE_PROBE_BATCH_LIMIT) {
    chunks.push(devices.slice(i, i + ENGINE_PROBE_BATCH_LIMIT));
  }
  return chunks;
}


/**
  * Probe a group of devices in parallel slices, returning verdicts **in input order**.
 *
  * Failure isolation: one device throwing (invalid definition / unreachable / engine rejection) pollutes only itself —
  * that entry comes back as `online: false` plus `error` and the rest proceed, so in the /api/devices/status
  * scenario "this one is down" never becomes "the whole page fails".
 */
export async function probeDevicesChunked(
  details: DeviceDetail[],
  _userId: string,
  options?: { warmPlainHttp?: boolean },
): Promise<ProbedDevice[]> {
  const probed: ProbedDevice[] = [];
  for (const chunk of chunkDevices(details)) {
    const settled = await mapWithConcurrency(chunk, ENGINE_PROBE_BATCH_LIMIT, async (detail) => {
      if (usesEngineDeviceProbe(detail)) {
        return probeEngineHostedDevice(detail, detail.type === "ws" ? { capabilitiesOnly: true } : undefined);
      }
      if (detail.type === "ssh") {
        return {
          device_id: detail.device_id,
          online: false,
          error: "SSH device execution is retired. Add a Rust HTTPS device in Device Settings.",
          error_code: "DEVICE_UNSUPPORTED",
        } satisfies ProbedDevice;
      }
      try {
        const root = String(detail.endpoints?.root_path || detail.config?.root_path || "/");
        const device = await connectDeviceDetail(detail, root, { authContext: { kind: 'direct_device', authorization_context_id: newRequestId() } });
        const facts = detail.type === "local" ? await terminalDeviceFacts(device) : await device.capabilities();
        if (options?.warmPlainHttp) void warmPlainHttpDevice(detail, facts);
        const system_info = {
          os: facts.os, arch: facts.arch,
          ...("shell" in facts ? { shell: facts.shell } : {}),
          ...("shell_syntax" in facts ? { shell_syntax: facts.shell_syntax } : {}),
        };
        return {
          device_id: detail.device_id,
          online: true,
          direct: true,
          root_path: root,
          capabilities: { ...facts },
          system_info,
        } satisfies ProbedDevice;
      } catch (err) {
        const code = (err as { code?: unknown } | null)?.code;
        return {
          device_id: detail.device_id,
          online: false,
          error: err instanceof Error ? err.message : String(err),
          ...(typeof code === "string" && detail.type === "local" ? { error_code: code } : {}),
        } satisfies ProbedDevice;
      }
    });
    probed.push(...settled);
  }
  return probed.map(currentDeviceProbe);
}

/** Process reachability only: an anonymous identity challenge proves liveness,
 * but never validates product credentials or grants Device/business authority. */
export async function engineReachable(_userId?: string): Promise<boolean> {
  try {
    await rawEngineIdentity();
    return true;
  } catch (err) {
    if ((err as { unauthorized?: boolean }).unauthorized) return false;
    if ((err as { transport?: boolean }).transport) return false;
    if (err instanceof EngineError) return err.code !== "UNAUTHORIZED";
    if (err instanceof TransportError) return false;
    if (err instanceof EngineNotRegisteredError) return false;
    // A contract violation (ProtocolError and friends) must not masquerade as "unreachable": that means product/engine
    // version mismatch, and silently degrading only makes diagnosis harder.
    throw err;
  }
}

/** Failed reads carry no authoritative boolean facts. Diagnostics deliberately exclude raw errors. */
function localCapabilityFailure(state: "unknown" | "unreachable" | "error", error_code: LocalCapabilityFailureCode): LocalDeviceCapability {
  return { state, allowed: null, runtime_bound: null, available: null, product_available: null, error_code };
}


/** Anonymous process-liveness read only. Real capability and business requests
 * require the authenticated product connection captured by the request scope. */
async function rawEngineIdentity(): Promise<void> {
  const endpoint = currentEngineRequest()?.context?.connection.endpoint ?? engineBaseUrl();
  const response = await fetch(`${endpoint.replace(/\/+$/, "")}/v1/product-identity`, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(5000),
  }).catch(error => {
    // Only genuine transport failures become "unreachable"; programming/contract errors surface.
    if (error instanceof TypeError && (error as Error & { cause?: unknown }).cause === undefined && error.message !== "fetch failed") throw error;
    throw Object.assign(new Error("engine transport failed"), { transport: true, cause: error });
  });
  // 401 from the anonymous identity read still proves the engine process is alive and speaking
  // our protocol; it is NOT unreachability. Business-call authentication is judged elsewhere.
  if (response.status === 401) return;
  if (!response.ok) throw new Error(`engine status ${response.status}`);
}

function currentLocalConnection(scope: EngineRequestScope) {
  const { context, principal } = scope;
  if (!context || context.principal.owner_user_id !== principal.owner_user_id
    || context.principal.principal_epoch !== principal.principal_epoch) return undefined;
  const bound = context.connection;
  const current = engineBackendServices().store.connection(principal.owner_user_id, bound.connection_id);
  if (!current || current.owner_user_id !== principal.owner_user_id || current.state !== "active"
    || !current.credential_configured || !current.credential_ref || current.kind !== bound.kind
    || current.configuration_sharing_allowed !== bound.configuration_sharing_allowed
    || current.local_device_allowed !== bound.local_device_allowed
    || engineContextKey({ ...context, connection: current }) !== engineContextKey(context)) return undefined;
  return current;
}

/** Recheck the captured Store row after the route's last asynchronous read. */
export function currentLocalCapability(result: LocalDeviceCapability): LocalDeviceCapability {
  if (result.state !== "enabled" && result.state !== "disabled") return result;
  const scope = currentEngineRequest();
  if (!scope?.context) return localCapabilityFailure("unknown", "ENGINE_CONTEXT_MISSING");
  try {
    return currentLocalConnection(scope) ? result : localCapabilityFailure("unknown", "ENGINE_CONNECTION_MISSING");
  } catch {
    return localCapabilityFailure("error", "LOCAL_CAPABILITY_READ_FAILED");
  }
}

export async function localDeviceCapability(): Promise<LocalDeviceCapability> {
  let stage: "principal" | "connection" | "credential" | "signing" | "identity" = "principal";
  try {
    const scope = currentEngineRequest();
    if (!scope?.context) return localCapabilityFailure("unknown", "ENGINE_CONTEXT_MISSING");
    await scope.assertPrincipalCurrent?.();
    stage = "connection";
    const connection = currentLocalConnection(scope);
    if (!connection) return localCapabilityFailure("unknown", "ENGINE_CONNECTION_MISSING");
    const endpoint = connection.endpoint.replace(/\/+$/, "");
    stage = "credential";
    const privateKeyPem = engineBackendServices().vault.read(connection);
    stage = "signing";
    const token = signProductJwt({ privateKeyPem, productId: connection.product_id,
      productKeyVersion: connection.product_key_version, productAuthVersion: connection.product_auth_version });
    stage = "identity";
    const identity = await fetchProductIdentity({ baseUrl: endpoint, purpose: "normal", expectedProductId: connection.product_id,
      authorization: `Bearer ${token}`, timeoutMs: 5000 });
    stage = "principal";
    await scope.assertPrincipalCurrent?.();
    stage = "connection";
    const current = currentLocalConnection(scope);
    if (!current) return localCapabilityFailure("unknown", "ENGINE_CONNECTION_MISSING");
    if (!identity.local_devices) return localCapabilityFailure("unknown", "LOCAL_DECLARATION_MISSING");
    const { allowed, runtime_bound, available } = identity.local_devices;
    // The embedded adapter declares its own availability. Product-host WS
    // eligibility requires the independent Local grant and an explicit host scope.
    let productAvailable = allowed && runtime_bound && available;
    if (current.kind === "manual_remote") {
      productAvailable = current.local_device_allowed;
      if (productAvailable) {
        try { productLocalRuntimeScope(); } catch { productAvailable = false; }
      }
    }
    return { state: productAvailable ? "enabled" : "disabled", allowed, runtime_bound, available, product_available: productAvailable };
  } catch (error) {
    if (stage === "principal") return localCapabilityFailure("unknown", "ENGINE_CONTEXT_MISSING");
    if (stage === "credential") return localCapabilityFailure("error", "ENGINE_CREDENTIAL_READ_FAILED");
    if (stage === "signing") return localCapabilityFailure("error", "ENGINE_SIGNING_FAILED");
    if (error instanceof TransportError) return localCapabilityFailure("unreachable", "ENGINE_UNREACHABLE");
    if (error instanceof EngineError && (error.status === 401 || error.status === 403)) {
      return localCapabilityFailure("error", "ENGINE_AUTHENTICATION_FAILED");
    }
    if (error instanceof ProtocolError) {
      const code = (error as ProtocolError & { code?: string }).code;
      return localCapabilityFailure("error", code === "ENGINE_IDENTITY_UNAVAILABLE" ? "ENGINE_IDENTITY_UNAVAILABLE" : "ENGINE_IDENTITY_INVALID");
    }
    return localCapabilityFailure("error", "LOCAL_CAPABILITY_READ_FAILED");
  }
}
