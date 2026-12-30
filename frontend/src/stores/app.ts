/**
 * Runtime state store — keeps only what is shared across pages and drives behavior:
 * current session / streaming / device binding / theme.
 *
 * Directory-style data (models, the sessions list, the devices catalog and so on) lives in caches/.
 */

import { activeEngineSession, currentEngine, deviceHostState, engineDirectory, homeEngineChoosing, applySessionArchiveState, captureSessionMutationScope } from "../services/engineSelection";
import { resolveSessionArchiveUpdate } from "../utils/batchResults";
import { compatibleWorkspaceDevices, defaultWorkspaceDevice, filterProjectWorkspaces, isStandaloneWorkspace } from "../utils/workspaceSelection";
import { defineStore } from "pinia";
import { ref, computed, watch, onScopeDispose } from "vue";
import * as api from "../api";
import { router } from "../router";
import { onUserScopeReset, userScopeOwner } from "../utils/userScope";
import { appStorage } from "../utils/appStorage";
import { readLastHomeProject, rememberHomeProject, rememberWorkspace } from "../utils/projectMemory";
import { captureProjectScope, selectedProjectScope, sessionProjectScope, type ProjectScopeCapture } from "../services/projectScope";
import { sessionsCache, projectCatalogFor } from "../caches/resources";
import { sessionActivityTime, sortSessionsByActivity } from "../utils/sessionActivity";
import {
  devicesState,
  loadDefaultDevice as loadDefaultDeviceCache,
  loadDevices as loadDevicesCache,
  loadManagedDevices as loadManagedDevicesCache,
  refreshDeviceStatus as refreshDeviceStatusCache,
  refreshSelectedDeviceStatus,
  getDeviceWorkspaceRoot as getDeviceWorkspaceRootCache,
  getDeviceCapability as getDeviceCapabilityCache,
  listBindingDevices,
  isEngineDeviceUnavailable,
} from "../caches/devices";
import { activeAgentWorkspace, matchProjectWorkspace, primaryProjectWorkspaceBinding, projectWorkspaceBinding, reconcileAgentSpaces, sameWorkspaceLocation, spacesToBindings, type AgentWorkspaceState } from "../utils/workspaceBinding";

export type { SettingsTab } from "../router";

/**The workspace state declared by the engine snapshot (`AgentSnapshot.workspace`, DV-08). */
export type AgentWorkspaceView = AgentWorkspaceState;

function requireProjectScope(): ProjectScopeCapture {
  const captured = captureProjectScope();
  if (!captured) throw new Error("UNAUTHORIZED");
  return captured;
}

export const useAppStore = defineStore("app", () => {
  const currentSessionId = ref<string | null>(null);
  /** The device and path of the currently active working directory (derived display: for the file tree / device status). */
  const currentDeviceId = ref("");
  /** Explicit new-session standalone choice, retained while a project or an allocated directory is shown. */
  const standaloneDeviceId = ref("");
  const currentProjectPath = ref("");
  const isSessionIndependent = computed(() => isStandaloneWorkspace({ project_id: currentProjectId.value, project_path: currentProjectPath.value }));
  const standaloneDeviceOptions = computed(() => {
    const engine = currentEngine.value;
    if (engine?.owner_user_id !== userScopeOwner()) return [];
    return compatibleWorkspaceDevices(devicesState.managedDevices.value, engine, engineDirectory.value?.items.value ?? []);
  });
  function compatibleProjectWorkspaces<T extends api.WorkspaceEntry>(workspaces: readonly T[]): T[] {
    return filterProjectWorkspaces(workspaces, standaloneDeviceOptions.value);
  }
  const currentWorkspace = ref("");
  /** The id of the currently active working directory (engine side: workspaces.active). */
  const currentWorkspaceId = ref("");
  /** The session's working directory inventory (from the project or this request; the copy the engine emitted). */
  const sessionWorkspaces = ref<api.WorkspaceEntry[]>([]);
  /** The user changed the binding locally without it being emitted by the next chat round yet: the old position in the engine snapshot must not overwrite it. */
  const workspacePending = ref(false);
  const workspaceChoiceVersion = ref(0);
  const workspacePendingRequests = new Set<string>();
  /** Resolved non-empty working directory per device; empty/missing key = the session's own workspace. */
  const deviceWorkspaces = ref<Record<string, string>>({});
  /** The project selected on Home or associated with the current session. */
  const currentProjectId = ref<string | null>(null);
  const hasSessionProject = computed(() => !!currentSessionId.value && !!currentProjectId.value);
  const sessionProjectCatalog = computed(() => projectCatalogFor(sessionProjectScope(currentSessionId.value)));
  const sessionWorkspaceProject = computed(() => sessionProjectCatalog.value?.items.value.find(project => project.id === currentProjectId.value));
  const sessionProjectWorkspaces = computed(() => compatibleProjectWorkspaces(sessionWorkspaceProject.value?.workspaces ?? []));
  const homeProjectSelection = ref<api.ProjectItem | null>(null);
  const homeCatalog = computed(() => projectCatalogFor(selectedProjectScope.value));
  const pendingProjectWorkspace = ref<api.WorkspaceEntry>();
  const submittedProjectWorkspaces = ref<api.WorkspaceEntry[]>([]);
  const activeProjectWorkspace = computed(() => sessionWorkspaces.value.find(item => item.id === currentWorkspaceId.value));
  const projectWorkspaceIntent = computed(() => ({
    active: pendingProjectWorkspace.value ?? activeProjectWorkspace.value,
    declared: pendingProjectWorkspace.value ? undefined : submittedProjectWorkspaces.value,
  }));
  const nextProjectWorkspace = computed(() => matchProjectWorkspace(sessionProjectWorkspaces.value,
    projectWorkspaceIntent.value.active, projectWorkspaceIntent.value.declared));
  const workspaceChoices = computed(() => hasSessionProject.value ? sessionProjectWorkspaces.value
    : compatibleProjectWorkspaces(sessionWorkspaces.value));

  const theme = ref<"dark" | "light" | "system">("system");
  /** Whether the OS currently prefers dark; only participates in resolvedTheme when theme=system. */
  const osPrefersDark = ref(false);
  const currentReplyId = ref<string | null>(null);
  /** The model confirmed by the matching-config receipt; belongs only to the session it was submitted for. */
  const appliedModel = ref<{ sessionId: string; modelId: string } | null>(null);
  const appliedModelId = computed(() => appliedModel.value?.sessionId === currentSessionId.value
    ? appliedModel.value.modelId : "");
  function confirmAppliedModel(sessionId: string, modelId: string): boolean {
    if (!sessionId || sessionId !== currentSessionId.value || !modelId) return false;
    appliedModel.value = { sessionId, modelId };
    return true;
  }
  watch(currentSessionId, () => { appliedModel.value = null; }, { flush: "sync" });
  const isStreaming = ref(false);
  const sessionStatus = ref<"idle" | "running" | "paused">("idle");
  /**Attribution of the current session's most recent start (engine run_state frame data.point, an optional declared field):
   * "machine_wake" = woken by a machine receipt during idle; null = an ordinary user start. */
  const sessionRunPoint = ref<string | null>(null);

  onScopeDispose(onUserScopeReset(() => {
    currentSessionId.value = null;
    currentReplyId.value = null;
    currentDeviceId.value = "";
    standaloneDeviceId.value = "";
    currentProjectPath.value = "";
    currentWorkspace.value = "";
    currentWorkspaceId.value = "";
    sessionWorkspaces.value = [];
    clearWorkspacePending();
    deviceWorkspaces.value = {};
    currentProjectId.value = null;
    homeProjectSelection.value = null;
    appliedModel.value = null;
    isStreaming.value = false;
    sessionStatus.value = "idle";
    sessionRunPoint.value = null;
  }));

  const currentSession = computed(() =>
    sessionsCache.items.value.find((s) => s.id === currentSessionId.value)
      ?? (activeEngineSession.value?.id === currentSessionId.value ? activeEngineSession.value : undefined),
  );

  // A confirmed archive from a mutation or another window immediately tears down cached chat.
  watch(activeEngineSession, (session) => {
    if (!session?.archived || router.currentRoute.value.name !== "chat"
      || router.currentRoute.value.params.sessionId !== session.id) return;
    currentSessionId.value = null;
    void router.replace({ name: "home" });
  }, { flush: "sync" });

  const currentView = computed<"home" | "chat" | "settings">(() => {
    const name = router.currentRoute.value.name?.toString() || "";
    if (name === "chat" || name === "home") return name;
    if (name.startsWith("settings")) return "settings";
    return "home";
  });

  /**Sidebar highlight: takes effect only on the session detail page. */
  const activeSessionId = computed<string | null>(() =>
    currentView.value === "chat" ? currentSessionId.value : null,
  );

  /**Set the session's working directory inventory and active directory (session detail / project selection / home-to-chat). */
  function setWorkspaceBinding(workspaces: api.WorkspaceEntry[], activeWorkspaceId: string, useFirst = true) {
    const cleaned = (workspaces || []).filter(
      item => item && (item.path || "").trim() && (item.device_id || "").trim(),
    );
    const active = cleaned.find(item => item.id === activeWorkspaceId) ?? (useFirst ? cleaned[0] : undefined);
    const sameList = sessionWorkspaces.value.length === cleaned.length
      && sessionWorkspaces.value.every((item, index) => {
        const next = cleaned[index];
        return next && item.id === next.id && item.name === next.name && item.path === next.path
          && item.device_id === next.device_id;
      });
    const sameActive = currentWorkspaceId.value === (active?.id || "");
    const sameLocation = currentWorkspace.value === (active?.path || "")
      && (!active || currentDeviceId.value === active.device_id);
    // Also compare the effective path: an empty confirmed inventory must clear a
    // pending standalone directory even when its list and active id were already empty.
    if (sameList && sameActive && sameLocation) return;
    sessionWorkspaces.value = cleaned;
    currentWorkspaceId.value = active?.id || "";
    currentDeviceId.value = active?.device_id || standaloneDeviceId.value || currentDeviceId.value;
    currentWorkspace.value = active?.path || "";
    if (active?.id) deviceWorkspaces.value = {
      ...deviceWorkspaces.value,
      [active.device_id || ""]: active.path || "",
    };
  }

  /** Restore the authorized session metadata before any engine documents arrive. */
  function restoreSessionWorkspace(metadata: Pick<api.SessionItem, "id" | "project_id" | "project_path" | "workspaces" | "active_workspace_id">) {
    clearWorkspacePending();
    currentSessionId.value = metadata.id;
    standaloneDeviceId.value = "";
    currentDeviceId.value = "";
    deviceWorkspaces.value = {};
    // Ensure even an empty metadata binding clears the previous session's active directory.
    sessionWorkspaces.value = [];
    currentWorkspaceId.value = "";
    currentWorkspace.value = "";
    currentProjectId.value = metadata.project_id || null;
    currentProjectPath.value = metadata.project_path || "";
    const workspaces = metadata.workspaces ?? [];
    submittedProjectWorkspaces.value = hasSessionProject.value ? workspaces : [];
    setWorkspaceBinding(workspaces, metadata.active_workspace_id ?? "", !hasSessionProject.value);
    if (isSessionIndependent.value) standaloneDeviceId.value = currentDeviceId.value;
  }

  function selectStandaloneDevice(deviceId: string) {
    standaloneDeviceId.value = deviceId;
    currentDeviceId.value = deviceId;
    homeProjectSelection.value = null;
    currentProjectId.value = null;
    currentProjectPath.value = "";
    deviceWorkspaces.value = {};
    setDeviceWorkspace(deviceId, "");
    // An explicit standalone choice retires the project memory: the next home visit starts from
    // the standalone default instead of snapping back to the abandoned project.
    if (!currentSessionId.value && selectedProjectScope.value) rememberHomeProject(selectedProjectScope.value, "");
  }

  function initializeStandaloneDevice() {
    if (currentSessionId.value || router.currentRoute.value.name !== "home") return;
    const options = standaloneDeviceOptions.value;
    const existing = options.some(device => device.device_id === standaloneDeviceId.value) ? standaloneDeviceId.value : "";
    const initial = defaultWorkspaceDevice(existing, options, id => !isEngineDeviceUnavailable(id));
    if (initial === standaloneDeviceId.value) return;
    standaloneDeviceId.value = initial;
    if (isSessionIndependent.value) {
      currentDeviceId.value = initial;
      currentWorkspace.value = "";
      currentWorkspaceId.value = "";
      sessionWorkspaces.value = [];
      deviceWorkspaces.value = {};
      workspaceChoiceVersion.value++;
    }
  }
  watch([standaloneDeviceOptions, devicesState.deviceInfo, deviceHostState], initializeStandaloneDevice);

  /** Apply engine position independently of the next choice in a project session. */
  function applyAgentWorkspace(snapshot: AgentWorkspaceView, configRequestId: string | null) {
    // No identity was declared yet. Keep the authorized metadata for a first send.
    if (!snapshot.id) return;
    const acceptedRequest = configRequestId && workspacePendingRequests.has(configRequestId) ? configRequestId : null;
    const incoming = spacesToBindings(snapshot);
    const active = activeAgentWorkspace(snapshot);
    if (hasSessionProject.value) {
      // Keep the full applied inventory in case the project is unlinked. Only the active
      // entry supplies the position, and the project catalog supplies the picker candidates.
      const inventory = incoming.filter(item => item.id !== snapshot.id);
      if (active) inventory.unshift(active);
      setWorkspaceBinding(inventory, snapshot.id, false);
      if (acceptedRequest) clearWorkspacePending();
      return;
    }
    const reconciled = reconcileAgentSpaces({
      incoming: incoming.flatMap(item => item.id !== snapshot.id ? [item] : active ? [active] : []),
      engineActiveId: snapshot.id,
      localActiveId: currentWorkspaceId.value,
      localList: sessionWorkspaces.value,
      pending: workspacePending.value,
      expectedRequestId: acceptedRequest,
      observedRequestId: configRequestId,
    });
    // A standalone pending directory can live outside the workspace inventory.
    if (reconciled.pending) return;
    clearWorkspacePending();
    setWorkspaceBinding(reconciled.list, reconciled.activeId, false);
  }

  function clearWorkspacePending() {
    workspacePending.value = false;
    workspacePendingRequests.clear();
    pendingProjectWorkspace.value = undefined;
  }

  function confirmProjectWorkspaceList(workspaces: api.WorkspaceEntry[]) {
    if (hasSessionProject.value) submittedProjectWorkspaces.value = workspaces;
  }

  function markWorkspaceChoice() {
    workspacePending.value = true;
    workspacePendingRequests.clear();
    workspaceChoiceVersion.value++;
  }

  /** Any applied request for this selection can confirm it, even when several drafts were sent. */
  function markWorkspaceSubmitted(requestId: string, choiceVersion: number) {
    if (workspacePending.value && workspaceChoiceVersion.value === choiceVersion) workspacePendingRequests.add(requestId);
  }

  /** Select a directory for the next message. The engine reports the applied location separately. */
  function setActiveWorkspace(workspaceId: string) {
    if (!currentSessionId.value && currentProjectId.value) return; // Home selects projects, never their secondary directories.
    const target = workspaceChoices.value.find(item => item.id === workspaceId);
    if (!target || !standaloneDeviceOptions.value.some(device => device.device_id === target.device_id)) return;
    if (hasSessionProject.value) {
      if (sameWorkspaceLocation(nextProjectWorkspace.value, target)) return;
      markWorkspaceChoice();
      pendingProjectWorkspace.value = { id: target.id, device_id: target.device_id, path: target.path, name: target.name };
    } else {
      markWorkspaceChoice();
      currentWorkspaceId.value = target.id || "";
      currentDeviceId.value = target.device_id || "";
      currentWorkspace.value = target.path || "";
      if (target.device_id) deviceWorkspaces.value = { ...deviceWorkspaces.value, [target.device_id]: target.path || "" };
    }
    const scope = currentSessionId.value ? sessionProjectScope(currentSessionId.value) : selectedProjectScope.value;
    if (scope && currentProjectId.value) rememberWorkspace(scope, currentProjectId.value, target.id || "");
  }

  function setDeviceWorkspace(deviceId: string, workspace: string) {
    markWorkspaceChoice();
    if (workspace.trim()) {
      deviceWorkspaces.value = { ...deviceWorkspaces.value, [deviceId]: workspace };
    } else {
      const next = { ...deviceWorkspaces.value };
      delete next[deviceId];
      deviceWorkspaces.value = next;
    }
    if (deviceId === currentDeviceId.value) {
      currentWorkspace.value = workspace;
      // Session-own workspace (cleared): clear the working directory inventory too, otherwise the next chat round still emits the old directory.
      if (!workspace.trim()) {
        sessionWorkspaces.value = [];
        currentWorkspaceId.value = "";
      }
    }
  }

  function getDeviceWorkspace(deviceId: string): string {
    if (deviceId in deviceWorkspaces.value) return deviceWorkspaces.value[deviceId];
    return deviceId === currentDeviceId.value ? (currentWorkspace.value || "") : "";
  }

  /**
   * The working directory binding emitted to the engine this round (the devices + workspaces segments
   * are assembled by the backend).
   *
   * Product interaction: a project has several working directories, each on some path of some device;
   * the session activates one of them (`currentWorkspaceId`). With no directory nothing is emitted —
   * this round's run fails on its own and gives the reason (no usable current workspace).
   */
  const currentWorkspaceBinding = computed<api.WorkspaceBinding | null>(() => {
    if (hasSessionProject.value) {
      const { active, declared } = projectWorkspaceIntent.value;
      return projectWorkspaceBinding(sessionProjectWorkspaces.value, active, declared);
    }
    const workspaces = workspaceChoices.value;
    const active = workspaces.find(item => item.id === currentWorkspaceId.value && item.device_id === currentDeviceId.value);
    if (!active?.id) return null;
    return {
      // A standalone device directory has no alias, so its rows carry no `name` at all. Copy the key only when it
      // exists: an unconditional `name` would invent a `name: undefined` entry that JSON drops on the wire, leaving the
      // held binding unequal to the very request body it produces.
      workspaces: workspaces.map(({ id, name, device_id, path }) => ({ id, ...(name !== undefined && { name }), device_id, path })),
      active_workspace_id: active.id,
    };
  });

  // Warm the Engine's verified Device observations from the current workspace selection.
  // A targeted status read runs independently of the bulk catalogue refresh and of send.
  const workspaceStatusSelection = computed(() => {
    const engine = currentEngine.value;
    if (!engine || (engine.kind === "manual_remote" && !engine.configuration_sharing_allowed)) return;
    const route = router.currentRoute.value;
    const sessionId = currentSessionId.value;
    let activeDeviceId: string;
    let workspaces: readonly api.WorkspaceEntry[];
    if (route.name === "home" && !sessionId && !activeEngineSession.value && !homeEngineChoosing.value) {
      activeDeviceId = isSessionIndependent.value ? standaloneDeviceId.value : currentDeviceId.value;
      workspaces = isSessionIndependent.value ? [] : currentWorkspaceBinding.value?.workspaces ?? [];
    } else if (route.name === "chat" && sessionId && route.params.sessionId === sessionId
      && activeEngineSession.value?.id === sessionId && !activeEngineSession.value.archived) {
      activeDeviceId = nextProjectWorkspace.value?.device_id ?? currentDeviceId.value;
      workspaces = [...sessionWorkspaces.value, ...sessionProjectWorkspaces.value];
    } else {
      return;
    }
    const ids = new Set([activeDeviceId, ...workspaces.map(workspace => workspace.device_id)]);
    const deviceIds = standaloneDeviceOptions.value.filter(device => ids.has(device.device_id)
      && (device.type !== "local" || (!sessionId && device.device_id === activeDeviceId))).map(device => device.device_id);
    return { engine, sessionId, activeDeviceId, deviceIds };
  });
  watch(workspaceStatusSelection, (selection, previous) => {
    if (!selection) return;
    const sameScope = previous?.engine === selection.engine && previous.sessionId === selection.sessionId;
    for (const id of selection.deviceIds) {
      const becameActive = id === selection.activeDeviceId && id !== previous?.activeDeviceId;
      if (!sameScope || becameActive || !previous.deviceIds.includes(id)) void refreshSelectedDeviceStatus(id);
    }
  }, { immediate: true });

  /**Merge the device list (for props such as ActiveProcessList). */
  const availableDevices = computed(() => listBindingDevices());

  async function loadDefaultDevice() {
    const device = await loadDefaultDeviceCache();
    initializeStandaloneDevice();
    return device;
  }

  async function loadDevices() {
    return loadDevicesCache();
  }

  async function loadManagedDevices() {
    return loadManagedDevicesCache();
  }

  async function refreshDeviceStatus(opts?: { force?: boolean; afterPending?: boolean }) {
    return refreshDeviceStatusCache(opts);
  }

  function getDeviceWorkspaceRoot(deviceId: string): string {
    return getDeviceWorkspaceRootCache(deviceId);
  }

  function getDeviceCapability(deviceId: string, cap: string): boolean {
    return getDeviceCapabilityCache(deviceId, cap);
  }

  /** `force` is the user's confirmed wind-down of what is still running in the session (AR-15); it is
   * sent only by the archive flow, after the engine refused a request that only checked. */
  async function updateSession(id: string, data: Partial<api.SessionItem> & { force?: boolean }) {
    const scope = captureSessionMutationScope();
    const result = await api.sessions.update(id, data);
    scope.assert();
    const archiveReceipt = data.archived !== undefined ? resolveSessionArchiveUpdate(result, id, Boolean(data.archived)) : undefined;
    const cleanup = archiveReceipt?.resource_cleanup;
    const closedIds = new Set([id, ...(cleanup?.closed_session_ids ?? []), ...(cleanup?.deleted_side_chat_ids ?? [])]);
    const items = [...sessionsCache.items.value];
    const idx = items.findIndex((s) => s.id === id);
    if (idx >= 0) {
      const previous = items[idx];
      items[idx] = { ...previous, ...data };
      const orderChanged = Boolean(previous.pinned) !== Boolean(items[idx].pinned)
        || sessionActivityTime(previous) !== sessionActivityTime(items[idx]);
      sessionsCache.set(data.archived ? items.filter(item => !closedIds.has(item.id)) : orderChanged ? sortSessionsByActivity(items) : items);
    } else if (data.archived) sessionsCache.set(items.filter(item => !closedIds.has(item.id)));
    if (data.archived !== undefined) {
      applySessionArchiveState([id], Boolean(data.archived), cleanup);
      if (data.archived && currentSessionId.value && closedIds.has(currentSessionId.value)) {
        currentSessionId.value = null;
        if (router.currentRoute.value.name === "chat" && closedIds.has(String(router.currentRoute.value.params.sessionId))) {
          await router.replace({ name: "home" });
        }
      }
    }
    return result;
  }

  async function loadSessions(force = false) {
    try {
      await sessionsCache.get(force);
    } catch (err) {
      console.error("加载会话列表失败:", err);
    }
  }

  async function loadProjects(origin = captureProjectScope(), afterWrite = false) {
    if (!origin) return;
    origin.assert();
    const catalog = projectCatalogFor(origin.scope)!;
    if (afterWrite) catalog.invalidate();
    try {
      await catalog.get(true);
    } catch (err) {
      if (origin.current() && (err as Error)?.name !== "AbortError") console.error("加载项目列表失败:", err);
    }
    origin.assert();
  }

  /** Create a project: each working directory references a device and path. */
  async function createProject(workspaces: api.WorkspaceEntry[], title?: string) {
    const origin = requireProjectScope();
    const row = await api.projects.create({ workspaces, title });
    await loadProjects(origin, true);
    return row;
  }

  async function addProjectWorkspace(projectId: string, workspace: api.WorkspaceEntry) {
    const origin = requireProjectScope();
    const row = await api.projects.addWorkspace(projectId, workspace);
    await loadProjects(origin, true);
    return row;
  }

  async function removeProjectWorkspace(projectId: string, workspaceId: string) {
    const origin = requireProjectScope();
    await api.projects.removeWorkspace(projectId, workspaceId);
    await loadProjects(origin, true);
  }

  async function renameProject(id: string, title: string) {
    const origin = requireProjectScope();
    await api.projects.update(id, { title });
    await loadProjects(origin, true);
  }

  async function removeProject(id: string, origin = requireProjectScope()) {
    origin.assert();
    await api.projects.remove(id);
    origin.assert();
    if (currentProjectId.value === id) {
      if (!currentSessionId.value) {
        // Removing the draft's project invalidates its prepared binding.
        selectStandaloneDevice(standaloneDeviceId.value);
      } else if (sessionProjectScope(currentSessionId.value)?.owner_user_id === origin.scope.owner_user_id) {
        // Unlinking the registry entry preserves an existing session's concrete directory binding.
        currentProjectId.value = null;
        clearWorkspacePending();
        submittedProjectWorkspaces.value = [];
        workspaceChoiceVersion.value++;
        if (isSessionIndependent.value) standaloneDeviceId.value = currentDeviceId.value;
      }
    }
    await loadProjects(origin, true);
    await loadSessions(true);
  }

  /**Drag reordering: rewrite sort_order (0..n-1) in the new order, optimistically update the cache, roll back on failure. */
  async function reorderProjects(orderedIds: string[], origin = requireProjectScope()) {
    origin.assert();
    const catalog = projectCatalogFor(origin.scope)!;
    const prev = [...catalog.items.value];
    const byId = new Map(prev.map((p) => [p.id, p]));
    const next = orderedIds
      .map((id) => byId.get(id))
      .filter((p): p is api.ProjectItem => Boolean(p));
    if (next.length !== prev.length || new Set(orderedIds).size !== prev.length) {
      throw new Error("The reordered list does not match the project list");
    }
    catalog.set(next.map((p, i) => ({ ...p, sort_order: i })));
    const optimistic = catalog.items.value;
    try {
      await Promise.all(next.map((p, i) => api.projects.update(p.id, { sort_order: i })));
      origin.assert();
    } catch (err) {
      if (origin.current() && catalog.items.value === optimistic) catalog.set(prev);
      throw err;
    }
  }

  /** Update the legacy workspace preference without changing any active session binding. */
  function rememberProjectPrimary(project: api.ProjectItem, origin = captureProjectScope()) {
    const primary = project.workspaces?.[0];
    if (origin?.current() && primary?.id) rememberWorkspace(origin.scope, project.id, primary.id);
  }

  function homeProjectBinding(project: api.ProjectItem): api.WorkspaceBinding | null {
    const workspaces = project.workspaces ?? [];
    return primaryProjectWorkspaceBinding(workspaces[0], compatibleProjectWorkspaces(workspaces));
  }

  function canSelectProject(project: api.ProjectItem): boolean {
    return !!selectedProjectScope.value && !!homeProjectBinding(project);
  }

  function reconcileHomeProject(project: api.ProjectItem) {
    if (!selectedProjectScope.value || currentSessionId.value || currentProjectId.value !== project.id) return;
    const binding = homeProjectBinding(project);
    const workspaces = binding?.workspaces ?? [];
    const next = workspaces.find(workspace => workspace.id === binding?.active_workspace_id);
    const active = { id: currentWorkspaceId.value, device_id: currentDeviceId.value, path: currentWorkspace.value };
    const activeChanged = next ? !sameWorkspaceLocation(next, active) : !!(active.id || active.path || active.device_id);
    const listChanged = sessionWorkspaces.value.length !== workspaces.length
      || sessionWorkspaces.value.some((workspace, index) => !sameWorkspaceLocation(workspace, workspaces[index]));
    if (activeChanged || listChanged) {
      markWorkspaceChoice();
      deviceWorkspaces.value = next?.device_id ? { [next.device_id]: next.path || "" } : {};
    }
    setWorkspaceBinding(workspaces, next?.id || "", false);
    if (!next) currentDeviceId.value = "";
  }

  function applyHomeProject(project: api.ProjectItem, origin: ProjectScopeCapture): boolean {
    if (!origin.current() || currentSessionId.value || router.currentRoute.value.name !== "home") return false;
    if (currentProjectId.value !== project.id) {
      currentWorkspaceId.value = "";
      currentWorkspace.value = "";
      currentDeviceId.value = "";
      deviceWorkspaces.value = {};
      markWorkspaceChoice();
    }
    currentProjectId.value = project.id;
    currentProjectPath.value = "";
    homeProjectSelection.value = project;
    reconcileHomeProject(project);
    return true;
  }

  function selectProject(project: api.ProjectItem, options: { preferPrimary?: boolean } = {}, origin = captureProjectScope()): boolean {
    if (!origin || (currentProjectId.value !== project.id && !canSelectProject(project))
      || !applyHomeProject(project, origin)) return false;
    if (options.preferPrimary) rememberProjectPrimary(project, origin);
    rememberHomeProject(origin.scope, project.id);
    return true;
  }

  /** Restore the user's saved project independently of which Engine has loaded first. */
  async function restoreLastProjectForHome(origin = captureProjectScope()) {
    const canRestore = () => origin?.current() && router.currentRoute.value.name === "home"
      && !currentProjectId.value && !currentSessionId.value && !workspacePending.value;
    if (!origin || !canRestore()) return;
    const projectId = readLastHomeProject(origin.scope);
    if (!projectId) return;
    let projects: api.ProjectItem[];
    try {
      projects = await projectCatalogFor(origin.scope)!.get();
    } catch {
      return; // Catalog unavailable: keep the standalone default and preserve the memory.
    }
    if (!canRestore()) return;
    const project = projects.find((item) => item.id === projectId);
    if (project) applyHomeProject(project, origin);
  }

  function selectSession(sessionId: string, childId?: string) {
    // The navigation guard resolves the fixed engine before the route watcher changes visible session state.
    void router.push({ name: "chat", params: { sessionId },
      ...(childId ? { query: { subagent: childId, visit: crypto.randomUUID() } } : {}) });
  }

  function resetDeviceBindingForHome() {
    currentSessionId.value = null;
    sessionWorkspaces.value = [];
    clearWorkspacePending();
    currentWorkspaceId.value = "";
    deviceWorkspaces.value = {};
    currentWorkspace.value = "";
    homeProjectSelection.value = null;
    currentProjectId.value = null;
    currentProjectPath.value = "";
    standaloneDeviceId.value = "";
    currentDeviceId.value = "";
    initializeStandaloneDevice();
    workspaceChoiceVersion.value++;
  }

  watch(standaloneDeviceOptions, () => {
    if (router.currentRoute.value.name !== "home" || currentSessionId.value) return;
    const selected = homeProjectSelection.value;
    if (selected) reconcileHomeProject(selected);
  }, { flush: "sync" });

  watch(() => homeCatalog.value?.items.value, (items, previous) => {
    if (router.currentRoute.value.name !== "home" || currentSessionId.value) return;
    const selected = homeProjectSelection.value;
    if (!selected) return;
    const latest = items?.find(project => project.id === selected.id);
    if (latest) {
      homeProjectSelection.value = latest;
      reconcileHomeProject(latest);
    } else if (previous?.some(project => project.id === selected.id)) {
      const missing = { ...selected, workspaces: [] };
      homeProjectSelection.value = missing;
      reconcileHomeProject(missing);
    }
  }, { flush: "sync" });

  function toggleTheme() {
    setTheme(resolvedTheme.value === "dark" ? "light" : "dark");
  }

  function setTheme(value: "dark" | "light" | "system") {
    theme.value = value;
    applyTheme();
    saveTheme();
  }

  /** The dark/light currently in effect (follows the OS when system, for components that cannot understand system such as editor highlighting). */
  const resolvedTheme = computed<"dark" | "light">(() => {
    if (theme.value === "system") return osPrefersDark.value ? "dark" : "light";
    return theme.value;
  });

  function applyDocumentTheme() {
    document.documentElement.classList.toggle("dark", resolvedTheme.value === "dark");
  }

  function applyTheme() {
    applyDocumentTheme();
    // Desktop: keep Chromium and native controls in the same mode as the app.
    window.anywhereDesktop?.setNativeTheme?.(theme.value);
  }

  function initTheme() {
    let saved: string | null = null;
    try { saved = appStorage.getItem("anywhere.theme"); }
    catch { /* An unreadable preference must not prevent startup or be overwritten on startup. */ }
    theme.value = saved === "dark" || saved === "light" ? saved : "system";
    const systemTheme = window.matchMedia("(prefers-color-scheme: dark)");
    osPrefersDark.value = systemTheme.matches;
    applyTheme();
    systemTheme.addEventListener("change", ({ matches }) => {
      osPrefersDark.value = matches;
      if (theme.value === "system") applyDocumentTheme();
    });
  }

  function saveTheme() {
    appStorage.setItem("anywhere.theme", theme.value);
  }

  // ── sidebar collapse (merged title bar control row) ──
  // Promoted to the store: ChatLayout controls show/hide and ChatView and friends use it to make room
  // for the floating control row (left padding).
  const SIDEBAR_COLLAPSED_KEY = "anywhere.sidebar.collapsed";
  const sidebarCollapsed = ref((() => {
    try {
      return appStorage.getItem(SIDEBAR_COLLAPSED_KEY) === "1";
    } catch {
      return false;
    }
  })());
  function setSidebarCollapsed(value: boolean) {
    sidebarCollapsed.value = value;
    try {
      appStorage.setItem(SIDEBAR_COLLAPSED_KEY, value ? "1" : "0");
    } catch {
      /* ignore */
    }
  }

  return {
    currentSessionId,
    currentDeviceId,
    standaloneDeviceId,
    standaloneDeviceOptions,
    isSessionIndependent,
    currentProjectPath,
    selectStandaloneDevice,
    restoreSessionWorkspace,
    currentWorkspace,
    currentWorkspaceId,
    sessionWorkspaces,
    workspaceChoices,
    hasSessionProject,
    sessionWorkspaceProject,
    sessionProjectCatalog,
    compatibleProjectWorkspaces,
    projectWorkspaceIntent,
    nextProjectWorkspace,
    confirmProjectWorkspaceList,
    deviceWorkspaces,
    currentProjectId,
    theme,
    resolvedTheme,
    sidebarCollapsed,
    setSidebarCollapsed,
    currentReplyId,
    appliedModelId,
    confirmAppliedModel,
    isStreaming,
    sessionStatus,
    sessionRunPoint,
    currentSession,
    currentView,
    activeSessionId,
    currentWorkspaceBinding,
    availableDevices,
    // Device catalog (exposed from the cache so templates change fewer imports)
    defaultDeviceId: devicesState.defaultDeviceId,
    deviceCatalog: devicesState.deviceCatalog,
    deviceInfo: devicesState.deviceInfo,
    deviceStatusLoading: devicesState.deviceStatusLoading,
    managedDevices: devicesState.managedDevices,
    sshDevicesAvailable: devicesState.sshDevicesAvailable,
    requiredProtocolVersion: devicesState.requiredProtocolVersion,
    setWorkspaceBinding,
    applyAgentWorkspace,
    /** While the input box's manual pick is not confirmed yet, the Git query follows this directory intent. */
    workspacePending: computed(() => workspacePending.value),
    workspaceChoiceVersion,
    markWorkspaceSubmitted,
    clearWorkspacePending,
    setActiveWorkspace,
    setDeviceWorkspace,
    getDeviceWorkspace,
    getDeviceWorkspaceRoot,
    getDeviceCapability,
    loadDefaultDevice,
    loadDevices,
    loadManagedDevices,
    refreshDeviceStatus,
    updateSession,
    loadSessions,
    loadProjects,
    createProject,
    addProjectWorkspace,
    removeProjectWorkspace,
    renameProject,
    removeProject,
    reorderProjects,
    canSelectProject,
    selectProject,
    rememberProjectPrimary,
    restoreLastProjectForHome,
    selectSession,
    resetDeviceBindingForHome,
    toggleTheme,
    setTheme,
    initTheme,
    saveTheme,
  };
});
