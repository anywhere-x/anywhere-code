import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as Pinia from "pinia";
import * as Vue from "vue";
import * as api from "../src/api";
import { adoptUserScope } from "../src/utils/userScope";
import { createEngineConnectionFixture, installEngineContextFixture } from "./fixtures/engineContext";
import { readLastHomeProject, readRememberedWorkspace, rememberHomeProject, rememberWorkspace } from "../src/utils/projectMemory";
import * as projectScope from "../src/services/projectScope";
import { activeEngineSession, engineDirectory, leaveEngineSession } from "../src/services/engineSelection";
import { engineNamespaceKey } from "../src/utils/engineConnections";
import { createListCache, type ListCache } from "../src/utils/listCache";
import type { ProjectScope } from "../src/services/projectScope";

/**
 * Home-page last-project memory: the restore path of `restoreLastProjectForHome`.
 *
 * Semantics under test:
 * - a remembered project still in the catalog is restored at its persisted main directory;
 * - a remembered project without a usable main directory stays selected without a binding;
 * - a deleted project id is not restored and never swaps in another project;
 * - a catalog failure keeps the standalone default without erasing the memory;
 * - a pick the user has already made on this visit (project or standalone) wins over the late
 *   restore; a session entry also cancels the pending restore.
 */

const project = (id: string, workspaces: Array<{ id: string; device_id: string; path: string }>) =>
  ({ id, title: id, workspaces, sort_order: 0 }) as api.ProjectItem;

async function appStore(t: test.TestContext, options: {
  persistedProjectId?: string;
  rememberWorkspace?: Record<string, string>;
  projects?: () => Promise<api.ProjectItem[]>;
  kind?: "builtin_local" | "manual_remote";
  sharing?: boolean;
} = {}) {
  const owner = "home-project-memory-owner";
  const local = createEngineConnectionFixture(owner);
  const remote = { ...local, connection_id: "remote-fixture", kind: "manual_remote" as const, endpoint: "https://remote.invalid",
    local_device_allowed: options.sharing ?? false, configuration_sharing_allowed: options.sharing ?? false };
  const stop = await installEngineContextFixture(owner, [local, remote]);
  const directory = engineDirectory.value!;
  leaveEngineSession(true);
  if (options.kind === "manual_remote") directory.select(remote.connection_id);
  const scope = projectScope.selectedProjectScope.value!;
  const values = new Map<string, string>(options.persistedProjectId !== undefined
    ? [["anywhere.selection.projectId", options.persistedProjectId]] : []);
  const workspaceMemory = options.rememberWorkspace ?? {};
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => key === "anywhere:project-workspace"
      ? JSON.stringify(workspaceMemory) : values.get(key) ?? null,
    setItem: (key: string, value: string) => { if (key === "anywhere:project-workspace") Object.assign(workspaceMemory, JSON.parse(value)); else values.set(key, value); },
    removeItem: (key: string) => { values.delete(key); },
  } });
  t.after(() => {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete (globalThis as Record<string, unknown>).localStorage;
  });
  const { transformSync } = createRequire(import.meta.url)("esbuild") as typeof import("esbuild");
  const listProjects = options.projects ?? (async () => []);
  const catalogs = new Map<string, ListCache<api.ProjectItem>>();
  function projectCatalogFor(target: ProjectScope | null) {
    if (!target) return undefined;
    const key = target.owner_user_id;
    let catalog = catalogs.get(key);
    if (!catalog) {
      catalog = createListCache(`home-project-memory:${key}`, listProjects);
      catalogs.set(key, catalog);
    }
    return catalog;
  }
  const engines = await import("../src/services/engineSelection");
  const devices = await import("../src/caches/devices");
  if (options.persistedProjectId !== undefined) rememberHomeProject(scope, options.persistedProjectId);
  for (const [id, workspaceId] of Object.entries(workspaceMemory)) rememberWorkspace(scope, id, workspaceId);
  const managedDevices = Vue.ref([
    { device_id: "local", type: "local", enabled: true },
    { device_id: "remote", type: "http", enabled: true },
    { device_id: "ssh", type: "ssh", enabled: true },
    { device_id: "ws", type: "ws", enabled: true, ws: { engine_url: remote.endpoint, product_id: remote.product_id } },
  ]);
  const modules: Record<string, unknown> = {
    pinia: Pinia, vue: Vue, "../api": api,
    "../router": { router: { currentRoute: Vue.ref({ name: "home", params: {} }), replace: async () => {}, push: async () => {} } },
    "../services/engineSelection": engines,
    "../services/projectScope": projectScope,
    "../utils/batchResults": await import("../src/utils/batchResults"),
    "../utils/userScope": await import("../src/utils/userScope"),
    "../utils/appStorage": await import("../src/utils/appStorage"),
    "../utils/projectMemory": await import("../src/utils/projectMemory"),
    "../caches/resources": {
      sessionsCache: { items: Vue.ref([]), get: async () => [] },
      projectCatalogFor,
    },
    "../utils/sessionActivity": await import("../src/utils/sessionActivity"),
    "../caches/devices": { ...devices, loadDevices: async () => [], devicesState: { ...devices.devicesState, managedDevices } },
    "../utils/workspaceBinding": await import("../src/utils/workspaceBinding"),
    "../utils/workspaceSelection": await import("../src/utils/workspaceSelection"),
  };
  const compiled = transformSync(readFileSync(new URL("../src/stores/app.ts", import.meta.url), "utf8"), { loader: "ts", format: "cjs" });
  const module = { exports: {} as typeof import("../src/stores/app") };
  new Function("require", "module", "exports", compiled.code)((name: string) => {
    assert.ok(name in modules, `Unexpected store dependency: ${name}`);
    return modules[name];
  }, module, module.exports);
  const previous = Pinia.getActivePinia(), pinia = Pinia.createPinia();
  const store = module.exports.useAppStore(pinia);
  const previousSession = activeEngineSession.value;
  t.after(() => { Pinia.disposePinia(pinia); Pinia.setActivePinia(previous); leaveEngineSession(); activeEngineSession.value = previousSession; stop(); });
  async function restoreProjectSession(metadata: Parameters<typeof store.restoreSessionWorkspace>[0]) {
    const target = directory.selected.value!;
    activeEngineSession.value = {
      ...metadata, binding_state: "bound", connection_id: target.connection_id, product_id: target.product_id,
      engine_session_id: metadata.id, agent_id: "main", title: null, group_name: null,
      pinned: 0, archived: 0, created_at: "", updated_at: "",
    };
    store.restoreSessionWorkspace(metadata);
    const catalog = store.sessionProjectCatalog;
    assert.equal(catalog, projectCatalogFor(scope), "the session reads the shared account project catalog");
    await catalog!.get();
  }
  return { store, values, scope, directory, local, remote, restoreProjectSession,
    homeProject: () => readLastHomeProject(scope), workspaceFor: (id: string) => readRememberedWorkspace(scope, id) };
}

test("reads the previous built-in keys for the same account while respecting explicit new preferences", async t => {
  const { scope, local, values } = await appStore(t);
  values.set(`anywhere.selection.projectId:${engineNamespaceKey(local)}`, "legacy-project");
  values.set(`anywhere:project-workspace:${engineNamespaceKey(local, "legacy-project")}`, "legacy-workspace");
  assert.equal(readLastHomeProject(scope), "legacy-project");
  assert.equal(readRememberedWorkspace(scope, "legacy-project"), "legacy-workspace");
  assert.equal(readLastHomeProject({ owner_user_id: "another-owner" }), "");
  rememberHomeProject(scope, "");
  rememberWorkspace(scope, "legacy-project", "another-workspace");
  assert.equal(readLastHomeProject(scope), "");
  assert.equal(readRememberedWorkspace(scope, "legacy-project"), "another-workspace");
});

test("restores the remembered project at its persisted main directory despite legacy directory memory", async (t) => {
  const alpha = project("alpha", [
    { id: "A1", device_id: "remote", path: "/alpha/one" },
    { id: "A2", device_id: "local", path: "/alpha/two" },
  ]);
  const { store } = await appStore(t, {
    persistedProjectId: "alpha",
    rememberWorkspace: { alpha: "A2" },
    projects: async () => [alpha],
  });
  await store.restoreLastProjectForHome();
  assert.equal(store.currentProjectId, "alpha");
  assert.equal(store.currentWorkspaceId, "A1");
  assert.equal(store.currentWorkspace, "/alpha/one");
  assert.equal(store.currentDeviceId, "remote");
  assert.equal(store.isSessionIndependent, false);
});

test("an unshared remote uses the compatible subset of a mixed project on Home and in a bound session", async (t) => {
  const mixed = project("mixed", [
    { id: "http-primary", device_id: "remote", path: "/primary" },
    { id: "ssh-secondary", device_id: "ssh", path: "/secondary" },
  ]);
  const { store, homeProject, workspaceFor, restoreProjectSession } = await appStore(t, {
    kind: "manual_remote", sharing: false, persistedProjectId: mixed.id, projects: async () => [mixed],
  });
  assert.equal(store.selectProject(mixed, { preferPrimary: true }), true);
  assert.equal(store.currentProjectId, mixed.id);
  assert.deepEqual(store.currentWorkspaceBinding?.workspaces.map(workspace => workspace.id), ["http-primary"]);
  assert.equal(homeProject(), mixed.id);
  assert.equal(workspaceFor(mixed.id), "http-primary");
  await restoreProjectSession({ id: "existing", project_id: mixed.id, project_path: null,
    workspaces: mixed.workspaces, active_workspace_id: "http-primary" });
  assert.deepEqual(store.workspaceChoices.map(workspace => workspace.id), ["http-primary"]);
  assert.deepEqual(store.sessionWorkspaceProject?.workspaces, mixed.workspaces);
  const binding = store.currentWorkspaceBinding;
  assert.equal(binding?.active_workspace_id, "http-primary");
  store.setActiveWorkspace("ssh-secondary");
  assert.equal(store.currentWorkspaceId, "http-primary");
  assert.equal(store.workspacePending, false, "the incompatible candidate cannot become the next choice");
  assert.deepEqual(store.currentWorkspaceBinding, binding);
  assert.deepEqual(store.sessionWorkspaces, mixed.workspaces, "the engine's applied inventory is preserved");
});

test("a shared manual remote excludes a retired SSH workspace and preserves its project reference", async t => {
  const mixed = project("mixed", [
    { id: "http-primary", device_id: "remote", path: "/primary" },
    { id: "ssh-secondary", device_id: "ssh", path: "/secondary" },
  ]);
  const { store } = await appStore(t, {
    kind: "manual_remote", sharing: true, persistedProjectId: mixed.id,
    rememberWorkspace: { mixed: "ssh-secondary" }, projects: async () => [mixed],
  });
  await store.restoreLastProjectForHome();
  assert.equal(store.currentProjectId, mixed.id);
  assert.equal(store.currentWorkspaceId, "http-primary");
  assert.deepEqual(store.sessionWorkspaces.map(w => w.id), ["http-primary"]);
  assert.equal(mixed.workspaces.find(w => w.id === "ssh-secondary")?.device_id, "ssh");
});

test("saving the selected project's last directory away clears the home binding while the project stays editable", async t => {
  const row = project("selected", [{ id: "last", device_id: "local", path: "/stale-directory" }]);
  const { store } = await appStore(t);
  assert.equal(store.selectProject(row), true);
  const empty = { ...row, workspaces: [] };
  assert.equal(store.canSelectProject(empty), false);
  assert.equal(store.selectProject(empty), true, "a confirmed save may reconcile the already selected project");
  assert.equal(store.currentWorkspace, "");
  assert.equal(store.currentWorkspaceBinding, null);
  assert.equal(store.currentProjectId, row.id);
  assert.equal(store.selectProject({ ...row, workspaces: [{ ...row.workspaces[0], id: "re-added", path: "/reopened" }] }), true);
  assert.equal(store.currentWorkspace, "/reopened");
  store.resetDeviceBindingForHome();
  assert.equal(store.selectProject(empty), false);
});

test("a project save picks its main directory, and Home ignores attempts to select a secondary", async (t) => {
  const alpha = project("alpha", [
    { id: "A1", device_id: "remote", path: "/alpha/primary" },
    { id: "A2", device_id: "local", path: "/alpha/manual" },
  ]);
  const { store, workspaceFor } = await appStore(t, { rememberWorkspace: { alpha: "A2" }, projects: async () => [alpha] });
  store.selectProject(alpha, { preferPrimary: true });
  assert.equal(store.currentWorkspaceId, "A1"); assert.equal(workspaceFor("alpha"), "A1");
  store.resetDeviceBindingForHome(); await store.restoreLastProjectForHome();
  assert.equal(store.currentWorkspaceId, "A1"); assert.equal(store.currentWorkspace, "/alpha/primary");
  store.setActiveWorkspace("A2");
  assert.equal(store.currentWorkspaceBinding?.active_workspace_id, "A1");
  store.resetDeviceBindingForHome(); await store.restoreLastProjectForHome();
  assert.equal(store.currentWorkspaceId, "A1"); assert.equal(workspaceFor("alpha"), "A1");
});

test("a confirmed catalog reorder updates the selected project's main directory immediately", async t => {
  const alpha = project("alpha", [
    { id: "main", device_id: "local", path: "/alpha/old" },
    { id: "next-main", device_id: "remote", path: "/alpha/new" },
  ]);
  let catalog = [alpha];
  const { store } = await appStore(t, { projects: async () => catalog });
  await store.loadProjects();
  assert.equal(store.selectProject(alpha), true);
  assert.equal(store.currentWorkspaceBinding?.active_workspace_id, "main");
  catalog = [{ ...alpha, workspaces: [alpha.workspaces[1], alpha.workspaces[0]] }];
  await store.loadProjects(undefined, true);
  assert.equal(store.currentProjectId, alpha.id);
  assert.equal(store.currentWorkspaceBinding?.active_workspace_id, "next-main");
  assert.equal(store.currentDeviceId, "remote");
  assert.equal(store.currentWorkspace, "/alpha/new");
});

test("creation reusing project P selects its submitted primary B over old A memory even after home reset", async (t) => {
  const reused = project("P", [
    { id: "B", device_id: "remote", path: "/new-primary" },
    { id: "A", device_id: "local", path: "/old-choice" },
  ]);
  const { store, workspaceFor } = await appStore(t, { rememberWorkspace: { P: "A" }, projects: async () => [reused] });
  store.rememberProjectPrimary(reused);
  store.resetDeviceBindingForHome();
  store.selectProject(reused, { preferPrimary: true });
  assert.equal(store.currentWorkspaceId, "B"); assert.equal(workspaceFor("P"), "B");
  store.resetDeviceBindingForHome(); await store.restoreLastProjectForHome();
  assert.equal(store.currentWorkspaceId, "B"); assert.equal(store.currentWorkspace, "/new-primary");
});

test("renaming a project uses its persisted main directory despite old manual directory memory", async (t) => {
  const alpha = project("alpha", [
    { id: "A1", device_id: "remote", path: "/alpha/primary" },
    { id: "A2", device_id: "local", path: "/alpha/manual" },
  ]);
  const { store, workspaceFor } = await appStore(t, { rememberWorkspace: { alpha: "A2" } });
  store.selectProject({ ...alpha, title: "Renamed" });
  assert.equal(store.currentWorkspaceId, "A1"); assert.equal(store.currentWorkspace, "/alpha/primary");
  assert.equal(workspaceFor("alpha"), "A2");
});

test("remembering another project's primary changes only its next-entry default, never the active project/session binding", async (t) => {
  const beta = project("beta", [{ id: "B1", device_id: "remote", path: "/beta/primary" }, { id: "B2", device_id: "local", path: "/beta/manual" }]);
  const alpha = project("alpha", [{ id: "session-ws", device_id: "remote", path: "/engine/session" }]);
  const { store, homeProject, workspaceFor, restoreProjectSession } = await appStore(t, {
    rememberWorkspace: { beta: "B2" }, persistedProjectId: alpha.id, projects: async () => [alpha, beta],
  });
  await restoreProjectSession({ id: "session", project_id: alpha.id, project_path: null,
    workspaces: alpha.workspaces, active_workspace_id: "session-ws" });
  assert.equal(store.currentWorkspaceBinding?.active_workspace_id, "session-ws");
  const before = { projectId: store.currentProjectId, binding: store.currentWorkspaceBinding,
    path: store.currentWorkspace, deviceId: store.currentDeviceId, version: store.workspaceChoiceVersion, pending: store.workspacePending };
  store.rememberProjectPrimary(beta);
  assert.equal(workspaceFor("beta"), "B1"); assert.equal(homeProject(), "alpha");
  assert.deepEqual({ projectId: store.currentProjectId, binding: store.currentWorkspaceBinding,
    path: store.currentWorkspace, deviceId: store.currentDeviceId, version: store.workspaceChoiceVersion, pending: store.workspacePending }, before);
  store.resetDeviceBindingForHome(); store.selectProject(beta);
  assert.equal(store.currentWorkspaceId, "B1"); assert.equal(store.currentWorkspace, "/beta/primary");
});

test("a remembered empty project stays selected without a binding; a missing project does not select another", async t => {
  const other = project("other", [{ id: "O1", device_id: "remote", path: "/other" }]);
  for (const persistedProjectId of [undefined, "deleted", "emptied"]) {
    await t.test(persistedProjectId ?? "no saved project", async fixture => {
      const { store } = await appStore(fixture, {
        persistedProjectId,
        projects: async () => [other, project("emptied", [])],
      });
      await store.restoreLastProjectForHome();
      const exists = persistedProjectId === "emptied";
      assert.equal(store.currentProjectId, exists ? "emptied" : null);
      assert.equal(store.isSessionIndependent, !exists);
      assert.equal(store.currentWorkspaceBinding, null);
    });
  }
});

test("a catalog failure keeps the standalone default and does not erase the memory", async (t) => {
  const failure = new Error("catalog unavailable");
  const log = t.mock.method(console, "error", () => {});
  const { store, homeProject } = await appStore(t, {
    persistedProjectId: "alpha",
    projects: async () => { throw failure; },
  });
  await store.restoreLastProjectForHome();
  assert.equal(log.mock.callCount(), 1);
  assert.equal(log.mock.calls[0]!.arguments[1], failure);
  assert.equal(store.currentProjectId, null);
  assert.equal(homeProject(), "alpha", "the memory survives a failed restore");
});

test("an explicit pick made while the catalog loads wins over the late restore", async (t) => {
  let release!: (items: api.ProjectItem[]) => void;
  const alpha = project("alpha", [{ id: "A1", device_id: "remote", path: "/alpha" }]);
  const beta = project("beta", [{ id: "B1", device_id: "local", path: "/beta" }]);
  const { store, values, homeProject } = await appStore(t, {
    persistedProjectId: "alpha",
    projects: () => new Promise(resolve => { release = resolve; }),
  });
  const restoring = store.restoreLastProjectForHome();
  store.selectProject(beta); // the user did not wait for the catalog
  release([alpha, beta]);
  await restoring;
  assert.equal(store.currentProjectId, "beta");
  assert.equal(store.currentWorkspace, "/beta");
  assert.equal(homeProject(), "beta", "the user's own pick updates this engine's memory");
  assert.equal(values.get("anywhere.selection.projectId"), "alpha", "the legacy preference is left intact");
});

test("entering a session cancels the pending home restore", async (t) => {
  let release!: (items: api.ProjectItem[]) => void;
  const alpha = project("alpha", [{ id: "A1", device_id: "remote", path: "/alpha" }]);
  const { store } = await appStore(t, {
    persistedProjectId: "alpha",
    projects: () => new Promise(resolve => { release = resolve; }),
  });
  const restoring = store.restoreLastProjectForHome();
  store.restoreSessionWorkspace({ id: "session", project_id: null, project_path: null, workspaces: [], active_workspace_id: "" });
  release([alpha]);
  await restoring;
  assert.equal(store.currentSessionId, "session");
  assert.equal(store.currentProjectId, null, "a session entry is not overridden by the home restore");
});

test("a signed-in identity change during the catalog read aborts the restore", async (t) => {
  let release!: (items: api.ProjectItem[]) => void;
  const alpha = project("alpha", [{ id: "A1", device_id: "remote", path: "/alpha" }]);
  const { store } = await appStore(t, {
    persistedProjectId: "alpha",
    projects: () => new Promise(resolve => { release = resolve; }),
  });
  const restoring = store.restoreLastProjectForHome();
  adoptUserScope("home-project-memory-next-owner");
  release([alpha]);
  await restoring;
  assert.equal(store.currentProjectId, null);
});

test("switching engines blocks an incompatible main directory and restores it when compatible again", async t => {
  const mixed = project("mixed", [
    { id: "a1", device_id: "local", path: "/local/a" },
    { id: "a2", device_id: "remote", path: "/shared/b" },
    { id: "a3", device_id: "ws", path: "/cloud/c" },
  ]);
  const wsOnly = project("ws-only", [{ id: "w1", device_id: "ws", path: "/cloud/only" }]);
  const { store, directory, local, remote, values } = await appStore(t, { projects: async () => [mixed, wsOnly] });
  assert.equal(store.selectProject(mixed), true);
  assert.equal(store.currentWorkspaceId, "a1");
  directory.select(remote.connection_id);
  assert.equal(store.currentProjectId, mixed.id);
  assert.equal(store.currentWorkspaceId, "");
  assert.equal(store.getDeviceWorkspace("local"), "");
  assert.equal(store.currentWorkspaceBinding, null);
  assert.equal(store.canSelectProject(mixed), false);
  directory.select(local.connection_id);
  assert.equal(store.currentWorkspace, "/local/a");
  assert.deepEqual(store.currentWorkspaceBinding?.workspaces.map(row => row.path), ["/local/a", "/shared/b"]);
  directory.select(remote.connection_id);
  assert.equal(store.selectProject(wsOnly), true);
  directory.select(local.connection_id);
  assert.equal(store.currentProjectId, wsOnly.id);
  assert.equal(store.currentWorkspace, "");
  assert.equal(store.currentDeviceId, "");
  assert.equal(store.getDeviceWorkspace("ws"), "");
  assert.equal(store.currentWorkspaceBinding, null);
  assert.equal(readLastHomeProject(remote), wsOnly.id);
  assert.equal(readLastHomeProject({ owner_user_id: "another-owner" }), "");
  directory.select(remote.connection_id);
  assert.equal(store.currentWorkspace, "/cloud/only");
  store.selectStandaloneDevice("remote");
  assert.equal(readLastHomeProject(local), "");
  assert.equal(values.has("anywhere.selection.projectId"), false);
});

test("a delayed shared project restore respects the new engine and cannot modify a bound session", async t => {
  let resolveProjects!: (items: api.ProjectItem[]) => void;
  const mixed = project("mixed", [{ id: "local", device_id: "local", path: "/a" }, { id: "http", device_id: "remote", path: "/b" }]);
  const { store, directory, local, remote, restoreProjectSession } = await appStore(t, {
    persistedProjectId: mixed.id,
    projects: () => new Promise(resolve => { resolveProjects = resolve; }),
  });
  const pending = store.restoreLastProjectForHome();
  directory.select(remote.connection_id);
  resolveProjects([mixed]);
  await pending;
  assert.equal(store.currentProjectId, mixed.id);
  assert.equal(store.currentWorkspaceBinding, null);
  assert.equal(store.currentWorkspace, "");
  await restoreProjectSession({ id: "existing", project_id: mixed.id, project_path: null,
    workspaces: [{ id: "http", device_id: "remote", path: "/b" }], active_workspace_id: "http" });
  directory.select(local.connection_id);
  assert.equal(store.currentSessionId, "existing");
  assert.deepEqual(store.workspaceChoices.map(row => row.id), ["http"]);
  assert.equal(store.currentWorkspace, "/b");
  assert.equal(store.currentProjectId, mixed.id);
});
