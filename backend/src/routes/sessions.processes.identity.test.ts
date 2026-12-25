import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "../db/schema";

const state = vi.hoisted(() => ({
  db: null as unknown as Database.Database,
  processLog: vi.fn(),
  close: vi.fn(),
  clients: [] as Array<{ baseUrl: string; auth(): unknown }>,
}));
vi.mock("../db", () => ({ getDb: () => state.db }));
vi.mock("../config", async importOriginal => {
  const actual = await importOriginal<typeof import("../config")>();
  return { ...actual, productConfig: { ...actual.productConfig, auth: { ...actual.productConfig.auth, authEnabled: true } } };
});
vi.mock("@anywhere-x/engine-sdk", async importOriginal => {
  const actual = await importOriginal<typeof import("@anywhere-x/engine-sdk")>();
  return { ...actual, AnywhereClient: class {
    constructor(private readonly options: { baseUrl: string; auth(): unknown }) { state.clients.push(options); }
    async processLog(...args: unknown[]) {
      this.options.auth();
      return state.processLog(this.options.baseUrl, ...args);
    }
  } };
});

import { EngineConnectionStore } from "../db/engine-connections";
import { EngineCredentialVault } from "../services/engine/credential-vault";
import { EngineContextResolver } from "../services/engine/context";
import { ScopedEngineClients } from "../services/engine/scoped-clients";
import { ScopedTransportKeyCache } from "../services/engine/scoped-seal";
import type { engineBackendServices } from "../services/engine/backend-context";
import type { EngineIdentitySDK } from "../services/engine/identity";
import { createEngineSessionContextMiddleware } from "./engine-session-context";
import sessionsRouter from "./sessions";

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "process-log-identity-"));
  state.db = new Database(":memory:");
  state.db.exec(SCHEMA_SQL);
  vi.resetAllMocks();
  state.clients = [];
  state.close.mockResolvedValue(undefined);
  state.processLog.mockImplementation(async (_endpoint, sessionId) => ({
    close: state.close,
    events: (async function* () {
      yield { type: "log", session_id: sessionId, data: "设备输出🙂", next_offset: 31 };
      yield { type: "end", reason: "exited" };
    })(),
  }));
});
afterEach(() => {
  state.db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function setup() {
  const vault = new EngineCredentialVault(state.db, root);
  const store = new EngineConnectionStore(state.db, vault);
  const resolver = new EngineContextResolver(store);
  const sdk = { version: "0.4.0", signProductJwt: vi.fn(() => "scoped-jwt") } as unknown as EngineIdentitySDK;
  const clients = new ScopedEngineClients(sdk, vault, context => resolver.assertCurrent(context));
  const keys = new ScopedTransportKeyCache(sdk, context => resolver.assertCurrent(context));
  const a = store.create({ owner_user_id: "alice", name: "A", kind: "manual_remote", endpoint: "https://a.test", product_id: "product-a", product_auth_version: "2", product_key_version: "3", engine_api_version: "1", client_sdk_version: "0.4.0", endpoint_policy: "verified_https", principal_scope: "user", engine_subject: "remote-alice", transport_key_revision: "1", private_key_pem: "PRIVATE-A" });
  const b = store.create({ ...store.connection("alice", a.connection_id)!, name: "B", endpoint: "https://b.test", product_id: "product-b", private_key_pem: "PRIVATE-B" });
  for (const [id, connection] of [["product-session-a", a], ["product-session-b", b]] as const) {
    state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,created_at,updated_at) VALUES (?,'main','alice','','')").run(id);
    store.bindSession({ product_session_id: id, owner_user_id: "alice", connection_id: connection.connection_id, product_id: connection.product_id, engine_session_id: "same-engine-session", main_agent_id: "main", binding_revision: "1" });
  }
  const services = { store, resolver, clients, keys } as ReturnType<typeof engineBackendServices>;
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { Object.assign(req, { authUserId: req.header("X-Test-User") || "alice" }); next(); });
  app.use("/api/sessions", createEngineSessionContextMiddleware(() => services), sessionsRouter);
  return { app, sdk };
}
const body = { session_id: "product-session-a", agent_id: "child-owner", process_id: "shared-process", offset: 17 };
const frames = (text: string) => text.split("\n").filter(line => line.startsWith("data:")).map(line => JSON.parse(line.slice(5)));

describe("POST /api/sessions/processes/log call identity", () => {
  it("preserves exact call identity, session mapping, captured deployment and credentials across interleaved reads", async () => {
    const { app, sdk } = setup();
    const callId = " call/设备:original ";
    for (const [sessionId, endpoint, offset] of [
      ["product-session-a", "https://a.test", 17],
      ["product-session-b", "https://b.test", 29],
      ["product-session-a", "https://a.test", 31],
    ] as const) {
      const response = await request(app).post("/api/sessions/processes/log").send({ ...body, session_id: sessionId, offset, call_id: callId }).expect(200);
      expect(response.headers["content-type"]).toContain("text/event-stream");
      expect(state.processLog).toHaveBeenLastCalledWith(endpoint, "same-engine-session", "child-owner", "shared-process", offset, { signal: expect.any(AbortSignal), callId });
      const options = state.processLog.mock.lastCall![5];
      expect(options.signal.aborted).toBe(false);
      expect(frames(response.text)).toEqual([
        { type: "log", session_id: sessionId, data: "设备输出🙂", next_offset: 31 },
        { type: "end", reason: "exited" },
      ]);
    }
    expect(new Set(state.clients.map(client => client.baseUrl))).toEqual(new Set(["https://a.test", "https://b.test"]));
    expect(sdk.signProductJwt).toHaveBeenNthCalledWith(1, { privateKeyPem: "PRIVATE-A", productId: "product-a", productAuthVersion: "2", productKeyVersion: "3" });
    expect(sdk.signProductJwt).toHaveBeenNthCalledWith(2, { privateKeyPem: "PRIVATE-B", productId: "product-b", productAuthVersion: "2", productKeyVersion: "3" });
    expect(sdk.signProductJwt).toHaveBeenNthCalledWith(3, { privateKeyPem: "PRIVATE-A", productId: "product-a", productAuthVersion: "2", productKeyVersion: "3" });
    expect(state.close).toHaveBeenCalledTimes(3);
  });

  it.each([
    { label: "original byte gap", events: [{ type: "log", data: "设备🙂", base_offset: 16777216, next_offset: 16777226 }, { type: "end", reason: "exited" }] },
    { label: "empty byte gap", events: [{ type: "log", data: "", base_offset: 16777216, next_offset: 16777216 }, { type: "end", reason: "exited" }] },
    { label: "physical file snapshot", events: [{ type: "log", data: "设备🙂", base_offset: 0, next_offset: 10, mode: "file_snapshot" }, { type: "end", reason: "exited" }] },
    { label: "unavailable detail", events: [{ type: "error", code: "PROCESS_LOG_UNAVAILABLE", detail: "File missing or unavailable range; 从头尝试" }] },
  ])("passes $label through the real bound route without dropping fields", async ({ events }) => {
    const { app } = setup();
    state.processLog.mockImplementationOnce(async () => ({ close: state.close, events: (async function* () { yield* events; })() }));
    const callId = " call/设备:original ";
    const response = await request(app).post("/api/sessions/processes/log").send({ ...body, offset: 0, call_id: callId }).expect(200);
    expect(state.processLog).toHaveBeenCalledExactlyOnceWith("https://a.test", "same-engine-session", "child-owner", "shared-process", 0, { signal: expect.any(AbortSignal), callId });
    expect(frames(response.text)).toEqual(events);
    expect(state.close).toHaveBeenCalledOnce();
  });

  it("keeps the legacy request and SDK signal options without adding callId", async () => {
    const { app } = setup();
    const response = await request(app).post("/api/sessions/processes/log").send(body).expect(200);
    expect(state.processLog).toHaveBeenCalledExactlyOnceWith("https://a.test", "same-engine-session", "child-owner", "shared-process", 17, { signal: expect.any(AbortSignal) });
    expect(state.processLog.mock.calls[0]![5]).not.toHaveProperty("callId");
    expect(frames(response.text)[0]).toMatchObject({ type: "log", data: "设备输出🙂", next_offset: 31 });
    expect(state.close).toHaveBeenCalledOnce();
  });

  it.each([null, "", " \t\n", 0, 42, false, true, [], {}, ["call"]].map(callId => ({ callId })))("rejects invalid supplied call_id before SDK access: $callId", async ({ callId }) => {
    const { app } = setup();
    const response = await request(app).post("/api/sessions/processes/log").send({ ...body, call_id: callId }).expect(400);
    expect(response.body).toEqual({ error: "call_id must be a non-empty string", code: "INVALID_ARGUMENT", retryable: false });
    expect(state.processLog).not.toHaveBeenCalled();
    expect(state.clients).toEqual([]);
  });

  it("does not let a call identity grant access to another user's session", async () => {
    const { app } = setup();
    await request(app).post("/api/sessions/processes/log").set("X-Test-User", "bob").send({ ...body, call_id: "known-call" }).expect(404);
    expect(state.processLog).not.toHaveBeenCalled();
    expect(state.clients).toEqual([]);
  });

  it("does not let call identity override the captured session connection", async () => {
    const { app } = setup();
    const response = await request(app).post("/api/sessions/processes/log").send({ ...body, call_id: "known-call", endpoint: "https://attacker.test" }).expect(400);
    expect(response.body.code).toBe("ENGINE_CONTEXT_OVERRIDE_FORBIDDEN");
    expect(state.processLog).not.toHaveBeenCalled();
  });
});
