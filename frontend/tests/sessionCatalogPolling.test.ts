import assert from "node:assert/strict";
import test from "node:test";
import { fetchSessionStatusBatches } from "../src/utils/sessionStatusBatches";
import { sessionCatalogFixtureResponse } from "./fixtures/sessionCatalog.mjs";

test("shared browser catalog fixture returns targeted metadata, scoped pages and a read-cursor-independent version", () => {
  const rows = [
    { id: "a", binding_state: "bound", connection_id: "a", archived: 0 },
    { id: "b", binding_state: "bound", connection_id: "b", archived: 0 },
    { id: "legacy", binding_state: "legacy_unresolved", connection_id: null, archived: 0 },
    { id: "archived", binding_state: "bound", connection_id: "a", archived: 1 },
  ];
  const base = "http://fixture.invalid/api/sessions";
  assert.equal(sessionCatalogFixtureResponse(`${base}/metadata?id=b`, rows).json.item.id, "b");
  assert.equal(sessionCatalogFixtureResponse(`${base}/metadata?id=missing`, rows).status, 404);
  assert.deepEqual(sessionCatalogFixtureResponse(`${base}?limit=1&offset=1&connection_id=a&include_legacy=1`, rows).json.items.map((row: { id: string }) => row.id), ["legacy"]);
  assert.equal(sessionCatalogFixtureResponse(`${base}?limit=1&connection_id=a&include_legacy=1`, rows).json.total, 2);
  assert.equal(sessionCatalogFixtureResponse(`${base}/metadata?id=archived`, rows).json.item.archived, 1);
  const first = sessionCatalogFixtureResponse(`${base}?paging=cursor&limit=1&connection_id=a&include_legacy=1`, rows).json;
  assert.equal(first.has_more, true); assert.equal("total" in first, false);
  assert.deepEqual(first.items.map((row: { id: string }) => row.id), ["legacy"]);
  const last = sessionCatalogFixtureResponse(`${base}?paging=cursor&limit=1&connection_id=a&include_legacy=1&cursor=${first.next_cursor}`, rows).json;
  assert.deepEqual(last.items.map((row: { id: string }) => row.id), ["a"]);
  assert.equal(last.has_more, false); assert.equal(last.next_cursor, null);
  assert.equal(sessionCatalogFixtureResponse(`${base}?paging=cursor&cursor=broken`, rows).status, 400);
  const token = (items: unknown[]) => sessionCatalogFixtureResponse(`${base}/catalog-version`, items).json.catalog_version;
  assert.equal(token(rows), token(rows.map(row => ({ ...row, last_read_completed_run_id: "seen", last_read_completed_rev: 9 }))));
  assert.notEqual(token(rows), token(rows.map(row => ({ ...row, title: "renamed" }))));
});

const settle = () => new Promise<void>(resolve => setImmediate(resolve));
test("status batches retain every ID, run at most four requests, and isolate one failed chunk", async () => {
  const ids = Array.from({ length: 1101 }, (_, i) => `s-${i}`);
  let active = 0, maximum = 0;
  const calls: string[][] = [];
  const result = await fetchSessionStatusBatches(ids, async chunk => {
    calls.push(chunk); active++; maximum = Math.max(maximum, active);
    await settle(); active--;
    if (chunk[0] === "s-200") throw new Error("one connection offline");
    return chunk.map(id => ({ id, session_id: id, result: "not_found" as const }));
  }, () => {});
  assert.equal(maximum, 4); assert.equal(calls.length, 6);
  assert.ok(calls.every(chunk => chunk.length <= 200)); assert.deepEqual(result.map(item => item.id), ids);
  assert.equal(result.filter(item => item.result === "unavailable").length, 200);
});
test("engine changes abort the remaining status chunks instead of dispatching into the new namespace", async () => {
  let current = true; let calls = 0;
  await assert.rejects(fetchSessionStatusBatches(Array.from({ length: 1000 }, (_, i) => String(i)), async chunk => {
    calls++; current = false; return chunk.map(id => ({ id, session_id: id, result: "not_found" as const }));
  }, () => { if (!current) throw new DOMException("changed", "AbortError"); }), { name: "AbortError" });
  assert.equal(calls, 1);
});
test("visible status ticks discover new sessions without reloading unchanged pages or waiting for the catalog", async () => {
  const previousWindow = globalThis.window, previousDocument = globalThis.document;
  const intervals = new Map<number, () => void>();
  const api = await import("../src/api");
  const { adoptUserScope } = await import("../src/utils/userScope");
  const { sessionsCache } = await import("../src/caches/resources");
  const { useSessionStatus } = await import("../src/composables/useSessionStatus");
  (globalThis as any).window = { setInterval(callback: () => void, ms: number) { intervals.set(ms, callback); return ms; }, addEventListener() {} };
  (globalThis as any).document = { visibilityState: "visible", hasFocus: () => false, addEventListener() {} };
  const paged = api.sessions.listCursor, probe = api.sessions.catalogVersion, status = api.sessions.status;
  let revision = "v1", pageCalls = 0, probes = 0, statusCalls = 0;
  api.sessions.listCursor = async () => { pageCalls++; return { items: (revision === "v1" ? ["v1"] : ["v1", "v2"]).map(id => ({ id, agent_id: "m", binding_state: "bound", connection_id: "connection", product_id: "product", engine_session_id: id })) as never, has_more: false, next_cursor: null, catalog_version: revision }; };
  api.sessions.catalogVersion = async () => { probes++; return { catalog_version: revision }; };
  api.sessions.status = async () => { statusCalls++; return { items: [], server_time: new Date().toISOString() }; };
  try {
    adoptUserScope("poll-owner"); await sessionsCache.get();
    useSessionStatus(() => "v1"); await settle();
    for (let i = 0; i < 3; i++) { intervals.get(5000)!(); await settle(); }
    assert.ok(statusCalls >= 3); assert.equal(pageCalls, 1); assert.equal(probes, 3);

    revision = "v2";
    intervals.get(5000)!(); await settle();
    assert.equal(pageCalls, 2);
    assert.deepEqual(sessionsCache.items.value.map(item => item.id), ["v1", "v2"]);

    let release!: (value: { catalog_version: string }) => void;
    let pendingProbes = 0;
    api.sessions.catalogVersion = () => new Promise(resolve => { pendingProbes++; release = resolve; });
    const before = statusCalls;
    intervals.get(5000)!(); await settle();
    intervals.get(5000)!(); await settle();
    assert.ok(statusCalls > before, "slow catalog probes cannot block the status read");
    assert.equal(pendingProbes, 1, "slow catalog probes share an in-flight request");
    release({ catalog_version: revision }); await settle();

    Object.assign(document, { visibilityState: "hidden" });
    intervals.get(5000)!(); await settle();
    assert.equal(pendingProbes, 1);
  } finally {
    sessionsCache.clear(); api.sessions.listCursor = paged; api.sessions.catalogVersion = probe; api.sessions.status = status;
    (globalThis as any).window = previousWindow; (globalThis as any).document = previousDocument;
  }
});
