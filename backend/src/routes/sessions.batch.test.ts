/** Lifecycle regressions keep the real Route → middleware → facade → SDK boundary. */
import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { TransportError, type SessionArchiveRequest, type SessionLifecycleRequest } from "@anywhere-x/engine-sdk";
import { SCHEMA_SQL } from "../db/schema";

const state = vi.hoisted(() => ({
  db: null as unknown as Database.Database,
  archive: vi.fn(), restore: vi.fn(), deleteSession: vi.fn(), statuses: vi.fn(),
  subagents: vi.fn(),
  terminalClose: vi.fn(), browserClose: vi.fn(), browserSuspend: vi.fn(), browserRestore: vi.fn(), timeline: vi.fn(), stream: vi.fn(), context: vi.fn(), scan: vi.fn(),
}));
vi.mock("../db", () => ({ getDb: () => state.db }));
vi.mock("../config", async original => {
  const actual = await original<typeof import("../config")>();
  return { ...actual, productConfig: { ...actual.productConfig, auth: { ...actual.productConfig.auth, authEnabled: true } } };
});
vi.mock("@anywhere-x/engine-sdk", async original => {
  const actual = await original<typeof import("@anywhere-x/engine-sdk")>();
  return { ...actual, AnywhereClient: class {
    constructor(private readonly options: { baseUrl: string; auth(): unknown }) {}
    archiveSessionNext(input: SessionArchiveRequest) { this.options.auth(); return state.archive(this.options.baseUrl, input); }
    restoreSession(input: SessionLifecycleRequest) { this.options.auth(); return state.restore(this.options.baseUrl, input); }
    deleteSession(input: SessionLifecycleRequest) { this.options.auth(); return state.deleteSession(this.options.baseUrl, input); }
    readSessionStatuses(ids: string[]) { this.options.auth(); return state.statuses(this.options.baseUrl, ids); }
    readSessionTimeline(...args: unknown[]) { this.options.auth(); return state.timeline(this.options.baseUrl, ...args); }
    readSessionSubagents(...args: unknown[]) { this.options.auth(); return state.subagents(this.options.baseUrl, ...args); }
    streamSessionUpdates(...args: unknown[]) { this.options.auth(); return state.stream(this.options.baseUrl, ...args); }
    context(...args: unknown[]) { this.options.auth(); return state.context(this.options.baseUrl, ...args); }
  } };
});
vi.mock("../services/device-runtime-client", () => ({ connectTerminalDevice: async () => ({ terminalClose: state.terminalClose }) }));
vi.mock("../services/project-resources", async original => ({
  ...await original<typeof import("../services/project-resources")>(),
  scanProjectResources: (...args: unknown[]) => state.scan(...args),
}));
vi.mock("../services/browser-settings", async original => ({
  ...await original<typeof import("../services/browser-settings")>(),
  destroyDesktopBrowser: (...args: unknown[]) => state.browserClose(...args),
  suspendDesktopBrowser: (...args: unknown[]) => state.browserSuspend(...args),
  restoreDesktopBrowser: (...args: unknown[]) => state.browserRestore(...args),
}));

import { EngineConnectionStore } from "../db/engine-connections";
import { EngineCredentialVault } from "../services/engine/credential-vault";
import { EngineContextResolver } from "../services/engine/context";
import { ScopedEngineClients } from "../services/engine/scoped-clients";
import { ScopedTransportKeyCache } from "../services/engine/scoped-seal";
import type { engineBackendServices } from "../services/engine/backend-context";
import type { EngineIdentitySDK } from "../services/engine/identity";
import { createEngineSessionContextMiddleware } from "./engine-session-context";
import sessionsRouter from "./sessions";
import timelineRouter from "./timeline";
import { registerHostedSideChat } from "../services/side-chat-registry";
import { deleteArchivedSession, updateSessionArchive } from "../services/session-lifecycle";

let root: string;
let app: express.Express;
let store: EngineConnectionStore;
let connections: string[];
const fault = (code: string, status = 400) => Object.assign(new Error(code), { code, status, retryable: false });
const activeStatus = (session_id: string, runId?: string) => ({
  session_id, result: "ok", lifecycle: "active", activity: "idle", main_agent_id: "main", pending_block_count: 0,
  summary: { rev: 8, agent_rev: 7, working: false, last_outcome: runId ? "completed" : null,
    last_activity_at: null, last_completed: runId ? { run_id: runId, outcome: "completed", ended_at: 100 } : null, attention: [] },
} as const);
/** The first archive request only checks; the product never winds a session down on its own. */
const archiveCheck = (sessionId: string) => ({ session_id: sessionId, request_id: expect.any(String) });
/** Only the user's explicit confirmation lets the product ask the engine to wind down. */
const archiveForced = (sessionId: string) => ({ session_id: sessionId, request_id: expect.any(String), close_active: true });
const restoreInput = (sessionId: string) => ({ session_id: sessionId, request_id: expect.any(String) });
/** Engine session ids the fixture engine reports as still having open work (AR-01). */
const running = new Set<string>();
const row = (id: string) => state.db.prepare("SELECT archived,title,updated_at FROM sessions WHERE id=?").get(id);
function insert(id: string, archived = 0, connection = 0, owner = "alice", bound = true): void {
  state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,title,archived,created_at,updated_at) VALUES (?,'main',?,?,?,'2026-11-01','2026-11-01')")
    .run(id, owner, id, archived);
  if (bound) store.bindSession({ owner_user_id: owner, product_session_id: id, connection_id: connections[connection], product_id: "product", engine_session_id: `engine-${id}`, main_agent_id: "main", binding_revision: "1" });
}
function terminal(id: string) {
  state.db.prepare("INSERT INTO terminals(id,owner_user_id,session_id,device_id,runtime_terminal_id,root,state,created_at,updated_at) VALUES (?,'alice',?,'device','pty','/tmp','running','','')").run(`pty-${id}`, id);
}
function revalidate(connection = 0): void {
  const current = store.connection("alice", connections[connection])!;
  store.edit("alice", current.connection_id, current.connection_revision, { verified: {
    ...current, endpoint: "https://revalidated.test", product_auth_version: "2", product_key_version: "2", private_key_pem: "REVALIDATED-PRIVATE",
  } });
}
function reviseBinding(id: string): void {
  const binding = store.session("alice", id)!;
  state.db.prepare("DELETE FROM engine_session_bindings WHERE product_session_id=? AND owner_user_id='alice'").run(id);
  store.bindSession({ ...binding, binding_revision: "2" });
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "session-lifecycle-"));
  state.db = new Database(":memory:"); state.db.pragma("foreign_keys=ON"); state.db.exec(SCHEMA_SQL);
  vi.resetAllMocks(); running.clear();
  // Like the engine (AR-01, AR-12): without close_active an archive only checks, and a session
  // that still has work is refused with the structured blockers; close_active winds down and archives.
  state.archive.mockImplementation(async (_endpoint, { session_id, request_id, close_active }) => {
    if (close_active !== true && running.has(session_id)) {
      throw Object.assign(new Error("ARCHIVE_BLOCKED: The session still has work"), { code: "ARCHIVE_BLOCKED", status: 400, retryable: false,
        archiveDetails: { activity: "running", pending_block_count: 0, queued_input_count: 1 } });
    }
    running.delete(session_id);
    return { session_id, request_id, status: "archived" };
  });
  state.restore.mockImplementation(async (_endpoint, input) => ({ ...input, status: "restored" }));
  state.deleteSession.mockImplementation(async (_endpoint, input: SessionLifecycleRequest) => ({ ...input, status: "deleted" }));
  state.statuses.mockImplementation(async (_endpoint, ids: string[]) => ({ items: ids.map(id => activeStatus(id)) }));
  state.terminalClose.mockResolvedValue({ state: "closed" });
  state.browserClose.mockResolvedValue(undefined);
  state.browserSuspend.mockResolvedValue(undefined);
  state.browserRestore.mockResolvedValue(undefined);
  state.context.mockResolvedValue({ session_id: "engine-one", system_messages: [], entries: [] });
  state.scan.mockResolvedValue({ rules: [], globalRules: [], skills: [], subagents: [], mcps: [] });
  state.db.prepare("INSERT INTO agents(id,owner_user_id,name,is_default,created_at,updated_at) VALUES ('main','alice','Main',1,'','')").run();
  const vault = new EngineCredentialVault(state.db, root);
  store = new EngineConnectionStore(state.db, vault);
  const resolver = new EngineContextResolver(store);
  const sdk = { version: "0.4.0", signProductJwt: () => "fixture-jwt" } as unknown as EngineIdentitySDK;
  const clients = new ScopedEngineClients(sdk, vault, context => resolver.assertCurrent(context));
  const keys = new ScopedTransportKeyCache(sdk, context => resolver.assertCurrent(context));
  connections = ["a", "b"].map(name => store.create({ owner_user_id: "alice", name, kind: "manual_remote", endpoint: `https://${name}.test`, product_id: "product", product_auth_version: "1", product_key_version: "1", engine_api_version: "1", client_sdk_version: "0.4.0", endpoint_policy: "verified_https", principal_scope: "user", engine_subject: "remote-alice", transport_key_revision: "1", private_key_pem: "PRIVATE" }).connection_id);
  const services = { store, resolver, clients, keys } as ReturnType<typeof engineBackendServices>;
  app = express(); app.use(express.json());
  app.use((req, _res, next) => { Object.assign(req, { authUserId: req.header("X-Test-User") || "alice" }); next(); });
  app.use("/api/sessions", createEngineSessionContextMiddleware(() => services, undefined, { metadataReadPaths: ["/", "/metadata", "/catalog-version"] }), sessionsRouter, timelineRouter);
  app.use("/api/devices", createEngineSessionContextMiddleware(() => services), (_req, res) => res.json({ ok: true }));
});
afterEach(() => { state.db.close(); fs.rmSync(root, { recursive: true, force: true }); });

describe("explicit product-only removal after an offline archive", () => {
  const remove = (id: string, confirmation: string, user = "alice") => request(app).post("/api/sessions/remove-reference")
    .set("X-Test-User", user).send({ id, removal_confirmation_id: confirmation });
  it("keeps the row until confirmation, then removes only the host and its own side references without remote calls", async () => {
    insert("host"); insert("side", 0, 1); insert("other"); terminal("host"); terminal("side");
    registerHostedSideChat("alice", "host", "side");
    state.archive.mockRejectedValueOnce(new TransportError("offline"));
    const failed = await request(app).post("/api/sessions/update").send({ id: "host", archived: 1 }).expect(502);
    const confirmation = failed.body.removal_confirmation_id;
    expect(confirmation).toEqual(expect.any(String));
    await remove("host", confirmation, "bob").expect(404);
    await remove("other", confirmation).expect(409);
    await remove("host", "different").expect(409);
    expect(row("host")).toMatchObject({ archived: 0 });
    await remove("host", confirmation).expect(200, { id: "host", removed_side_chat_ids: ["side"] });
    for (const id of ["host", "side"]) {
      expect(row(id)).toBeUndefined(); expect(store.session("alice", id)).toBeUndefined();
    }
    for (const table of ["session_resource_closures", "terminals", "session_side_chats", "engine_session_bindings"]) {
      expect(state.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()).toEqual({ n: table === "engine_session_bindings" ? 1 : 0 });
    }
    for (const archived of [0, 1]) {
      const list = await request(app).get("/api/sessions").query({ archived }).expect(200);
      expect(list.body.items.map((item: { id: string }) => item.id)).toEqual(archived ? [] : ["other"]);
    }
    expect(state.archive).toHaveBeenCalledTimes(1);
    for (const call of [state.deleteSession, state.restore, state.terminalClose, state.browserClose, state.browserSuspend]) expect(call).not.toHaveBeenCalled();
  });
  it("offers removal only for offline batch rows and rejects a stale binding or superseded attempt", async () => {
    insert("one"); insert("blocked"); insert("ok");
    state.archive.mockRejectedValueOnce(fault("ENGINE_TIMEOUT", 504)).mockRejectedValueOnce(fault("ARCHIVE_BLOCKED"));
    const result = await request(app).post("/api/sessions/batch-update").send({ ids: ["one", "blocked", "ok"], archived: 1 }).expect(200);
    expect(result.body.failed).toEqual([{ id: "one", code: "ENGINE_TIMEOUT", removal_confirmation_id: expect.any(String) }, { id: "blocked", code: "ARCHIVE_BLOCKED" }]);
    state.archive.mockRejectedValueOnce(fault("ENGINE_UNAVAILABLE", 503));
    const retry = await request(app).post("/api/sessions/update").send({ id: "one", archived: 1 }).expect(503);
    await remove("one", result.body.failed[0].removal_confirmation_id).expect(409);
    reviseBinding("one");
    await remove("one", retry.body.removal_confirmation_id).expect(409);
    expect(row("one")).toMatchObject({ archived: 0 });
  });
});

describe("confirmed archive and restore", () => {
  it.each([true, false, 1, 0])("rejects archived=%s with location changes before engine or resource side effects", async archived => {
    insert("host", archived ? 0 : 1);
    if (archived) {
      insert("side");
      terminal("host");
      registerHostedSideChat("alice", "host", "side");
    }
    const db = state.db;
    db.exec("INSERT INTO projects VALUES ('existing','alice','Project',0,'','')");
    db.prepare("INSERT INTO settings VALUES ('alice','internal.project_engine_owner.v1:existing',?,'')").run(connections[0]);
    const snapshot = () => ["sessions", "settings", "projects", "project_workspaces", "engine_session_bindings",
      "session_catalog_revisions", "session_side_chats", "session_resource_closures", "terminals"].map(table =>
      db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all());
    const before = snapshot();
    const locationEdits = [
      { project_id: "existing" }, { project_id: null }, { project_path: "/a-new-project" },
      { workspaces: [] }, { active_workspace_id: "" },
    ];
    for (const edit of locationEdits) {
      await request(app).post("/api/sessions/update").send({ id: "host", archived, title: "Must not change", ...edit }).expect(400)
        .expect(result => expect(result.body).toMatchObject({ code: "SESSION_ARCHIVE_LOCATION_CONFLICT", retryable: false }));
    }
    for (const call of [state.archive, state.restore, state.deleteSession, state.terminalClose, state.browserClose,
      state.browserSuspend, state.browserRestore]) expect(call).not.toHaveBeenCalled();
    expect(snapshot()).toEqual(before);
  });

  it("checks the archive preconditions first and never winds a session down without the user's confirmation", async () => {
    insert("one"); insert("two", 0, 1);
    for (const [id, endpoint] of [["one", "https://a.test"], ["two", "https://b.test"]]) {
      const response = await request(app).post("/api/sessions/update").send({ id, archived: 1, session_id: "untrusted-other-key" }).expect(200);
      expect(response.body).toEqual({ id, updated: true, archived: true, engine_archived: true, resource_cleanup: { closed_session_ids: [id], deleted_side_chat_ids: [] } });
      expect(state.archive).toHaveBeenLastCalledWith(endpoint, archiveCheck(`engine-${id}`));
      expect(row(id)).toEqual({ archived: 1, title: id, updated_at: "2026-11-01" });
    }
    expect(state.archive).toHaveBeenCalledTimes(2);
    await request(app).post("/api/sessions/batch-update").send({ ids: ["one"], archived: false }).expect(200, { updated: ["one"], archived: false, failed: [] });
    expect(state.restore).toHaveBeenCalledExactlyOnceWith("https://a.test", restoreInput("engine-one"));
    expect(state.archive).toHaveBeenCalledTimes(2);
    expect(row("one")).toMatchObject({ archived: 0, updated_at: "2026-11-01" });
  });
  it.each([
    ["ARCHIVE_BLOCKED", 400], ["UNEXPECTED_ENGINE_ERROR", 500], ["ENGINE_UNREACHABLE", 503],
  ] as const)("retains all requested product metadata without retrying failed atomic archive: %s", async (code, status) => {
    insert("one");
    state.archive.mockRejectedValueOnce(fault(code, status));
    const response = await request(app).post("/api/sessions/update").send({ id: "one", archived: 1, title: "changed" });
    expect(response.status).toBe(status); expect(response.body.code).toBe(code);
    expect(state.archive).toHaveBeenCalledExactlyOnceWith("https://a.test", archiveCheck("engine-one"));
    expect(state.restore).not.toHaveBeenCalled(); expect(state.statuses).not.toHaveBeenCalled();
    expect(row("one")).toEqual({ archived: 0, title: "one", updated_at: "2026-11-01" });
  });
  it("reports a still-running session with the engine's blockers, stops nothing, and archives it on the user's confirmed retry", async () => {
    insert("one"); insert("side"); registerHostedSideChat("alice", "one", "side"); terminal("one"); running.add("engine-one");
    const blocked = await request(app).post("/api/sessions/update").send({ id: "one", archived: true });
    expect(blocked.status).toBe(400);
    expect(blocked.body).toMatchObject({ code: "ARCHIVE_BLOCKED", retryable: false,
      details: { activity: "running", pending_block_count: 0, queued_input_count: 1 } });
    // The refusal stopped nothing and changed nothing: the same input is still queued.
    expect(state.archive).toHaveBeenCalledExactlyOnceWith("https://a.test", archiveCheck("engine-one"));
    expect(state.restore).not.toHaveBeenCalled(); expect(state.terminalClose).not.toHaveBeenCalled(); expect(state.browserSuspend).not.toHaveBeenCalled();
    expect(row("one")).toEqual({ archived: 0, title: "one", updated_at: "2026-11-01" });
    expect(state.db.prepare("SELECT archived FROM sessions WHERE id='side'").get()).toEqual({ archived: 0 });
    // A batch reports the same structured refusal per session and archives the quiet ones.
    insert("quiet");
    const batch = await request(app).post("/api/sessions/batch-update").send({ ids: ["one", "quiet"], archived: true }).expect(200);
    expect(batch.body.updated).toEqual(["quiet"]);
    expect(batch.body.failed).toEqual([{ id: "one", code: "ARCHIVE_BLOCKED", details: { activity: "running", pending_block_count: 0, queued_input_count: 1 } }]);
    expect(row("one")).toEqual({ archived: 0, title: "one", updated_at: "2026-11-01" });
    // The user confirms stopping the session: the retry is the explicit wind-down, under a new request id.
    const forced = await request(app).post("/api/sessions/update").send({ id: "one", archived: true, force: true }).expect(200);
    expect(forced.body).toMatchObject({ id: "one", archived: true, engine_archived: true,
      resource_cleanup: { closed_session_ids: ["one", "side"], deleted_side_chat_ids: ["side"] } });
    const sent = state.archive.mock.calls.map(call => call[1]);
    expect(sent.filter(input => input.session_id === "engine-one").map(input => input.close_active)).toEqual([undefined, undefined, true]);
    expect(new Set(sent.filter(input => input.session_id === "engine-one").map(input => input.request_id)).size).toBe(3);
    expect(state.terminalClose).toHaveBeenCalledWith("pty");
    expect(row("one")).toEqual({ archived: 1, title: "one", updated_at: "2026-11-01" });
  });
  it("archives a session the engine reports idle even when the first request only checks", async () => {
    // The default check succeeds outright for a session with no open work: no second request is needed.
    insert("one");
    await request(app).post("/api/sessions/update").send({ id: "one", archived: true, force: true }).expect(200);
    expect(state.archive).toHaveBeenCalledExactlyOnceWith("https://a.test", archiveForced("engine-one"));
    expect(row("one")).toMatchObject({ archived: 1 });
  });
  it("refuses a force flag that is not a strict boolean before contacting the engine", async () => {
    insert("one");
    for (const force of ["true", 1, null]) {
      const refused = await request(app).post("/api/sessions/update").send({ id: "one", archived: true, force });
      expect(refused.status).toBe(400); expect(refused.body.code).toBe("INVALID_ARGUMENT");
    }
    expect(state.archive).not.toHaveBeenCalled();
    expect(row("one")).toEqual({ archived: 0, title: "one", updated_at: "2026-11-01" });
  });
  it("does not claim success for an invalid successful engine payload", async () => {
    insert("one"); state.archive.mockResolvedValueOnce({ status: "unknown" });
    await request(app).post("/api/sessions/update").send({ id: "one", archived: true }).expect(502);
    expect(row("one")).toMatchObject({ archived: 0 });
  });
  it("retries atomic engine confirmation after a failed local commit, even if the engine is already archived", async () => {
    insert("one");
    state.db.exec("CREATE TRIGGER fail_archive BEFORE UPDATE OF archived ON sessions BEGIN SELECT RAISE(ABORT,'fixture commit failed'); END");
    await request(app).post("/api/sessions/update").send({ id: "one", archived: true }).expect(500);
    expect(row("one")).toMatchObject({ archived: 0 });
    state.db.exec("DROP TRIGGER fail_archive");
    await request(app).post("/api/sessions/update").send({ id: "one", archived: true }).expect(200);
    expect(state.archive.mock.calls).toEqual([
      ["https://a.test", archiveCheck("engine-one")],
      ["https://a.test", archiveCheck("engine-one")],
    ]);
    expect(state.archive.mock.calls[1]).toEqual(state.archive.mock.calls[0]);
    expect(row("one")).toMatchObject({ archived: 1 });
  });
  it("confirms an already archived product row without submitting another archive", async () => {
    insert("one", 1);
    await request(app).post("/api/sessions/update").send({ id: "one", archived: true }).expect(200);
    expect(state.archive).not.toHaveBeenCalled();
    expect(state.statuses).not.toHaveBeenCalled();
    expect(row("one")).toEqual({ archived: 1, title: "one", updated_at: "2026-11-01" });
  });
  it("reports partial batch successes, ownership misses and unresolved bindings without mutating failures", async () => {
    insert("good"); insert("busy"); insert("legacy", 0, 0, "alice", false); insert("foreign", 0, 0, "bob", false);
    state.archive.mockImplementation(async (_endpoint, { session_id, request_id }) => { if (session_id === "engine-busy") throw fault("ARCHIVE_BLOCKED"); return { session_id, request_id, status: "archived" }; });
    const response = await request(app).post("/api/sessions/batch-update").send({ ids: ["good", "busy", "legacy", "foreign", "missing", "good"], archived: true }).expect(200);
    expect(response.body).toEqual({ updated: ["good"], archived: true, failed: [
      { id: "busy", code: "ARCHIVE_BLOCKED" }, { id: "legacy", code: "ENGINE_LEGACY_UNRESOLVED" },
      { id: "foreign", code: "SESSION_NOT_FOUND" }, { id: "missing", code: "SESSION_NOT_FOUND" },
    ], resource_cleanup: { closed_session_ids: ["good"], deleted_side_chat_ids: [] } });
    expect(row("good")).toMatchObject({ archived: 1 });
    for (const id of ["busy", "legacy", "foreign"]) expect(row(id)).toMatchObject({ archived: 0 });
    expect(state.archive).toHaveBeenCalledTimes(2);
  });
  it("uses atomic active cleanup for every unique batch item across stored connections", async () => {
    insert("one"); insert("two", 0, 1);
    await request(app).post("/api/sessions/batch-update").send({ ids: ["one", "two", "one"], archived: true }).expect(200, {
      updated: ["one", "two"], archived: true, failed: [],
      resource_cleanup: { closed_session_ids: ["one", "two"], deleted_side_chat_ids: [] },
    });
    expect(state.archive.mock.calls).toEqual([
      ["https://a.test", archiveCheck("engine-one")],
      ["https://b.test", archiveCheck("engine-two")],
    ]);
    await request(app).post("/api/sessions/update").send({ id: "one", archived: false }).expect(200);
    expect(state.restore).toHaveBeenCalledExactlyOnceWith("https://a.test", restoreInput("engine-one"));
    expect(state.archive).toHaveBeenCalledTimes(2);
  });
  it.each(["owner", "connection", "binding"])("does not commit an atomic archive result after captured %s changes", async change => {
    insert("one");
    let entered!: () => void; let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    state.archive.mockImplementationOnce(async (_endpoint, { session_id, request_id }) => { entered(); await gate; return { session_id, request_id, status: "archived" }; });
    const archiving = request(app).post("/api/sessions/update").send({ id: "one", archived: true, title: "changed" }).then(response => response);
    await started;
    if (change === "owner") state.db.prepare("UPDATE sessions SET owner_user_id='bob' WHERE id='one'").run();
    else if (change === "connection") revalidate();
    else reviseBinding("one");
    release(); const response = await archiving;
    expect(response.status).toBe(change === "owner" ? 404 : 409);
    expect(state.archive).toHaveBeenCalledExactlyOnceWith("https://a.test", archiveCheck("engine-one"));
    expect(row("one")).toEqual({ archived: 0, title: "one", updated_at: "2026-11-01" });
    expect(response.body).not.toHaveProperty("updated");
  });
  it("suspends archived browsers, restores eligibility after engine confirmation before product commit, and reserves retirement for deletion", async () => {
    insert("one");
    state.browserSuspend.mockImplementation(async () => {
      expect(state.archive).toHaveBeenCalled(); expect(row("one")).toMatchObject({ archived: 1 });
    });
    await request(app).post("/api/sessions/update").send({ id: "one", archived: true }).expect(200);
    expect(state.browserSuspend).toHaveBeenCalledWith("one", { required: true });
    expect(state.browserClose).not.toHaveBeenCalled();
    state.restore.mockImplementationOnce(async (_endpoint, input) => {
      expect(state.browserRestore).not.toHaveBeenCalled(); expect(row("one")).toMatchObject({ archived: 1 });
      return { ...input, status: "restored" };
    });
    state.browserRestore.mockImplementation(async () => {
      expect(state.restore).toHaveBeenCalled(); expect(row("one")).toMatchObject({ archived: 1 });
    });
    const restored = await request(app).post("/api/sessions/update").send({ id: "one", archived: false }).expect(200);
    expect(restored.body).not.toHaveProperty("resource_cleanup");
    expect(state.browserRestore).toHaveBeenCalledWith("one", { required: true });
    expect(row("one")).toMatchObject({ archived: 0 });
    await request(app).post("/api/sessions/update").send({ id: "one", archived: true }).expect(200);
    await request(app).post("/api/sessions/delete").send({ id: "one" }).expect(200);
    expect(state.browserClose).toHaveBeenCalledExactlyOnceWith("one", { required: true });
    expect(state.browserRestore).toHaveBeenCalledTimes(1);
  });
  it("retains archived product metadata when browser restore fails, then retries confirmation before committing success", async () => {
    insert("one", 1);
    state.browserRestore.mockRejectedValueOnce(fault("BROWSER_RESTORE_FAILED", 502));
    const failed = await request(app).post("/api/sessions/update").send({ id: "one", archived: false, title: "restored" }).expect(502);
    expect(failed.body.code).toBe("BROWSER_RESTORE_FAILED");
    expect(row("one")).toMatchObject({ archived: 1, title: "one" });
    await request(app).post("/api/sessions/update").send({ id: "one", archived: false, title: "restored" }).expect(200);
    expect(state.restore).toHaveBeenCalledTimes(2); expect(state.browserRestore).toHaveBeenCalledTimes(2);
    expect(state.restore.mock.calls[1]).toEqual(state.restore.mock.calls[0]);
    expect(state.browserRestore).toHaveBeenCalledWith("one", { required: true });
    expect(state.browserClose).not.toHaveBeenCalled(); expect(row("one")).toMatchObject({ archived: 0, title: "restored" });
  });
  it("restores a legacy false archive only after an exact owner-bound engine status proves it is hot", async () => {
    insert("legacy", 1, 1); state.restore.mockRejectedValueOnce(fault("SESSION_NOT_FOUND"));
    await request(app).post("/api/sessions/update").send({ id: "legacy", archived: 0 }).expect(200);
    expect(state.statuses).toHaveBeenCalledExactlyOnceWith("https://b.test", ["engine-legacy"]);
    expect(state.browserRestore).toHaveBeenCalledExactlyOnceWith("legacy", { required: true });
    expect(row("legacy")).toMatchObject({ archived: 0 });
  });
  it.each(["connection", "revision", "binding"])("does not commit legacy archive restoration when %s is revoked during the hot-status probe", async change => {
    insert("one", 1); state.restore.mockRejectedValueOnce(fault("SESSION_NOT_FOUND"));
    let entered!: () => void; let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    state.statuses.mockImplementationOnce(async () => { entered(); await gate; return { items: [activeStatus("engine-one")] }; });
    const restoring = request(app).post("/api/sessions/update").send({ id: "one", archived: false }).then(response => response);
    await started;
    if (change === "connection") revalidate();
    else if (change === "revision") store.edit("alice", connections[0], "1", { name: "Updated connection" });
    else reviseBinding("one");
    release(); const response = await restoring;
    expect(response.status).toBe(409);
    expect(response.body.code).toBe("ENGINE_CONTEXT_STALE");
    expect(row("one")).toMatchObject({ archived: 1 }); expect(response.body).not.toHaveProperty("updated");
  });
  it.each(["archived", "not_found", "different-session", "unknown"])("retains archive when restore fallback does not prove this session is hot: %s", async result => {
    insert("one", 1); state.restore.mockRejectedValueOnce(fault("SESSION_NOT_FOUND"));
    state.statuses.mockResolvedValueOnce({ items: [{
      session_id: result === "different-session" ? "engine-other" : "engine-one",
      ...(result === "archived" ? { result: "ok", lifecycle: "archived" }
        : result === "different-session" ? activeStatus("engine-other") : { result }),
    }] });
    const response = await request(app).post("/api/sessions/update").send({ id: "one", archived: 0 }).expect(400);
    expect(response.body.code).toBe("SESSION_NOT_FOUND"); expect(row("one")).toMatchObject({ archived: 1 });
  });
  it("does not probe or swallow an unknown restore error", async () => {
    insert("one", 1); state.restore.mockRejectedValueOnce(fault("UNEXPECTED_ERROR", 503));
    await request(app).post("/api/sessions/update").send({ id: "one", archived: false }).expect(503);
    expect(state.statuses).not.toHaveBeenCalled(); expect(state.browserRestore).not.toHaveBeenCalled(); expect(row("one")).toMatchObject({ archived: 1 });
  });
  it("serializes concurrent archive and restore until their engine calls and local commits finish", async () => {
    insert("one"); let entered!: () => void; let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    state.archive.mockImplementationOnce(async (_endpoint, { session_id, request_id }) => { entered(); await gate; return { session_id, request_id, status: "archived" }; });
    const archiving = request(app).post("/api/sessions/update").send({ id: "one", archived: true }).then(response => response);
    await started;
    const restoring = request(app).post("/api/sessions/update").send({ id: "one", archived: false }).then(response => response);
    expect(state.restore).not.toHaveBeenCalled(); release();
    expect((await archiving).status).toBe(200); expect((await restoring).status).toBe(200);
    expect(row("one")).toMatchObject({ archived: 0 });
  });
  it("keeps device ids out of session resolution and forbids other users or connection overrides", async () => {
    insert("mine");
    await request(app).post("/api/devices/test").send({ id: "device-only-id" }).expect(200);
    await request(app).post("/api/sessions/update").set("X-Test-User", "bob").send({ id: "mine", archived: true }).expect(404);
    await request(app).post("/api/sessions/update").send({ id: "mine", archived: true, connection_id: connections[1] }).expect(400);
    expect(state.archive).not.toHaveBeenCalled();
  });
  it("does not truncate a large batch and rejects missing or invalid archive flags", async () => {
    const ids = Array.from({ length: 12 }, (_, i) => `s${i}`); ids.forEach(id => insert(id));
    const response = await request(app).post("/api/sessions/batch-update").send({ ids, archived: true }).expect(200);
    expect(response.body).toEqual({ updated: ids, archived: true, failed: [], resource_cleanup: { closed_session_ids: ids, deleted_side_chat_ids: [] } });
    await request(app).post("/api/sessions/batch-update").send({ ids }).expect(400);
    await request(app).post("/api/sessions/batch-update").send({ ids, archived: "false" }).expect(400);
    await request(app).post("/api/sessions/batch-update").send({ ids: [], archived: true }).expect(400);
  });
});

describe("permanent deletion", () => {
  it("replays side archive and delete requests queued behind host cleanup", async () => {
    insert("host");
    insert("side");
    registerHostedSideChat("alice", "host", "side");
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    state.deleteSession.mockImplementationOnce(async (_endpoint, input: SessionLifecycleRequest) => {
      entered();
      await gate;
      return { ...input, status: "deleted" };
    });

    const host = request(app).post("/api/sessions/update").send({ id: "host", archived: true }).expect(200).then(response => response);
    await started;
    const sideArchive = updateSessionArchive("side", "alice", true);
    const sideDelete = deleteArchivedSession("side", "alice");
    release();

    await Promise.all([
      host,
      expect(sideArchive).resolves.toEqual({ closed_session_ids: ["side"], deleted_side_chat_ids: ["side"] }),
      expect(sideDelete).resolves.toBeUndefined(),
    ]);
    expect(state.deleteSession).toHaveBeenCalledExactlyOnceWith("https://a.test", expect.objectContaining({ session_id: "engine-side", request_id: expect.any(String) }));
  });

  it("requires archived product state before calling the engine", async () => {
    insert("hot");
    const response = await request(app).post("/api/sessions/delete").send({ id: "hot" }).expect(400);
    expect(response.body.code).toBe("SESSION_NOT_ARCHIVED"); expect(row("hot")).toBeDefined();
    expect(state.deleteSession).not.toHaveBeenCalled();
  });
  it("deletes binding and terminals only after the SDK confirms archived deletion", async () => {
    insert("one", 1, 1); terminal("one");
    state.deleteSession.mockImplementationOnce(async (_endpoint, input: SessionLifecycleRequest) => {
      expect(row("one")).toBeDefined(); expect(state.browserClose).not.toHaveBeenCalled(); expect(state.terminalClose).not.toHaveBeenCalled();
      return { ...input, status: "deleted" };
    });
    await request(app).post("/api/sessions/delete").send({ id: "one" }).expect(200, { id: "one", deleted: true, engine_archived: true });
    expect(state.deleteSession).toHaveBeenCalledExactlyOnceWith("https://b.test", expect.objectContaining({ session_id: "engine-one", request_id: expect.any(String) }));
    expect(row("one")).toBeUndefined(); expect(store.sessionByEngineId("alice", connections[1], "product", "engine-one")).toBeUndefined();
    expect(state.db.prepare("SELECT 1 FROM terminals WHERE session_id='one'").get()).toBeUndefined();
    expect(state.terminalClose).toHaveBeenCalledWith("pty"); expect(state.browserClose).toHaveBeenCalledWith("one", { required: true });
  });
  it.each([["ARCHIVE_DELETE_DISABLED", 403], ["SESSION_NOT_ARCHIVED", 400], ["SESSION_NOT_FOUND", 400], ["UNKNOWN_ENGINE_ERROR", 500]] as const)("preserves the product row and binding on engine deletion failure %s", async (code, status) => {
    insert("one", 1); terminal("one"); state.deleteSession.mockRejectedValueOnce(fault(code, status));
    const response = await request(app).post("/api/sessions/delete").send({ id: "one" }).expect(status);
    expect(response.body.code).toBe(code); expect(row("one")).toBeDefined(); expect(store.session("alice", "one")).toBeDefined();
    expect(state.terminalClose).not.toHaveBeenCalled(); expect(state.browserClose).not.toHaveBeenCalled();
  });
  it("resumes confirmed deletion after local cleanup failure without calling the engine again", async () => {
    insert("one", 1); state.browserClose.mockRejectedValueOnce(fault("BROWSER_CLEANUP_FAILED", 502));
    await request(app).post("/api/sessions/delete").send({ id: "one" }).expect(502);
    expect(row("one")).toBeDefined(); expect(store.session("alice", "one")).toBeDefined();
    await request(app).post("/api/sessions/delete").send({ id: "one" }).expect(200);
    expect(state.deleteSession).toHaveBeenCalledTimes(1); expect(row("one")).toBeUndefined();
  });
  it("keeps the deletion request after a lost response and leaves an unconfirmed session in the archive", async () => {
    insert("one", 1);
    state.deleteSession.mockRejectedValueOnce(fault("ENGINE_UNREACHABLE", 502));
    state.deleteSession.mockRejectedValueOnce(fault("SESSION_NOT_FOUND"));
    await request(app).post("/api/sessions/delete").send({ id: "one" }).expect(502);
    await request(app).post("/api/sessions/delete").send({ id: "one" }).expect(400);
    expect(state.deleteSession.mock.calls[1]).toEqual(state.deleteSession.mock.calls[0]);
    expect(row("one")).toMatchObject({ archived: 1 });
    expect(state.browserClose).not.toHaveBeenCalled();
  });
  it("rejects a deletion receipt for a different engine session", async () => {
    insert("one", 1);
    state.deleteSession.mockImplementationOnce(async (_endpoint, input: SessionLifecycleRequest) => ({
      ...input, session_id: "engine-other", status: "deleted",
    }));
    const response = await request(app).post("/api/sessions/delete").send({ id: "one" }).expect(502);
    expect(response.body.code).toBe("ENGINE_PROTOCOL");
    expect(row("one")).toMatchObject({ archived: 1 });
    expect(state.browserClose).not.toHaveBeenCalled();
  });
  it.each(["single", "batch"])("replays a lost %s delete response from the owner's side receipt without touching its hot source or deleted Engine session", async mode => {
    insert("hot-host"); insert("closed-side", 1); registerHostedSideChat("alice", "hot-host", "closed-side");
    const sourceBinding = store.session("alice", "hot-host");
    let dropped = false;
    const losingApp = express(); losingApp.use(express.json());
    losingApp.use((req, res, next) => {
      const json = res.json.bind(res);
      res.json = (body: unknown) => {
        const reply = body as { deleted?: boolean | string[] };
        const confirmed = reply.deleted === true || Array.isArray(reply.deleted) && reply.deleted.includes("closed-side");
        if (!dropped && confirmed && req.path.endsWith(mode === "single" ? "/delete" : "/batch-delete")) {
          dropped = true; res.destroy(); return res;
        }
        return json(body);
      };
      next();
    });
    losingApp.use(app);
    const endpoint = mode === "single" ? "/api/sessions/delete" : "/api/sessions/batch-delete";
    const body = mode === "single" ? { id: "closed-side" } : { ids: ["closed-side"] };
    await expect(request(losingApp).post(endpoint).send(body)).rejects.toThrow();
    expect(dropped).toBe(true); expect(row("closed-side")).toBeUndefined();
    expect(store.session("alice", "closed-side")).toBeUndefined();
    const replay = await request(app).post(endpoint).send(body).expect(200);
    if (mode === "single") expect(replay.body).toEqual({ id: "closed-side", deleted: true, engine_archived: true });
    else expect(replay.body).toEqual({ deleted: ["closed-side"], missing: [], failed: [], engine_archive_failed: [] });
    expect(state.deleteSession).toHaveBeenCalledExactlyOnceWith("https://a.test", expect.objectContaining({ session_id: "engine-closed-side", request_id: expect.any(String) }));
    expect(state.archive).not.toHaveBeenCalled();
    expect(row("hot-host")).toMatchObject({ archived: 0, title: "hot-host" });
    expect(store.session("alice", "hot-host")).toEqual(sourceBinding);

    insert("foreign-host", 0, 0, "bob", false);
    state.db.prepare("INSERT INTO session_side_chats(side_session_id,owner_user_id,host_session_id,state,created_at) VALUES('foreign-side','bob','foreign-host','deleted','')").run();
    await request(app).post("/api/sessions/delete").set("X-Test-User", "bob").send({ id: "closed-side" }).expect(404);
    await request(app).post("/api/sessions/delete").send({ id: "foreign-side" }).expect(404);
    await request(app).post("/api/sessions/delete").send({ id: "never-existed" }).expect(404);
    const mixed = await request(app).post("/api/sessions/batch-delete").send({ ids: ["closed-side", "hot-host", "foreign-side", "never-existed"] }).expect(200);
    expect(mixed.body.deleted).toEqual(["closed-side"]);
    expect(mixed.body.missing).toEqual(["foreign-side", "never-existed"]);
    expect(mixed.body.failed).toEqual([{ id: "hot-host", code: "SESSION_NOT_ARCHIVED", message: "Archive the session before permanently deleting it" }]);
    expect(state.deleteSession).toHaveBeenCalledTimes(1); expect(row("hot-host")).toMatchObject({ archived: 0 });
  });
  it("keeps a stable unknown failure code while withholding internal exception details", async () => {
    insert("one", 1);
    state.deleteSession.mockRejectedValueOnce(Object.assign(new Error("private transport token fixture-secret"), { code: "NEW_ENGINE_FAILURE" }));
    const response = await request(app).post("/api/sessions/batch-delete").send({ ids: ["one"] }).expect(200);
    expect(response.body.failed).toEqual([{ id: "one", code: "NEW_ENGINE_FAILURE", message: "Session could not be permanently deleted; retry or check the engine connection" }]);
    expect(JSON.stringify(response.body)).not.toContain("fixture-secret");
    expect(row("one")).toBeDefined();
  });
  it("reports only engine-confirmed batch deletions and retains failures", async () => {
    insert("good", 1); insert("failed", 1); insert("hot"); insert("legacy", 1, 0, "alice", false); insert("foreign", 1, 0, "bob", false);
    state.deleteSession.mockImplementation(async (_endpoint, input: SessionLifecycleRequest) => { if (input.session_id === "engine-failed") throw fault("ARCHIVE_DELETE_DISABLED", 403); return { ...input, status: "deleted" }; });
    const response = await request(app).post("/api/sessions/batch-delete").send({ ids: ["good", "failed", "hot", "legacy", "foreign", "missing"] }).expect(200);
    expect(response.body.deleted).toEqual(["good"]); expect(response.body.missing.sort()).toEqual(["foreign", "missing"]);
    expect(response.body.failed.sort((a: { id: string }, b: { id: string }) => a.id.localeCompare(b.id))).toEqual([
      { id: "failed", code: "ARCHIVE_DELETE_DISABLED", message: "Permanent archive deletion is disabled on this engine" },
      { id: "hot", code: "SESSION_NOT_ARCHIVED", message: "Archive the session before permanently deleting it" },
      { id: "legacy", code: "ENGINE_LEGACY_UNRESOLVED", message: "Session engine ownership requires confirmation" },
    ]);
    expect(response.body.engine_archive_failed).toEqual([]);
    expect(row("good")).toBeUndefined(); for (const id of ["failed", "hot", "legacy", "foreign"]) expect(row(id)).toBeDefined();
    await request(app).post("/api/sessions/batch-delete").send({ ids: [] }).expect(400);
  });
});

describe("archived content boundaries", () => {
  it.each(["archive", "ownership"])("suppresses a late hot status response after %s changes during the SDK read", async change => {
    insert("one"); let entered!: () => void; let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    state.statuses.mockImplementationOnce(async () => {
      entered(); await gate;
      return { items: [activeStatus("engine-one", "late-run")] };
    });
    const reading = request(app).post("/api/sessions/status").send({ session_ids: ["one"] }).then(response => response);
    await started;
    if (change === "archive") await request(app).post("/api/sessions/update").send({ id: "one", archived: true }).expect(200);
    else state.db.prepare("UPDATE sessions SET owner_user_id='bob' WHERE id='one'").run();
    release(); const response = await reading;
    expect(response.status).toBe(change === "archive" ? 200 : 404);
    if (change === "archive") expect(response.body.items).toEqual([{ id: "one", session_id: "one", result: "archived" }]);
    else { expect(response.body.code).toBe("SESSION_NOT_FOUND"); expect(response.body).not.toHaveProperty("items"); }
    expect(JSON.stringify(response.body)).not.toContain("late-");
  });
  it.each(["revalidate", "revision", "second-binding"])("rejects stale status content after %s changes during a grouped SDK read", async change => {
    insert("one"); insert("two");
    let entered!: () => void; let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    state.statuses.mockImplementationOnce(async (_endpoint, ids: string[]) => {
      entered(); await gate;
      return { items: ids.map(id => activeStatus(id, "stale-status")) };
    });
    const reading = request(app).post("/api/sessions/status").send({ session_ids: ["one", "two"] }).then(response => response);
    await started;
    if (change === "revalidate") revalidate();
    else if (change === "revision") store.edit("alice", connections[0], "1", { name: "Updated connection" });
    else reviseBinding("two");
    release(); const response = await reading;
    expect(response.status).toBe(409); expect(response.body.code).toBe("ENGINE_CONTEXT_STALE");
    expect(response.body).not.toHaveProperty("items"); expect(JSON.stringify(response.body)).not.toContain("stale-status");
  });
  it("rechecks earlier groups after a later deployment finishes its status read", async () => {
    insert("one"); insert("two", 0, 1);
    let entered!: () => void; let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    state.statuses.mockImplementation(async (endpoint, ids: string[]) => {
      if (endpoint === "https://b.test") { entered(); await gate; }
      return { items: ids.map(id => activeStatus(id, "earlier-group-private")) };
    });
    const reading = request(app).post("/api/sessions/status").send({ session_ids: ["one", "two"] }).then(response => response);
    await started; revalidate(0); release();
    const response = await reading;
    expect(response.status).toBe(409); expect(response.body.code).toBe("ENGINE_CONTEXT_STALE");
    expect(response.body).not.toHaveProperty("items"); expect(JSON.stringify(response.body)).not.toContain("earlier-group-private");
  });
  it("does not turn an in-flight engine context archive rejection into a product prompt fallback", async () => {
    insert("one"); let entered!: () => void; let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    state.context.mockImplementationOnce(async () => { entered(); await gate; return { system_messages: [{ source: "persona", content: "late-private-prompt" }] }; });
    const reading = request(app).get("/api/sessions/system_prompt").query({ session_id: "one" }).then(response => response);
    await started;
    await request(app).post("/api/sessions/update").send({ id: "one", archived: true }).expect(200);
    release(); const response = await reading;
    expect(response.status).toBe(409); expect(response.body.code).toBe("SESSION_ARCHIVED");
    expect(state.scan).not.toHaveBeenCalled(); expect(JSON.stringify(response.body)).not.toContain("late-private-prompt");
  });
  it.each(["archive", "ownership", "connection"])("rechecks prompt fallback access after project scanning when %s changes", async change => {
    insert("one"); let entered!: () => void; let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    state.scan.mockImplementationOnce(async () => { entered(); await gate; return { rules: ["private-scanned-rule"], globalRules: [], skills: [], subagents: [], mcps: [] }; });
    const reading = request(app).get("/api/sessions/system_prompt").query({ session_id: "one" }).then(response => response);
    await started;
    if (change === "archive") await request(app).post("/api/sessions/update").send({ id: "one", archived: true }).expect(200);
    else if (change === "ownership") state.db.prepare("UPDATE sessions SET owner_user_id='bob' WHERE id='one'").run();
    else revalidate();
    release(); const response = await reading;
    expect(response.status).toBe(change === "ownership" ? 404 : 409);
    expect(response.body.code).toBe(change === "archive" ? "SESSION_ARCHIVED" : change === "ownership" ? "SESSION_NOT_FOUND" : "ENGINE_CONTEXT_STALE");
    expect(response.body).not.toHaveProperty("sections"); expect(JSON.stringify(response.body)).not.toContain("private-scanned-rule");
  });
  it("stops an already-open stream before forwarding content emitted after archive confirmation", async () => {
    insert("one");
    const close = vi.fn(async () => {}), acknowledge = vi.fn();
    state.stream.mockResolvedValueOnce({ close, acknowledge, events: (async function* () {
      yield { event: "update", id: "before", data: { upsert_items: [{ item_id: "first", rev: 1, kind: "assistant_message", text: "visible" }] } };
      await request(app).post("/api/sessions/update").send({ id: "one", archived: true }).expect(200);
      yield { event: "update", id: "after", data: { upsert_items: [{ item_id: "second", rev: 2, kind: "assistant_message", text: "must-not-leak" }] } };
    })() });
    const response = await request(app).post("/api/sessions/updates/subscribe")
      .send({ session_id: "one", observation_cursor: "fixture-cursor" }).expect(200);
    expect(response.text).toContain("id: before"); expect(response.text).not.toContain("must-not-leak");
    expect(response.text).toContain("event: closed"); expect(response.text).toContain('"reason":"access_revoked"');
    expect(acknowledge).toHaveBeenCalledTimes(1); expect(close).toHaveBeenCalledTimes(1);
  });
  it("rejects active-session reads for an archived session without SDK calls", async () => {
    insert("one", 1);
    for (const [endpoint, fields] of [
      ["timeline/read", {}],
      ["subagents/read", {}],
      ["updates/subscribe", { observation_cursor: "fixture-cursor" }],
    ] as const) {
      const response = await request(app).post(`/api/sessions/${endpoint}`).send({ session_id: "one", ...fields }).expect(409);
      expect(response.body.code).toBe("SESSION_ARCHIVED");
    }
    await request(app).get("/api/sessions/agents").query({ session_id: "one" }).expect(404);
    for (const endpoint of ["context_detail", "event_journal", "system_prompt"]) {
      const response = await request(app).get(`/api/sessions/${endpoint}`).query({ session_id: "one" }).expect(409);
      expect(response.body.code).toBe("SESSION_ARCHIVED");
    }
    await request(app).get("/api/sessions/metadata").query({ id: "one" }).expect(200);
    const status = await request(app).post("/api/sessions/status").send({ session_ids: ["one"] }).expect(200);
    expect(status.body.items).toEqual([{ id: "one", session_id: "one", result: "archived" }]);
    expect(state.timeline).not.toHaveBeenCalled(); expect(state.stream).not.toHaveBeenCalled(); expect(state.statuses).not.toHaveBeenCalled();
    expect(state.subagents).not.toHaveBeenCalled();
  });
  it("reads a subagent page through the session's bound engine and forwards its opaque cursor", async () => {
    insert("one", 0, 1);
    const page = { items: [], after: "next-child" };
    state.subagents.mockResolvedValueOnce(page);
    const response = await request(app).post("/api/sessions/subagents/read")
      .send({ session_id: "one", after: "previous-child", limit: 20 }).expect(200);
    expect(response.body).toEqual(page);
    expect(state.subagents).toHaveBeenCalledWith("https://b.test", "engine-one", { after: "previous-child", limit: 20 });
  });
});

describe("persistent right-panel resources on source archive", () => {
  it("clears terminal/browser resources and all registered side sessions through each actual authorized binding without an open page", async () => {
    insert("host"); insert("side-a"); insert("side-b", 0, 1); insert("unrelated");
    registerHostedSideChat("alice", "host", "side-a"); registerHostedSideChat("alice", "host", "side-b");
    for (const id of ["host", "side-a", "side-b"]) terminal(id);
    const response = await request(app).post("/api/sessions/update").send({ id: "host", archived: true }).expect(200);
    const cleanup = { closed_session_ids: ["host", "side-a", "side-b"], deleted_side_chat_ids: ["side-a", "side-b"] };
    expect(response.body.resource_cleanup).toEqual(cleanup);
    const retry = await request(app).post("/api/sessions/update").send({ id: "host", archived: true }).expect(200);
    expect(retry.body.resource_cleanup).toEqual(cleanup);
    expect(row("host")).toMatchObject({ archived: 1 }); expect(row("unrelated")).toMatchObject({ archived: 0 });
    for (const id of ["side-a", "side-b"]) {
      expect(row(id)).toBeUndefined(); expect(store.session("alice", id)).toBeUndefined();
      expect(state.db.prepare("SELECT state FROM session_side_chats WHERE side_session_id=?").get(id)).toEqual({ state: "deleted" });
    }
    // The host archive is the user's whole-session decision: its hosted side chats are wound down
    // with it (AR-15), so their archive requests carry the explicit wind-down, not a check.
    expect(state.archive).toHaveBeenCalledWith("https://b.test", archiveForced("engine-side-b"));
    expect(state.deleteSession).toHaveBeenCalledWith("https://b.test", expect.objectContaining({ session_id: "engine-side-b", request_id: expect.any(String) }));
    expect(state.terminalClose).toHaveBeenCalledTimes(3);
    for (const id of ["host", "side-a", "side-b"]) expect(state.browserSuspend).toHaveBeenCalledWith(id, { required: true });
    for (const id of ["side-a", "side-b"]) expect(state.browserClose).toHaveBeenCalledWith(id, { required: true });
    expect(state.browserClose).not.toHaveBeenCalledWith("host", { required: true });
    expect(state.db.prepare("SELECT 1 FROM session_resource_closures WHERE session_id='host'").get()).toBeUndefined();
  });

  it.each(["terminal", "browser"])("commits before %s cleanup fails and allows restoring only the host", async resource => {
    insert("host"); insert("side"); terminal("host"); registerHostedSideChat("alice", "host", "side");
    let archivedAtCleanup: unknown;
    const close = resource === "terminal" ? state.terminalClose : state.browserSuspend;
    close.mockImplementationOnce(async () => {
      archivedAtCleanup = row("host");
      throw fault(resource === "terminal" ? "RESULT_UNKNOWN" : "BROWSER_SUSPEND_FAILED", 502);
    });
    const response = await request(app).post("/api/sessions/update").send({ id: "host", archived: true }).expect(200);
    expect(archivedAtCleanup).toMatchObject({ archived: 1 });
    expect(response.body.resource_cleanup.deleted_side_chat_ids).toEqual(["side"]);
    expect(state.browserSuspend).toHaveBeenCalledWith("host", { required: true });
    expect(state.db.prepare("SELECT phase FROM session_resource_closures WHERE session_id='host'").get()).toBeUndefined();
    await request(app).post("/api/sessions/batch-update").send({ ids: ["host"], archived: 0 }).expect(200, { updated: ["host"], archived: false, failed: [] });
    expect(row("host")).toMatchObject({ archived: 0 }); expect(row("side")).toBeUndefined();
    expect(state.terminalClose).toHaveBeenCalledTimes(1);
    expect(state.restore).toHaveBeenCalledTimes(1);
  });

  it("preserves partial side cleanup receipts and retries only remaining sides after an engine deletion refusal", async () => {
    insert("host"); insert("side-z"); insert("side-a");
    registerHostedSideChat("alice", "host", "side-z"); registerHostedSideChat("alice", "host", "side-a");
    let reject = true;
    state.deleteSession.mockImplementation(async (_endpoint, input: SessionLifecycleRequest) => { if (input.session_id === "engine-side-a" && reject) throw fault("ARCHIVE_DELETE_DISABLED", 403); return { ...input, status: "deleted" }; });
    const failed = await request(app).post("/api/sessions/update").send({ id: "host", archived: true }).expect(200);
    expect(failed.body.resource_cleanup).toEqual({ closed_session_ids: ["host", "side-z"], deleted_side_chat_ids: ["side-z"] });
    expect(row("host")).toMatchObject({ archived: 1 }); expect(row("side-z")).toBeUndefined(); expect(row("side-a")).toMatchObject({ archived: 1 });
    expect(state.db.prepare("SELECT state FROM session_side_chats WHERE side_session_id='side-a'").get()).toEqual({ state: "active" });
    reject = false;
    const retry = await request(app).post("/api/sessions/update").send({ id: "host", archived: true }).expect(200);
    expect(retry.body.resource_cleanup).toEqual({ closed_session_ids: ["host", "side-a", "side-z"], deleted_side_chat_ids: ["side-a", "side-z"] });
    expect(row("side-a")).toBeUndefined();
    expect(state.deleteSession.mock.calls.filter(call => call[1].session_id === "engine-side-z")).toHaveLength(1);
    expect(state.deleteSession.mock.calls.filter(call => call[1].session_id === "engine-side-a")).toHaveLength(2);
  });

  it("keeps batch cleanup idempotent when explicit side IDs follow their host, while preserving blocked and foreign sessions", async () => {
    insert("host"); insert("side"); insert("busy"); insert("foreign", 0, 0, "bob", false);
    registerHostedSideChat("alice", "host", "side");
    state.archive.mockImplementation(async (_endpoint, { session_id, request_id }) => { if (session_id === "engine-busy") throw fault("ARCHIVE_BLOCKED"); return { session_id, request_id, status: "archived" }; });
    const body = { ids: ["host", "side", "busy", "foreign"], archived: true };
    for (let retry = 0; retry < 2; retry += 1) {
      const response = await request(app).post("/api/sessions/batch-update").send(body).expect(200);
      expect(response.body.updated).toEqual(["host", "side"]);
      expect(response.body.failed).toEqual([{ id: "busy", code: "ARCHIVE_BLOCKED" }, { id: "foreign", code: "SESSION_NOT_FOUND" }]);
      expect(response.body.resource_cleanup).toEqual({ closed_session_ids: ["host", "side"], deleted_side_chat_ids: ["side"] });
    }
    expect(state.deleteSession).toHaveBeenCalledTimes(1); expect(row("busy")).toMatchObject({ archived: 0 });
    expect(state.db.prepare("SELECT 1 FROM session_resource_closures WHERE session_id='busy'").get()).toBeUndefined();
  });

  it("refuses nested resources and fails stale side binding authorization instead of using the host's identity", async () => {
    insert("host"); insert("side", 0, 1); insert("nested"); registerHostedSideChat("alice", "host", "side");
    expect(() => registerHostedSideChat("alice", "side", "nested")).toThrow(expect.objectContaining({ code: "SIDE_CHAT_NESTING_FORBIDDEN" }));
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; }); const gate = new Promise<void>(resolve => { release = resolve; });
    state.archive.mockImplementationOnce(async (_endpoint, { session_id, request_id }) => { entered(); await gate; return { session_id, request_id, status: "archived" }; });
    const archiving = request(app).post("/api/sessions/update").send({ id: "host", archived: true }).then(response => response);
    await started; revalidate(1); release();
    const response = await archiving; expect(response.status).toBe(200);
    expect(response.body.resource_cleanup).toEqual({ closed_session_ids: ["host"], deleted_side_chat_ids: [] });
    expect(state.archive).toHaveBeenCalledTimes(1);
    expect(row("host")).toMatchObject({ archived: 1 }); expect(row("side")).toMatchObject({ archived: 0 }); expect(state.deleteSession).not.toHaveBeenCalled();
  });
});
