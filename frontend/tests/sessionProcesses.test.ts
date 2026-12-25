import assert from "node:assert/strict";
import test from "node:test";
import { effectScope, ref } from "vue";
import type { ProcessDirectoryChanges, ProcessDirectoryEntry, ProcessDirectoryEvent, ProcessDirectoryOpening, ProcessDirectoryPage, ProcessDirectoryReset, ProcessRow } from "@anywhere-x/engine-sdk";
import { sessions } from "../src/api";
import { useSessionProcesses, sessionProcessKey } from "../src/composables/useSessionProcesses";
import { adoptUserScope, clearUserScope } from "../src/utils/userScope";
import { ensureEngineDirectory, leaveEngineSession } from "../src/services/engineSelection";
import type { EngineConnectionDTO } from "../../contracts/engine-connections";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}
const row = (agent = "main", process = "42", device = "local", registered_at = 1700000000.125): ProcessRow => ({
  agent_id: agent, process_id: process, device, note: `${agent} task`, registered_at,
});
const record = (process: ProcessRow = row(), overrides: Partial<ProcessDirectoryEntry> = {}): ProcessDirectoryEntry => ({
  ...process, call_id: `call-${process.agent_id}-${process.process_id}`, state: "running", active: true, registered: true, revision: 1,
  ...overrides,
});
const response = (records: ProcessDirectoryEntry[] = []): ProcessDirectoryOpening => ({
  registered: { entries: records.filter(item => item.registered), before: null },
  history: { entries: records.filter(item => !item.registered), before: null },
  observation_cursor: "first-position",
});
const changes = (entries: ProcessDirectoryEntry[] = [], observation_cursor = "next-position"): ProcessDirectoryChanges =>
  ({ entries, observation_cursor });
async function flush() { for (let n = 0; n < 12; n++) await Promise.resolve(); }

function setup(t: test.TestContext, initiallyEnabled = true) {
  adoptUserScope("process-owner");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  class Page extends EventTarget {
    visibilityState = "visible";
    visibility(value: string) { this.visibilityState = value; this.dispatchEvent(new Event("visibilitychange")); }
  }
  const page = new Page();
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", { configurable: true, value: page });
  const calls: { session: string; signal: AbortSignal; result: ReturnType<typeof deferred<ProcessDirectoryOpening>> }[] = [];
  t.mock.method(sessions, "openProcessDirectory", (session: string, signal?: AbortSignal) => {
    const result = deferred<ProcessDirectoryOpening>();
    calls.push({ session, signal: signal!, result });
    // Intentionally ignore cancellation: stale transport completion must still be harmless.
    return result.promise;
  });
  const incremental: { session: string; cursor: string; signal: AbortSignal; result: ReturnType<typeof deferred<ProcessDirectoryChanges | ProcessDirectoryReset>> }[] = [];
  t.mock.method(sessions, "readProcessDirectoryChanges", (session: string, cursor: string, signal?: AbortSignal) => {
    const result = deferred<ProcessDirectoryChanges | ProcessDirectoryReset>();
    incremental.push({ session, cursor, signal: signal!, result });
    return result.promise;
  });
  const pages: { session: string; cursor: string; signal: AbortSignal; result: ReturnType<typeof deferred<{ page: ProcessDirectoryPage } | ProcessDirectoryReset>> }[] = [];
  t.mock.method(sessions, "readProcessDirectoryPage", (session: string, cursor: string, signal?: AbortSignal) => {
    const result = deferred<{ page: ProcessDirectoryPage } | ProcessDirectoryReset>();
    pages.push({ session, cursor, signal: signal!, result });
    return result.promise;
  });
  const streams: { cursor: string; signal: AbortSignal; send: (event: ProcessDirectoryEvent | undefined) => void; acknowledged: ProcessDirectoryEvent[] }[] = [];
  t.mock.method(sessions, "streamProcessDirectory", async (_: string, cursor: string, signal: AbortSignal) => {
    let next = deferred<ProcessDirectoryEvent | undefined>();
    const acknowledged: ProcessDirectoryEvent[] = [];
    streams.push({ cursor, signal, send: event => next.resolve(event), acknowledged });
    signal.addEventListener("abort", () => next.resolve(undefined), { once: true });
    return {
      events: (async function* () {
        for (;;) {
          const event = await next.promise;
          if (!event) return;
          next = deferred();
          yield event;
        }
      })(),
      acknowledge: (event: ProcessDirectoryEvent) => acknowledged.push(event),
      close: async () => next.resolve(undefined),
    };
  });
  const session = ref<string | null>("A"), enabled = ref(initiallyEnabled), observing = ref(false);
  const scope = effectScope();
  const state = scope.run(() => useSessionProcesses(session, enabled, observing))!;
  t.after(() => {
    scope.stop();
    clearUserScope();
    if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument);
    else Reflect.deleteProperty(globalThis, "document");
  });
  return { calls, incremental, pages, streams, page, session, enabled, observing, scope, state };
}

test("the visible directory reconnects from the last applied cursor and closes with the panel", async (t) => {
  const f = setup(t); await flush();
  f.calls[0].result.resolve(response()); await flush();
  assert.equal(f.streams.length, 0);
  f.observing.value = true; await flush();
  assert.equal(f.streams[0].cursor, "first-position");
  const update = { event: "changes", data: changes([record(row("child"), { state: "completed", active: false, registered: false })], "applied-position") } as const;
  f.streams[0].send(update); await flush();
  assert.deepEqual(f.state.items.value.map(item => [item.agent_id, item.state]), [["child", "completed"]]);
  assert.deepEqual(f.streams[0].acknowledged, [update]);
  f.streams[0].send(undefined); await flush();
  t.mock.timers.tick(5000); await flush();
  assert.equal(f.streams[1].cursor, "applied-position");
  assert.equal(f.incremental.length, 0);
  f.observing.value = false; await flush();
  assert.equal(f.streams[1].signal.aborted, true);
  assert.equal(f.incremental[0].cursor, "applied-position");
  f.incremental[0].result.resolve(changes()); await flush();
});

test("the directory uses the actual start instant in epoch seconds, not the registration time", async t => {
  const f = setup(t); await flush();
  f.calls[0].result.resolve(response([record(row("m", "p1"), { started_at: 1730000000 })]));
  await flush();
  assert.equal(f.state.items.value[0].started_at, "2024-10-27T03:33:20.000Z");
});

test("stream reset reopens the directory, while authorization close clears cached contents", async (t) => {
  const f = setup(t); await flush();
  f.observing.value = true; await flush();
  f.calls.at(-1)!.result.resolve(response()); await flush();
  f.streams[0].send({ event: "reset", data: { reason: "directory_changed" } }); await flush();
  f.calls.at(-1)!.result.resolve({ ...response([record(row(), { state: "completed", active: false, registered: false })]), observation_cursor: "rebuilt" });
  await flush();
  assert.equal(f.streams[1].cursor, "rebuilt");
  assert.equal(f.state.items.value.length, 1);
  f.streams[1].send({ event: "closed", data: { reason: "authorization_revoked" } }); await flush();
  assert.deepEqual(f.state.items.value, []);
  t.mock.timers.tick(10000); await flush();
  assert.equal(f.streams.length, 2);
});

test("session records include all agents and devices, preserving full identity without inferring spawn time from registration", async (t) => {
  const f = setup(t);
  await flush();
  assert.equal(f.state.loading.value, true);
  assert.equal(f.state.loaded.value, false);
  f.calls[0].result.resolve(response([row(), row("child"), row("child", "42", "remote"), row("bad-clock", "bad", "local", 0)].map(process => record(process))));
  await flush();
  assert.deepEqual(f.state.items.value.map(item => [item.agent_id, item.device_id, item.process_id]), [
    ["main", "local", "42"], ["child", "local", "42"], ["child", "remote", "42"], ["bad-clock", "local", "bad"],
  ]);
  assert.equal(new Set(f.state.items.value.map(sessionProcessKey)).size, 4);
  assert.equal(f.state.items.value[0].started_at, null, "background registration does not establish spawn time");
  assert.equal(f.state.items.value[3].started_at, null);
  assert.equal(f.state.items.value[1].description, "child task");
  assert.ok(f.state.items.value.every(item => item.state === "running" && item.active && item.registered));
  assert.deepEqual(f.state.activeItems.value, f.state.items.value);
  assert.equal(f.state.loading.value, false);
  assert.equal(f.state.loaded.value, true);
  assert.equal(f.state.error.value, null);
});

test("spawn and exit epoch seconds map to ISO while actual monotonic duration stays in milliseconds", async (t) => {
  const f = setup(t); await flush();
  const started_at = 1700000000.125;
  f.calls[0].result.resolve(response([
    record(row("foreground-first", "42", "local", started_at + 5), { started_at }),
    record(row("finished"), {
      state: "exited", active: false, registered: false,
      started_at, finished_at: started_at + 7.5, duration_ms: 7499.25,
    }),
    record(row("instant"), { state: "completed", active: false, registered: false, started_at, finished_at: started_at, duration_ms: 0 }),
  ])); await flush();
  assert.deepEqual(f.state.items.value.map(item => [item.started_at, item.finished_at, item.duration_ms]), [
    ["2023-11-14T22:13:20.125Z", null, null],
    ["2023-11-14T22:13:20.125Z", "2023-11-14T22:13:27.625Z", 7499.25],
    ["2023-11-14T22:13:20.125Z", "2023-11-14T22:13:20.125Z", 0],
  ]);
  assert.equal(f.state.items.value[0].started_at, "2023-11-14T22:13:20.125Z",
    "five seconds spent in the foreground remain part of the actual process lifetime");
  assert.equal(f.state.error.value, null);
});

test("missing or invalid lifecycle times stay null without registration or current-clock estimates", async (t) => {
  const f = setup(t); await flush();
  const invalid = [undefined, null, 0, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, Number.MAX_VALUE];
  const records = invalid.map((instant, index) => record(row(`invalid-${index}`), {
    state: "completed", active: false, registered: false, started_at: instant, finished_at: instant,
    duration_ms: [undefined, null, -1, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, -10, -0.1][index],
  }));
  records.push(record(row("legacy-active")), record(row("legacy-ended"), { state: "exited", active: false }));
  f.calls[0].result.resolve(response(records)); await flush();
  assert.deepEqual(f.state.items.value.map(item => [item.started_at, item.finished_at, item.duration_ms]),
    records.map(() => [null, null, null]));
  assert.equal(f.state.error.value, null, "invalid dates must not reject the snapshot");
  t.mock.timers.tick(4999); await flush();
  assert.ok(f.state.items.value.every(item => item.finished_at === null && item.duration_ms === null),
    "elapsed wall time cannot supply a missing terminal duration or end instant");
});

test("authoritative records retain terminal history while chips require both active and running", async (t) => {
  const f = setup(t); await flush();
  const states = ["exited", "completed", "failed", "stopped", "lost", "unknown"] as const;
  const records = [
    record(), record(row("child")),
    record(row("inactive"), { active: false }),
    ...states.map(state => record(row(`child-${state}`), { state, active: state === "completed", registered: false })),
  ];
  f.calls[0].result.resolve(response(records)); await flush();
  assert.deepEqual(f.state.items.value.map(item => [item.agent_id, item.state, item.active, item.registered, item.call_id]),
    records.map(item => [item.agent_id, item.state, item.active, item.registered, item.call_id]));
  assert.deepEqual(f.state.activeItems.value.map(item => item.agent_id), ["main", "child"]);
  const next = f.state.refresh(); await flush();
  f.incremental[0].result.resolve({ reset: { reason: "directory_changed" } }); await flush();
  f.calls[1].result.resolve(response()); await next;
  assert.deepEqual(f.state.items.value, [], "an empty opening after reset removes stale directory rows");
  assert.deepEqual(f.state.activeItems.value, []);
});

test("unknown device facts stay unknown and cannot be promoted to running from registration", async (t) => {
  const f = setup(t); await flush();
  f.calls[0].result.resolve(response([record(row("child", "42", "unreachable-device"), {
    state: "unknown", active: false, registered: true,
  })])); await flush();
  assert.deepEqual(f.state.items.value[0], {
    process_id: "42", agent_id: "child", description: "child task", device_id: "unreachable-device",
    state: "unknown", active: false, registered: true, call_id: "call-child-42", started_at: null,
    finished_at: null, duration_ms: null, command: "", cwd: "",
  });
  assert.deepEqual(f.state.activeItems.value, []);
});

test("only registered pages may refresh Device state at an equal directory revision", async (t) => {
  const f = setup(t); await flush();
  const opening = response([record(row())]);
  opening.history = { entries: [record(row(), { active: false, state: "unknown" })], before: "older" };
  f.calls[0].result.resolve(opening); await flush();
  assert.equal(f.state.items.value[0].state, "running");
  const next = f.state.refresh(); await flush();
  f.incremental[0].result.resolve(changes()); await flush();
  f.calls[1].result.resolve(response([record(row(), { active: false, state: "exited" })])); await next;
  assert.equal(f.state.items.value[0].state, "exited");
  assert.deepEqual(f.state.activeItems.value, []);
});

test("a late history page preserves a newer row and advances only the history cursor", async (t) => {
  const f = setup(t); await flush();
  const start = record(row(), { call_id: "one" });
  const opening = response([start]);
  opening.history.before = "older";
  opening.registered.before = "more-registered";
  f.calls[0].result.resolve(opening); await flush();
  const older = f.state.loadMoreHistory();
  await f.state.loadMoreHistory();
  assert.deepEqual(f.pages.map(call => [call.session, call.cursor]), [["A", "older"]]);
  const refresh = f.state.refresh(); await flush();
  const settled = { ...start, revision: 2, state: "completed", active: false, registered: false } as const;
  f.incremental[0].result.resolve(changes([settled], "updated-position")); await refresh;
  f.pages[0].result.resolve({ page: { entries: [start, record(row("child"), { state: "unknown", active: false, registered: false })], before: null } });
  await older;
  assert.deepEqual(f.state.items.value.map(item => [item.agent_id, item.state]), [["main", "completed"], ["child", "unknown"]]);
  assert.equal(f.state.hasMoreHistory.value, false);
  assert.equal(f.state.hasMoreRegistered.value, true);
  const more = f.state.loadMoreRegistered();
  assert.equal(f.pages[1].cursor, "more-registered");
  f.pages[1].result.resolve({ page: { entries: [record(row("side"))], before: null } });
  await more;
  assert.deepEqual(f.state.activeItems.value.map(item => item.agent_id), ["side"]);
  assert.equal(f.state.hasMoreRegistered.value, false);
  const following = f.state.refresh(); await flush();
  assert.equal(f.incremental[1].cursor, "updated-position");
  f.incremental[1].result.resolve(changes()); await flush();
  f.calls[1].result.resolve(response([record(row("side"))])); await following;
});

test("a reset starts a fresh directory and discards any page from the previous generation", async (t) => {
  const f = setup(t); await flush();
  const opening = response();
  opening.history.before = "old-history";
  f.calls[0].result.resolve(opening); await flush();
  const page = f.state.loadMoreHistory(), refresh = f.state.refresh(); await flush();
  f.incremental[0].result.resolve({ reset: { reason: "directory_changed" } }); await flush();
  assert.equal(f.pages[0].signal.aborted, true);
  f.pages[0].result.resolve({ page: { entries: [record(row("stale"))], before: null } });
  f.calls[1].result.resolve(response([record(row("fresh"))])); await Promise.all([page, refresh]);
  assert.deepEqual(f.state.items.value.map(item => item.agent_id), ["fresh"]);
});

test("reused process IDs retain separate call identities and authoritative history", async (t) => {
  const f = setup(t); await flush();
  f.calls[0].result.resolve(response([
    record(row(), { call_id: "old-call", state: "completed", active: false, registered: false }),
    record(row(), { call_id: "new-call" }),
  ])); await flush();
  assert.equal(f.state.items.value.length, 2);
  assert.equal(new Set(f.state.items.value.map(sessionProcessKey)).size, 2);
  assert.deepEqual(f.state.activeItems.value.map(item => item.call_id), ["new-call"]);
});

test("failure exposes error without inventing an empty list; a later authoritative empty success clears it", async (t) => {
  const f = setup(t); await flush();
  f.calls[0].result.resolve(response([record(row())])); await flush();
  const failed = f.state.refresh(); await flush();
  const outage = new Error("engine offline");
  f.incremental[0].result.reject(outage); await failed;
  assert.equal(f.state.items.value.length, 1);
  assert.equal(f.state.error.value, outage);
  assert.equal(f.state.loading.value, false);
  t.mock.timers.tick(5000); await flush();
  assert.equal(f.incremental.length, 2, "failure schedules recovery polling");
  f.incremental[1].result.resolve({ reset: { reason: "directory_changed" } }); await flush();
  f.calls[1].result.resolve(response()); await flush();
  assert.deepEqual(f.state.items.value, []);
  assert.equal(f.state.error.value, null);
});

test("polling waits five seconds after completion, including empty responses, and never overlaps a slow request", async (t) => {
  const f = setup(t); await flush();
  t.mock.timers.tick(30000); await flush();
  assert.equal(f.calls.length, 1);
  f.calls[0].result.resolve(response()); await flush();
  t.mock.timers.tick(4999); await flush(); assert.equal(f.incremental.length, 0);
  t.mock.timers.tick(1); await flush(); assert.equal(f.incremental.length, 1);
  t.mock.timers.tick(20000); await flush(); assert.equal(f.incremental.length, 1);
  f.incremental[0].result.resolve(changes()); await flush();
  t.mock.timers.tick(4999); await flush(); assert.equal(f.incremental.length, 1);
  t.mock.timers.tick(1); await flush(); assert.equal(f.incremental.length, 2);
});

test("refresh bursts share the in-flight promise and produce at most one immediate trailing read", async (t) => {
  const f = setup(t); await flush();
  const refresh = f.state.refresh();
  assert.equal(f.state.refresh(), refresh);
  assert.equal(f.state.refresh(), refresh);
  f.calls[0].result.resolve(response([record(row())])); await flush();
  assert.equal(f.incremental.length, 1);
  for (let n = 0; n < 10; n++) assert.equal(f.state.refresh(), refresh);
  const child = record(row("child"));
  f.incremental[0].result.resolve(changes([child])); await flush();
  f.calls[1].result.resolve(response([record(row("child"))])); await refresh;
  assert.equal(f.incremental.length, 1, "notifications during trailing read cannot create an immediate loop");
  assert.ok(f.state.items.value.some(item => item.agent_id === "child"));
  t.mock.timers.tick(5000); await flush(); assert.equal(f.incremental.length, 2);
});

test("switching A to B to A synchronously clears facts, aborts old requests and rejects both old successes and failures", async (t) => {
  const f = setup(t); await flush();
  f.calls[0].result.resolve(response([record(row())])); await flush();
  const oldRefresh = f.state.refresh(); await flush();
  f.session.value = "B";
  assert.deepEqual(f.state.items.value, []);
  assert.equal(f.incremental[0].signal.aborted, true);
  await flush();
  f.session.value = "A"; await flush();
  assert.equal(f.calls[1].signal.aborted, true);
  assert.deepEqual(f.calls.map(call => call.session), ["A", "B", "A"]);
  f.calls[2].result.resolve(response([record(row("fresh"))])); await flush();
  f.incremental[0].result.resolve(changes([record(row("stale"))]));
  f.calls[1].result.reject(new Error("stale B failure"));
  await oldRefresh; await flush();
  assert.equal(f.state.items.value[0].agent_id, "fresh");
  assert.equal(f.state.error.value, null);
});

test("account reset clears immediately, logout prevents polling and new owner cannot receive late old-account data", async (t) => {
  const f = setup(t); await flush();
  f.calls[0].result.resolve(response([record(row())])); await flush();
  const old = f.state.refresh(); await flush();
  clearUserScope();
  assert.deepEqual(f.state.items.value, []);
  assert.equal(f.state.loading.value, false);
  assert.equal(f.incremental[0].signal.aborted, true);
  t.mock.timers.tick(30000); await f.state.refresh();
  assert.equal(f.calls.length, 1);
  adoptUserScope("new-process-owner"); await flush();
  assert.equal(f.calls.length, 2);
  f.calls[1].result.resolve(response([record(row("new-owner"))])); await flush();
  f.incremental[0].result.resolve(changes([record(row("private-old-owner"))])); await old;
  assert.equal(f.state.items.value[0].agent_id, "new-owner");
});

test("engine selection invalidates pending reads even when the product session id is unchanged", async (t) => {
  const f = setup(t); await flush();
  const directory = ensureEngineDirectory();
  const connection = (id: string): EngineConnectionDTO => ({
    connection_id: id, owner_user_id: "process-owner", name: id, kind: "manual_remote", endpoint: "https://fixture.invalid",
    product_id: "p", connection_revision: "1", product_auth_version: "1", product_key_version: "1", state: "active",
    credential_configured: true, configuration_sharing_allowed: false, created_at: "", updated_at: "",
  });
  directory.acceptConnection(connection("engine-a"));
  directory.select("engine-a");
  leaveEngineSession(true);
  await flush();
  const previous = f.calls.at(-1)!;
  directory.acceptConnection(connection("engine-b"));
  directory.select("engine-b"); await flush();
  assert.equal(previous.signal.aborted, true);
  const current = f.calls.at(-1)!;
  assert.notEqual(current, previous);
  assert.deepEqual(f.state.items.value, []);
  current.result.resolve(response([record(row("new-engine"))])); await flush();
  for (const call of f.calls.slice(0, -1)) call.result.resolve(response([record(row("old-engine"))]));
  await flush();
  assert.equal(f.state.items.value[0].agent_id, "new-engine");
});

test("hidden document pauses and aborts reads, resume refreshes immediately, scope disposal removes visibility and polling work", async (t) => {
  const f = setup(t); await flush();
  f.calls[0].result.resolve(response([record(row())])); await flush();
  const old = f.state.refresh(); await flush();
  f.page.visibility("hidden");
  assert.equal(f.incremental[0].signal.aborted, true);
  assert.equal(f.state.items.value.length, 1, "visibility is not a new domain fact");
  assert.equal(f.state.loading.value, false);
  t.mock.timers.tick(30000); await f.state.refresh(); assert.equal(f.incremental.length, 1);
  f.page.visibility("visible"); await flush(); assert.equal(f.incremental.length, 2);
  f.incremental[0].result.resolve(changes([record(row("hidden-stale"))])); await old;
  f.incremental[1].result.resolve({ reset: { reason: "directory_changed" } }); await flush();
  f.calls[1].result.resolve(response([record(row("resumed"))])); await flush();
  assert.equal(f.state.items.value[0].agent_id, "resumed");
  f.scope.stop();
  t.mock.timers.tick(30000); f.page.visibility("hidden"); f.page.visibility("visible");
  adoptUserScope("after-dispose"); f.session.value = "B"; await flush(); await f.state.refresh();
  assert.equal(f.calls.length, 2);
  assert.deepEqual(f.state.items.value, []);
});

test("disabled and null session bindings do not read, enabling starts immediately and disposal aborts a pending read", async (t) => {
  const f = setup(t, false); await flush();
  await f.state.refresh(); t.mock.timers.tick(10000); await flush(); assert.equal(f.calls.length, 0);
  f.enabled.value = true; await flush(); assert.equal(f.calls.length, 1);
  f.session.value = null;
  assert.equal(f.calls[0].signal.aborted, true);
  f.calls[0].result.resolve(response([record(row("stale"))])); await flush();
  assert.deepEqual(f.state.items.value, []);
  t.mock.timers.tick(10000); await flush(); assert.equal(f.calls.length, 1);
  f.session.value = "B"; await flush(); assert.equal(f.calls.length, 2);
  f.scope.stop(); assert.equal(f.calls[1].signal.aborted, true);
  f.calls[1].result.reject(new Error("unmounted failure")); await flush();
  assert.equal(f.state.error.value, null);
  assert.equal(f.state.loading.value, false);
});
