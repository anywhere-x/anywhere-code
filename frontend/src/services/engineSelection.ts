import { computed, onScopeDispose, shallowRef, watch } from "vue";
import type { Router } from "vue-router";
import * as api from "../api";
import type { EngineConnectionDTO, ProductEngineSessionDTO } from "../../../contracts/engine-connections";
import type { SessionResourceCleanupDTO } from "../../../contracts/side-chat";
import { notifySessionResourcesClosed } from "../utils/sessionResourceLifecycle";
import { currentEngineNavigationAttemptVersion } from "../router/engineNavigation";
import { createEngineDirectoryState, engineDirectoryError } from "../stores/engineDirectory";
import { engineNamespaceKey, type EngineNamespace, type EngineSessionIdentity } from "../utils/engineConnections";
import { assertUserScope, onUserScopeReset, userScopeOwner, userScopeVersion } from "../utils/userScope";
import { appStorage } from "../utils/appStorage";
import { createDeviceHostSelection, type DeviceHostSelectionState } from "./deviceHostSelection";

type EngineConnection = Readonly<EngineConnectionDTO>;
type Directory = ReturnType<typeof createEngineDirectoryState>;
export const engineDirectory = shallowRef<Directory | null>(null);
export const activeEngineSession = shallowRef<(api.SessionItem & ProductEngineSessionDTO) | null>(null);
const homeView = shallowRef(false);
export const homeEngine = computed(() => engineDirectory.value?.selected.value ?? null);
export const homeEngineChoosing = shallowRef(false);
export const builtinEngine = computed(() => engineDirectory.value?.items.value.find(connection => connection.kind === "builtin_local") ?? null);

/** Execution context for workspace UI. Each conversation supplies its own binding. */
export const currentEngine = computed(() => {
  const session = activeEngineSession.value;
  if (session) {
    const identity = sessionEngineNamespace(session);
    return engineDirectory.value?.items.value.find(connection => connection.connection_id === identity?.connection_id
      && connection.product_id === identity.product_id) ?? null;
  }
  return homeView.value ? homeEngine.value : builtinEngine.value;
});

const listeners = new Set<() => void>();
let memoryWindowId = "";
function windowId(): string {
  if (memoryWindowId) return memoryWindowId;
  try {
    memoryWindowId = sessionStorage.getItem("anywhere:engine-window") ?? "";
    if (!memoryWindowId) { memoryWindowId = crypto.randomUUID(); sessionStorage.setItem("anywhere:engine-window", memoryWindowId); }
  } catch { memoryWindowId = crypto.randomUUID(); }
  return memoryWindowId;
}

export function onEngineSelectionChange(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
export function currentEngineNamespace(): EngineNamespace | null {
  const connection = currentEngine.value;
  return connection ? { owner_user_id: connection.owner_user_id, connection_id: connection.connection_id, product_id: connection.product_id } : null;
}
export function currentEngineNamespaceKey(): string | null {
  const identity = currentEngineNamespace();
  return identity ? engineNamespaceKey(identity) : null;
}
// Keep saved file/workspace keys compatible. A view change still retires in-flight work on the same connection.
watch(() => {
  const engine = currentEngine.value;
  return JSON.stringify([currentEngineNamespaceKey(), activeEngineSession.value?.id, engine?.connection_revision,
    engine?.product_auth_version, engine?.product_key_version]);
}, () => {
  for (const listener of listeners) listener();
}, { flush: "sync" });

export function sessionEngineNamespace(item: api.SessionItem): EngineSessionIdentity | null {
  const owner = userScopeOwner();
  if (!owner || item.binding_state !== "bound" || !item.connection_id || !item.product_id || !item.engine_session_id) return null;
  return { owner_user_id: owner, connection_id: item.connection_id, product_id: item.product_id, product_session_id: item.id, engine_session_id: item.engine_session_id, main_agent_id: item.agent_id };
}

export function captureEngineView() {
  const directory = engineDirectory.value;
  const session = activeEngineSession.value;
  if (session) {
    const identity = sessionEngineNamespace(session);
    return identity && currentEngine.value ? directory?.capture(identity) : undefined;
  }
  if (!homeView.value) return undefined;
  // A capture itself is immutable. Track changes to the selected DTO and its revision.
  if (!directory?.selectionRevision.value || !directory.selected.value) return undefined;
  return directory.capture();
}

export function ensureEngineDirectory() {
  const owner = userScopeOwner();
  if (!owner) throw new Error("UNAUTHORIZED");
  if (!engineDirectory.value) {
    let legacyStorage: Storage | undefined;
    try { legacyStorage = sessionStorage; } catch { /* Storage may be unavailable. */ }
    engineDirectory.value = createEngineDirectoryState(owner, windowId(), api.engineConnections, appStorage, legacyStorage);
  }
  return engineDirectory.value;
}

/** One read-only subscription per allowed connection. A card's status cannot come from another card. */
function watchLocalDeviceStatuses(connections: () => readonly EngineConnection[], includeClosed = false) {
  const states = shallowRef<ReadonlyMap<string, DeviceHostSelectionState>>(new Map());
  const watchers = new Map<string, { revision: string; stream: ReturnType<typeof createDeviceHostSelection> }>();
  const wanted = () => connections().filter(connection => connection.owner_user_id === userScopeOwner()
    && connection.kind === "manual_remote" && connection.state === "active" && connection.credential_configured
    && (includeClosed || connection.local_device_allowed));
  function reconcile(items: readonly EngineConnection[]) {
    for (const [id, watcher] of watchers) {
      if (items.some(item => item.connection_id === id && item.connection_revision === watcher.revision)) continue;
      watchers.delete(id);
      watcher.stream.stop();
      const next = new Map(states.value);
      next.delete(id);
      states.value = next;
    }
    for (const connection of items) {
      const id = connection.connection_id;
      if (watchers.has(id)) continue;
      const stream = createDeviceHostSelection({ open: api.openDeviceHostSelection }, state => {
        if (watchers.get(id)?.stream !== stream) return;
        const next = new Map(states.value);
        next.set(id, state);
        states.value = next;
      });
      watchers.set(id, { revision: connection.connection_revision, stream });
      stream.select({ connection_id: id, window_id: windowId(), selection_revision: connection.connection_revision });
    }
  }
  const stopWatch = watch(wanted, reconcile, { flush: "post", immediate: true });
  const suspend = () => reconcile([]);
  const resume = () => reconcile(wanted());
  const stopReset = onUserScopeReset(suspend);
  if (typeof window !== "undefined" && typeof window.addEventListener === "function") {
    window.addEventListener("pagehide", suspend);
    window.addEventListener("pageshow", resume);
  }
  return {
    status(connection: EngineConnection): DeviceHostSelectionState {
      const state = states.value.get(connection.connection_id);
      const matches = watchers.get(connection.connection_id)?.revision === connection.connection_revision;
      if (!connection.local_device_allowed) {
        return matches && state?.code === "DEVICE_DISCONNECT_UNCONFIRMED" ? state : { state: "idle" };
      }
      return matches && state ? state : { state: "connecting" };
    },
    restart(connection: EngineConnection) {
      reconcile(wanted().filter(item => item.connection_id !== connection.connection_id));
      resume();
    },
    stop() {
      stopWatch(); stopReset(); suspend();
      if (typeof window !== "undefined" && typeof window.removeEventListener === "function") {
        window.removeEventListener("pagehide", suspend);
        window.removeEventListener("pageshow", resume);
      }
    },
  };
}

export function useLocalDeviceStatuses(connections: () => readonly EngineConnection[]) {
  const observation = watchLocalDeviceStatuses(connections, true);
  onScopeDispose(observation.stop);
  return observation;
}
const viewLocalDevices = watchLocalDeviceStatuses(() => currentEngine.value ? [currentEngine.value] : []);
export const deviceHostState = computed<DeviceHostSelectionState>(() => {
  const connection = currentEngine.value;
  return connection?.kind === "manual_remote" ? viewLocalDevices.status(connection) : { state: "idle" };
});

const pendingRetries = new WeakMap<Directory, Set<string>>();
/** Reassert the existing grant explicitly. Reopening an observation alone cannot dial the engine. */
export async function retryDeviceHostConnection(connection: EngineConnection): Promise<boolean> {
  const directory = engineDirectory.value;
  const scope = userScopeVersion();
  const current = () => scope === userScopeVersion() && directory === engineDirectory.value;
  if (!directory || connection.owner_user_id !== userScopeOwner() || connection.kind !== "manual_remote"
    || !connection.local_device_allowed || directory.items.value.find(item => item.connection_id === connection.connection_id)?.connection_revision !== connection.connection_revision) return false;
  let pending = pendingRetries.get(directory);
  if (!pending) pendingRetries.set(directory, pending = new Set());
  if (pending.has(connection.connection_id)) return false;
  pending.add(connection.connection_id);
  try {
    const receipt = await api.engineConnections.setLocalDevice(connection.connection_id, { expected_revision: connection.connection_revision, allow: true });
    if (!current()) return false;
    if (receipt.connection_id !== connection.connection_id || receipt.owner_user_id !== connection.owner_user_id
      || receipt.product_id !== connection.product_id || receipt.endpoint !== connection.endpoint || receipt.local_device_allowed !== true) {
      throw Object.assign(new Error("Invalid device authorization receipt"), { code: "ENGINE_PROTOCOL" });
    }
    if (!directory.acceptConnection(receipt)) return false;
    if (currentEngine.value?.connection_id === connection.connection_id) viewLocalDevices.restart(receipt);
    return true;
  } catch (error) {
    if (!current()) return false;
    throw error;
  } finally {
    pending.delete(connection.connection_id);
  }
}

const directoryLoads = new WeakMap<Directory, Promise<void>>();
export async function loadEngineDirectory() {
  const state = ensureEngineDirectory();
  if (state.status.value === "ready") return state;
  let pending = directoryLoads.get(state);
  if (!pending) {
    pending = state.load();
    directoryLoads.set(state, pending);
  }
  try { await pending; } finally { if (directoryLoads.get(state) === pending) directoryLoads.delete(state); }
  return state;
}

let engineChoice = 0;
/** Only the home picker writes the engine preference. The request may finish after the view has changed. */
export async function chooseEngineForHome(router: Router, connection: EngineConnection): Promise<boolean> {
  const state = engineDirectory.value;
  const ownerVersion = userScopeVersion();
  const navigationVersion = currentEngineNavigationAttemptVersion(router);
  const choice = ++engineChoice;
  const isCurrent = () => state === engineDirectory.value && choice === engineChoice
    && ownerVersion === userScopeVersion() && navigationVersion === currentEngineNavigationAttemptVersion(router);
  const revisionMatches = () => state?.items.value.some(item => item.connection_id === connection.connection_id
    && item.product_id === connection.product_id && item.endpoint === connection.endpoint
    && item.connection_revision === connection.connection_revision && item.state === "active" && item.credential_configured);
  const stale = () => Object.assign(new Error("Engine connection changed"), { code: "ENGINE_CONTEXT_STALE" });
  if (!state || state.status.value !== "ready" || connection.owner_user_id !== userScopeOwner() || !revisionMatches()) throw stale();
  homeEngineChoosing.value = true;
  try {
    if (connection.kind === "manual_remote") {
      const updated = await api.engineConnections.select(connection.connection_id, { expected_revision: connection.connection_revision });
      if (!isCurrent()) return false;
      if (!revisionMatches()) throw stale();
      if (updated.connection_id !== connection.connection_id || updated.owner_user_id !== connection.owner_user_id
        || updated.product_id !== connection.product_id || updated.kind !== connection.kind || updated.endpoint !== connection.endpoint
        || updated.state !== "active" || !updated.credential_configured || !updated.configuration_sharing_allowed) {
        throw Object.assign(new Error("Invalid engine selection receipt"), { code: "ENGINE_PROTOCOL" });
      }
      if (!state.acceptConnection(updated)) throw stale();
    }
    if (!isCurrent()) return false;
    state.select(connection.connection_id);
    return true;
  } catch (error) {
    if (!isCurrent()) return false;
    if (["ENGINE_CONTEXT_STALE", "ENGINE_CONNECTION_REMOVED", "ENGINE_CONNECTION_NOT_FOUND"].includes(engineDirectoryError(error).code)) {
      void state.load();
    }
    throw error;
  } finally {
    if (choice === engineChoice) homeEngineChoosing.value = false;
  }
}

/** Metadata visibility does not imply engine availability or permission to execute. */
export async function resolveEngineSession(productSessionId: string) {
  const version = userScopeVersion();
  const state = await loadEngineDirectory();
  assertUserScope(version);
  if (state.status.value !== "ready") throw new Error(state.error.value?.code ?? "ENGINE_CONNECTION_FAILED");
  const { item } = await api.sessions.metadata(productSessionId).catch((error: unknown) => {
    if ((error as { code?: string } | null)?.code === "SESSION_NOT_FOUND") throw new Error("SESSION_NOT_FOUND");
    throw error;
  });
  assertUserScope(version);
  if (state !== engineDirectory.value) throw new DOMException("Account context changed", "AbortError");
  if (item.id !== productSessionId) throw new Error("SESSION_NOT_FOUND");
  if (item.archived) throw new Error("SESSION_ARCHIVED");
  const identity = sessionEngineNamespace(item);
  if (!identity) throw new Error("ENGINE_LEGACY_UNRESOLVED");
  state.capture(identity);
  return { state, item, identity };
}
export function openResolvedEngineSession(resolved: Awaited<ReturnType<typeof resolveEngineSession>>) {
  if (resolved.state !== engineDirectory.value) throw new DOMException("Account context changed", "AbortError");
  if (resolved.item.archived) throw new Error("SESSION_ARCHIVED");
  resolved.state.capture(resolved.identity);
  homeView.value = false;
  activeEngineSession.value = resolved.item;
}
export function leaveEngineSession(toHome = false) {
  homeView.value = toHome;
  activeEngineSession.value = null;
}

export function captureSessionMutationScope() {
  const owner = userScopeVersion();
  const current = () => owner === userScopeVersion();
  return { current, assert() { if (!current()) throw new DOMException("Account changed", "AbortError"); } };
}

export function applySessionArchiveState(ids: readonly string[], archived: boolean, cleanup?: SessionResourceCleanupDTO) {
  const closedIds = archived ? [...new Set([...ids, ...(cleanup?.closed_session_ids ?? []), ...(cleanup?.deleted_side_chat_ids ?? [])])] : [...ids];
  const active = activeEngineSession.value;
  if (active && closedIds.includes(active.id)) activeEngineSession.value = { ...active, archived: archived ? 1 : 0 };
  if (archived) closeLocalResources(closedIds, cleanup?.deleted_side_chat_ids ?? []);
}

export function applyRemovedSessionReferences(ids: readonly string[]) {
  if (activeEngineSession.value && ids.includes(activeEngineSession.value.id)) leaveEngineSession();
  closeLocalResources(ids, ids);
}

function closeLocalResources(closedIds: readonly string[], removedIds: readonly string[]) {
  const namespaces = (engineDirectory.value?.items.value ?? []).map(connection => ({
    owner_user_id: connection.owner_user_id, connection_id: connection.connection_id, product_id: connection.product_id,
  }));
  try {
    notifySessionResourcesClosed(closedIds, namespaces, removedIds);
  } catch (error) {
    // All listeners ran. A failed local disposer cannot undo a committed catalog change.
    if (!(error instanceof AggregateError)) throw error;
    console.warn("Archive cleanup incomplete: local workbench");
  }
}

/** Route parameters locate a view; only a committed, current-owner binding may activate its state. */
export function routeEngineSession(sessionId: string | undefined) {
  const item = activeEngineSession.value;
  const directory = engineDirectory.value;
  if (!sessionId || item?.id !== sessionId || item.archived || !directory) return null;
  const identity = sessionEngineNamespace(item);
  if (!identity) return null;
  try {
    directory.capture(identity);
    return item;
  } catch {
    return null;
  }
}

onUserScopeReset(() => {
  engineChoice++;
  homeEngineChoosing.value = false;
  leaveEngineSession();
  engineDirectory.value?.dispose();
  engineDirectory.value = null;
});
