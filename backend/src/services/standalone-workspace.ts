import { randomBytes } from "node:crypto";
import path from "node:path";
import type Database from "better-sqlite3";
import type { SessionWorkspaceBindingDTO, SessionWorkspaceDTO } from "../../../contracts/session-workspaces";
import { requireDeviceDataRoot } from "./device-data-root";
import { deviceNotAvailable, requireDeviceForEngine, type DeviceDetail } from "./device-resolver";
import { deviceAvailability } from "./device-availability";
import { probeEngineHostedDevice } from "./device-probe";
import { httpCredentialForDevice } from "./http-device-config";
import { rejectRetiredSshDevice } from "./device-definition";
import { connectDeviceDetail } from "./device-runtime-client";
import { assertEngineConfigurationSharing, currentEngineRequest } from "./engine/request-context";
import { sameWsDeviceTarget } from "./ws-device-config";
import { assertCapturedHostedDeviceSource, openCapturedHostedDevice } from "./ws-device-files";

export interface StandaloneWorkspaceSelection {
  deviceId: string;
  root: string;
  type: string;
  /** Trusted in-memory catalogue snapshot, never part of a persisted binding or response. */
  detail: DeviceDetail;
}
function invalid(message: string): never {
  throw Object.assign(new Error(message), { status: 400, code: "INVALID_ARGUMENT", retryable: false });
}

function assertStandaloneWorkspaceAccess(detail: DeviceDetail, context = currentEngineRequest()?.context): void {
  if (context && !deviceAvailability(detail, context.connection).available) throw deviceNotAvailable();
  assertEngineConfigurationSharing();
}

/** Validate the explicit no-project choice before creating an engine session or changing product metadata.
 * Ordinary explicit bindings keep their existing validation and reachability contract. */
export function resolveStandaloneWorkspaceSelection(userId: string, input: {
  standalone_device_id?: unknown;
  project_id?: unknown;
  project_path?: unknown;
  workspaces?: unknown;
  active_workspace_id?: unknown;
}): StandaloneWorkspaceSelection | undefined {
  if (input.standalone_device_id === undefined) return undefined;
  if (typeof input.standalone_device_id !== "string" || !input.standalone_device_id.trim()) {
    invalid("standalone_device_id must identify a device");
  }
  if (input.project_id || input.project_path || input.active_workspace_id
    || (input.workspaces !== undefined && (!Array.isArray(input.workspaces) || input.workspaces.length))) {
    invalid("A no-project workspace cannot also select a project or working directories");
  }
  const deviceId = input.standalone_device_id.trim();
  const detail = requireDeviceForEngine(deviceId, userId);
  if (detail.type === "ssh") {
    assertStandaloneWorkspaceAccess(detail);
    return rejectRetiredSshDevice();
  }
  if (detail.type !== "local" && detail.type !== "http" && detail.type !== "ws") {
    throw Object.assign(new Error("No-project workspaces require a local, HTTP or WebSocket device"), {
      status: 400, code: "DEVICE_UNSUPPORTED", retryable: false,
    });
  }
  const root = requireDeviceDataRoot(detail);
  if (detail.type === "http" && (!detail.endpoints?.base_url || !httpCredentialForDevice(detail))) {
    invalid("The selected device requires a Runtime endpoint and access token");
  }
  return { deviceId, root, type: detail.type, detail };
}

/** Validate the target against the captured connection before calling create or operating on the device. */
export async function assertStandaloneWorkspaceAvailable(userId: string, selection: StandaloneWorkspaceSelection, probeWs: boolean): Promise<void> {
  const { detail } = selection;
  const request = currentEngineRequest(), context = request?.context;
  assertStandaloneWorkspaceAccess(detail, context);
  if (detail.type === "ws") {
    assertCapturedHostedDeviceSource(detail, userId);
    if (probeWs) {
      // File-only WS runtimes expose capabilities but need not allow a full system-info probe.
      const probe = await probeEngineHostedDevice(detail, { capabilitiesOnly: true });
      if (!probe.online) {
        const code = probe.error_code ?? "DEVICE_UNAVAILABLE";
        const denied = code === "ENGINE_OWNER_MISMATCH" || code === "ENGINE_RESOURCE_SHARING_REQUIRED";
        throw Object.assign(new Error(probe.error ?? "The selected WebSocket device is not reachable"), {
          status: denied ? 403 : 409, code,
          retryable: code === "WS_DEVICE_UNREACHABLE" || code === "ENGINE_UNREACHABLE",
        });
      }
    }
  } else if (detail.type === "ssh") {
    return rejectRetiredSshDevice();
  } else if (detail.type === "local" && context?.connection.kind === "manual_remote") {
    if (!request?.reverseDevices) throw deviceNotAvailable();
    await request.reverseDevices.lookupSelected(context, detail, request.assertPrincipalCurrent);
  }
}

const receiptKey = (sessionId: string) => `internal.standalone_workspace_ready.v1:${sessionId}`;

export function hasStandaloneWorkspaceReceipt(db: Database.Database, owner: string, sessionId: string, binding: SessionWorkspaceBindingDTO): boolean {
  const row = db.prepare("SELECT value FROM settings WHERE owner_user_id=? AND key=?").get(owner, receiptKey(sessionId)) as { value: string } | undefined;
  return row?.value === JSON.stringify(binding);
}

export function recordStandaloneWorkspaceReceipt(db: Database.Database, owner: string, sessionId: string, binding: SessionWorkspaceBindingDTO): void {
  db.prepare(`INSERT INTO settings (owner_user_id, key, value, updated_at)
    SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM sessions WHERE id=? AND owner_user_id=?)
    ON CONFLICT (owner_user_id, key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at`)
    .run(owner, receiptKey(sessionId), JSON.stringify(binding), new Date().toISOString(), sessionId, owner);
}

export function deleteStandaloneWorkspaceReceipt(db: Database.Database, owner: string, sessionId: string): void {
  db.prepare("DELETE FROM settings WHERE owner_user_id=? AND key=?").run(owner, receiptKey(sessionId));
}

/** Called inside the session insertion transaction: a concurrent/replayed create reads the winner's snapshot.
 * Collision checks cover all owners because a deployment device may share its data root. */
export function allocateStandaloneWorkspace(db: Database.Database, selection: StandaloneWorkspaceSelection): SessionWorkspaceBindingDTO {
  const collision = db.prepare("SELECT 1 FROM sessions WHERE instr(workspaces, ?) > 0 LIMIT 1");
  for (let attempt = 0; attempt < 5; attempt++) {
    const id = `ws-${randomBytes(9).toString("base64url")}`;
    if (collision.get(id)) continue;
    const paths = selection.root.startsWith("/") ? path.posix : path.win32;
    return {
      active_workspace_id: id,
      workspaces: [{ id, device_id: selection.deviceId, type: selection.type, name: "", path: paths.join(selection.root, "workspaces", id) }],
    };
  }
  throw new Error("Could not allocate a unique working-directory identity");
}

/** Read product facts only; this does not resolve devices, seal credentials or contact a Runtime. */
export function createdSessionWorkspaceBinding(row: { workspaces: string | null; active_workspace_id: string | null }): SessionWorkspaceBindingDTO {
  const parsed: unknown = JSON.parse(row.workspaces || "[]");
  if (!Array.isArray(parsed)) throw new Error("Invalid session working-directory snapshot");
  return { workspaces: parsed as SessionWorkspaceDTO[], active_workspace_id: row.active_workspace_id || "" };
}

/** A replay can only use the original device, path and allocated directory identity. */
export function assertStandaloneWorkspaceBinding(selection: StandaloneWorkspaceSelection, binding: SessionWorkspaceBindingDTO): SessionWorkspaceDTO {
  const workspace = binding.workspaces[0];
  const paths = selection.root.startsWith("/") ? path.posix : path.win32;
  if (binding.workspaces.length !== 1 || !workspace?.id || workspace.device_id !== selection.deviceId
    || workspace.type !== selection.type || workspace.id !== binding.active_workspace_id || !/^ws-[A-Za-z0-9_-]{12}$/.test(workspace.id)
    || workspace.path !== paths.join(selection.root, "workspaces", workspace.id)) {
    throw Object.assign(new Error("The creation request already belongs to another working location"), {
      status: 409, code: "WORKSPACE_SELECTION_MISMATCH", retryable: false,
    });
  }
  return workspace;
}

export async function materializeStandaloneWorkspace(userId: string, sessionId: string,
  selection: StandaloneWorkspaceSelection, binding: SessionWorkspaceBindingDTO): Promise<void> {
  const workspace = assertStandaloneWorkspaceBinding(selection, binding);
  // Engine creation yielded to the event loop. Recheck ownership, enabled state and
  // engine compatibility, then connect the same checked snapshot without another lookup.
  const current = resolveStandaloneWorkspaceSelection(userId, { standalone_device_id: selection.deviceId })!;
  const selectedWs = selection.detail.ws;
  const currentWs = current.detail.ws;
  const changedWs = selection.type === "ws" && (!selectedWs || !currentWs
    || selection.detail.wsRowId !== current.detail.wsRowId || !sameWsDeviceTarget(selectedWs, currentWs));
  if (current.root !== selection.root || current.type !== selection.type || changedWs) {
    throw Object.assign(new Error("The device working location changed during session creation"), {
      status: 409, code: "WORKSPACE_SELECTION_MISMATCH", retryable: false,
    });
  }
  await assertStandaloneWorkspaceAvailable(userId, current, false);
  const authorizationContextId = `workspace:${sessionId}:${workspace.id}`;
  const device = current.type === "ws"
    ? await openCapturedHostedDevice(current.detail, userId, { authorizationContextId })
    : await connectDeviceDetail(current.detail, current.root, {
      authContext: { kind: "direct_device", authorization_context_id: authorizationContextId },
    });
  await device.files.mkdir(workspace.path);
}
