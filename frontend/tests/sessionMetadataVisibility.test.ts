import assert from "node:assert/strict";
import test from "node:test";
import { watch } from "vue";
import * as api from "../src/api";
import { adoptUserScope } from "../src/utils/userScope";
import { engineDirectory, activeEngineSession, routeEngineSession } from "../src/services/engineSelection";
import { createEngineDirectoryState } from "../src/stores/engineDirectory";
import { sessionsCache, projectsCache, projectCatalogFor, useSidebarProjectGroups } from "../src/caches/resources";
import { sessionProjectScope } from "../src/services/projectScope";
import { filterSessionMetadata, loadSessionMetadata, sessionEngineLabel, sessionEngineFilterOptions } from "../src/caches/sessionMetadata";
import type { EngineConnectionDTO } from "../../contracts/engine-connections";
const connection = (id: string): EngineConnectionDTO => ({ connection_id: id, owner_user_id: "history-owner", name: id, kind: id === "a" ? "builtin_local" : "manual_remote", endpoint: id === "a" ? "http://127.0.0.1" : "https://remote.fixture.invalid", product_id: "p", connection_revision: "1", product_auth_version: "1", product_key_version: "1", state: "active", credential_configured: true, configuration_sharing_allowed: false, created_at: "", updated_at: "" });
const row = (id: string, patch: Record<string, unknown> = {}): api.SessionItem => ({ id, agent_id: "m", title: null, group_name: null, project_path: null, pinned: 0, archived: 0, created_at: "", updated_at: "", binding_state: "legacy_unresolved", connection_id: null, product_id: null, engine_session_id: null, ...patch });
const bound = (id: string, engine: string) => row(id, { binding_state: "bound", connection_id: engine, product_id: "p", engine_session_id: "same-engine-id" });
// Synthetic opaque continuations keep fixture work out of the real cache operation counter.
function page(items: api.SessionItem[], cursor?: string, limit = 200, catalog_version = "stable") {
  const start = Number(cursor ?? 0), end = start + limit;
  return { items: items.slice(start, end) as never, has_more: end < items.length,
    next_cursor: end < items.length ? String(end) : null, catalog_version };
}
async function context() {
  adoptUserScope(`reset-${Math.random()}`); adoptUserScope("history-owner");
  const directory = createEngineDirectoryState("history-owner", "window", { list: async () => ({ connections: [connection("a"), connection("b")] }) });
  await directory.load(); engineDirectory.value = directory; return directory;
}
test("large history publishes its first page before completion and never truncates at 5000", async () => {
  await context(); const original = api.sessions.listCursor;
  const all = Array.from({ length: 5201 }, (_, i) => bound(`history-${i}`, "a"));
  const published: number[] = [];
  const cursors: Array<string | undefined> = [];
  api.sessions.listCursor = async ({ cursor, limit }) => { cursors.push(cursor); return page(all, cursor, limit); };
  try {
    const result = await loadSessionMetadata(false, items => published.push(items.length));
    assert.deepEqual(published, [200]); assert.equal(result.length, 5201);
    assert.deepEqual(result.map(item => item.id), all.map(item => item.id));
    assert.deepEqual(cursors, [undefined, ...Array.from({ length: 26 }, (_, n) => String((n + 1) * 200))]);
  } finally { api.sessions.listCursor = original; }
});
test("session catalog stops on the first complete page and refuses stalled continuations", async t => {
  const list = t.mock.method(api.sessions, "listCursor", async () => page([bound("only", "a")]));
  await context();
  assert.deepEqual((await loadSessionMetadata(false)).map(item => item.id), ["only"]);
  assert.equal(list.mock.callCount(), 1);
  for (const items of [[], [bound("loop", "a")]]) {
    await context();
    list.mock.resetCalls();
    list.mock.mockImplementation(async () => ({ ...page(items), has_more: true, next_cursor: "same" }));
    await assert.rejects(loadSessionMetadata(false), /Incomplete session catalog cursor page/);
    assert.equal(list.mock.callCount(), items.length ? 2 : 1);
  }
});
test("real sessionsCache publishes first/final snapshots only and reconciles large catalogs in linear work", async () => {
  const original = api.sessions.listCursor;
  const counts: Array<{ size: number; idReads: number }> = [];
  try {
    for (const size of [5000, 10000, 20000]) {
      await context(); sessionsCache.clear(); let idReads = 0;
      const all = Array.from({ length: size }, (_, i) => {
        const item = bound(`scale-${i}`, "a");
        Object.defineProperty(item, "id", { enumerable: true, get() { idReads++; return `scale-${i}`; } });
        return item;
      });
      let release!: () => void, secondPageStarted!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      const secondPage = new Promise<void>(resolve => { secondPageStarted = resolve; });
      api.sessions.listCursor = async ({ cursor, limit }) => {
        if (cursor === "200") { secondPageStarted(); await gate; }
        return page(all, cursor, limit, `scale-${size}`);
      };
      const published: number[] = [];
      const stop = watch(sessionsCache.items, items => { published.push(items.length); }, { flush: "sync" });
      try {
        const pending = sessionsCache.get(true); await secondPage;
        assert.equal(sessionsCache.items.value.length, 200, "first page is visible while remaining pages are blocked");
        assert.equal(sessionsCache.loading.value, true); release(); await pending;
        const operations = idReads; counts.push({ size, idReads: operations });
        assert.deepEqual(published, [200, size]); assert.equal(sessionsCache.items.value.length, size);
        assert.ok(operations <= size * 2, `${size} rows performed ${operations} ID reads; real cache reconciliation must stay linear`);
        assert.equal(sessionsCache.items.value.at(-1)?.id, `scale-${size - 1}`);
      } finally { release(); stop(); sessionsCache.clear(); }
    }
    for (let i = 1; i < counts.length; i++) assert.ok(counts[i].idReads <= counts[i - 1].idReads * 2, "doubling history must not quadruple reconciliation work");
    console.info("sessionsCache catalog operation counts:", counts);
  } finally { api.sessions.listCursor = original; }
});
test("unchanged owner revision avoids retransfers; another client's metadata write refreshes the snapshot", async () => {
  await context(); const original = api.sessions.listCursor, probe = api.sessions.catalogVersion;
  let revision = "v1", calls = 0;
  api.sessions.catalogVersion = async () => ({ catalog_version: revision });
  api.sessions.listCursor = async () => { calls++; return page([bound(revision, "a")], undefined, 200, revision); };
  try {
    assert.equal((await loadSessionMetadata(false))[0].id, "v1");
    for (let i = 0; i < 5; i++) await loadSessionMetadata(false);
    assert.equal(calls, 1); revision = "v2";
    assert.equal((await loadSessionMetadata(false))[0].id, "v2"); assert.equal(calls, 2);
  } finally { api.sessions.listCursor = original; api.sessions.catalogVersion = probe; }
});
test("a catalog mutation during cursor pagination restarts instead of keeping a skipped row", async () => {
  await context(); const original = api.sessions.listCursor; const cursors: Array<string | undefined> = [];
  api.sessions.listCursor = async ({ cursor }) => {
    cursors.push(cursor);
    if (cursors.length === 1) return { items: [bound("old", "a")] as never, has_more: true, next_cursor: "tail", catalog_version: "old" };
    return { items: [bound(cursor ? "tail" : "new", "a")] as never, has_more: false, next_cursor: null, catalog_version: "new" };
  };
  try { assert.deepEqual((await loadSessionMetadata(false)).map(item => item.id), ["new"]); assert.deepEqual(cursors, [undefined, "tail", undefined]); }
  finally { api.sessions.listCursor = original; }
});
test("another window's archive is confirmed with targeted metadata before retiring the active binding", async () => {
  await context();
  const originalList = api.sessions.listCursor, originalMetadata = api.sessions.metadata, originalVersion = api.sessions.catalogVersion;
  const current = bound("open", "a"); activeEngineSession.value = current as never;
  let archived = false, calls = 0;
  api.sessions.listCursor = async () => page([]);
  api.sessions.catalogVersion = async () => ({ catalog_version: "stable" });
  api.sessions.metadata = async id => { calls++; assert.equal(id, "open"); return { item: { ...current, archived: archived ? 1 : 0 } } as never; };
  try {
    await loadSessionMetadata(false);
    assert.equal(activeEngineSession.value?.archived, 0, "catalog absence alone cannot retire chat");
    archived = true; await loadSessionMetadata(false);
    assert.equal(activeEngineSession.value?.archived, 1); assert.equal(routeEngineSession("open"), null);
    assert.equal(calls, 2, "even a reused catalog snapshot validates an active missing record");
  } finally { activeEngineSession.value = null; api.sessions.listCursor = originalList; api.sessions.metadata = originalMetadata; api.sessions.catalogVersion = originalVersion; }
});

test("sidebar grouping never drops retained legacy metadata whose original project is absent from the current registry", () => {
  const previousSessions = sessionsCache.items.value, previousProjects = projectsCache.items.value;
  try {
    sessionsCache.set([row("old-project-a", { project_id: "missing-a" }), row("old-project-b", { project_id: "missing-b" }), row("unassigned"), row("old-project-a-older", { project_id: "missing-a" }), row("known-project", { project_id: "known" })]);
    projectsCache.set([{ id: "known", title: "fixture project", workspaces: [] }] as never);
    const groups = useSidebarProjectGroups().value;
    assert.deepEqual(groups.flatMap(group => group.sessions.map(s => s.id)).sort(), ["known-project", "old-project-a", "old-project-a-older", "old-project-b", "unassigned"]);
    assert.deepEqual(groups.find(group => !group.project)?.sessions.map(item => item.id),
      ["old-project-a", "old-project-b", "unassigned", "old-project-a-older"], "ungrouped history preserves cache activity order across missing projects");
    assert.equal(new Set(groups.map(group => group.key)).size, groups.length);
    assert.equal(groups.find(group => group.key === "known")?.project?.id, "known");
  } finally { sessionsCache.set(previousSessions); projectsCache.set(previousProjects); }
});
test("owner metadata retains every valid bound tuple and unresolved history, independent of engine directory", async () => {
  await context();
  const missing = bound("missing", "removed");
  const items = [row("legacy"), bound("a", "a"), bound("b", "b"), missing,
    row("foreign", { owner_user_id: "other" }), row("bad-legacy", { connection_id: "b" }),
    { ...bound("incomplete", "b"), engine_session_id: null }];
  const visible = filterSessionMetadata(items, "history-owner");
  assert.deepEqual(visible.map(s => s.id), ["legacy", "a", "b", "missing"]);
  assert.equal(sessionEngineLabel(visible[1]), "a");
  assert.equal(sessionEngineLabel(visible[2]), "b");
  assert.match(sessionEngineLabel(missing), /removed/);
  assert.match(sessionEngineLabel({ ...visible[1], product_id: "unmatched" }), /不可用|Unavailable/);
  assert.deepEqual(sessionEngineFilterOptions(visible).map(option => option.id).sort(), ["a", "b", "removed"]);
});
test("normal and archived cursor reads both aggregate without an explicit connection", async () => {
  await context(); const original = api.sessions.listCursor; const calls: unknown[] = [];
  api.sessions.listCursor = async params => {
    calls.push(params);
    const archived = params.archived ? 1 : 0;
    return page([row("legacy", { archived }), { ...bound("a", "a"), archived }, { ...bound("b", "b"), archived }], params.cursor, 2);
  };
  try {
    for (const archived of [false, true]) {
      const result = await loadSessionMetadata(archived);
      assert.deepEqual(result.map(s => s.id), ["legacy", "a", "b"]);
      assert.deepEqual(result.map(s => s.archived), Array(3).fill(Number(archived)));
      assert.deepEqual(calls.slice(-2), [{ limit: 200, archived }, { limit: 200, archived, cursor: "2" }]);
    }
  } finally { api.sessions.listCursor = original; }
});
test("home and bound sessions share one owner project request and a late old account read cannot overwrite it", async t => {
  const directory = await context();
  const project = (title: string, owner_user_id = "history-owner"): api.ProjectItem => ({ id: "same-id", title, owner_user_id, sort_order: 0, workspaces: [], created_at: "", updated_at: "" });
  const replies: Array<(value: { items: api.ProjectItem[] }) => void> = [];
  t.mock.method(api.projects, "list", (...args: unknown[]) => {
    assert.deepEqual(args, []);
    return new Promise(resolve => { replies.push(resolve); });
  });
  projectsCache.set([project("previous")]);
  const home = projectsCache.get(true);
  directory.select("b");
  activeEngineSession.value = bound("old-session", "a") as never;
  const boundScope = sessionProjectScope("old-session");
  assert.deepEqual(boundScope, { owner_user_id: "history-owner" });
  const catalog = projectCatalogFor(boundScope)!;
  const chat = catalog.get(true);
  assert.equal(projectsCache.items.value[0].title, "previous");
  assert.equal(replies.length, 1);
  replies[0]({ items: [project("shared"), project("foreign", "other")] });
  assert.equal((await home)[0].title, "shared");
  assert.deepEqual(await chat, await home);

  const oldRead = assert.rejects(projectsCache.get(true), { name: "AbortError" });
  adoptUserScope("other");
  assert.deepEqual(projectsCache.items.value, []);
  const fresh = projectsCache.get();
  replies[2]({ items: [project("new account", "other")] });
  await fresh;
  replies[1]({ items: [project("late response")] });
  await oldRead;
  await assert.rejects(catalog.get(true), { name: "AbortError" });
  assert.equal(projectsCache.items.value[0].title, "new account");
});

test("project CRUD omits the obsolete connection query on every read and write", async t => {
  const previousWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: { location: { origin: "http://project.fixture" } } });
  t.after(() => {
    if (previousWindow) Object.defineProperty(globalThis, "window", previousWindow);
    else delete (globalThis as Record<string, unknown>).window;
  });
  const requests: Array<[string, string]> = [];
  t.mock.method(globalThis, "fetch", async (input: string, init?: RequestInit) => {
    const url = new URL(input, "http://project.fixture");
    assert.equal(url.searchParams.has("connection_id"), false);
    requests.push([init?.method ?? "GET", url.pathname]);
    return Response.json({ items: [] });
  });
  const workspace = { device_id: "local", path: "/fixture" };
  await api.projects.list();
  await api.projects.create({ title: "fixture", workspaces: [workspace] });
  await api.projects.update("sample", { title: "renamed" });
  await api.projects.remove("sample");
  await api.projects.addWorkspace("sample", workspace);
  await api.projects.updateWorkspace("sample", "ws", { name: "renamed" });
  await api.projects.removeWorkspace("sample", "ws");
  assert.deepEqual(requests, [
    ["GET", "/api/projects"], ["POST", "/api/projects"],
    ["PATCH", "/api/projects/sample"], ["DELETE", "/api/projects/sample"],
    ["POST", "/api/projects/sample/workspaces"], ["PATCH", "/api/projects/sample/workspaces/ws"],
    ["DELETE", "/api/projects/sample/workspaces/ws"],
  ]);
});

test("changing the displayed engine leaves a paginating owner catalog intact", async t => {
  const directory = await context();
  let release!: (value: ReturnType<typeof page>) => void;
  t.mock.method(api.sessions, "listCursor", ({ cursor }: { cursor?: string }) => cursor
    ? new Promise(resolve => { release = resolve; })
    : Promise.resolve(page([bound("a", "a"), bound("b", "b")], undefined, 1)));
  const pending = sessionsCache.get(true);
  await Promise.resolve();
  assert.deepEqual(sessionsCache.items.value.map(item => item.id), ["a"]);
  directory.select("b"); directory.select("a");
  release(page([bound("a", "a"), bound("b", "b")], "1", 1));
  assert.deepEqual((await pending).map(item => item.id), ["a", "b"]);
});

test("late active and archived metadata cannot cross an A to B to A account round trip", async () => {
  for (const archived of [false, true]) {
    await context(); const original = api.sessions.listCursor; let release!: (value: ReturnType<typeof page>) => void;
    api.sessions.listCursor = () => new Promise(resolve => { release = resolve; });
    try {
      const pending = loadSessionMetadata(archived);
      adoptUserScope("other-owner"); adoptUserScope("history-owner");
      release(page([row("legacy", { archived: Number(archived) })]));
      await assert.rejects(pending, { name: "AbortError" });
    } finally { api.sessions.listCursor = original; }
  }
});
