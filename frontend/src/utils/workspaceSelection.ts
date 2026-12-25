import type { EngineConnectionDTO } from "../../../contracts/engine-connections";
import type { SessionConfig, WorkspaceBinding, WorkspaceEntry } from "../api";
import { isProductDeviceType, resolveWsDeviceConnection, type DeviceEngineConnection, type WsDeviceSource } from "./productDevice";

export interface WorkspaceDeviceChoice {
  device_id: string;
  type: string;
  enabled: boolean;
  ws?: WsDeviceSource;
}

type WorkspaceEngine = DeviceEngineConnection & Readonly<Pick<EngineConnectionDTO, "configuration_sharing_allowed" | "local_device_allowed">>;

/** Product-authorized devices in catalog order. Physical presence is observed separately. */
export function compatibleWorkspaceDevices<T extends WorkspaceDeviceChoice>(
  devices: readonly T[], engine: WorkspaceEngine | null, connections: readonly DeviceEngineConnection[],
): T[] {
  if (!engine || engine.state !== "active" || !engine.credential_configured) return [];
  return devices.filter(device => {
    if (!device.enabled || !isProductDeviceType(device.type)) return false;
    switch (device.type) {
      case "ws": return resolveWsDeviceConnection(device.ws, connections, engine.owner_user_id)?.connection_id === engine.connection_id;
      case "local": return engine.kind === "builtin_local" || engine.local_device_allowed === true;
      case "ssh": return false;
      case "http": return true;
    }
  });
}

/** Keep registry order and submit concrete directories only, excluding workspace references outside this view. */
export function filterProjectWorkspaces<T extends WorkspaceEntry>(workspaces: readonly T[], devices: readonly WorkspaceDeviceChoice[]): T[] {
  const ids = new Set(devices.map(device => device.device_id));
  return workspaces.filter(workspace => workspace.id && workspace.path?.trim() && workspace.device_id && ids.has(workspace.device_id));
}

/** A status refresh must not silently move a selected device. Engine changes are reconciled by the caller. */
export function defaultWorkspaceDevice(selectedId: string, devices: readonly WorkspaceDeviceChoice[], available: (id: string) => boolean): string {
  return selectedId || devices.find(device => available(device.device_id))?.device_id || "";
}

export function isStandaloneWorkspace(project: { project_id?: string | null; project_path?: string | null }): boolean {
  return !project.project_id && !project.project_path;
}

/** Standalone creation delegates allocation to the backend; never submit an empty override. */
export function newSessionWorkspaceSelection(input: { deviceId: string; projectId: string | null; projectPath: string; binding: WorkspaceBinding | null }): Pick<SessionConfig, "standalone_device_id" | "project_id" | "project_path" | "workspaces" | "active_workspace_id"> {
  if (isStandaloneWorkspace({ project_id: input.projectId, project_path: input.projectPath })) {
    return { standalone_device_id: input.deviceId };
  }
  return { ...(input.projectId ? { project_id: input.projectId } : {}), ...(input.projectPath ? { project_path: input.projectPath } : {}), ...(input.binding ?? {}) };
}
