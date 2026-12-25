import assert from "node:assert/strict";
import test from "node:test";
import { engineConnections, sessions, ApiError } from "../src/api";
import { adoptUserScope } from "../src/utils/userScope";
(globalThis as Record<string, unknown>).window = { location: { origin: "http://engine-fixture.invalid" } };
const originalFetch = globalThis.fetch;
test("connection API sends shared DTO fields, encodes ids and supplies CAS revision on deletion", async () => {
  adoptUserScope("engine-api");
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), init: init ?? {} }); return Response.json({ connections: [] }); };
  try {
    await engineConnections.list();
    const input = { name: "Remote", endpoint: "https://example.test", product_id: "p", private_key_pem: "fixture-only" };
    await engineConnections.create(input); await engineConnections.test(input);
    await engineConnections.edit("a/b", { name: "Renamed", expected_revision: "2" });
    await engineConnections.remove("a/b", "3");
    await engineConnections.testStored("a/b", { expected_revision: "3", endpoint: "https://candidate.test" });
    await engineConnections.select("a/b", { expected_revision: "3" });
    await engineConnections.deactivate("a/b", "4");
    assert.equal(calls[0].url, "http://engine-fixture.invalid/api/engine-connections");
    assert.equal(calls[1].init.method, "POST"); assert.deepEqual(JSON.parse(String(calls[1].init.body)), input);
    assert.equal(calls[2].url, "/api/engine-connections/test");
    assert.equal(calls[3].url, "/api/engine-connections/a%2Fb"); assert.deepEqual(JSON.parse(String(calls[3].init.body)), { name: "Renamed", expected_revision: "2" });
    assert.equal(calls[4].init.method, "DELETE"); assert.deepEqual(JSON.parse(String(calls[4].init.body)), { expected_revision: "3" });
    assert.equal(calls[5].url, "/api/engine-connections/a%2Fb/test");
    assert.deepEqual(JSON.parse(String(calls[5].init.body)), { expected_revision: "3", endpoint: "https://candidate.test" });
    assert.equal(calls[6].url, "/api/engine-connections/a%2Fb/select");
    assert.equal(calls[6].init.method, "POST");
    assert.deepEqual(JSON.parse(String(calls[6].init.body)), { expected_revision: "3" });
    assert.equal(calls[7].url, "/api/engine-connections/a%2Fb/sharing");
    assert.deepEqual(JSON.parse(String(calls[7].init.body)), { expected_revision: "4", allow_configuration_snapshot: false });
    assert.equal(calls.some(call => JSON.stringify(call.init).includes("register")), false);
  } finally { globalThis.fetch = originalFetch; }
});
test("session list selection is explicit while existing-session operations submit only their fixed product session target", async () => {
  adoptUserScope("engine-session-api");
  const calls: { url: string; init: RequestInit }[] = [];
  globalThis.fetch = async (url, init) => { calls.push({ url: String(url), init: init ?? {} }); return Response.json({ items: [] }); };
  try {
    await sessions.list(undefined, false, "engine-a");
    await sessions.listPaged({ limit: 10, offset: 0, connection_id: "engine-b" });
    await sessions.fork("product-session-a", "fork-checkpoint", "fork-request");
    assert.equal(new URL(calls[0].url).searchParams.get("connection_id"), "engine-a");
    assert.equal(new URL(calls[1].url).searchParams.get("connection_id"), "engine-b");
    assert.deepEqual(JSON.parse(String(calls[2].init.body)), { session_id: "product-session-a", checkpoint_id: "fork-checkpoint", request_id: "fork-request" });
  } finally { globalThis.fetch = originalFetch; }
});
test("production unsupported identity is an observable API failure and never a successful fixture fallback", async () => {
  adoptUserScope("engine-api-failure"); let calls = 0;
  globalThis.fetch = async () => { calls++; return Response.json({ error: "Engine connection request failed", code: "ENGINE_IDENTITY_UNSUPPORTED", retryable: false }, { status: 502 }); };
  try {
    await assert.rejects(engineConnections.test({ name: "Remote", endpoint: "https://example.test", product_id: "p", private_key_pem: "fixture-only" }), (e: unknown) => e instanceof ApiError && e.code === "ENGINE_IDENTITY_UNSUPPORTED" && !e.retryable);
    assert.equal(calls, 1);
  } finally { globalThis.fetch = originalFetch; }
});
test("late connection directory JSON from a previous account cannot return to the new account", async () => {
  adoptUserScope("engine-api-old"); let resolve!: (value: unknown) => void;
  globalThis.fetch = async () => ({ ok: true, status: 200, json: () => new Promise(yes => { resolve = yes; }) }) as Response;
  try {
    const pending = engineConnections.list(); await Promise.resolve(); await Promise.resolve();
    adoptUserScope("engine-api-new"); resolve({ connections: [] });
    await assert.rejects(pending, (e: unknown) => e instanceof DOMException && e.name === "AbortError");
  } finally { globalThis.fetch = originalFetch; }
});
