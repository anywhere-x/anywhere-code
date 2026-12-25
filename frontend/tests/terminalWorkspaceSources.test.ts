import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as Vue from "vue";
import { createListCache } from "../src/utils/listCache";
import { adoptUserScope, clearUserScope, onUserScopeReset, userScopeVersion } from "../src/utils/userScope";
import { t as translate } from "../src/composables/useLocale";
import type { ProjectItem, ProjectWorkspace, WorkspaceEntry } from "../src/api";

const require = createRequire(import.meta.url);
const ts = require("typescript") as typeof import("typescript");
const { parse } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const { transformSync } = require("esbuild") as typeof import("esbuild");
const script = parse(readFileSync(new URL("../src/views/ChatView.vue", import.meta.url), "utf8")).descriptor.scriptSetup!.content;
const ast = ts.createSourceFile("ChatView.ts", script, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
// Execute the page's actual project-source state, controller, watcher and computed projections.
// Only the outside catalog/identity/lifetime are supplied by this fixture; no filtering logic is copied.
const directoryState = new Set([
  "sessionProjectCatalog", "projectCatalogReady", "projectCatalogError",
  "projectWorkspacesLoading", "projectWorkspacesError", "terminalWorkspaces",
]);
const statements = ast.statements.filter(statement => {
  if (ts.isVariableStatement(statement)) return statement.declarationList.declarations.some(declaration =>
    ts.isIdentifier(declaration.name) && directoryState.has(declaration.name.text));
  if (ts.isFunctionDeclaration(statement)) return statement.name?.text === "loadSessionProjectWorkspaces";
  if (!ts.isExpressionStatement(statement) || !ts.isCallExpression(statement.expression)) return false;
  const call = statement.expression, source = call.arguments[0];
  return ts.isIdentifier(call.expression) && call.expression.text === "watch"
    && source && ts.isArrayLiteralExpression(source)
    && source.elements.some(element => ts.isIdentifier(element) && element.text === "sessionProjectCatalog");
});
const code = transformSync(statements.map(statement => statement.getText(ast)).join("\n"), { loader: "ts", format: "cjs" }).code;
const install = new Function("ref", "computed", "watch", "store", "bindingLoading", "userScopeVersion", "t", "sendViewAlive",
  `${code}\nreturn {load:loadSessionProjectWorkspaces,items:terminalWorkspaces,loading:projectWorkspacesLoading,error:projectWorkspacesError,retire:()=>{sendViewAlive=false;}};`);
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
async function flush() { for (let index = 0; index < 12; index++) { await Promise.resolve(); await Vue.nextTick(); } }
type Directory = Pick<ProjectWorkspace, "id" | "device_id" | "path"> & Partial<Pick<ProjectWorkspace, "name">>;
function project(id: string, workspaces: Directory[]): ProjectItem {
  const stamp = "2026-11-15T00:00:00Z";
  return { id, owner_user_id: "terminal-source-fixture", title: `Project ${id}`, sort_order: 0, created_at: stamp, updated_at: stamp,
    workspaces: workspaces.map((workspace, index) => ({ ...workspace, name: workspace.name ?? workspace.id,
      project_id: id, sort_order: index, created_at: stamp, updated_at: stamp })),
  };
}
const projects = () => [
  project("a", [{id: "a1", name: "One", device_id: "local", path: "/one"}, {id: "a2", name: "Two", device_id: "remote", path: "/two"}]),
  project("b", [{id: "b1", device_id: "other", path: "/three"}]),
];
let serial = 0;
function fixture(context: test.TestContext, projectId: string | null = "a") {
  adoptUserScope(`terminal-source-owner-${++serial}`);
  const requests: Array<ReturnType<typeof deferred<ProjectItem[]>>> = [];
  const cache = createListCache<ProjectItem>("terminal-source-tests", () => {
    const request = deferred<ProjectItem[]>(); requests.push(request); return request.promise;
  });
  // Match projectsCache's public owner-reset lifecycle while retaining the actual ListCache state machine.
  const stopOwnerReset = onUserScopeReset(() => cache.clear());
  const gets: boolean[] = [];
  const catalog = { ...cache, get(force = false) { gets.push(force); return cache.get(force); } };
  const store = Vue.reactive({
    currentSessionId: "session", currentProjectId: projectId, currentWorkspace: "/not-a-catalog",
    sessionWorkspaces: [] as WorkspaceEntry[],
    sessionProjectCatalog: Vue.shallowRef(catalog),
    get sessionWorkspaceProject(): ProjectItem | undefined {
      return this.sessionProjectCatalog.items.value.find(item => item.id === this.currentProjectId);
    },
    get workspaceChoices(): WorkspaceEntry[] {
      return this.currentProjectId ? this.sessionWorkspaceProject?.workspaces ?? [] : this.sessionWorkspaces;
    },
  });
  const bindingLoading = Vue.ref(false), scope = Vue.effectScope();
  const api = scope.run(() => install(Vue.ref, Vue.computed, Vue.watch, store, bindingLoading, userScopeVersion, translate, true))!;
  const retire = () => { api.retire(); scope.stop(); };
  context.after(() => { retire(); stopOwnerReset(); clearUserScope(); });
  return { api, store, cache, requests, gets, bindingLoading, retire };
}

test("真实 ChatView 目录来源：项目提供全部 workspaces 及隐含 device，不以当前 cwd 拼造清单", async context => {
  const f = fixture(context);
  assert.equal(f.api.loading.value, true); assert.deepEqual(f.api.items.value, []);
  f.requests[0]!.resolve(projects()); await flush();
  assert.equal(f.api.loading.value, false); assert.equal(f.api.error.value, "");
  assert.deepEqual(f.api.items.value, [
    {id: "a1", name: "One", device_id: "local", path: "/one"},
    {id: "a2", name: "Two", device_id: "remote", path: "/two"},
  ]);
  f.store.currentWorkspace = "/a-different-active-cwd";
  assert.deepEqual(f.api.items.value.map((item: Directory) => item.path), ["/one", "/two"]);
});

test("项目切换晚回执不能覆盖新项目目录或制造旧错误，使用实际 ListCache generation 围栏", async context => {
  const f = fixture(context);
  f.cache.invalidate();
  f.store.currentProjectId = "b";
  await Vue.nextTick();
  assert.equal(f.requests.length, 2); assert.equal(f.api.loading.value, true);
  f.requests[1]!.resolve(projects()); await flush();
  assert.deepEqual(f.api.items.value.map((item: Directory) => item.id), ["b1"]);
  f.requests[0]!.resolve([project("a", [{id: "obsolete", device_id: "old", path: "/obsolete"}])]); await flush();
  assert.equal(f.api.error.value, ""); assert.equal(f.api.loading.value, false);
  assert.deepEqual(f.api.items.value.map((item: Directory) => item.id), ["b1"]);
  f.store.currentProjectId = "a"; await flush();
  assert.deepEqual(f.api.items.value.map((item: Directory) => item.id), ["a1", "a2"]);
});

test("loading/error/force retry 与缺失项目均有真实状态，未就绪时不伪造可选 cwd", async context => {
  const logged: unknown[][] = [];
  context.mock.method(console, "error", (...args: unknown[]) => { logged.push(args); });
  const f = fixture(context);
  assert.equal(f.api.loading.value, true); assert.deepEqual(f.api.items.value, []);
  f.requests[0]!.reject(new Error("fixture offline")); await flush();
  assert.equal(logged.length, 1); assert.match(String(logged[0]![0]), /terminal-source-tests/);
  assert.match(f.api.error.value, /fixture offline/); assert.equal(f.api.loading.value, false);
  assert.deepEqual(f.api.items.value, []);
  const retry = f.api.load(true);
  assert.equal(f.gets.at(-1), true); assert.equal(f.api.loading.value, true); assert.equal(f.api.error.value, "");
  f.requests[1]!.resolve(projects()); await retry; await flush();
  assert.equal(f.api.loading.value, false); assert.equal(f.api.error.value, "");
  assert.deepEqual(f.api.items.value.map((item: Directory) => item.id), ["a1", "a2"]);
  f.store.currentProjectId = "missing-project"; await flush();
  assert.ok(f.api.error.value); assert.equal(f.api.loading.value, false); assert.deepEqual(f.api.items.value, []);
});

test("standalone 仅提供完整 session bindings，绑定加载期间不展示旧目录，也不请求项目目录", async context => {
  const f = fixture(context, null);
  f.store.sessionWorkspaces = [
    {id: "local", name: "Session local", device_id: "local", path: "/session-local"},
    {id: "remote", name: "Session remote", device_id: "remote", path: "/session-remote"},
    {path: "/incomplete"}, {id: "missing-device", path: "/bad"},
  ];
  assert.deepEqual(f.api.items.value.map((item: Directory) => [item.id, item.device_id, item.path]),
    [["local", "local", "/session-local"], ["remote", "remote", "/session-remote"]]);
  assert.equal(f.requests.length, 0); assert.equal(f.api.error.value, "");
  f.bindingLoading.value = true;
  assert.equal(f.api.loading.value, true); assert.deepEqual(f.api.items.value, []);
  f.bindingLoading.value = false;
  assert.equal(f.api.items.value.length, 2);
});

test("owner reset 清理目录请求，新账号同 projectId 的目录不被旧回执或旧错误污染", async context => {
  const f = fixture(context);
  clearUserScope(); adoptUserScope("terminal-source-next-owner");
  const next = f.api.load(true);
  assert.equal(f.requests.length, 2);
  f.requests[1]!.resolve([project("a", [{id: "new-owner", device_id: "new-device", path: "/new-owner"}])]);
  await next; await flush();
  f.requests[0]!.resolve([project("a", [{id: "private-old", device_id: "old-device", path: "/private-old"}])]); await flush();
  assert.equal(f.api.error.value, ""); assert.equal(f.api.loading.value, false);
  assert.deepEqual(f.api.items.value.map((item: Directory) => item.id), ["new-owner"]);
});

test("view retire 后晚到的项目回执不再更新局部目录 ready/error 状态", async context => {
  const f = fixture(context);
  const before = { loading: f.api.loading.value, error: f.api.error.value, items: f.api.items.value };
  f.retire();
  f.requests[0]!.resolve(projects()); await flush();
  assert.equal(f.cache.items.value.length, 2, "the shared read-only catalog may still finish for other consumers");
  assert.equal(f.api.loading.value, before.loading); assert.equal(f.api.error.value, before.error);
  assert.deepEqual(f.api.items.value, before.items);
});
