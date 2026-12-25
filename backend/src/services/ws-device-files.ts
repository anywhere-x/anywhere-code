import { newRequestId, type Device, type EngineWsDevice } from "@anywhere-x/engine-sdk";
import type { EngineConnectionDTO } from "../../../contracts/engine-connections";
import { requireDeviceDataRoot } from "./device-data-root";
import { toWorkspaceDefinition } from "./device-definition";
import type { DeviceDetail } from "./device-resolver";
import { engineBackendServices } from "./engine/backend-context";
import { createDirectEngineAuthorizationAuthority, engineFailure, type TrustedEnginePrincipal } from "./engine/context";
import { assertDeviceDefinitionCurrent, currentEngineRequest, withEngineRequest } from "./engine/request-context";

export type DeviceOperations = Device | EngineWsDevice;

function ownedTarget(detail: DeviceDetail, owner: string) {
  if (detail.type !== "ws" || !detail.ws || !detail.wsRowId) {
    engineFailure("WS_DEVICE_TARGET_INVALID", "The saved WebSocket device target is invalid", 400);
  }
  if (detail.wsOwner !== owner) {
    engineFailure("ENGINE_OWNER_MISMATCH", "WebSocket device does not belong to the current product user", 403);
  }
  return detail.ws;
}

function matchesSource(connection: EngineConnectionDTO, target: ReturnType<typeof ownedTarget>): boolean {
  return connection.kind === "manual_remote" && connection.endpoint === target.engine_url
    && connection.product_id === target.product_id;
}

/** A session operation must keep the existing captured connection, even if another matches the device. */
export function assertCapturedHostedDeviceSource(detail: DeviceDetail, owner: string): void {
  const target = ownedTarget(detail, owner);
  const scope = currentEngineRequest(), context = scope?.context;
  if (!context) engineFailure("ENGINE_CONTEXT_REQUIRED", "Device use requires an authorized Engine connection");
  if (scope.principal.owner_user_id !== owner || context.principal.owner_user_id !== owner || context.connection.owner_user_id !== owner) {
    engineFailure("ENGINE_OWNER_MISMATCH", "Engine connection does not belong to the current product user", 403);
  }
  if (!matchesSource(context.connection, target)) {
    engineFailure("WS_DEVICE_ENGINE_MISMATCH", "The device requires its source Engine address and product");
  }
  if (!context.connection.configuration_sharing_allowed) {
    engineFailure("ENGINE_RESOURCE_SHARING_REQUIRED", "Explicit sharing authorization is required for the source Engine", 403);
  }
  scope.clients.assert(context);
}

interface DeviceSelection {
  authorizationContextId: string;
  timeoutMs?: number;
}

/** Select a verified saved source under the authenticated owner. Transport belongs to the SDK. */
export async function openEngineHostedDevice(detail: DeviceDetail, principal: TrustedEnginePrincipal,
  assertPrincipalCurrent: () => Promise<void>, selection: DeviceSelection): Promise<EngineWsDevice> {
  const owner = principal.owner_user_id;
  const target = ownedTarget(detail, owner);
  const root = requireDeviceDataRoot(detail);
  const { resolver, store, clients, keys } = engineBackendServices();
  const authority = createDirectEngineAuthorizationAuthority(async (current, selectionId) => {
    await assertPrincipalCurrent();
    const matching = store.list(current.owner_user_id).filter(connection => connection.state === "active"
      && connection.credential_configured && matchesSource(connection, target));
    const available = matching.filter(connection => connection.configuration_sharing_allowed);
    if (available.length > 1) {
      engineFailure("WS_DEVICE_SOURCE_AMBIGUOUS", "Multiple authorized Engine connections match the device");
    }
    if (!available.length) {
      if (matching.length) engineFailure("ENGINE_RESOURCE_SHARING_REQUIRED", "Explicit sharing authorization is required for the source Engine", 403);
      engineFailure("WS_DEVICE_SOURCE_UNAVAILABLE", "No registered Engine connection matches the device");
    }
    return {
      owner_user_id: current.owner_user_id,
      connection_id: available[0]!.connection_id,
      product_id: target.product_id,
      device_ref: detail.device_id,
      device_endpoint: target.endpoint,
      authorization_context_id: selectionId,
      root,
    };
  });
  const authorization = await authority.resolve(principal, selection.authorizationContextId);
  const context = resolver.resolveForDirectDevice(principal, authorization, newRequestId());
  return withEngineRequest({ principal, context, store, clients, keys, assertPrincipalCurrent,
    sessions: new Map(), pendingBindings: new Map(),
  }, () => openCapturedHostedDevice(detail, owner, selection));
}

/** Session consumers reuse their captured Engine connection. */
export async function openCapturedHostedDevice(detail: DeviceDetail, owner: string, selection: DeviceSelection): Promise<EngineWsDevice> {
  assertCapturedHostedDeviceSource(detail, owner);
  const scope = currentEngineRequest()!;
  const context = scope.context!;
  const workspace = await toWorkspaceDefinition(detail);
  const assertDeviceCurrent = () => assertDeviceDefinitionCurrent(workspace.device, context);
  const client = scope.clients.forDirectDevice(context, selection.authorizationContextId, { timeoutMs: selection.timeoutMs, assertDeviceCurrent });
  return client.wsDevice(workspace, { assertCurrent: async () => {
    await scope.assertPrincipalCurrent?.();
    assertDeviceCurrent();
  } });
}
