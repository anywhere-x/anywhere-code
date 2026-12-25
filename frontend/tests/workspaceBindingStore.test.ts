import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as Pinia from "pinia";
import * as Vue from "vue";
import * as api from "../src/api";
import { createEngineConnectionFixture, installEngineContextFixture } from "./fixtures/engineContext";
import { readLastHomeProject } from "../src/utils/projectMemory";
import { useFileTree } from "../src/composables/useFileTree";
import { createFileTabs } from "../src/composables/useFileTabs";
import { projectAgent } from "../src/services/timeline/projection";

const inventory = [
  { id: "A", device_id: "remote", path: "/known" },
  { id: "B", device_id: "local", path: "/other" },
];
const unknown = { id: "unknown", cwd: "/unknown", spaces: [{ id: "unknown", cwd: "/unknown" }] };
const metadata = (id = "session") => ({ id, project_id: null, project_path: null, workspaces: inventory.map(item => ({ ...item })), active_workspace_id: "A" });
const projectEntry = (id: string, device_id: string, path: string, sort_order: number, name = id): api.ProjectWorkspace => ({
  id, device_id, path, name, sort_order, project_id: "project", created_at: "", updated_at: "",
});
const bindingEntry = ({ id, device_id, path, name }: api.ProjectWorkspace) => ({ id, device_id, path, name });

/** Execute the real Pinia store; isolate only browser router initialization. */
async function appStore(t: test.TestContext, options: {
  route?: Vue.Ref<{ name: string; params: { sessionId?: string } }>;
  extraDevices?: Array<Partial<api.ManagedDevice>>;
} = {}) {
  const local = createEngineConnectionFixture("workspace-binding-owner");
  const stopEngine = await installEngineContextFixture(local.owner_user_id, [local, { ...local, connection_id: "fixture-remote",
    kind: "manual_remote", endpoint: "https://remote.invalid", local_device_allowed: true }]);
  const { transformSync } = createRequire(import.meta.url)("esbuild") as typeof import("esbuild");
  const engines = await import("../src/services/engineSelection");
  const devices = await import("../src/caches/devices");
  const modules: Record<string, unknown> = {
    pinia: Pinia, vue: Vue, "../api": api,
    "../router": { router: { currentRoute: options.route ?? Vue.ref({ name: "home", params: {} }), replace: async () => {}, push: async () => {} } },
    "../services/engineSelection": engines,
    "../utils/batchResults": await import("../src/utils/batchResults"),
    "../utils/userScope": await import("../src/utils/userScope"),
    "../utils/appStorage": await import("../src/utils/appStorage"),
    "../caches/resources": await import("../src/caches/resources"),
    "../utils/sessionActivity": await import("../src/utils/sessionActivity"),
    "../caches/devices": { ...devices, loadDevices: async () => [], devicesState: { ...devices.devicesState, managedDevices: Vue.ref([
      { device_id: "local", type: "local", enabled: true }, { device_id: "remote", type: "http", enabled: true },
      ...(options.extraDevices ?? []),
    ]) } },
    "../utils/workspaceBinding": await import("../src/utils/workspaceBinding"),
    "../utils/workspaceSelection": await import("../src/utils/workspaceSelection"),
    "../utils/projectMemory": await import("../src/utils/projectMemory"),
    "../services/projectScope": await import("../src/services/projectScope"),
  };
  const compiled = transformSync(readFileSync(new URL("../src/stores/app.ts", import.meta.url), "utf8"), { loader: "ts", format: "cjs" });
  const module = { exports: {} as typeof import("../src/stores/app") };
  new Function("require", "module", "exports", compiled.code)((name: string) => {
    assert.ok(name in modules, `Unexpected store dependency: ${name}`);
    return modules[name];
  }, module, module.exports);
  const previous = Pinia.getActivePinia(), pinia = Pinia.createPinia();
  const store = module.exports.useAppStore(pinia);
  t.after(() => { Pinia.disposePinia(pinia); Pinia.setActivePinia(previous); stopEngine(); });
  return store;
}

async function projectSessionStore(t: test.TestContext) {
  const store = await appStore(t);
  const { activeEngineSession } = await import("../src/services/engineSelection");
  const { projectCatalogFor, projectsCache } = await import("../src/caches/resources");
  const { sessionProjectScope } = await import("../src/services/projectScope");
  const connection = createEngineConnectionFixture("workspace-binding-owner");
  const session = {
    ...metadata(), project_id: "project", binding_state: "bound" as const, connection_id: "fixture-remote",
    product_id: connection.product_id, engine_session_id: "bound-engine-session", agent_id: "main",
    title: "Project session", group_name: null, pinned: 0, archived: 0, created_at: "", updated_at: "",
  };
  const previous = activeEngineSession.value;
  activeEngineSession.value = session;
  t.after(() => { activeEngineSession.value = previous; });
  const scope = sessionProjectScope(session.id);
  assert.ok(scope);
  const catalog = projectCatalogFor(scope);
  assert.ok(catalog);
  const row = (workspaces: api.ProjectWorkspace[]): api.ProjectItem => ({
    id: "project", title: "Fixture project", owner_user_id: connection.owner_user_id, sort_order: 0,
    created_at: "", updated_at: "", workspaces,
  });
  // Product project metadata and the session's applied inventory are independent.
  projectsCache.set([]);
  t.after(() => { catalog.clear(); projectsCache.set([]); });
  store.restoreSessionWorkspace(session);
  return { store, setProject: (workspaces: api.ProjectWorkspace[]) => catalog.set([row(workspaces)]) };
}

test("workspace selection warms each Device under the Home connection or restored session", async t => {
  const { activeEngineSession, engineDirectory, leaveEngineSession } = await import("../src/services/engineSelection");
  const route = Vue.ref<{ name: string; params: { sessionId?: string } }>({ name: "home", params: {} });
  const owner = "workspace-binding-owner";
  const local = createEngineConnectionFixture(owner);
  const store = await appStore(t, { route, extraDevices: [
    { device_id: "shared", type: "ws", enabled: true, ws: { engine_url: "https://remote.invalid", product_id: local.product_id } },
    { device_id: "foreign", type: "ws", enabled: true, ws: { engine_url: "https://foreign.invalid", product_id: local.product_id } },
  ] });
  const { isEngineDeviceUnavailable } = await import("../src/caches/devices");
  const requests: Array<Record<string, string>> = [];
  const pending = Promise.withResolvers<Response>();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    assert.ok(String(input).endsWith("/devices/status"));
    const body = JSON.parse(String(init?.body));
    if (body.device_id) requests.push(body);
    if (body.connection_id === "fixture-remote" && body.device_id === "shared") return pending.promise;
    const devices = body.device_id ? [{ device_id: body.device_id, type: body.device_id === "shared" ? "ws" : "http", online: true }] : [];
    return Response.json({ devices, engine_reachable: null });
  };
  try {
    leaveEngineSession(true);
    engineDirectory.value!.select("fixture-remote");
    store.selectStandaloneDevice("remote");
    await Vue.nextTick();
    assert.deepEqual(requests, [{ connection_id: "fixture-remote", device_id: "remote" }]);

    const dirs = [projectEntry("A", "remote", "/http", 0), projectEntry("B", "shared", "/ws", 1),
      projectEntry("C", "shared", "/another", 2), projectEntry("D", "foreign", "/foreign", 3)];
    assert.equal(store.selectProject({ id: "project", title: "Fixture", owner_user_id: owner, workspaces: dirs,
      sort_order: 0, created_at: "", updated_at: "" }), true);
    await Vue.nextTick();
    assert.deepEqual(requests.splice(0), [
      { connection_id: "fixture-remote", device_id: "remote" },
      { connection_id: "fixture-remote", device_id: "shared" },
    ]);
    await new Promise(setImmediate);
    assert.equal(isEngineDeviceUnavailable("remote"), false, "a pending secondary status does not gate the primary");

    const session = { ...metadata(), workspaces: dirs.map(bindingEntry), binding_state: "bound" as const,
      connection_id: "fixture-remote", product_id: local.product_id, engine_session_id: "engine-session", agent_id: "main",
      title: "Restored session", group_name: null, pinned: 0, archived: 0, created_at: "", updated_at: "" };
    // Navigation restores the session's fixed scope even while the Home requests are outstanding.
    activeEngineSession.value = session;
    route.value = { name: "chat", params: { sessionId: session.id } };
    store.restoreSessionWorkspace(session);
    await Vue.nextTick();
    assert.deepEqual(requests.splice(0), [
      { session_id: session.id, device_id: "remote" },
      { session_id: session.id, device_id: "shared" },
    ]);

    await new Promise(setImmediate);
    store.setActiveWorkspace("B");
    await Vue.nextTick();
    assert.deepEqual(requests, [{ session_id: session.id, device_id: "shared" }]);
  } finally {
    pending.resolve(Response.json({ devices: [], engine_reachable: null }));
    globalThis.fetch = originalFetch;
    leaveEngineSession();
  }
});

test("the read projection distinguishes absent workspace identity from an explicitly unknown device", () => {
  assert.equal(projectAgent({ workspace: { id: "", cwd: "", list: [] } } as never)?.workspace, null);
  assert.deepEqual(projectAgent({ workspace: { id: "unknown", cwd: "/unknown", list: [{ id: "unknown", cwd: "/unknown" }] } } as never)?.workspace, unknown);
});

test("selecting a project records the last-project memory; an explicit standalone choice retires it", async (t) => {
  const values = new Map<string, string>();
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete (globalThis as Record<string, unknown>).localStorage;
  });
  const store = await appStore(t);
  const project = (id: string, workspaces: api.WorkspaceEntry[]) =>
    ({ id, title: id, workspaces, sort_order: 0 }) as api.ProjectItem;
  const scope = createEngineConnectionFixture("workspace-binding-owner");
  store.selectProject(project("alpha", [{ id: "A", device_id: "remote", path: "/a" }]));
  assert.equal(readLastHomeProject(scope), "alpha");
  store.selectProject(project("beta", [{ id: "B", device_id: "local", path: "/b" }]));
  assert.equal(readLastHomeProject(scope), "beta");
  store.selectStandaloneDevice("local");
  assert.equal(readLastHomeProject(scope), "");
  assert.equal(store.currentProjectId, null);
});

test("project reorder uses account CRUD and a late rollback cannot replace a fresh catalog", async t => {
  const store = await appStore(t);
  const { engineDirectory } = await import("../src/services/engineSelection");
  const { projectsCache } = await import("../src/caches/resources");
  const directory = engineDirectory.value!;
  const project = (id: string): api.ProjectItem => ({ id, title: id, owner_user_id: "workspace-binding-owner", sort_order: 0, created_at: "", updated_at: "", workspaces: [] });
  const calls: Array<[string, number | undefined]> = [];
  let rejectWrite!: (error: Error) => void;
  const response = new Promise<api.ProjectItem>((_, reject) => { rejectWrite = reject; });
  t.mock.method(api.projects, "update", (id: string, data: { sort_order?: number }) => {
    calls.push([id, data.sort_order]);
    return response;
  });
  projectsCache.set([project("a1"), project("a2")]);
  const pending = assert.rejects(store.reorderProjects(["a2", "a1"]), /write failed/);
  assert.deepEqual(projectsCache.items.value.map(row => row.id), ["a2", "a1"]);
  directory.select("fixture-remote");
  assert.deepEqual(projectsCache.items.value.map(row => row.id), ["a2", "a1"]);
  projectsCache.set([project("new")]);
  rejectWrite(new Error("write failed"));
  await pending;
  assert.deepEqual(projectsCache.items.value.map(row => row.id), ["new"]);
  assert.deepEqual(calls, [["a2", 0], ["a1", 1]]);
});

test("no workspace identity preserves the authorized standalone metadata binding", async (t) => {
  const store = await appStore(t);
  store.restoreSessionWorkspace({ ...metadata(), workspaces: [inventory[0]!] });
  const before = store.currentWorkspaceBinding;
  for (const state of [{ id: "", cwd: "", spaces: [] }, { id: "", cwd: "/unattributed", spaces: [] }]) {
    store.applyAgentWorkspace(state, null);
    assert.deepEqual(store.currentWorkspaceBinding, before);
    assert.equal(store.currentDeviceId, "remote"); assert.equal(store.standaloneDeviceId, "remote");
    assert.equal(store.currentWorkspace, "/known"); assert.equal(store.workspacePending, false);
  }
});

test("a matching request without a position declaration preserves pending intent until an identified snapshot arrives", async (t) => {
  const store = await appStore(t); store.restoreSessionWorkspace(metadata());
  store.setActiveWorkspace("B"); store.markWorkspaceSubmitted("send-B", store.workspaceChoiceVersion);
  store.applyAgentWorkspace({ id: "", cwd: "", spaces: [] }, "send-B");
  assert.equal(store.workspacePending, true); assert.equal(store.currentWorkspaceId, "B");
  assert.equal(store.currentDeviceId, "local"); assert.equal(store.currentWorkspace, "/other");
  assert.deepEqual(store.sessionWorkspaces, inventory);
  store.applyAgentWorkspace(unknown, "send-B");
  assert.equal(store.workspacePending, false); assert.equal(store.currentWorkspace, "");
  assert.equal(store.currentWorkspaceBinding, null);
});

test("an authoritative unknown workspace clears the old binding/path without guessing its old device", async (t) => {
  const store = await appStore(t); store.restoreSessionWorkspace(metadata());
  assert.equal(store.currentWorkspace, "/known");
  store.applyAgentWorkspace(unknown, null);
  assert.deepEqual(store.sessionWorkspaces, []);
  assert.equal(store.currentWorkspaceId, ""); assert.equal(store.currentWorkspace, "");
  assert.equal(store.currentWorkspaceBinding, null); assert.equal(store.workspacePending, false);
  store.applyAgentWorkspace({ id: "C", cwd: "/confirmed", spaces: [{ id: "C", cwd: "/confirmed", device: "third" }] }, null);
  assert.deepEqual(store.sessionWorkspaces, [{ id: "C", path: "/confirmed", device_id: "third" }]);
  assert.equal(store.currentDeviceId, "third"); assert.equal(store.currentWorkspace, "/confirmed");
});

test("unknown inventory preserves the full explicit pending choice until its matching submission ACK", async (t) => {
  const store = await appStore(t); store.restoreSessionWorkspace(metadata());
  store.setActiveWorkspace("B"); store.markWorkspaceSubmitted("send-B", store.workspaceChoiceVersion);
  store.applyAgentWorkspace(unknown, "tool-snapshot");
  assert.deepEqual(store.sessionWorkspaces, inventory);
  assert.equal(store.currentDeviceId, "local"); assert.equal(store.currentWorkspace, "/other");
  assert.equal(store.workspacePending, true);
  store.setActiveWorkspace("A");
  store.applyAgentWorkspace(unknown, "send-B");
  assert.equal(store.currentWorkspaceId, "A"); assert.equal(store.workspacePending, true);
  store.markWorkspaceSubmitted("send-A", store.workspaceChoiceVersion);
  store.applyAgentWorkspace(unknown, "send-A");
  assert.deepEqual(store.sessionWorkspaces, []);
  assert.equal(store.currentWorkspace, ""); assert.equal(store.workspacePending, false);
});

test("a project session uses its bound catalog while the engine owns the applied location", async t => {
  const { store, setProject } = await projectSessionStore(t);
  const root = projectEntry("A", "remote", "/known", 0, "Registered root");
  const added = projectEntry("C", "local", "/new-bookmark", 1);
  const engineSpaces = [
    { id: "B", device: "local", cwd: "/other" },
    { id: "A", device: "remote", cwd: "/known", name: "Engine root" },
  ];
  assert.equal(store.hasSessionProject, true);
  assert.deepEqual(store.workspaceChoices, [], "the selected engine's project cannot fill the bound engine's empty cache");
  assert.equal(store.currentWorkspaceBinding, null);
  setProject([root, added]);
  store.applyAgentWorkspace({ id: "", cwd: "/unattributed", spaces: [] }, null);
  assert.equal(store.currentWorkspaceId, "A", "keep authorized metadata until the engine declares an identity");
  assert.equal(store.currentWorkspace, "/known");
  assert.equal(store.currentDeviceId, "remote");
  assert.deepEqual(store.nextProjectWorkspace, root);

  const cwd = "/known/src";
  store.applyAgentWorkspace({ id: "A", cwd, spaces: engineSpaces }, "tool-cd");
  assert.equal(store.currentWorkspaceId, "A");
  assert.equal(store.currentWorkspace, cwd);
  assert.equal(store.currentDeviceId, "remote");
  assert.deepEqual(store.workspaceChoices, [root, added], "omit the engine's older secondary directory");
  assert.deepEqual(store.nextProjectWorkspace, root, "the previously declared root still owns the engine's subdirectory");
  assert.deepEqual(store.currentWorkspaceBinding, {
    workspaces: [bindingEntry(root), bindingEntry(added)], active_workspace_id: "A",
  });
  assert.equal(store.workspacePending, false);

  setProject([added]);
  assert.deepEqual(store.workspaceChoices, [added]);
  assert.equal(store.nextProjectWorkspace, undefined, "removing the active bookmark requires a new choice");
  assert.equal(store.currentWorkspaceBinding, null);
  setProject([]);
  assert.deepEqual(store.workspaceChoices, []);
  assert.equal(store.currentWorkspaceBinding, null);
  assert.equal(store.currentWorkspaceId, "A");
  assert.equal(store.currentWorkspace, cwd);
  store.applyAgentWorkspace({ ...unknown, spaces: [...unknown.spaces, ...engineSpaces] }, "unknown-device");
  assert.equal(store.currentWorkspaceId, "", "unrelated engine entries cannot supply the unknown active device");
  assert.equal(store.currentWorkspace, "");
});

test("opening a bound conversation restores the applied workspace before following later docs", async t => {
  const { store, setProject } = await projectSessionStore(t);
  const rootA = projectEntry("A", "remote", "/known", 0);
  const rootB = projectEntry("B", "local", "/other", 1);
  setProject([rootA, rootB]);
  assert.equal(store.currentWorkspaceId, "A", "the saved binding supplies the opening selection");
  const list = [
    { id: "A", cwd: "/known", device: "remote" },
    { id: "B", cwd: "/other", device: "local" },
  ];
  const opening = projectAgent({
    config_request_id: "initial-applied",
    workspace: { id: "B", cwd: "/other/src", list },
  } as never);
  assert.ok(opening?.appliedWorkspace);
  store.applyAgentWorkspace(opening.appliedWorkspace, opening.configRequestId);
  assert.equal(store.currentWorkspaceId, "B");
  assert.equal(store.currentWorkspace, "/other/src");
  assert.equal(store.currentDeviceId, "local");
  assert.equal(store.currentWorkspaceBinding?.active_workspace_id, "B");

  const later = projectAgent({
    config_request_id: "initial-applied",
    pending_config: { request_id: "queued", workspace: { id: "B", cwd: "/other", list } },
    workspace: { id: "A", cwd: "/known", list },
  } as never);
  assert.ok(later?.appliedWorkspace);
  store.applyAgentWorkspace(later.appliedWorkspace, later.configRequestId);
  assert.equal(store.currentWorkspaceId, "A");
  assert.equal(store.currentWorkspace, "/known");
  assert.equal(store.currentDeviceId, "remote");
  assert.equal(store.currentWorkspaceBinding?.active_workspace_id, "A");
});

test("an explicit project choice freezes its location and waits for the matching identified config", async t => {
  const { store, setProject } = await projectSessionStore(t);
  const moved = projectEntry("A", "remote", "/moved", 0);
  const added = projectEntry("C", "local", "/new-bookmark", 1);
  setProject([moved, added]);
  assert.equal(store.nextProjectWorkspace, undefined);
  assert.equal(store.currentWorkspaceBinding, null, "the same ID at a new path requires reselection");
  store.setActiveWorkspace("B");
  assert.equal(store.workspacePending, false, "a historical workspace cannot be selected");
  store.setActiveWorkspace("A");
  const movedVersion = store.workspaceChoiceVersion;
  assert.equal(store.workspacePending, true);
  assert.equal(store.currentWorkspace, "/known");
  assert.deepEqual(store.nextProjectWorkspace, moved);
  assert.deepEqual(store.currentWorkspaceBinding, {
    workspaces: [bindingEntry(moved), bindingEntry(added)], active_workspace_id: "A",
  });

  store.markWorkspaceSubmitted("send-moved", movedVersion);
  store.applyAgentWorkspace({ id: "", cwd: "", spaces: [] }, "send-moved");
  assert.equal(store.workspacePending, true);
  assert.equal(store.currentWorkspace, "/known");
  const movedSnapshot = { id: "A", cwd: moved.path, spaces: [{ id: "A", device: "remote", cwd: moved.path }] };
  store.applyAgentWorkspace(movedSnapshot, "unrelated-request");
  assert.equal(store.workspacePending, true, "an unrelated config cannot confirm the choice even at the same location");
  assert.equal(store.currentWorkspace, moved.path, "the actual engine position remains independent of the next choice");

  const changed = { ...moved, device_id: "local" };
  setProject([changed, added]);
  assert.equal(store.workspacePending, true);
  assert.equal(store.nextProjectWorkspace, undefined, "moving the pending bookmark to another device invalidates that choice");
  assert.equal(store.currentWorkspaceBinding, null);
  assert.equal(store.currentDeviceId, "remote");

  store.setActiveWorkspace("C");
  store.markWorkspaceSubmitted("send-moved", movedVersion);
  store.applyAgentWorkspace(movedSnapshot, "send-moved");
  assert.equal(store.workspacePending, true, "a previous submission cannot acknowledge a newer choice");
  assert.deepEqual(store.nextProjectWorkspace, added);
  assert.equal(store.currentWorkspaceId, "A");
  assert.equal(store.currentWorkspace, moved.path);
  assert.equal(store.currentDeviceId, "remote");
  const binding = store.currentWorkspaceBinding;
  assert.deepEqual(binding, { workspaces: [bindingEntry(changed), bindingEntry(added)], active_workspace_id: "C" });
  assert.ok(binding);
  store.markWorkspaceSubmitted("send-new", store.workspaceChoiceVersion);
  store.markWorkspaceSubmitted("send-other-draft", store.workspaceChoiceVersion);
  store.confirmProjectWorkspaceList(binding.workspaces);
  store.applyAgentWorkspace({ id: "C", cwd: "/new-bookmark/src", spaces: [{ id: "C", device: "local", cwd: added.path }] }, "send-new");
  assert.equal(store.workspacePending, false, "any applied request for the latest choice can confirm it");
  assert.equal(store.currentWorkspaceId, "C");
  assert.equal(store.currentDeviceId, "local");
  assert.equal(store.currentWorkspace, "/new-bookmark/src");
  assert.deepEqual(store.nextProjectWorkspace, added);
  assert.deepEqual(store.currentWorkspaceBinding, binding);
});

test("ACK of an unknown standalone directory clears its path even when list/id were already empty", async (t) => {
  const store = await appStore(t);
  store.selectStandaloneDevice("remote"); store.setDeviceWorkspace("remote", "/typed");
  assert.deepEqual(store.sessionWorkspaces, []); assert.equal(store.currentWorkspaceId, "");
  store.markWorkspaceSubmitted("standalone-send", store.workspaceChoiceVersion);
  store.applyAgentWorkspace(unknown, "earlier-request");
  assert.equal(store.currentWorkspace, "/typed"); assert.equal(store.workspacePending, true);
  store.applyAgentWorkspace(unknown, "standalone-send");
  assert.equal(store.currentWorkspace, ""); assert.equal(store.workspacePending, false);
  assert.equal(store.currentDeviceId, "remote"); assert.equal(store.standaloneDeviceId, "remote");
  assert.equal(store.deviceWorkspaces.remote, "/typed", "explicit per-device memory is not globally cleared");
});

test("session restore retires the preceding pending choice and accepts the next session's declared inventory", async (t) => {
  const store = await appStore(t); store.restoreSessionWorkspace(metadata("first"));
  store.setActiveWorkspace("B"); store.markWorkspaceSubmitted("first-send", store.workspaceChoiceVersion);
  store.restoreSessionWorkspace({ ...metadata("second"), workspaces: [{ id: "C", device_id: "third", path: "/second" }], active_workspace_id: "C" });
  assert.equal(store.workspacePending, false); assert.equal(store.currentWorkspace, "/second");
  store.applyAgentWorkspace({ id: "D", cwd: "/next", spaces: [{ id: "D", device: "fourth", cwd: "/next" }] }, null);
  assert.equal(store.currentSessionId, "second"); assert.equal(store.currentDeviceId, "fourth");
  assert.deepEqual(store.sessionWorkspaces, [{ id: "D", device_id: "fourth", path: "/next" }]);
});

test("standalone readback restores the applied cwd and never substitutes a different active workspace", async t => {
  const store = await appStore(t);
  store.restoreSessionWorkspace(metadata());
  const list = [
    { id: "A", cwd: "/known", device: "remote" },
    { id: "B", cwd: "/other", device: "local" },
  ];
  const applied = projectAgent({
    config_request_id: "applied-config",
    workspace: { id: "B", cwd: "/other/src", list },
  } as never);
  assert.ok(applied?.appliedWorkspace);
  store.applyAgentWorkspace(applied.appliedWorkspace, applied.configRequestId);
  assert.equal(store.currentWorkspace, "/other/src");
  assert.equal(store.currentDeviceId, "local");

  store.applyAgentWorkspace({ ...unknown, spaces: [...list, ...unknown.spaces] }, "unknown-device");
  assert.equal(store.currentWorkspace, "");
  assert.equal(store.currentWorkspaceId, "");
  assert.equal(store.currentWorkspaceBinding, null);
  assert.deepEqual(store.sessionWorkspaces, inventory);
});

test("unknown workspace stops directory reads and stale tree results while explicit dirty file tabs remain saveable", async (t) => {
  const store = await appStore(t); store.restoreSessionWorkspace(metadata());
  let finish!: (value: { path: string; entries: Array<{ name: string; type: "file"; size: number }> }) => void;
  const calls: string[] = [], saves: unknown[] = [];
  t.mock.method(api.files, "list", (device: string, path: string) => {
    calls.push(`${device}:${path}`); return new Promise(resolve => { finish = resolve; });
  });
  t.mock.method(api.files, "batchList", async () => { calls.push("unexpected batch"); return { results: [] }; });
  t.mock.method(api.files, "save", async (location: api.FileLocation, content: string) => { saves.push({ ...location, content }); });
  const tree = useFileTree({ deviceId: () => store.currentDeviceId, panelWorkspace: Vue.computed(() => store.currentWorkspace), selectedNode: Vue.ref(null) });
  const tabs = createFileTabs(); t.after(() => { tree.dispose(); tabs.dispose(); });
  const location = { deviceId: "remote", path: "/known/report.txt" };
  tabs.files.value = [{ ...location, name: "report.txt", content: "DISK", originalContent: "DISK", category: "editable", loaded: true, scrollTop: 12 }];
  tabs.selectFile(location); tabs.updateContent(location, "UNSAVED");
  const file = tabs.activeFile(), pending = tree.refresh();
  store.applyAgentWorkspace(unknown, null);
  await tree.refresh(); await tree.silentRefreshTree();
  finish({ path: "/known", entries: [{ name: "late.txt", type: "file", size: 1 }] }); await pending;
  assert.deepEqual(calls, ["remote:/known"]); assert.deepEqual(tree.treeNodes.value, []);
  assert.equal(tabs.activeFile(), file); assert.equal(file?.content, "UNSAVED");
  assert.equal(file?.scrollTop, 12); assert.equal(tabs.isDirty(location), true);
  await tabs.saveActive();
  assert.deepEqual(saves, [{ ...location, content: "UNSAVED" }]);
  assert.equal(tabs.activeFile()?.content, "UNSAVED"); assert.equal(tabs.isDirty(location), false);
});

test("an emitted standalone binding carries a name only when the directory has one, and survives its own serialization", async t => {
  // A standalone device directory has no alias, so its metadata rows carry no `name` at all. The binding the
  // store holds must therefore not invent a `name: undefined` key: the request body is what the backend and the
  // next turn read back, and JSON drops undefined-valued keys, so an invented key makes the in-memory binding
  // differ from the very shape it sends (standaloneWorkspace.browser.mjs compares the two with deepStrictEqual).
  const store = await appStore(t);
  store.restoreSessionWorkspace(metadata());
  // Every standalone row in the fixture is alias-less, so none may gain a name key.
  for (const entry of store.currentWorkspaceBinding!.workspaces) {
    assert.equal("name" in entry, false, "a directory without an alias must not gain a name key");
  }
  assert.deepEqual(store.currentWorkspaceBinding, JSON.parse(JSON.stringify(store.currentWorkspaceBinding)),
    "the binding must equal its own serialized form");

  // A directory that does have an alias keeps it, unchanged.
  const aliased = [{ id: "A", device_id: "remote", path: "/known", name: "Research" }, { id: "B", device_id: "local", path: "/other" }];
  store.restoreSessionWorkspace({ ...metadata(), workspaces: aliased });
  assert.deepEqual(store.currentWorkspaceBinding!.workspaces, aliased);
  assert.equal("name" in store.currentWorkspaceBinding!.workspaces[1], false);
  assert.deepEqual(store.currentWorkspaceBinding, JSON.parse(JSON.stringify(store.currentWorkspaceBinding)));
});
