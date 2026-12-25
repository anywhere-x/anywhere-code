/** Product session status: batch reads, ownership and observed completion cursors. */
import Database from "better-sqlite3";
import request from "supertest";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "../db/schema";
import { sessionCatalogVersion } from "../db/session-catalog";

const { testDb, readStatuses, readJournal } = vi.hoisted(() => ({
  testDb: { current: null as unknown as Database.Database },
  readStatuses: vi.fn(),
  readJournal: vi.fn(),
}));
vi.mock("../db", () => ({ getDb: () => testDb.current }));
vi.mock("../services/engine/connection", async (original) => ({ ...await original<object>(), getClient: () => ({ readSessionStatuses: readStatuses, journal: readJournal }) }));
import sessionsRouter from "./sessions";
function app() { const a = express(); a.use(express.json()); a.use("/api/sessions", sessionsRouter); return a; }
function insert(id: string, owner = "local-user") {
  testDb.current.prepare("INSERT INTO sessions (id,agent_id,owner_user_id,title,created_at,updated_at) VALUES (?,'m',?,?,?,?)")
    .run(id, owner, `title-${id}`, "2026-11-05", "2026-11-05");
}
function status(id: string, lastActivityAt: number | null = null) {
  return { session_id: id, main_agent_id: "m", result: "ok", lifecycle: "active", activity: "idle",
    pending_block_count: 0,
    summary: { rev: 8, agent_rev: 6, working: false, last_outcome: "completed", last_activity_at: lastActivityAt,
      last_completed: { run_id: "run-completed", outcome: "completed", ended_at: 100 },
      attention: [] as { agent_id: string; block_id: string; kind: "question" | "approval" }[] },
  };
}
beforeEach(() => {
  testDb.current = new Database(":memory:"); testDb.current.exec(SCHEMA_SQL);
  const connection = testDb.current.prepare(`INSERT INTO engine_connections(connection_id,owner_user_id,name,kind,endpoint,product_id,connection_revision,product_auth_version,product_key_version,engine_api_version,client_sdk_version,endpoint_policy,principal_scope,engine_subject,transport_key_revision,credential_ref,state,created_at,updated_at)
    VALUES (?,'local-user','fixture','manual_remote','https://fixture.invalid','p','1','1','1','1','1','verified_https','user','fixture','1',?,'active','','')`);
  for (const id of ["a", "b", "c"]) connection.run(id, `credential-${id}`);
  testDb.current.exec("UPDATE engine_connections SET kind='builtin_local', endpoint='http://127.0.0.1:1', endpoint_policy='trusted_host_loopback' WHERE connection_id='a'");
  readStatuses.mockReset(); readStatuses.mockImplementation(async (ids: string[]) => ({ items: ids.map(id => status(id)) }));
  readJournal.mockReset();
});
afterEach(() => testDb.current.close());

describe("session catalog version and paging", () => {
  const version = (owner = "local-user") => sessionCatalogVersion(testDb.current, owner).catalog_version;
  it("tracks committed owner changes, bindings, archive/title and deletion without read-receipt churn", async () => {
    const db = testDb.current;
    const empty = version(); insert("mine"); const created = version(); expect(created).not.toBe(empty);
    const other = version("other"); insert("foreign", "other"); expect(version()).toBe(created); expect(version("other")).not.toBe(other);
    expect(() => db.transaction(() => { insert("rollback"); db.prepare("UPDATE sessions SET title='rolled back' WHERE id='mine'").run(); throw new Error("rollback"); })()).toThrow("rollback");
    expect(version()).toBe(created);
    for (const sql of ["UPDATE sessions SET title='renamed' WHERE id='mine'", "UPDATE sessions SET archived=1 WHERE id='mine'", "INSERT INTO engine_session_bindings VALUES ('mine','local-user','c','p','engine','m','1')", "DELETE FROM engine_session_bindings WHERE product_session_id='mine'"]) {
      const before = version(); db.exec(sql); expect(version()).not.toBe(before);
    }
    const beforeRead = version();
    await request(app()).post("/api/sessions/mark-read").send({ id: "mine", completed_run_id: "completed", rev: 9 }).expect(200);
    expect(version()).toBe(beforeRead);
    db.prepare("DELETE FROM sessions WHERE id='mine'").run(); expect(version()).not.toBe(beforeRead);
    const mineProbe = await request(app()).get("/api/sessions/catalog-version").expect(200);
    const otherProbe = await request(app()).get("/api/sessions/catalog-version").set("X-User-Id", "other").expect(200);
    expect(mineProbe.body.catalog_version).toBe(version()); expect(otherProbe.body.catalog_version).toBe(version("other"));
  });
  it("uses a constant number of SELECTs and preserves deterministic complete scoped pages plus legacy rows", async () => {
    const db = testDb.current;
    db.transaction(() => { for (let i = 0; i < 601; i++) { const id = `s-${String(i).padStart(4, "0")}`; insert(id); if (i < 600) db.prepare("INSERT INTO engine_session_bindings VALUES (?, 'local-user', ?, 'p', ?, 'm','1')").run(id, i % 2 ? "a" : "b", id); } insert("foreign", "other"); })();
    const prepare = vi.spyOn(db, "prepare");
    const first = await request(app()).get("/api/sessions").query({ limit: 200, offset: 0, connection_id: "a", include_legacy: 1 }).expect(200);
    // One indexed selection check plus the page, count and catalog revision reads.
    expect(prepare.mock.calls.filter(([sql]) => /^SELECT/i.test(sql))).toHaveLength(4);
    prepare.mockRestore();
    const second = await request(app()).get("/api/sessions").query({ limit: 200, offset: 200, connection_id: "a", include_legacy: 1 }).expect(200);
    const items = [...first.body.items, ...second.body.items];
    expect(first.body.total).toBe(301); expect(new Set(items.map(item => item.id)).size).toBe(301);
    expect(items.filter(item => item.binding_state === "legacy_unresolved").map(item => item.id)).toEqual(["s-0600"]);
    expect(items.every(item => item.connection_id === "a" || item.binding_state === "legacy_unresolved")).toBe(true);
    expect(items.map(item => item.id)).toEqual(items.map(item => item.id).sort().reverse());
    const cursorPrepare = vi.spyOn(db, "prepare");
    const cursorFirst = await request(app()).get("/api/sessions").query({ paging: "cursor", limit: 200, connection_id: "a", include_legacy: 1 }).expect(200);
    expect(cursorPrepare.mock.calls.filter(([sql]) => /^SELECT/i.test(sql))).toHaveLength(3);
    expect(cursorPrepare.mock.calls.some(([sql]) => /COUNT\s*\(|\bOFFSET\b/i.test(sql))).toBe(false);
    cursorPrepare.mockRestore();
    expect(cursorFirst.body).not.toHaveProperty("total"); expect(cursorFirst.body.has_more).toBe(true);
    const cursorLast = await request(app()).get("/api/sessions").query({ paging: "cursor", limit: 200, connection_id: "a", include_legacy: 1, cursor: cursorFirst.body.next_cursor }).expect(200);
    expect(cursorLast.body.has_more).toBe(false); expect(cursorLast.body.next_cursor).toBeNull();
    expect([...cursorFirst.body.items, ...cursorLast.body.items]).toEqual(items);
    for (const invalid of [{ cursor: "broken" }, { limit: "invalid" }, { limit: 0 }, { limit: 501 }, { offset: 0 }]) {
      await request(app()).get("/api/sessions").query({ paging: "cursor", ...invalid }).expect(400);
    }
    expect(readStatuses).not.toHaveBeenCalled();
  });
});

describe("POST /api/sessions/status", () => {
  it("queries the engine in one batch and returns its committed summary and product read cursor", async () => {
    insert("one"); insert("two");
    const one = { ...status("one"), activity: "running", pending_block_count: 1 };
    one.summary.working = true;
    one.summary.attention.push({ agent_id: "child", block_id: "q", kind: "question" });
    readStatuses.mockResolvedValue({ items: [one, { session_id: "two", result: "not_found" }] });
    const response = await request(app()).post("/api/sessions/status").send({ session_ids: ["one", "two", "one"] });
    expect(response.status).toBe(200);
    expect(readStatuses).toHaveBeenCalledExactlyOnceWith(["one", "two"]);
    expect(response.body.items[0]).toMatchObject({ ...one, id: "one", last_read_completed_rev: 0 });
    expect(response.body.items[1].result).toBe("not_found");
  });
  it("never forwards other users' IDs to the engine", async () => {
    insert("mine", "a"); insert("other", "b");
    const response = await request(app()).post("/api/sessions/status").set("X-User-Id", "a").send({ session_ids: ["mine", "other"] });
    expect(response.status).toBe(200);
    expect(readStatuses).toHaveBeenCalledExactlyOnceWith(["mine"]);
    expect(response.body.items.find((i: { id: string }) => i.id === "other")).toEqual({ id: "other", session_id: "other", result: "not_found" });
  });
  it("accepts empty batches and rejects missing, malformed and over-sized requests", async () => {
    expect((await request(app()).post("/api/sessions/status").send({ session_ids: [] })).body.items).toEqual([]);
    expect(readStatuses).not.toHaveBeenCalled();
    for (const session_ids of [undefined, "one", [""], Array(201).fill("one")]) {
      expect((await request(app()).post("/api/sessions/status").send({ session_ids })).status).toBe(400);
    }
  });
  it("reorders both catalog read surfaces from the engine's conversation time without a current-session stream", async () => {
    insert("older"); insert("newer"); insert("pinned");
    const db = testDb.current;
    db.prepare("UPDATE sessions SET updated_at=?,pinned=? WHERE id=?").run("2026-11-14T10:05:00.000Z", 0, "newer");
    db.prepare("UPDATE sessions SET pinned=1 WHERE id='pinned'").run();
    const activeAt = "2026-11-14T10:10:00.000Z";
    readStatuses.mockResolvedValue({ items: [status("older", Date.parse(activeAt) / 1000)] });
    const before = sessionCatalogVersion(db, "local-user").catalog_version;
    const response = await request(app()).post("/api/sessions/status").send({ session_ids: ["older"] }).expect(200);
    expect(response.body.items[0].updated_at).toBe(activeAt);
    expect(sessionCatalogVersion(db, "local-user").catalog_version).not.toBe(before);
    for (const query of [{}, { paging: "cursor", limit: 200 }]) {
      const list = await request(app()).get("/api/sessions").query(query).expect(200);
      expect(list.body.items.map((item: { id: string }) => item.id)).toEqual(["pinned", "older", "newer"]);
      expect(list.body.items[1].last_activity_at).toBe(activeAt);
    }
    const detail = await request(app()).get("/api/sessions/metadata").query({ id: "older" });
    // The metadata endpoint is shared by direct session navigation and the sidebar.
    expect(detail.status).toBe(200);
    expect(detail.body.item.last_activity_at).toBe(activeAt);
  });
  it("does not manufacture activity for repeated, older, invalid or unavailable status reads", async () => {
    insert("one");
    const db = testDb.current, activeAt = "2026-11-14T10:10:00.000Z";
    db.prepare("UPDATE sessions SET updated_at=? WHERE id='one'").run(activeAt);
    const version = sessionCatalogVersion(db, "local-user").catalog_version;
    for (const last_activity_at of [Date.parse(activeAt) / 1000, 1, null, undefined, 0, -1, NaN, Infinity, 1e20]) {
      readStatuses.mockResolvedValue({ items: [status("one", last_activity_at)] });
      const response = await request(app()).post("/api/sessions/status").send({ session_ids: ["one"] }).expect(200);
      expect(response.body.items[0].updated_at).toBe(activeAt);
      expect(sessionCatalogVersion(db, "local-user").catalog_version).toBe(version);
    }
    readStatuses.mockResolvedValue({ items: [{ session_id: "one", result: "unavailable", last_activity_at: Date.now() / 1000 }] });
    await request(app()).post("/api/sessions/status").send({ session_ids: ["one"] }).expect(200);
    expect(sessionCatalogVersion(db, "local-user").catalog_version).toBe(version);
  });
  it("preserves a newer send completed while a status read was in flight and rejects unsolicited activity", async () => {
    insert("one"); insert("unrequested"); insert("private", "other");
    const db = testDb.current, sentAt = "2026-11-14T10:20:00.000Z";
    readStatuses.mockImplementation(async () => {
      db.prepare("UPDATE sessions SET updated_at=? WHERE id='one'").run(sentAt);
      return { items: [
        status("one", Date.parse("2026-11-14T10:10:00.000Z") / 1000),
        status("unrequested", Date.now() / 1000),
        status("private", Date.now() / 1000),
      ] };
    });
    const response = await request(app()).post("/api/sessions/status").send({ session_ids: ["one", "private"] }).expect(200);
    expect(response.body.items[0].updated_at).toBe(sentAt);
    expect(db.prepare("SELECT updated_at FROM sessions WHERE id='unrequested'").get()).toEqual({ updated_at: "2026-11-05" });
    expect(db.prepare("SELECT updated_at FROM sessions WHERE id='private'").get()).toEqual({ updated_at: "2026-11-05" });
    expect(response.body.items[1]).toEqual({ id: "private", session_id: "private", result: "not_found" });
  });
  it("keeps metadata edits and empty updates separate from conversation activity", async () => {
    insert("one");
    for (const update of [{ title: "renamed" }, { pinned: true }, { group_name: "group" }, {}]) {
      await request(app()).post("/api/sessions/update").send({ id: "one", ...update }).expect(200);
      expect(testDb.current.prepare("SELECT updated_at FROM sessions WHERE id='one'").get()).toEqual({ updated_at: "2026-11-05" });
    }
    expect((await request(app()).get("/api/sessions")).body.items[0]).toMatchObject({ title: "renamed", pinned: 1, group_name: "group" });
  });
  it("reports engine failures instead of returning idle", async () => {
    insert("one"); readStatuses.mockRejectedValue(new Error("offline"));
    const response = await request(app()).post("/api/sessions/status").send({ session_ids: ["one"] });
    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(response.body).not.toHaveProperty("items");
  });
});

describe("GET /api/sessions/event_journal Debug pagination", () => {
  it("forwards the declared child and cursor without adapting raw event identities", async () => {
    insert("mine");
    const data = { session_id: "mine", agent_id: "child", items: [{ seq: 2, type: "wait.started", payload: { block: { kind: "question" } } }], page: { has_more: true, next_before_seq: 2 } };
    readJournal.mockResolvedValue(data);
    const response = await request(app()).get("/api/sessions/event_journal").query({ session_id: "mine", agent_id: "child", limit: 2, before_seq: 3 });
    expect(response.status).toBe(200);
    expect(readJournal).toHaveBeenCalledExactlyOnceWith("mine", "child", { limit: 2, before_seq: 3 });
    expect(response.body).toEqual(data);
  });
  it("rejects other users and invalid paging before any engine call", async () => {
    insert("private", "other"); insert("mine");
    expect((await request(app()).get("/api/sessions/event_journal").query({ session_id: "private" })).status).toBe(404);
    for (const field of ["limit", "before_seq"]) for (const value of ["0", "-1", "1.5", "invalid", "9007199254740992"]) {
      expect((await request(app()).get("/api/sessions/event_journal").query({ session_id: "mine", [field]: value })).status).toBe(400);
    }
    expect(readJournal).not.toHaveBeenCalled();
  });
  it("returns errors instead of a successful empty Debug page", async () => {
    insert("mine"); readJournal.mockRejectedValue(new Error("engine offline"));
    const response = await request(app()).get("/api/sessions/event_journal").query({ session_id: "mine", agent_id: "m" });
    expect(response.status).toBeGreaterThanOrEqual(500);
    expect(response.body).not.toHaveProperty("items");
  });
});

describe("observed completion read cursors", () => {
  it("records only the observed completion and refuses to let an older read overwrite it", async () => {
    insert("one");
    const mark = (run_id: string, rev: number) => request(app()).post("/api/sessions/mark-read").send({ id: "one", completed_run_id: run_id, rev });
    expect((await mark("new", 9)).status).toBe(200);
    expect((await mark("old", 4)).status).toBe(200);
    const response = await request(app()).post("/api/sessions/status").send({ session_ids: ["one"] });
    expect(response.body.items[0].last_read_completed_run_id).toBe("new");
    expect(response.body.items[0].last_read_completed_rev).toBe(9);
  });
  it("validates the observed identity and preserves user ownership", async () => {
    insert("one", "other");
    expect((await request(app()).post("/api/sessions/mark-read").send({ id: "one", completed_run_id: "run", rev: 1 })).status).toBe(404);
    insert("mine");
    expect((await request(app()).post("/api/sessions/mark-read").send({ id: "mine" })).status).toBe(400);
  });
  it("lists product metadata and read cursors without runtime state columns", async () => {
    insert("one");
    const response = await request(app()).get("/api/sessions");
    expect(response.status).toBe(200);
    expect(response.body.items[0]).toHaveProperty("last_read_completed_rev", 0);
    for (const key of ["run_state", "run_state_revision", "paused_reason", "active_reply_id", "unread", "owner_user_id", "workspaces"]) expect(response.body.items[0]).not.toHaveProperty(key);
  });
});
