import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "../db/schema";
import { EngineCredentialVault } from "../services/engine/credential-vault";
import { EngineConnectionStore } from "../db/engine-connections";
import { EngineContextResolver } from "../services/engine/context";
import { ScopedEngineClients } from "../services/engine/scoped-clients";
import { ScopedTransportKeyCache } from "../services/engine/scoped-seal";
import type { engineBackendServices } from "../services/engine/backend-context";
import type { EngineIdentitySDK } from "../services/engine/identity";
import { createEngineSessionContextMiddleware } from "./engine-session-context";
import sessionsRouter from "./sessions";
import { createProject } from "../services/projects-service";
import { ownerDefaultAgentId } from "../services/agent-service";

const state = vi.hoisted(() => ({
  db: null as unknown as Database.Database,
  /** Engine ids handed out by the stub, in call order; defaults to a per-request id. */
  engineIds: [] as string[],
  currentOwner: "local-user",
}));
vi.mock("../services/auth-service", () => ({ authService: { requireUser: async () => ({ userId: state.currentOwner }) } }));
vi.mock("../db", () => ({ getDb: () => state.db }));
vi.mock("../config", async importOriginal => {
  const actual = await importOriginal<typeof import("../config")>();
  return { ...actual, productConfig: { ...actual.productConfig, auth: { ...actual.productConfig.auth, authEnabled: true } } };
});
vi.mock("@anywhere-x/engine-sdk", async importOriginal => {
  const actual = await importOriginal<typeof import("@anywhere-x/engine-sdk")>();
  return { ...actual, AnywhereClient: class {
    constructor(private readonly options: { baseUrl: string; auth(): unknown }) {}
    async createSessionNext(...args: unknown[]) {
      this.options.auth();
      const input = args[0] as { request_id: string; main_agent_id?: string };
      const engineId = state.engineIds.shift() ?? `engine-${input.request_id}`;
      return { request_id: input.request_id, status: "created", session_id: engineId, main_agent_id: input.main_agent_id ?? "m" };
    }
    async submitSessionInput(...args: unknown[]) {
      const input = args[0] as { request_id?: string };
      return { request_id: input.request_id, status: "accepted" };
    }
  } };
});

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "declared-id-route-"));
  state.db = new Database(":memory:");
  state.db.pragma("foreign_keys=ON");
  state.db.exec(SCHEMA_SQL);
  state.engineIds = [];
  state.currentOwner = "local-user";
});
afterEach(() => { state.db.close(); fs.rmSync(root, { recursive: true, force: true }); });

function setup() {
  const db = state.db;
  db.prepare("INSERT INTO agents(id,owner_user_id,name,is_default,created_at,updated_at) VALUES (?,'local-user','Main',1,'','')").run(ownerDefaultAgentId("local-user"));
  db.prepare("INSERT INTO providers(id,owner_user_id,name,provider_type,enabled,created_at,updated_at) VALUES ('provider','local-user','Fixture','openai',1,'','')").run();
  db.prepare("INSERT INTO models(id,owner_user_id,provider_id,model,created_at,updated_at) VALUES ('model','local-user','provider','fixture-model','','')").run();
  return db;
}

function app() {
  const db = setup();
  const vault = new EngineCredentialVault(db, root), store = new EngineConnectionStore(db, vault), resolver = new EngineContextResolver(store);
  const sdk = { version: "0.4.0", signProductJwt: vi.fn(() => "scoped-jwt") } as unknown as EngineIdentitySDK;
  const clients = new ScopedEngineClients(sdk, vault, context => resolver.assertCurrent(context)), keys = new ScopedTransportKeyCache(sdk, context => resolver.assertCurrent(context));
  const connection = store.create({ owner_user_id: "local-user", name: "A", kind: "manual_remote", endpoint: "https://a.test", product_id: "prod", product_auth_version: "2", product_key_version: "3", engine_api_version: "1", client_sdk_version: "0.4.0", endpoint_policy: "verified_https", principal_scope: "user", engine_subject: "remote-user", transport_key_revision: "1", private_key_pem: "PRIVATE" });
  const services = { vault, store, resolver, clients, keys } as unknown as ReturnType<typeof engineBackendServices>;
  const instance = express();
  instance.use(express.json());
  instance.use((req, _res, next) => { (req as typeof req & { authUserId: string }).authUserId = "local-user"; next(); });
  instance.use("/api/sessions", createEngineSessionContextMiddleware(() => services), sessionsRouter);
  return { instance, store, connection };
}

const declaredId = `ps_${"a1b2c3d4".repeat(4)}`;

describe("client-declared product session ids (Home draft activation)", () => {
  it("commits the declared id and replays idempotently under the same request identity", async () => {
    const { instance, store, connection } = app();
    const create = (requestId: string, id?: string) =>
      request(instance).post("/api/sessions/create").send({ connection_id: connection.connection_id, window_id: "window", selection_revision: "1", request_id: requestId, workspaces: [], ...(id ? { id } : {}) });
    const first = await create("r1", declaredId).expect(200)
    expect(first.body.id).toBe(declaredId);
    expect(store.session("local-user", declaredId)?.engine_session_id).toBe("engine-r1");
    expect(state.db.prepare("SELECT id FROM sessions WHERE id=?").get(declaredId)).toBeDefined();
    // A lost-response retry with the same request identity reuses the engine session bound to this id
    // (createSessionNext replays the same request id) without changing the binding.
    const retry = await create("r1", declaredId).expect(200)
    expect(retry.body.id).toBe(declaredId);
    expect(store.session("local-user", declaredId)?.engine_session_id).toBe("engine-r1");
  });

  it("reopens a project draft after creation succeeded but its first message failed, without a second engine session", async () => {
    const { instance, store, connection } = app();
    const project = createProject(state.db, "local-user", { workspaces: [{ path: "/project" }] });
    const create = (request_id: string, project_id = project.id) => request(instance).post("/api/sessions/create").send({
      connection_id: connection.connection_id, window_id: "window", selection_revision: "1", request_id,
      id: declaredId, project_id, workspaces: [],
    });
    state.engineIds = ["initial", "unexpected"];
    await create("before-restart").expect(200);
    const retry = await create("after-restart");
    expect(retry.body.code).toBeUndefined();
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ id: declaredId, status: "already_exists", project_id: project.id });
    const other = createProject(state.db, "local-user", { workspaces: [{ path: "/other" }] });
    await create("other-project", other.id).expect(409);
    state.currentOwner = "other-user";
    await create("changed-account").expect(403);
    state.currentOwner = "local-user";
    state.db.prepare("UPDATE sessions SET archived=1 WHERE id=?").run(declaredId);
    await create("archived").expect(409);
    expect(store.session("local-user", declaredId)?.engine_session_id).toBe("initial");
    expect(state.engineIds).toEqual(["unexpected"]);
  });

  it("serializes concurrent activations and refuses a different engine connection before creation", async () => {
    const { instance, store, connection } = app();
    const other = store.create({ owner_user_id: "local-user", name: "B", kind: "manual_remote", endpoint: "https://b.test", product_id: "prod", product_auth_version: "2", product_key_version: "3", engine_api_version: "1", client_sdk_version: "0.4.0", endpoint_policy: "verified_https", principal_scope: "user", engine_subject: "remote-user", transport_key_revision: "1", private_key_pem: "PRIVATE" });
    const create = (request_id: string, connection_id = connection.connection_id) => request(instance).post("/api/sessions/create").send({
      connection_id, window_id: "window", selection_revision: "1", request_id, id: declaredId, project_path: "/project", workspaces: [],
    });
    state.engineIds = ["initial", "unexpected"];
    const responses = await Promise.all([create("one").expect(200), create("two").expect(200)]);
    expect(responses.map(r => r.body.status).sort()).toEqual(["already_exists", "created"]);
    const clash = await create("other", other.connection_id).expect(409);
    expect(clash.body.code).toBe("ENGINE_BINDING_MISMATCH");
    expect(state.engineIds).toEqual(["unexpected"]);
  });

  it("refuses a declared id the engine session is already bound to under a different product identity", async () => {
    const { instance, store, connection } = app();
    // Same engine session reachable by two product identities: the second creation must not fork it.
    state.engineIds = ["engine-shared"];
    await request(instance).post("/api/sessions/create").send({ connection_id: connection.connection_id, window_id: "window", selection_revision: "1", request_id: "r1", workspaces: [] }).expect(200)
    const firstBinding = store.sessionByEngineId("local-user", connection.connection_id, connection.product_id, "engine-shared")!;
    expect(firstBinding.product_session_id).not.toBe(declaredId);
    state.engineIds = ["engine-shared"];
    const clash = await request(instance).post("/api/sessions/create").send({ connection_id: connection.connection_id, window_id: "window", selection_revision: "1", request_id: "r2", workspaces: [], id: declaredId }).expect(409);
    expect(clash.body.code).toBe("ENGINE_BINDING_MISMATCH");
    // The untouched binding from the first creation is the only fact.
    expect(store.session("local-user", declaredId)).toBeUndefined();
    expect(store.sessionByEngineId("local-user", connection.connection_id, connection.product_id, "engine-shared")?.product_session_id).toBe(firstBinding.product_session_id);
  });

  it("rejects malformed ids and the side-chat combination at the boundary", async () => {
    const { instance, connection } = app();
    await request(instance).post("/api/sessions/create").send({ connection_id: connection.connection_id, window_id: "window", selection_revision: "1", request_id: "r1", workspaces: [], id: "not-a-session-id" }).expect(400);
    await request(instance).post("/api/sessions/create").send({ connection_id: connection.connection_id, window_id: "window", selection_revision: "1", request_id: "r2", workspaces: [], id: `ps_${"XY".repeat(16)}` }).expect(400);
    await request(instance).post("/api/sessions/create").send({ connection_id: connection.connection_id, window_id: "window", selection_revision: "1", request_id: "r3", workspaces: [], id: declaredId, side_chat_source: { session_id: "ps_00000000000000000000000000000000" } }).expect(400);
    expect(state.db.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toMatchObject({ n: 0 });
    expect(state.db.prepare("SELECT COUNT(*) AS n FROM engine_session_bindings").get()).toMatchObject({ n: 0 });
  });

  it("inserts under the declared id without the standalone replay path and the hash formula", async () => {
    const { instance, store, connection } = app();
    const response = await request(instance).post("/api/sessions/create").send({ connection_id: connection.connection_id, window_id: "window", selection_revision: "1", request_id: "fresh", workspaces: [], id: declaredId }).expect(200)
    expect(response.body.id).toBe(declaredId);
    const binding = store.session("local-user", declaredId)!;
    expect(binding.engine_session_id).toBe("engine-fresh");
    expect(binding.connection_id).toBe(connection.connection_id);
    expect(store.sessionByEngineId("local-user", connection.connection_id, connection.product_id, "engine-fresh")?.product_session_id).toBe(declaredId);
  });
});
