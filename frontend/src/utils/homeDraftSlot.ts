/**
 * Home draft slots: one parked draft per (owner, workspace) choice.
 *
 * A Home draft owns its product session id from the moment it is minted (dirty input or an opened right
 * dock). Activation on send commits exactly that identity server-side, so resources attached under the
 * id (browser tabs, dock boards, file tabs) keep their keys for their whole life — nothing is re-keyed.
 * The id lives only in frontend storage until activation; the engine never sees it before then.
 */
import { appStorage } from "./appStorage";
import { captureDraftScope, type DraftScope } from "./useDraftCache";
import { userScopeKnown, userScopeOwner, userScopeVersion } from "./userScope";

const PREFIX = "anywhere.home-draft-slot.private.";

export interface HomeDraftSlotState {
  /** Client-minted product session id (`ps_` + 32 lowercase hex). Stable for this draft's whole life. */
  session_id: string;
}

function isValidSessionId(id: unknown): id is string {
  return typeof id === "string" && /^ps_[0-9a-f]{32}$/.test(id);
}

function mintSessionId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return `ps_${[...bytes].map(byte => byte.toString(16).padStart(2, "0")).join("")}`;
}

function storageKey(scope: DraftScope, workspaceKey: string): string {
  return PREFIX + JSON.stringify([scope.owner, workspaceKey]);
}

function current(scope: DraftScope | null): scope is DraftScope {
  return !!scope && userScopeKnown() && scope.owner === userScopeOwner() && scope.generation === userScopeVersion();
}

/**
 * The workspace a Home draft is parked under: the current project choice, or the standalone device
 * choice when no project is selected. Engine connection is deliberately NOT part of the key — the
 * browser and dock are engine-agnostic desktop resources that must not vanish on an engine switch.
 */
export function homeWorkspaceKey(input: { projectId: string | null; projectPath: string | null; standaloneDeviceId: string | null }): string {
  if (input.projectId) return `project:${input.projectId}`;
  if (input.projectPath?.trim()) return `project-path:${input.projectPath.trim()}`;
  if (input.standaloneDeviceId) return `standalone:${input.standaloneDeviceId}`;
  return "unbound";
}

/** Read the parked slot's id without minting: `undefined` means nothing exists yet. */
export function peekHomeDraftSlot(workspaceKey: string, scope: DraftScope | null): string | undefined {
  if (!current(scope)) return undefined;
  try {
    const raw = appStorage.getItem(storageKey(scope, workspaceKey));
    if (raw === null) return undefined;
    const parsed = JSON.parse(raw) as HomeDraftSlotState;
    return isValidSessionId(parsed.session_id) ? parsed.session_id : undefined;
  } catch { return undefined; }
}

/**
 * The slot's id, minting one lazily on first touch (the caller decides what "touch" is: dirty input or
 * an opened dock — take the earliest). Returns `undefined` while the user scope is not established.
 */
export function ensureHomeDraftSlot(workspaceKey: string, scope: DraftScope | null): string | undefined {
  const captured = captureDraftScope();
  const active = current(scope) ? scope : current(captured) ? captured : null;
  if (!active) return undefined;
  const existing = peekHomeDraftSlot(workspaceKey, active);
  if (existing) return existing;
  const state: HomeDraftSlotState = { session_id: mintSessionId() };
  try { appStorage.setItem(storageKey(active, workspaceKey), JSON.stringify(state)); } catch { /* Storage may be unavailable; the minted id still serves this mount. */ }
  return state.session_id;
}

/** Drop the parked slot after its draft activated into a real session (or was discarded). */
export function clearHomeDraftSlot(workspaceKey: string, scope: DraftScope | null): void {
  if (!current(scope)) return;
  try { appStorage.removeItem(storageKey(scope, workspaceKey)); } catch { /* Storage may be unavailable. */ }
}
