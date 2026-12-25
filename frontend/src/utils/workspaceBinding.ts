/** Workspace state declared by the engine snapshot → the session's bound directory entries (DV-08). */

import type { WorkspaceBinding, WorkspaceEntry } from "../api";
import type { WorkspaceSpace } from "../services/timeline/viewTypes";

/** One workspace state inside the engine snapshot (`AgentSnapshot.workspace`). */
export interface AgentWorkspaceState {
  id: string;
  cwd: string;
  spaces: WorkspaceSpace[];
}

/**
 * Translate the engine's applied workspace inventory for session readback. Only standalone
 * sessions use it as their picker inventory. Project sessions use the current project catalog.
 *
 * - Entries without `device` are dropped: when the config changed or a reference dangles the
 *   engine does not guess, and neither does the product side — guessing a device and taking the
 *   user to another machine is far worse than one missing row.
 * - `name` is used when the engine config has it; otherwise it is left empty and the display
 *   layer falls back to the last path segment.
 * - No usable declaration means no binding. The active id/cwd cannot supply a missing device,
 *   and a previous device selection must never turn that unknown location into a file request.
 */
export function spacesToBindings(state: AgentWorkspaceState): WorkspaceEntry[] {
  const entries: WorkspaceEntry[] = [];
  for (const space of state.spaces) {
    if (!space.id || !space.device || !space.cwd) continue;
    entries.push({
      id: space.id,
      device_id: space.device,
      path: space.cwd,
      ...(space.name ? { name: space.name } : {}),
    });
  }
  return entries;
}

/** An engine workspace id alone cannot identify its device or current directory. */
export function activeAgentWorkspace(state: AgentWorkspaceState | null | undefined): WorkspaceEntry | undefined {
  if (!state) return;
  const active = state.spaces.find(space => space.id === state.id);
  if (!state.id || !state.cwd || !active?.device) return;
  return { id: state.id, device_id: active.device, path: state.cwd, ...(active.name ? { name: active.name } : {}) };
}

function comparablePath(path: string): string {
  const windows = /^[A-Za-z]:[\\/]|^\\\\/.test(path);
  const normalized = windows ? path.replace(/\\/g, "/") : path;
  return normalized.replace(/\/+$/, "") || "/";
}

export function sameWorkspaceLocation(left: WorkspaceEntry | undefined, right: WorkspaceEntry | undefined): boolean {
  return !!left?.id && left.id === right?.id && !!left.device_id && left.device_id === right?.device_id
    && !!left.path && !!right?.path && comparablePath(left.path) === comparablePath(right.path);
}

/** Keep an engine-managed subdirectory if the registered root is still the declaration we sent. */
export function matchProjectWorkspace(
  workspaces: readonly WorkspaceEntry[], active: WorkspaceEntry | undefined, declared?: readonly WorkspaceEntry[],
): WorkspaceEntry | undefined {
  if (!active?.path) return;
  const candidate = workspaces.find(item => item.id === active.id && item.device_id === active.device_id);
  if (!candidate?.path) return;
  const prior = declared?.find(item => item.id === active.id && item.device_id === active.device_id);
  // The engine may have changed cwd independently. Compare the registered location when known.
  if (sameWorkspaceLocation(prior ?? active, candidate)) return candidate;
}

export function projectWorkspaceBinding(
  workspaces: readonly WorkspaceEntry[], active: WorkspaceEntry | undefined, declared?: readonly WorkspaceEntry[],
): WorkspaceBinding | null {
  const target = matchProjectWorkspace(workspaces, active, declared);
  return target?.id ? { workspaces: workspaces.map(({ id, device_id, path, name }) => ({ id, device_id, path, name })), active_workspace_id: target.id } : null;
}

/** A project message starts at its registered primary, which must survive the device filters. */
export function primaryProjectWorkspaceBinding(
  primary: WorkspaceEntry | undefined, workspaces: readonly WorkspaceEntry[],
): WorkspaceBinding | null {
  return projectWorkspaceBinding(workspaces, primary);
}

/** Omit devices whose channels are unavailable without ever substituting another active directory. */
export function retainAvailableWorkspaces(binding: WorkspaceBinding, available: (deviceId: string) => boolean): WorkspaceBinding | null {
  const workspaces = binding.workspaces.filter(workspace => !!workspace.device_id && available(workspace.device_id));
  return workspaces.some(workspace => workspace.id === binding.active_workspace_id) ? { ...binding, workspaces } : null;
}

/** Arbitration result: which list and which current workspace this round should settle on, and whether the local intent still counts as "pending emit". */
export interface WorkspaceReconciled {
  list: WorkspaceEntry[];
  activeId: string;
  pending: boolean;
}

/**
 * Arbitration between the engine snapshot and the local not-yet-emitted selection.
 *
 * What the engine gives is "already in effect" fact; the directory/project the user just clicked
 * is "not yet emitted" intent — the two necessarily disagree until the next chat round, and they
 * disagree **persistently**: every new snapshot would snap the user's choice back. So they are
 * handled separately along two lines:
 *
 * - **The effective list belongs to the engine, the pending binding to the local side**: which
 *   workspaces can be switched to is the engine's fact, and a user switch neither adds nor
 *   removes entries.
 * - **The position belongs to the user (until emitted)**: while `pending` is true and the
 *   engine's current workspace is not the one the user chose, keep the user's position; only when
 *   the engine reports a config_request_id that explicitly matches this submission is the config
 *   known to be consumed, `pending` is cleared and it follows the engine completely again.
 *
 * When the directory the user chose is not in the engine inventory (project just switched on the
 * home page, not yet emitted this round), add an entry — otherwise `setWorkspaceBinding` cannot
 * find that id and falls back to the first item, effectively losing the choice.
 */
export function reconcileAgentSpaces(params: {
  /** The binding translated from the engine inventory. */
  incoming: WorkspaceEntry[];
  /** The current workspace the engine declares. */
  engineActiveId: string;
  /** The workspace selected locally right now. */
  localActiveId: string;
  /** The local list (the row the user just picked may exist only here). */
  localList: WorkspaceEntry[];
  /** Whether there is a local selection the engine has not confirmed yet. */
  pending: boolean;
  expectedRequestId: string | null;
  observedRequestId: string | null;
}): WorkspaceReconciled {
  const { incoming, engineActiveId, localActiveId, localList, pending } = params;
  const confirmed = typeof params.expectedRequestId === "string" && params.expectedRequestId.length > 0 && params.expectedRequestId === params.observedRequestId;
  if (!pending || confirmed) {
    return { list: incoming, activeId: engineActiveId, pending: false };
  }
  // pending is the complete local binding not yet confirmed; a tool snapshot must not rewrite its path, device or inventory.
  return { list: localList, activeId: localActiveId, pending: true };
}
