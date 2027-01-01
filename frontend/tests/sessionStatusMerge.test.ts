import { installEngineContextFixture } from './fixtures/engineContext';
import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import * as Pinia from "pinia";
import * as Vue from "vue";
import { mergeSessionStatuses, sessionDotState } from "../src/composables/useSessionStatus";
import type { ObservationSnapshot, SessionStatusSummary } from "@anywhere-x/engine-sdk";
import type { SessionItem, SessionStatusItem } from "../src/api";
import { sessionAttention, mergeSessionMetadata, sessionRunIconState } from "../src/utils/sessionStatus";
import { sessionActivityAt, sortSessionsByActivity } from "../src/utils/sessionActivity";
const session = (id = "s"): SessionItem => ({ id, binding_state: "bound", connection_id: "fixture-engine", deployment_id: "fixture-deployment", product_id: "fixture-product", engine_session_id: `engine-${id}`, agent_id: "m", title: "session", group_name: null, project_path: null, pinned: 0, archived: 0, created_at: "now", updated_at: "now" });
function status(rev = 1, run: string | null = null, overrides: Partial<SessionStatusSummary> = {}): SessionStatusItem & { result: "ok" } {
  const summary: SessionStatusSummary = {
    rev, agent_rev: rev, working: run === null, last_activity_at: null,
    last_outcome: run ? "completed" : null,
    last_completed: run ? { run_id: run, ended_at: 100, outcome: "completed" } : null,
    attention: [], ...overrides,
  };
  return { id: "s", session_id: "s", main_agent_id: "m", result: "ok", lifecycle: "active",
    activity: summary.working ? "running" : "idle", pending_block_count: summary.attention.length,
    summary, last_read_completed_run_id: null, last_read_completed_rev: 0 };
}
function statusSnapshot(summary: SessionStatusSummary): ObservationSnapshot {
  return {
    rev: summary.rev, session_id: "s", main_agent_id: "m", agent_id: "m", lifecycle: "active",
    activity: summary.working ? "running" : "idle", status_summary: summary,
    agents: [{ agent_id: "m", rev: summary.agent_rev, status: "idle", suspended: false,
      stage: null, tool_sources: [], inherited_subagents: [], context_usage: null }],
    subagents: [], subagents_rev: 0, queued_inputs: [], pending_blocks: [],
  };
}
test("the leading run icon follows current engine documents without mistaking idle or failure for completion", () => {
  const fresh = session();
  assert.equal(sessionRunIconState(fresh), "unknown");
  const running = mergeSessionStatuses([fresh], [status()]).items[0];
  assert.equal(sessionRunIconState(running), "running");
  const completed = mergeSessionStatuses([running], [status(2, "done")]).items[0];
  assert.equal(sessionRunIconState(completed), "completed");
  assert.equal(sessionRunIconState({ ...completed, unread: 0 }), "completed");
  const docs = completed.engine_status!;
  const summary = docs.summary!;
  const withOutcome = (last_outcome: "failed" | "interrupted" | null): SessionItem => ({ ...completed,
    engine_status: { ...docs, summary: { ...summary, last_outcome } } });
  assert.equal(sessionRunIconState(withOutcome("failed")), "failed");
  assert.equal(sessionRunIconState(withOutcome("interrupted")), "stopped");
  const failed = mergeSessionStatuses([completed], [status(3, "done", { last_outcome: "failed" })]);
  assert.equal(sessionRunIconState(failed.items[0]), "failed");
  assert.equal(failed.items[0].unread, completed.unread);
  assert.deepEqual(failed.notifications, []);
  assert.equal(sessionRunIconState(withOutcome(null)), "idle");
  const waiting = mergeSessionStatuses([completed], [status(3, null, { attention: [{ agent_id: "m", block_id: "approval", kind: "approval" }] })]).items[0];
  assert.equal(sessionRunIconState(waiting), "waiting", "current attention wins over the last completion");
  assert.equal(sessionRunIconState({ ...waiting, engine_status: { ...waiting.engine_status, availability: "unavailable" } }), "unavailable");
});

test("declared child work keeps the session running after the main Run completes", () => {
  const update = { ...status(4, "main-finished", { working: true }), pending_block_count: 1 };
  const result = mergeSessionStatuses([session()], [update]);
  assert.equal(sessionRunIconState(result.items[0]), "running");
  assert.deepEqual(result.notifications, []);
});

const activity = (day: number) => `2026-11-${String(day).padStart(2, "0")}T12:00:00.000Z`;
const activeSession = (id: string, day: number, pinned = 0): SessionItem => ({ ...session(id), updated_at: activity(day), last_activity_at: activity(day), pinned });

// Use the real store and dependencies while isolating browser-only router initialization,
// following the existing component tests' esbuild loader pattern.
async function appStoreForPinTest() {
  const { transformSync } = createRequire(import.meta.url)("esbuild") as typeof import("esbuild");
  const testRouter = { currentRoute: Vue.ref({ name: "home", params: {} as Record<string, string> }), navigations: [] as unknown[],
    async replace(target: unknown) { this.navigations.push(target); this.currentRoute.value = { name: "home", params: {} }; } };
  const modules: Record<string, unknown> = {
    pinia: Pinia,
    vue: Vue,
    "../services/engineSelection": await import("../src/services/engineSelection"),
    "../api": await import("../src/api"),
    "../router": { router: testRouter },
    "../utils/batchResults": await import("../src/utils/batchResults"),
    "../utils/userScope": await import("../src/utils/userScope"),
    "../utils/appStorage": await import("../src/utils/appStorage"),
    "../caches/resources": await import("../src/caches/resources"),
    "../utils/sessionActivity": await import("../src/utils/sessionActivity"),
    "../caches/devices": await import("../src/caches/devices"),
    "../utils/workspaceBinding": await import("../src/utils/workspaceBinding"),
    "../utils/workspaceSelection": await import("../src/utils/workspaceSelection"),
    "../utils/projectMemory": await import("../src/utils/projectMemory"),
    "../services/projectScope": await import("../src/services/projectScope"),
  };
  const source = readFileSync(new URL("../src/stores/app.ts", import.meta.url), "utf8");
  const compiled = transformSync(source, { loader: "ts", format: "cjs" });
  const module = { exports: {} as typeof import("../src/stores/app") };
  new Function("require", "module", "exports", compiled.code)((name: string) => {
    assert.ok(name in modules, `Unexpected store dependency: ${name}`);
    return modules[name];
  }, module, module.exports);
  const previousPinia = Pinia.getActivePinia();
  const pinia = Pinia.createPinia();
  const store = module.exports.useAppStore(pinia);
  return { store, router: testRouter, dispose() { Pinia.disposePinia(pinia); Pinia.setActivePinia(previousPinia); } };
}

test("store pin and unpin move an older session without changing activity time", async () => {
  const { sessionsCache } = await import("../src/caches/resources");
  const { sessions } = await import("../src/api");
  const saved = sessionsCache.items.value, original = sessions.update;
  const { store, dispose } = await appStoreForPinTest();
  const calls: Array<{ id: string; pinned?: number }> = [];
  sessions.update = async (id, data) => { calls.push({ id, pinned: data.pinned }); return {} as Awaited<ReturnType<typeof original>>; };
  try {
    sessionsCache.set([activeSession("newest", 14), activeSession("middle", 12), activeSession("s", 10)]);
    const times = () => Object.fromEntries(sessionsCache.items.value.map(item => [item.id, [item.last_activity_at, item.updated_at]]));
    const before = times();
    await store.updateSession("s", { pinned: 1 });
    assert.deepEqual(sessionsCache.items.value.map(item => item.id), ["s", "newest", "middle"]);
    assert.equal(sessionsCache.items.value[0].pinned, 1);
    assert.deepEqual(times(), before);
    await store.updateSession("s", { pinned: 0 });
    assert.deepEqual(sessionsCache.items.value.map(item => item.id), ["newest", "middle", "s"]);
    assert.equal(sessionsCache.items.value[2].pinned, 0);
    assert.deepEqual(times(), before);
    assert.deepEqual(calls, [{ id: "s", pinned: 1 }, { id: "s", pinned: 0 }]);
  } finally { sessions.update = original; dispose(); sessionsCache.set(saved); }
});

test("store pin preserves activity merged while awaiting API and fences metadata started before the write", async () => {
  const { sessionsCache } = await import("../src/caches/resources");
  const { sessions } = await import("../src/api");
  const saved = sessionsCache.items.value, originalUpdate = sessions.update, originalList = sessions.listCursor;
  const restoreEngine = await installEngineContextFixture();
  const { store, dispose } = await appStoreForPinTest();
  let finishUpdate!: (value: Awaited<ReturnType<typeof originalUpdate>>) => void;
  let finishMetadata!: (value: Awaited<ReturnType<typeof originalList>>) => void;
  let metadataStarted!: () => void;
  const started = new Promise<void>(resolve => { metadataStarted = resolve; });
  sessions.update = () => new Promise(resolve => { finishUpdate = resolve; });
  sessions.listCursor = () => new Promise(resolve => { finishMetadata = resolve; metadataStarted(); });
  try {
    sessionsCache.set([activeSession("newest", 14), activeSession("middle", 12), activeSession("s", 10)]);
    const metadata = sessionsCache.get(true);
    const rejectedMetadata = assert.rejects(metadata, { name: "AbortError" });
    await started;
    const pin = store.updateSession("s", { pinned: 1 });
    sessionsCache.patch(items => mergeSessionStatuses(items, [{ ...status(8), updated_at: activity(13) }]).items);
    assert.deepEqual(sessionsCache.items.value.map(item => item.id), ["newest", "s", "middle"]);
    assert.equal(sessionsCache.items.value[1].pinned, 0, "pin awaits server confirmation");
    finishUpdate({} as Awaited<ReturnType<typeof originalUpdate>>);
    await pin;
    const pinned = sessionsCache.items.value;
    assert.deepEqual(pinned.map(item => item.id), ["s", "newest", "middle"]);
    assert.equal(pinned[0].pinned, 1);
    assert.equal(pinned[0].last_activity_at, activity(13));
    assert.equal(pinned[0].updated_at, activity(13));
    finishMetadata({ items: [activeSession("newest", 14), activeSession("middle", 12), activeSession("s", 10)],
      has_more: false, next_cursor: null, catalog_version: "before-pin" } as Awaited<ReturnType<typeof originalList>>);
    await rejectedMetadata;
    assert.equal(sessionsCache.items.value, pinned, "late metadata cannot replace confirmed pin or newer activity");
    sessions.update = async () => ({} as Awaited<ReturnType<typeof originalUpdate>>);
    await store.updateSession("s", { pinned: 0 });
    assert.deepEqual(sessionsCache.items.value.map(item => item.id), ["newest", "s", "middle"]);
    assert.equal(sessionsCache.items.value[1].last_activity_at, activity(13));
    assert.equal(sessionsCache.items.value[1].updated_at, activity(13));
  } finally {
    sessions.update = originalUpdate; sessions.listCursor = originalList;
    dispose(); restoreEngine(); sessionsCache.set(saved);
  }
});

test("real store archive rejects failed and malformed receipts and removes only confirmed rows", async () => {
  const { sessionsCache } = await import("../src/caches/resources");
  const { sessions } = await import("../src/api");
  const original = sessions.update;
  const restoreEngine = await installEngineContextFixture();
  const { store, dispose } = await appStoreForPinTest();
  try {
    sessionsCache.set([session("s"), session("other")]); store.currentSessionId = "other";
    for (const response of [{}, { id: "s", updated: true, archived: true, engine_archived: false }]) {
      sessions.update = async () => response;
      await assert.rejects(store.updateSession("s", { archived: 1 }), /无法确认操作结果/);
      assert.deepEqual(sessionsCache.items.value.map(item => item.id), ["s", "other"]);
      assert.equal(store.currentSessionId, "other");
    }
    sessions.update = async () => { throw new Error("engine unavailable"); };
    await assert.rejects(store.updateSession("s", { archived: 1 }), /engine unavailable/);
    assert.equal(sessionsCache.items.value.length, 2);
    const receipt = { id: "s", updated: true, archived: true, engine_archived: true };
    sessions.update = async () => receipt;
    assert.deepEqual(await store.updateSession("s", { archived: 1 }), receipt);
    assert.deepEqual(sessionsCache.items.value.map(item => item.id), ["other"]);
    assert.equal(store.currentSessionId, "other", "archiving a different row preserves current session");
  } finally { sessions.update = original; dispose(); restoreEngine(); }
});

test("real store leaves the displayed archived session and drops chat identity immediately", async () => {
  const { sessionsCache } = await import("../src/caches/resources");
  const { sessions } = await import("../src/api");
  const { activeEngineSession, applySessionArchiveState } = await import("../src/services/engineSelection");
  const original = sessions.update, restoreEngine = await installEngineContextFixture();
  const { store, router, dispose } = await appStoreForPinTest();
  try {
    sessionsCache.set([session("s"), session("other")]); store.currentSessionId = "s";
    router.currentRoute.value = { name: "chat", params: { sessionId: "s" } };
    activeEngineSession.value = session("s") as never;
    sessions.update = async () => ({ id: "s", updated: true, archived: true, engine_archived: true });
    await store.updateSession("s", { archived: 1 });
    assert.equal(store.currentSessionId, null);
    assert.deepEqual(router.navigations, [{ name: "home" }]);
    // The same production watcher handles a confirmed metadata change from another window.
    router.currentRoute.value = { name: "chat", params: { sessionId: "other" } };
    store.currentSessionId = "other"; activeEngineSession.value = session("other") as never;
    applySessionArchiveState(["s"], true);
    assert.equal(store.currentSessionId, "other");
    applySessionArchiveState(["other"], true);
    assert.equal(store.currentSessionId, null);
    assert.deepEqual(router.navigations, [{ name: "home" }, { name: "home" }]);
  } finally { sessions.update = original; activeEngineSession.value = null; dispose(); restoreEngine(); }
});

test("real store archive survives an engine preference round trip and rejects earlier account receipts", async () => {
  const { sessionsCache } = await import("../src/caches/resources");
  const { sessions } = await import("../src/api");
  const { engineDirectory } = await import("../src/services/engineSelection");
  const { adoptUserScope } = await import("../src/utils/userScope");
  const original = sessions.update;
  for (const change of ["account", "selection"] as const) {
    const restoreEngine = await installEngineContextFixture();
    const { store, dispose } = await appStoreForPinTest();
    let release!: (value: unknown) => void;
    sessions.update = () => new Promise(resolve => { release = resolve; });
    try {
      sessionsCache.set([session("s")]);
      const pending = store.updateSession("s", { archived: 1 });
      if (change === "account") adoptUserScope("archive-new-user");
      else {
        const state = engineDirectory.value!, originalConnection = state.selected.value!;
        state.acceptConnection({ ...originalConnection, connection_id: "archive-other-engine" });
        state.select("archive-other-engine"); state.select(originalConnection.connection_id);
      }
      sessionsCache.set([session("s")]); store.currentSessionId = "s";
      release({ id: "s", updated: true, archived: true, engine_archived: true });
      if (change === "account") {
        await assert.rejects(pending, { name: "AbortError" });
        assert.equal(sessionsCache.items.value[0].archived, 0);
        assert.equal(store.currentSessionId, "s");
      } else {
        await pending;
        assert.deepEqual(sessionsCache.items.value, []);
      }
    } finally { sessions.update = original; dispose(); restoreEngine(); }
  }
});

test("background activity reorders unchanged documents and synchronizes both ISO fields", () => {
  const first = mergeSessionStatuses([activeSession("front", 12), activeSession("s", 10)], [status(5)]).items;
  const result = mergeSessionStatuses(first, [{ ...status(5), updated_at: activity(14) }]);
  assert.equal(result.changed, true);
  assert.deepEqual(result.items.map(item => item.id), ["s", "front"]);
  assert.equal(result.items[0].last_activity_at, activity(14));
  assert.equal(result.items[0].updated_at, activity(14));
  assert.equal(result.items[0].engine_status?.summary, first[1].engine_status?.summary);
  assert.deepEqual(result.notifications, []);
  assert.equal(first[1].updated_at, activity(10), "the previous snapshot is immutable");
  const stable = mergeSessionStatuses(result.items, [{ ...status(5), updated_at: activity(14) }]);
  assert.equal(stable.changed, false);
  assert.equal(stable.items, result.items);
  assert.equal(stable.items[0], result.items[0]);
});

test("older polls cannot roll back activity even when their documents are newer", () => {
  const first = mergeSessionStatuses([activeSession("s", 14), activeSession("other", 12)], [status(5)]).items;
  const stale = mergeSessionStatuses(first, [{ ...status(4), updated_at: activity(10) }]);
  assert.equal(stale.changed, false);
  assert.equal(stale.items, first);
  const newerDocs = mergeSessionStatuses(first, [{ ...status(6), updated_at: activity(11) }]);
  assert.equal(newerDocs.items[0].engine_status?.summary?.rev, 6);
  assert.equal(newerDocs.items[0].last_activity_at, activity(14));
  assert.equal(newerDocs.items[0].updated_at, activity(14));
});

test("activity ordering keeps pins first, breaks equal instants by descending ID and supports legacy rows", () => {
  const legacy = { ...session("z"), updated_at: activity(14) };
  assert.equal(sessionActivityAt(legacy), activity(14));
  const rows = [activeSession("a", 14), activeSession("pin", 10, 1), legacy];
  assert.deepEqual(sortSessionsByActivity(rows).map(item => item.id), ["pin", "z", "a"]);
  const sameInstant = { ...activeSession("b", 14), last_activity_at: "2026-11-14T13:00:00+01:00" };
  assert.deepEqual(sortSessionsByActivity([activeSession("a", 14), sameInstant]).map(item => item.id), ["b", "a"]);
  const polled = mergeSessionStatuses([activeSession("pin", 10, 1), activeSession("s", 11)], [{ ...status(), updated_at: activity(15) }]);
  assert.deepEqual(polled.items.map(item => item.id), ["pin", "s"]);
});

test("stale metadata preserves observed activity and reorders its server-sorted catalog", () => {
  const previous = [activeSession("s", 14), activeSession("other", 12)];
  const incoming = [activeSession("other", 12), { ...activeSession("s", 10), title: "renamed" }];
  const result = mergeSessionMetadata(previous, incoming);
  assert.deepEqual(result.map(item => item.id), ["s", "other"]);
  assert.equal(result[0].last_activity_at, activity(14));
  assert.equal(result[0].updated_at, activity(14));
  assert.equal(result[0].title, "renamed");
  const legacyRefresh = mergeSessionMetadata(result, [{ ...session("s"), updated_at: activity(15) }, activeSession("other", 12)]);
  assert.equal(legacyRefresh[0].last_activity_at, activity(15), "an omitted alias must not inherit an older cached value");
  assert.equal(legacyRefresh[0].updated_at, activity(15));
  const pinned = mergeSessionMetadata(result, [activeSession("other", 12, 1), activeSession("s", 10)]);
  assert.deepEqual(pinned.map(item => item.id), ["other", "s"]);
});

test("missing, invalid and failed status observations never invent activity", () => {
  const current = [activeSession("other", 12), activeSession("s", 10)];
  for (const result of ["unknown", "unavailable", "not_found", "archived"] as const) {
    const merged = mergeSessionStatuses(current, [{ id: "s", session_id: "s", result, updated_at: activity(15) } as SessionStatusItem]);
    assert.deepEqual(merged.items.map(item => item.id), ["other", "s"]);
    assert.equal(merged.items[1].last_activity_at, activity(10));
    assert.equal(merged.items[1].updated_at, activity(10));
  }
  for (const timestamp of [undefined, "invalid"]) {
    const merged = mergeSessionStatuses(current, [{ ...status(), updated_at: timestamp, summary: { ...status().summary, last_activity_at: 9999999999 } }]);
    assert.equal(merged.items[1].last_activity_at, activity(10), "SDK seconds and local status updates are not authoritative ISO activity");
    assert.equal(merged.items[1].updated_at, activity(10));
  }
  assert.equal(mergeSessionStatuses(current, []).items, current);
});

test("a partial batch never removes unrelated sessions", () => {
  const r = mergeSessionStatuses([session(), session("other")], [status()]);
  assert.equal(r.items.length, 2); assert.deepEqual(r.removedIds, []);
});
test("an unobserved runtime is unknown, not idle", () => assert.equal(sessionDotState(session()), "unknown"));
test("a task finishing between polls produces unread and a stable completion notification", () => {
  const first = mergeSessionStatuses([session()], [status(1, "old")]).items;
  const r = mergeSessionStatuses(first, [status(2, "new")]);
  assert.equal(r.items[0].unread, 1); assert.equal(r.notifications[0].kind, "done");
  assert.ok(r.notifications[0].identity.includes("new"));
  assert.equal(mergeSessionStatuses(r.items, [status(2, "new")]).notifications.length, 0);
});
test("an older poll cannot replace newer SSE documents or a newer read cursor", () => {
  const first = mergeSessionStatuses([session()], [status(8, "new")]).items;
  first[0] = { ...first[0], last_read_completed_run_id: "new", last_read_completed_rev: 8, unread: 0 };
  const r = mergeSessionStatuses(first, [status(2, "old")]);
  assert.equal(r.items[0].engine_status?.summary?.rev, 8); assert.equal(r.items[0].unread, 0);
});
test("machine waits are quiet and product questions from a child need attention", () => {
  const waiting = { ...status(1), pending_block_count: 1 };
  const machine = mergeSessionStatuses([session()], [waiting]);
  assert.equal(sessionRunIconState(machine.items[0]), "running");
  assert.equal(machine.notifications.length, 0);
  const question = { agent_id: "child", block_id: "question", kind: "question" as const };
  const queued = mergeSessionStatuses(machine.items, [status(2, null, { attention: [question] })]);
  assert.equal(sessionDotState(queued.items[0]), "paused");
  assert.equal(queued.notifications[0].paused_reason, "user_input");
  const resumed = mergeSessionStatuses(queued.items, [status(3)]);
  assert.equal(sessionRunIconState(resumed.items[0]), "running");
  assert.equal(resumed.notifications.length, 0);
});
test("human attention preserves the declared input/approval types and main/child ownership", () => {
  const input = { agent_id: "m", block_id: "question", kind: "question" as const };
  const approval = { agent_id: "child", block_id: "approval", kind: "approval" as const };
  const attention = (blocks: SessionStatusSummary["attention"]) =>
    sessionAttention(mergeSessionStatuses([session()], [status(1, null, { attention: blocks })]).items[0]);
  assert.deepEqual(attention([input]), { input: true, approval: false, source: "main" });
  assert.deepEqual(attention([{ ...input, agent_id: "child" }]), { input: true, approval: false, source: "child" });
  assert.deepEqual(attention([approval]), { input: false, approval: true, source: "child" });
  assert.deepEqual(attention([input, approval]), { input: true, approval: true, source: "mixed" });
  assert.deepEqual(attention([input, { ...input, agent_id: "child" }]), { input: true, approval: false, source: "mixed" });
  const available = mergeSessionStatuses([session()], [status(1, null, { attention: [input] })]).items;
  assert.equal(sessionAttention(mergeSessionStatuses(available, [{ id: "s", session_id: "s", result: "unavailable" } as SessionStatusItem]).items[0]), null);
});

test("a child-only observation updates sidebar attention and a late poll cannot restore it", async () => {
  const { sessionsCache } = await import("../src/caches/resources");
  const { syncSessionStatusDocs } = await import("../src/composables/useSessionStatus");
  const saved = sessionsCache.items.value;
  const question = { agent_id: "child", block_id: "question", kind: "question" as const };
  const observe = (rev: number, attention: SessionStatusSummary["attention"]) =>
    syncSessionStatusDocs("s", "m", { snapshot: statusSnapshot(status(rev, null, { agent_rev: 2, attention }).summary) });
  try {
    sessionsCache.set([session()]);
    observe(5, [question]);
    assert.equal(sessionRunIconState(sessionsCache.items.value[0]), "waiting");
    assert.equal(sessionAttention(sessionsCache.items.value[0])?.source, "child");
    observe(6, []);
    const settled = sessionsCache.items.value;
    assert.equal(settled[0].engine_status?.summary?.agent_rev, 2);
    assert.equal(sessionRunIconState(settled[0]), "running");
    const latePoll = status(5, null, { agent_rev: 2, attention: [question] });
    assert.equal(sessionRunIconState(mergeSessionStatuses(settled, [latePoll]).items[0]), "running");
  } finally {
    sessionsCache.set(saved);
  }
});

test("the current session moves in the sidebar when its engine observation advances activity", async () => {
  const { sessionsCache } = await import("../src/caches/resources");
  const { syncSessionStatusDocs } = await import("../src/composables/useSessionStatus");
  const saved = sessionsCache.items.value;
  const observe = (rev: number, at: number | null, agentId = "m") =>
    syncSessionStatusDocs("s", agentId, {
      snapshot: statusSnapshot(status(rev, "previous-run", { working: true, last_activity_at: at }).summary),
    });
  try {
    sessionsCache.set([activeSession("other", 12), activeSession("s", 10)]);
    observe(5, Date.parse(activity(14)) / 1000, "child");
    assert.deepEqual(sessionsCache.items.value.map(item => item.id), ["other", "s"]);
    observe(5, Date.parse(activity(14)) / 1000);
    const observed = sessionsCache.items.value;
    assert.deepEqual(observed.map(item => item.id), ["s", "other"]);
    assert.equal(observed[0].last_activity_at, activity(14));
    assert.equal(sessionRunIconState(observed[0]), "running");

    observe(4, Date.parse(activity(11)) / 1000);
    observe(6, null);
    observe(7, 1e20);
    assert.equal(sessionsCache.items.value[0].last_activity_at, activity(14));
    const latePoll = { ...status(4), updated_at: activity(11) };
    assert.equal(mergeSessionStatuses(sessionsCache.items.value, [latePoll]).changed, false);
  } finally {
    sessionsCache.set(saved);
  }
});
test("unavailable keeps the facts and never reports a false idle", () => {
  const first = mergeSessionStatuses([session()], [status(9)]).items;
  const r = mergeSessionStatuses(first, [{ id: "s", session_id: "s", result: "unavailable" } as SessionStatusItem]);
  assert.equal(r.items[0].engine_status?.summary?.rev, 9); assert.equal(sessionDotState(r.items[0]), "unavailable");
});

test("a list metadata refresh preserves engine documents and newer observed read cursors", async () => {
  const { mergeSessionMetadata } = await import("../src/utils/sessionStatus");
  const previous = mergeSessionStatuses([session()], [status(12, "seen")]).items;
  previous[0] = { ...previous[0], last_read_completed_run_id: "seen", last_read_completed_rev: 12, unread: 0 };
  const updated = mergeSessionMetadata(previous, [{ ...session(), title: "renamed", last_read_completed_rev: 0 }]);
  assert.equal(updated[0].title, "renamed");
  assert.equal(updated[0].engine_status, previous[0].engine_status);
  assert.equal(updated[0].last_read_completed_run_id, "seen");
  assert.equal(updated[0].unread, 0);
});

test("a list request that started before SSE merges metadata into the latest documents", async () => {
  const { sessionsCache } = await import("../src/caches/resources");
  const { sessions } = await import("../src/api");
  const original = sessions.listCursor, originalVersion = sessions.catalogVersion, saved = sessionsCache.items.value;
  const restoreEngine = await installEngineContextFixture();
  let release!: (value: { items: SessionItem[]; has_more: boolean; next_cursor: null; catalog_version: string }) => void;
  let listStarted!: () => void;
  const started = new Promise<void>(resolve => { listStarted = resolve; });
  sessions.catalogVersion = async () => ({ catalog_version: "sse-race" });
  sessions.listCursor = () => new Promise(resolve => { release = resolve as typeof release; listStarted(); });
  try {
    sessionsCache.set(mergeSessionStatuses([activeSession("other", 12), activeSession("s", 10)], [status(1)]).items);
    const request = sessionsCache.get(true);
    await started;
    const { syncSessionStatusDocs } = await import("../src/composables/useSessionStatus");
    syncSessionStatusDocs("s", "m", { snapshot: statusSnapshot(status(20).summary) });
    sessionsCache.patch(items => mergeSessionStatuses(items, [{ ...status(20), updated_at: activity(14) }]).items);
    release({ items: [activeSession("other", 12), { ...activeSession("s", 10), title: "renamed while streaming" }], has_more: false, next_cursor: null, catalog_version: "sse-race" });
    await request;
    assert.deepEqual(sessionsCache.items.value.map(item => item.id), ["s", "other"]);
    assert.equal(sessionsCache.items.value[0].engine_status?.summary?.rev, 20);
    assert.equal(sessionsCache.items.value[0].title, "renamed while streaming");
    assert.equal(sessionsCache.items.value[0].last_activity_at, activity(14));
    assert.equal(sessionsCache.items.value[0].updated_at, activity(14));
  } finally { sessions.listCursor = original; sessions.catalogVersion = originalVersion; sessionsCache.set(saved); restoreEngine(); }
});

test("the first completion of a newly submitted session notifies without requiring a running poll", () => {
  const result = mergeSessionStatuses([session()], [status(3, "fast-first-run")], { newSessionIds: new Set(["s"]) });
  assert.equal(result.items[0].unread, 1);
  assert.equal(result.notifications[0].kind, "done");
  assert.match(result.notifications[0].identity, /fast-first-run/);
  assert.equal(mergeSessionStatuses([session()], [status(3, "old-history")]).notifications.length, 0);
});

test("owner status polls accept mixed engine product IDs, notify for background completion and fence old accounts", async t => {
  const { sessionStatusCache, sessionsCache } = await import("../src/caches/resources");
  const { sessions } = await import("../src/api");
  const { refreshSessionStatus, syncSessionStatusDocs } = await import("../src/composables/useSessionStatus");
  const { _setDesktopNotifySenderForTest } = await import("../src/composables/desktopNotify");
  const { adoptUserScope, clearUserScope } = await import("../src/utils/userScope");
  const { engineDirectory } = await import("../src/services/engineSelection");
  const dispose = await installEngineContextFixture("status-cross-engine");
  const settle = () => new Promise<void>(resolve => setImmediate(resolve));
  const pending: Array<(value: { items: SessionStatusItem[]; server_time: string }) => void> = [];
  const calls: string[][] = [];
  const notifications: Array<string | undefined> = [];
  _setDesktopNotifySenderForTest(value => notifications.push(value.sessionId));
  t.mock.method(sessions, "status", (ids: string[]) => {
    calls.push(ids);
    return new Promise(resolve => { pending.push(resolve); });
  });
  const remote = { ...session("background"), connection_id: "another-engine", engine_session_id: session().engine_session_id };
  const patch = (id: string, value = status(1)) => ({ ...value, id, session_id: id });
  const reply = (index: number, items: SessionStatusItem[]) => pending[index]({ items, server_time: "2026-11-01T00:00:00.000Z" });
  try {
    sessionsCache.set([session(), remote, { ...session("history"), binding_state: "legacy_unresolved" }, { ...session("archived"), archived: 1 }]);
    refreshSessionStatus();
    const directory = engineDirectory.value!;
    directory.acceptConnection({ ...directory.selected.value!, connection_id: "another-engine" });
    directory.select("another-engine");
    assert.deepEqual(calls, [["s", "background"]]);
    reply(0, [status(), patch("background"), patch("history")]);
    await settle();
    assert.equal(sessionsCache.items.value[1].engine_status?.summary?.rev, 1);
    assert.equal(sessionsCache.items.value[2].engine_status, undefined);

    refreshSessionStatus();
    reply(1, [{ ...status(99), main_agent_id: "wrong-agent" }, patch("background", status(2, "background-done")) as SessionStatusItem]);
    await settle();
    assert.equal(sessionsCache.items.value[0].engine_status?.summary?.rev, 1);
    assert.equal(sessionsCache.items.value[1].unread, 1);
    assert.deepEqual(notifications, ["background"]);

    refreshSessionStatus();
    syncSessionStatusDocs("s", "m", { snapshot: statusSnapshot(status(1).summary) });
    reply(2, [{ id: "s", session_id: "s", result: "unavailable" }]);
    await settle();
    assert.equal(sessionDotState(sessionsCache.items.value[0]), "running", "an equal-revision observation supersedes a pending failed poll");

    refreshSessionStatus();
    adoptUserScope("new-status-owner");
    sessionsCache.set([remote]);
    reply(3, [patch("background", status(3, "old-account-done"))]);
    await settle();
    assert.equal(sessionsCache.items.value[0].engine_status, undefined);
    assert.deepEqual(notifications, ["background"]);
  } finally {
    _setDesktopNotifySenderForTest(null);
    sessionStatusCache.clear();
    dispose();
    clearUserScope();
  }
});

test("a failed status chunk preserves successful chunks", async () => {
  const { sessionsCache, sessionStatusCache } = await import("../src/caches/resources");
  const { sessions } = await import("../src/api");
  const saved = sessionsCache.items.value, original = sessions.status;
  const restoreEngine = await installEngineContextFixture();
  let calls = 0;
  sessions.status = async ids => {
    calls++;
    if (ids.includes("session-200")) throw new Error("second chunk offline");
    return { items: ids.map(id => ({ ...status(5), id, session_id: id })), server_time: new Date().toISOString() };
  };
  try {
    sessionsCache.set(Array.from({ length: 201 }, (_, index) => session(`session-${index}`)));
    sessionStatusCache.invalidate();
    const result = await sessionStatusCache.get(true);
    assert.equal(calls, 2);
    assert.equal(result[0].result, "ok");
    assert.equal(result[200].result, "unavailable");
  } finally { sessions.status = original; sessionsCache.set(saved); sessionStatusCache.clear(); restoreEngine(); }
});

test("side tabs load titles outside the sidebar and only accept current agent status", async () => {
  const { sideChatTabs, useSideChatTabs, updateSideStatus } = await import("../src/composables/sideChatTabs");
  const { sessions } = await import("../src/api");
  const original = sessions.metadata;
  const scope = Vue.effectScope();
  const panels = Vue.ref<import("../src/composables/workbenchPanels").WorkbenchPanel[]>([
    { id: "tab", kind: "side-chat", sessionId: "s", agentId: "m", sourceSessionId: "host", sourceAgentId: "main" },
  ]);
  sessions.metadata = async () => ({ item: { ...session(), title: "Fix build" } }) as Awaited<ReturnType<typeof original>>;
  try {
    scope.run(() => useSideChatTabs(panels, () => {}));
    await Vue.nextTick();
    assert.equal(sideChatTabs.get("s")?.title, "Fix build");
    updateSideStatus("s", "m", status(2).summary);
    updateSideStatus("s", "other", status(3, "done").summary);
    updateSideStatus("s", "m", status(1, "old").summary);
    assert.equal(sideChatTabs.get("s")?.summary?.working, true);
    updateSideStatus("s", "m", status(3, "done").summary);
    assert.equal(sideChatTabs.get("s")?.summary?.working, false);
    panels.value = [];
    await Vue.nextTick();
    assert.equal(sideChatTabs.size, 0);
  } finally { scope.stop(); sessions.metadata = original; }
});
