import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import express from "express";
import request from "supertest";
import { beforeEach, afterEach, afterAll, describe, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "../db/schema";
import { EngineError, TransportError, deviceFileUri, type ObservationAgent, type ObservationItem, type ObservationSnapshot } from "@anywhere-x/engine-sdk";
import { loadBrowserMcpTestRuntime, disposeBrowserMcpTestRuntime } from "../test-utils/browser-runtime";
afterAll(disposeBrowserMcpTestRuntime);
const backgroundMessages = [
  { role: "user", content: "Investigate the source" },
  { role: "assistant", content: "", tool_calls: [{ id: "background-read", name: "Read", arguments: { path: "/source/notes.md" } }] },
  { role: "tool", content: "Source notes", tool_call_id: "background-read", tool_name: "Read", is_error: false },
  { role: "assistant", content: "The source is ready" },
];
const state = vi.hoisted(() => ({ db: null as unknown as Database.Database, calls: [] as Array<{ endpoint: string; method: string; args: unknown[] }>, streamFrames: null as Array<Record<string, unknown>> | null,
  createGate: undefined as (() => Promise<void>) | undefined,
  /** When set, the same-generation create stub returns exactly this (raw receipt) — for receipt-shape refusals. */
  createReceipt: undefined as unknown,
  forkReceipt: undefined as unknown,
  inputStatus: undefined as unknown,
  nextOpening: undefined as unknown,
  onSessionUpdateAcknowledged: undefined as ((event: Record<string, unknown>) => void) | undefined,
}));
vi.mock("../db", () => ({ getDb: () => state.db }));
vi.mock("../config", async importOriginal => { const actual = await importOriginal<typeof import("../config")>(); return { ...actual, productConfig: { ...actual.productConfig, auth: { ...actual.productConfig.auth, authEnabled: true } } }; });
vi.mock("@anywhere-x/engine-sdk", async importOriginal => {
  const actual = await importOriginal<typeof import("@anywhere-x/engine-sdk")>();
  return { ...actual, AnywhereClient: class {
    constructor(private readonly options: { baseUrl: string; auth(): unknown }) {}
    private call(method: string, args: unknown[]) { this.options.auth(); state.calls.push({ endpoint: this.options.baseUrl, method, args }); }
    async createSessionNext(...args: unknown[]) {
      this.call("createSessionNext", args);
      const input = args[0] as { request_id: string; main_agent_id?: string };
      if (state.createGate) await state.createGate();
      if (state.createReceipt !== undefined) return structuredClone(state.createReceipt);
      return { request_id: input.request_id, session_id: input.request_id === "background-create" ? "background-engine-session" : "identical-engine-session",
        main_agent_id: input.main_agent_id ?? "m", status: "created" };
    }
    // Ordinary sessions now submit through the same-generation input entry; the SDK requires an `accepted`
    // receipt echoing the request_id (it throws ProtocolError otherwise), which the stub honours.
    async submitSessionInput(...args: unknown[]) {
      this.call("submitSessionInput", args);
      const input = args[0] as { request_id?: string };
      return { request_id: input.request_id, status: "accepted" };
    }
    async withdrawSessionInput(...args: unknown[]) {
      this.call("withdrawSessionInput", args);
      const input = args[0] as { input_request_id: string };
      return { input_request_id: input.input_request_id, status: "withdrawn" };
    }
    async context(...args: unknown[]) { this.call("context", args); return { session_id: args[0], agent_id: args[1], rev: 17, entries: [{ role: "tool", content: "display-only entry" }], system_messages: [], background_messages: backgroundMessages }; }
    async contextEntries(...args: unknown[]) { this.call("contextEntries", args); return { session_id: args[0], agent_id: args[1], rev: 17, entries: structuredClone(backgroundMessages) }; }
    async forkSessionFromCheckpoint(input: { session_id: string; request_id: string; checkpoint_id: string }) {
      this.call("forkSessionFromCheckpoint", [input]);
      return state.forkReceipt ?? {
        session_id: "fork-engine-session", request_id: input.request_id,
        main_agent_id: input.session_id === "identical-engine-session" ? ownerDefaultAgentId("local-user") : "m",
        status: "created",
      };
    }
    async readSessionInput(...args: unknown[]) {
      this.call("readSessionInput", args);
      if (state.inputStatus instanceof Error) throw state.inputStatus;
      return state.inputStatus;
    }
    async readSessionTimeline(...args: unknown[]) {
      this.call("readSessionTimeline", args);
      if (state.nextOpening instanceof Error) throw state.nextOpening;
      return state.nextOpening ?? observationOpening(observationSnapshot(String(args[0])));
    }
    // The ordinary journal read is the only carrier of the dynamic MCP list (SV-15): a tools.resolved row's public
    // tool declarations (schema included) and an input.received row's redacted config, both handed back verbatim.
    async journal(...args: unknown[]) {
      this.call("journal", args);
      const agent_id = args[1];
      if (agent_id === "offline") throw new TransportError("private upstream error detail");
      const [session_id, , options] = args as [string, string, { before_seq?: number; limit?: number }?];
      const before = options?.before_seq ?? Number.MAX_SAFE_INTEGER;
      const rows = [
        { seq: 3, type: "tool.dispatched", run_id: "old-run", step: 2, source_key: null, occurred_at: 1, payload: { call_id: "call-3", name: "fixture.read" } },
        { seq: 2, type: "tools.resolved", run_id: "old-run", step: 1, source_key: null, occurred_at: 1, payload: { sources: [
          { name: "fixture", kind: "mcp", status: "ok", tools: [
            { name: "fixture.read", title: "<Read>", description: "fixture description", read_only: true,
              input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
          ] },
        ] } },
        { seq: 1, type: "input.received", run_id: "old-run", step: null, source_key: null, occurred_at: 1, payload: {
          messages: [{ role: "user", content: "read it" }],
          config: { model: { name: "fixture-model" }, mcp_servers: { fixture: { transport: "stdio", command: "fixture" } } },
        } },
      ].filter(row => row.seq < before);
      const items = options?.limit === undefined ? rows : rows.slice(0, options.limit);
      return { session_id, agent_id, items, page: { has_more: false, next_before_seq: null } };
    }
    async stopAgent(...args: unknown[]) { this.call("stopAgent", args); return { status: "stopped" }; }
    async stopSessionRun(input: { session_id: string; run_id: string }) {
      this.call("stopSessionRun", [input]);
      return { run_id: input.run_id, status: "not_active" };
    }
    async stopProcess(...args: unknown[]) { this.call("stopProcess", args); return { status: "stopped" }; }
    async respondToSessionBlock(input: { block_id: string }) {
      this.call("respondToSessionBlock", [input]);
      return { status: "recorded", block_id: input.block_id };
    }
    async streamSessionUpdates(...args: unknown[]) {
      this.call("streamSessionUpdates", args);
      const frames = state.streamFrames ?? [];
      return {
        lastEventId: () => "parser-batch-tail",
        acknowledge: (event: Record<string, unknown>) => {
          if (!frames.includes(event)) throw new Error("ack requires the original event identity");
          this.call("acknowledge", [event]);
          state.onSessionUpdateAcknowledged?.(event);
        },
        close: async () => { state.calls.push({ endpoint: this.options.baseUrl, method: "closeStream", args: [] }); },
        events: (async function* () { yield* frames; })(),
      };
    }
    async processLog(...args: unknown[]) {
      this.call("processLog", args);
      return { close: async () => this.call("closeLog", []), events: (async function* () { yield { type: "data", session_id: args[0], text: "fixture-output" }; })() };
    }
    async readSessionStatuses(ids: string[]) {
      this.call("readSessionStatuses", [ids]);
      return { items: ids.map(session_id => ({
        session_id, result: "ok", main_agent_id: ownerDefaultAgentId("local-user"), lifecycle: "active",
        activity: "idle", pending_block_count: 0,
        summary: { rev: 0, agent_rev: 0, working: false, last_outcome: null, last_completed: null, last_activity_at: null, attention: [] },
      })) };
    }
  } };
});
vi.mock("../services/resource-service", () => ({ buildGlobalNamedSkills: () => [], buildGlobalMcps: () => [], buildGlobalSubagents: () => [], buildGlobalRules: () => [], createSubagentResourceResolver: () => ({}), listMcp: () => [], listSkills: () => [], listSubagents: () => [] }));
import { EngineConnectionStore } from "../db/engine-connections";
import { EngineCredentialVault } from "../services/engine/credential-vault";
import { EngineContextResolver } from "../services/engine/context";
import { ensureBuiltinReferenceForPrincipal } from "../services/engine/builtin-connection";
import { ScopedEngineClients } from "../services/engine/scoped-clients";
import { ScopedTransportKeyCache } from "../services/engine/scoped-seal";
import type { engineBackendServices } from "../services/engine/backend-context";
import type { EngineIdentitySDK } from "../services/engine/identity";
import { createEngineSessionContextMiddleware } from "./engine-session-context";
import sessionsRouter from "./sessions";
import { createProjectsRouter } from "./projects";
import timelineRouter from "./timeline";
import { ownerDefaultAgentId } from "../services/agent-service";
let root: string;
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), "engine-session-route-")); state.db = new Database(":memory:"); state.db.pragma("foreign_keys=ON"); state.db.exec(SCHEMA_SQL); state.calls = []; state.streamFrames = null; state.createGate = undefined; state.createReceipt = undefined; state.forkReceipt = undefined; state.inputStatus = undefined; state.nextOpening = undefined; state.onSessionUpdateAcknowledged = undefined; });
afterEach(() => { state.db.close(); fs.rmSync(root, { recursive: true, force: true }); });

function observationSnapshot(
  sessionId: string,
  options: {
    agentId?: string;
    agent?: Partial<Pick<ObservationAgent, "rev" | "workspace" | "config_request_id" | "inherited_subagents">>;
    metadata?: Record<string, unknown> | null;
  } = {},
): ObservationSnapshot {
  const mainAgentId = ownerDefaultAgentId("local-user");
  const agentId = options.agentId ?? mainAgentId;
  return {
    session_id: sessionId,
    agent_id: agentId,
    main_agent_id: mainAgentId,
    lifecycle: "active",
    activity: "idle",
    agents: [{
      agent_id: agentId, rev: 1, status: "idle", suspended: false, stage: null,
      tool_sources: [], inherited_subagents: [], context_usage: null, ...options.agent,
    }],
    subagents: [],
    rev: options.agent?.rev ?? 1,
    subagents_rev: 0,
    queued_inputs: [],
    pending_blocks: [],
    ...(options.metadata == null ? {} : { metadata: options.metadata }),
  };
}

function observationOpening(snapshot: ObservationSnapshot, items: readonly ObservationItem[] = []) {
  return { snapshot, items, before: null, observation_cursor: "obs_0" };
}

function subscribeToUpdates(app: express.Express, sessionId: string, observationCursor = "obs_0") {
  return request(app).post("/api/sessions/updates/subscribe")
    .send({ session_id: sessionId, observation_cursor: observationCursor });
}

function observationUpdateData(response: { text: string }) {
  const frame = response.text.split("\n\n").find(event => event.split("\n").includes("event: update"));
  const data = frame?.split("\n").find(line => line.startsWith("data: "));
  expect(data).toBeDefined();
  return JSON.parse(data!.slice("data: ".length));
}
function setup() {
  state.db.prepare("INSERT INTO agents(id,owner_user_id,name,is_default,created_at,updated_at) VALUES (?,'local-user','Main',1,'','')").run(ownerDefaultAgentId("local-user"));
  state.db.prepare("INSERT INTO providers(id,owner_user_id,name,provider_type,enabled,created_at,updated_at) VALUES ('provider','local-user','Fixture','openai',1,'','')").run();
  // Every real model declares thinking tiers, and a run names one; "off" is one of them here.
  state.db.prepare("INSERT INTO models(id,owner_user_id,provider_id,model,created_at,updated_at,definition) VALUES ('model','local-user','provider','fixture-model','','',?)")
    .run(JSON.stringify({ thinking: { supports_off: true, off_position: 0, levels: [{ name: "low" }, { name: "high" }] } }));
  const vault = new EngineCredentialVault(state.db, root), store = new EngineConnectionStore(state.db, vault), resolver = new EngineContextResolver(store);
  const sdk = { version: "0.4.0", signProductJwt: vi.fn(() => "scoped-jwt") } as unknown as EngineIdentitySDK;
  const clients = new ScopedEngineClients(sdk, vault, context => resolver.assertCurrent(context)), keys = new ScopedTransportKeyCache(sdk, context => resolver.assertCurrent(context));
  const a = store.create({ owner_user_id: "local-user", name: "A", kind: "manual_remote", endpoint: "https://a.test", product_id: "prod", product_auth_version: "2", product_key_version: "3", engine_api_version: "1", client_sdk_version: "0.4.0", endpoint_policy: "verified_https", principal_scope: "user", engine_subject: "remote-user", transport_key_revision: "1", private_key_pem: "PRIVATE" });
  const b = store.create({ ...store.connection("local-user", a.connection_id)!, name: "B", endpoint: "https://b.test", private_key_pem: "PRIVATE-B" });
  const reverseDevices = { lookupSelected: vi.fn(async (context, detail) => {
    resolver.assertCurrent(context);
    if (!context.connection.configuration_sharing_allowed) throw Object.assign(new Error("Sharing required"), { code: "ENGINE_RESOURCE_SHARING_REQUIRED", status: 403 });
    return { deviceId: `physical-${context.connection.connection_id}-${detail.device_id}`, endpoint: `de_${context.connection.connection_id}`, credential: "reverse-operation-fixture" };
  }) } as unknown as ReturnType<typeof engineBackendServices>["reverseDevices"];
  const services = { vault, store, resolver, clients, keys, reverseDevices } as ReturnType<typeof engineBackendServices>;
  const app = express(); app.use(express.json());
  app.use((req, _res, next) => { (req as typeof req & { authUserId: string }).authUserId = "local-user"; next(); });
  app.use("/api/sessions", createEngineSessionContextMiddleware(() => services, undefined, { metadataReadPaths: ["/", "/projects", "/metadata", "/catalog-version"] }), sessionsRouter, timelineRouter);
  app.use("/api/projects", createProjectsRouter());
  return { app, store, a, b, sdk, keys, services };
}
async function create(app: express.Express, connectionId: string, requestId: string) {
  return request(app).post("/api/sessions/create").send({ connection_id: connectionId, window_id: "window", selection_revision: "1", request_id: requestId, workspaces: [] }).expect(response => { if (response.status !== 200) throw new Error(JSON.stringify(response.body)); });
}
describe("product-only session metadata reads", () => {
  it("reads owner metadata without builtin reference, resolver or SDK, and retains override guards", async () => {
    const { store, a, services } = setup();
    state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,title,archived,workspaces,created_at,updated_at) VALUES ('mine','m','local-user','history',1,?, '', '')").run(JSON.stringify([{ id: "w", device_id: "d", path: "/project" }]));
    state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,created_at,updated_at) VALUES ('private','m','other','','')").run();
    store.bindSession({ owner_user_id: "local-user", product_session_id: "mine", connection_id: a.connection_id, product_id: a.product_id, engine_session_id: "engine-id", main_agent_id: "m", binding_revision: "1" });
    const ensure = vi.fn(() => { throw new Error("must not initialize an engine"); });
    const primary = vi.spyOn(store, "primaryBuiltin");
    const resolveNew = vi.spyOn(services.resolver, "resolveForNewSession");
    const resolveSession = vi.spyOn(services.resolver, "resolveForSession");
    const app = express(); app.use(express.json());
    app.use((req, _res, next) => { (req as typeof req & { authUserId: string }).authUserId = "local-user"; next(); });
    app.use("/api/sessions", createEngineSessionContextMiddleware(() => services, ensure, { metadataReadPaths: ["/", "/metadata", "/catalog-version"] }), sessionsRouter);
    const metadata = await request(app).get("/api/sessions/metadata").query({ id: "mine" }).expect(200);
    expect(metadata.body.item).toMatchObject({ id: "mine", archived: 1, binding_state: "bound", connection_id: a.connection_id, engine_session_id: "engine-id", workspaces: [{ id: "w", path: "/project" }] });
    await request(app).get("/api/sessions/metadata").query({ id: "private" }).expect(404);
    await request(app).get("/api/sessions/metadata").query({ id: "missing" }).expect(404);
    await request(app).get("/api/sessions/metadata").expect(400);
    await request(app).get("/api/sessions").query({ limit: 2, archived: 1, connection_id: a.connection_id }).expect(200);
    await request(app).get("/api/sessions/catalog-version").expect(200);
    await request(app).get("/api/sessions/metadata").query({ id: "mine", engine_url: "https://evil.test" }).expect(400);
    expect(ensure).not.toHaveBeenCalled(); expect(primary).not.toHaveBeenCalled();
    expect(resolveNew).not.toHaveBeenCalled(); expect(resolveSession).not.toHaveBeenCalled();
    expect(state.calls).toEqual([]);
    // Opt-in applies only to GET; generic/device roots are execution scopes by default.
    await request(app).post("/api/sessions/metadata").send({ id: "mine" }).expect(409);
    expect(ensure).toHaveBeenCalledTimes(1);
    app.use("/api/devices", createEngineSessionContextMiddleware(() => services, ensure));
    await request(app).get("/api/devices").expect(409);
    await request(app).get("/api/devices/list").expect(409);
    expect(ensure).toHaveBeenCalledTimes(3);
  });
});

describe("account project identity and aggregated session metadata", () => {
  it("uses a shared project on either connection while preserving explicit and immutable routing", async () => {
    const { app, store, a, b } = setup();
    const createProject = async (path: string, device_id = "local") =>
      (await request(app).post("/api/projects").send({ workspaces: [{ device_id, path }] }).expect(200)).body;
    const shared = await createProject("/same-repository");
    const alternate = await createProject("/alternate");
    const remoteOnly = await createProject("/remote-project", "remote-ws");
    state.db.exec("INSERT INTO projects VALUES ('private','other','Private',0,'','')");
    const session = (connection_id: string, request_id: string, project: Record<string, unknown>) =>
      request(app).post("/api/sessions/create").send({ connection_id, window_id: "window", selection_revision: "1", request_id, workspaces: [], ...project });
    await session(a.connection_id, "wrong-project", { project_id: "private", project_path: "/same-repository" }).expect(404);
    await session(a.connection_id, "invalid-project", { project_id: [shared.id] }).expect(400);
    expect(state.calls).toEqual([]);
    const created = await session(a.connection_id, "path-a", { project_path: "/same-repository/" }).expect(200);
    const remote = await session(b.connection_id, "explicit-b", { project_id: shared.id }).expect(200);
    expect(created.body).toMatchObject({ connection_id: a.connection_id, project_id: shared.id, project_path: "/same-repository" });
    expect(remote.body).toMatchObject({ connection_id: b.connection_id, project_id: shared.id });
    const id = created.body.id;
    const binding = store.session("local-user", id);
    const move = (fields: Record<string, unknown>) => request(app).post("/api/sessions/update").send({ id, ...fields });
    await move({ project_id: "private", project_path: "/same-repository", title: "Must not update" }).expect(404);
    await move({ project_id: shared.id, connection_id: b.connection_id }).expect(400);
    const read = () => request(app).get("/api/sessions/metadata").query({ id }).expect(200);
    expect((await read()).body.item).toMatchObject({ project_id: shared.id, workspaces: [] });
    await move({ project_id: alternate.id }).expect(200);
    expect((await read()).body.item).toMatchObject({ project_id: alternate.id, project_path: "/alternate", workspaces: [] });
    await move({ project_path: "/same-repository" }).expect(200);
    expect((await read()).body.item).toMatchObject({ project_id: shared.id, project_path: "/same-repository" });
    await move({ project_id: remoteOnly.id }).expect(200);
    expect((await read()).body.item).toMatchObject({ project_id: remoteOnly.id, project_path: null, workspaces: [] });
    await move({ project_id: null }).expect(200);
    expect((await read()).body.item).toMatchObject({ project_id: null, project_path: null, workspaces: [] });
    expect(store.session("local-user", id)).toEqual(binding);
    expect(state.calls.map(call => [call.method, call.endpoint])).toEqual([["createSessionNext", "https://a.test"], ["createSessionNext", "https://b.test"]]);
  });

  it.each(["deleted", "edited", "transferred to another owner"] as const)("handles a project %s while the accepted engine create is pending", async change => {
    const { app, store, a } = setup();
    const selected = store.create({ ...store.connection("local-user", a.connection_id)!, name: "Local", kind: "builtin_local",
      endpoint: "http://127.0.0.1:1", endpoint_policy: "trusted_host_loopback", private_key_pem: "LOCAL" });
    const selection = { connection_id: selected.connection_id };
    const project = (await request(app).post("/api/projects").query(selection).send({
      title: "Original", workspaces: [{ device_id: "local", path: "/original-project", name: "Initial" }],
    }).expect(200)).body;
    const spec = { id: project.workspaces[0].id, device_id: "local", name: "Initial", path: "/original-project" };
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    state.createGate = () => { entered(); return gate; };
    const pending = request(app).post("/api/sessions/create").send({ ...selection, window_id: "window", selection_revision: "1",
      request_id: "project-race", project_id: project.id, workspaces: [spec], active_workspace_id: spec.id,
    }).then(response => response);
    try {
      await Promise.race([started, pending.then(response => { throw new Error(`Create exited before the SDK call: ${JSON.stringify(response.body)}`); })]);
      const projectUrl = `/api/projects/${project.id}`;
      if (change === "deleted") {
        await request(app).delete(projectUrl).query(selection).expect(204);
        await request(app).post("/api/projects").query(selection).send({ workspaces: [spec] }).expect(200)
          .expect(response => expect(response.body.id).not.toBe(project.id));
      } else if (change === "edited") {
        await request(app).patch(`${projectUrl}/workspaces/${spec.id}`).query(selection).send({ path: "/new-project" }).expect(200);
      } else {
        // Simulate an out-of-band ownership change. Only a physically absent project can detach silently.
        state.db.prepare("UPDATE projects SET owner_user_id='other' WHERE id=?").run(project.id);
      }
    } finally { release(); }
    const created = await pending;
    expect(state.calls.map(call => [call.method, call.endpoint])).toEqual([["createSessionNext", selected.endpoint]]);
    if (change === "transferred to another owner") {
      expect(created.status).toBe(404);
      expect(created.body.code).toBe("NOT_FOUND");
      expect(state.db.prepare("SELECT * FROM sessions").all()).toEqual([]);
      expect(state.db.prepare("SELECT * FROM engine_session_bindings").all()).toEqual([]);
      return;
    }
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const expected = { project_id: change === "deleted" ? null : project.id, project_path: spec.path,
      active_workspace_id: spec.id, workspaces: [expect.objectContaining(spec)], connection_id: selected.connection_id };
    expect(created.body).toMatchObject(expected);
    const id = created.body.id;
    expect(store.session("local-user", id)).toMatchObject({ connection_id: selected.connection_id, engine_session_id: "identical-engine-session" });
    const metadata = await request(app).get("/api/sessions/metadata").query({ id }).expect(200);
    expect(metadata.body.item).toMatchObject(expected);
  });

  it("keeps owner projects visible in unresolved archives regardless of the builtin or retired marker", async () => {
    const { app, store, a } = setup();
    const db = state.db, base = store.connection("local-user", a.connection_id)!;
    const builtinInput = { ...base, kind: "builtin_local" as const, endpoint_policy: "trusted_host_loopback" as const,
      endpoint: "http://127.0.0.1:1", private_key_pem: "LOCAL" };
    store.create({ ...builtinInput, owner_user_id: "other" });
    db.exec(`INSERT INTO projects VALUES
      ('past-local','local-user','Historical local project',0,'',''),
      ('marked-remote','local-user','Remote project',1,'',''),
      ('foreign-project','other','Foreign project',0,'','')`);
    db.prepare("INSERT INTO settings VALUES ('local-user','internal.project_engine_owner.v1:marked-remote',?,'')").run(a.connection_id);
    const addArchived = db.prepare(`INSERT INTO sessions(id,agent_id,owner_user_id,archived,project_id,project_path,created_at,updated_at)
      VALUES (?,'m','local-user',1,?,?,'','')`);
    addArchived.run("old-local", "past-local", "/old-local");
    addArchived.run("old-remote", "marked-remote", "/isolated-remote");
    addArchived.run("old-foreign", "foreign-project", "/isolated-foreign");
    const list = (query: Record<string, unknown>) => request(app).get("/api/sessions").query({ archived: 1, ...query }).expect(200);
    const detail = (id: string) => request(app).get("/api/sessions/metadata").query({ id }).expect(200);
    const unresolved = { binding_state: "legacy_unresolved", connection_id: null, engine_session_id: null };
    const hidden = { ...unresolved, project_id: null, project_path: null };
    const visibleRemote = { ...unresolved, id: "old-remote", project_id: "marked-remote", project_path: "/isolated-remote" };
    const visibleLocal = { ...unresolved, id: "old-local", project_id: "past-local", project_path: "/old-local" };
    expect((await list({ unresolved_only: 1 })).body.items).toMatchObject([visibleRemote, visibleLocal, { ...hidden, id: "old-foreign" }]);
    expect((await detail("old-local")).body.item).toMatchObject(visibleLocal);
    expect((await detail("old-remote")).body.item).toMatchObject(visibleRemote);

    const builtin = store.create(builtinInput);
    const scope = { connection_id: builtin.connection_id, include_legacy: 1 };
    addArchived.run("remote-bound", "past-local", "/old-local");
    store.bindSession({ owner_user_id: "local-user", product_session_id: "remote-bound", connection_id: a.connection_id,
      product_id: a.product_id, engine_session_id: "remote-engine-id", main_agent_id: "m", binding_revision: "1" });
    db.exec(`INSERT INTO sessions(id,agent_id,owner_user_id,archived,project_id,project_path,created_at,updated_at)
      VALUES ('other-owner','m','other',1,'past-local','/old-local','','')`);
    const savedRows = () => db.prepare("SELECT * FROM sessions ORDER BY id").all() as Array<{ id: string }>;
    const before = savedRows();
    const beforeBindings = db.prepare("SELECT * FROM engine_session_bindings").all();
    const visible = { ...unresolved, id: "old-local", project_id: "past-local", project_path: "/old-local" };
    expect((await detail("old-local")).body.item).toMatchObject(visible);
    expect((await detail("old-foreign")).body.item).toMatchObject(hidden);
    const projects = await request(app).get("/api/projects").query({ connection_id: builtin.connection_id }).expect(200);
    expect(projects.body.items).toMatchObject([{ id: "past-local", title: "Historical local project" }, { id: "marked-remote" }]);
    for (const page of [{ limit: 20 }, { paging: "cursor", limit: 20 }]) {
      expect((await list({ ...scope, ...page, project: "/old-local" })).body.items).toEqual([expect.objectContaining(visible)]);
      expect((await list({ ...scope, ...page, project: "/isolated-remote" })).body.items).toEqual([expect.objectContaining(visibleRemote)]);
      expect((await list({ ...scope, ...page, project: "/isolated-foreign" })).body.items).toEqual([]);
      expect((await list({ ...page, project: "/old-local" })).body.items.map((item: { id: string }) => item.id)).toEqual(["remote-bound", "old-local"]);
    }
    expect((await request(app).get("/api/sessions/projects").query({ ...scope, archived: 1 }).expect(200)).body.items).toEqual(["", "/isolated-remote", "/old-local"]);
    expect((await list({ ...scope, include_legacy: 0 })).body.items).toEqual([]);
    const remote = await list({ connection_id: a.connection_id, include_legacy: 1 });
    expect(remote.body.items).toEqual([expect.objectContaining({ id: "remote-bound", project_id: "past-local", project_path: "/old-local" })]);
    await request(app).post("/api/sessions/update").send({ id: "old-local", archived: false }).expect(409)
      .expect(result => expect(result.body).toMatchObject({ code: "ENGINE_LEGACY_UNRESOLVED" }));
    expect(savedRows()).toEqual(before);
    const version = () => request(app).get("/api/sessions/catalog-version").expect(200).then(result => result.body.catalog_version);
    const priorVersion = await version();
    await request(app).delete("/api/projects/past-local").query({ connection_id: builtin.connection_id }).expect(204);
    expect(await version()).not.toBe(priorVersion);
    expect(savedRows()).toEqual(before.map(row => ["old-local", "remote-bound"].includes(row.id) ? { ...row, project_id: null } : row));
    const detached = { ...visible, project_id: null };
    expect((await detail("old-local")).body.item).toMatchObject(detached);
    expect((await list({ ...scope, project: "/old-local" })).body.items).toEqual([expect.objectContaining(detached)]);
    expect(db.prepare("SELECT * FROM engine_session_bindings").all()).toEqual(beforeBindings);
    expect(state.calls).toEqual([]);
  });

  it("paginates all bindings in stable order and preserves project metadata on lookup and fork", async () => {
    const { app, store, a } = setup();
    const connection = store.connection("local-user", a.connection_id)!;
    const builtin = store.create({ ...connection, name: "Local", kind: "builtin_local", endpoint: "http://127.0.0.1:1", endpoint_policy: "trusted_host_loopback", private_key_pem: "LOCAL" });
    const foreign = store.create({ ...connection, owner_user_id: "other", name: "Private", private_key_pem: "OTHER" });
    const removed = store.create({ ...connection, name: "Removed", private_key_pem: "REMOVED" });
    store.remove("local-user", removed.connection_id, removed.connection_revision);
    const db = state.db;
    db.exec("INSERT INTO projects VALUES ('legacy-project','local-user','Legacy',1,'','')");
    db.exec("INSERT INTO project_workspaces VALUES ('ws-local','legacy-project','local','/private-local','Legacy',1,'','')");
    const workspaces = [{ id: "snapshot", device_id: "local", path: "/authorized-snapshot" }];
    const insert = db.prepare(`INSERT INTO sessions(id, agent_id, owner_user_id, project_id, project_path, workspaces, active_workspace_id, created_at, updated_at)
      VALUES (?, 'm', 'local-user', 'legacy-project', '/private-local', ?, 'snapshot', '', '')`);
    for (const id of ["unresolved", "builtin", "cross-engine"]) insert.run(id, JSON.stringify(workspaces));
    for (const [id, connection] of [["builtin", builtin], ["cross-engine", a]] as const) {
      store.bindSession({ owner_user_id: "local-user", product_session_id: id, connection_id: connection.connection_id,
        product_id: connection.product_id, engine_session_id: `engine-${id}`, main_agent_id: "m", binding_revision: "1" });
    }
    const before = db.prepare("SELECT * FROM sessions ORDER BY id").all();
    const list = (query: Record<string, unknown>) => request(app).get("/api/sessions").query(query);
    const local = await list({ connection_id: builtin.connection_id, include_legacy: 1 }).expect(200);
    expect(local.body.items.map((item: { id: string }) => item.id)).toEqual(["unresolved", "builtin"]);
    expect(local.body.items[1]).toMatchObject({ project_id: "legacy-project", project_path: "/private-local" });
    const defaultList = await list({}).expect(200);
    expect(defaultList.body.items.map((item: { id: string }) => item.id)).toEqual(["unresolved", "cross-engine", "builtin"]);
    const pagedIds: string[] = [];
    let cursor: string | null = null;
    do {
      const { body: page } = await list({ paging: "cursor", limit: 1, ...(cursor ? { cursor } : {}) }).expect(200);
      pagedIds.push(...page.items.map((item: { id: string }) => item.id));
      cursor = page.next_cursor;
    } while (cursor);
    expect(pagedIds).toEqual(["unresolved", "cross-engine", "builtin"]);
    for (const paging of [{}, { paging: "cursor", limit: 200 }, { limit: 1 }]) {
      const remoteQuery = { connection_id: a.connection_id, include_legacy: 1, ...paging };
      const remote = await list(remoteQuery).expect(200);
      expect(remote.body.items).toEqual([expect.objectContaining({ id: "cross-engine", project_id: "legacy-project", project_path: "/private-local" })]);
      expect((await list({ ...remoteQuery, project: "/private-local" }).expect(200)).body.items).toEqual(remote.body.items);
    }
    expect((await list({ unresolved_only: 1 }).expect(200)).body.items).toEqual([expect.objectContaining({
      id: "unresolved", project_id: "legacy-project", project_path: "/private-local", binding_state: "legacy_unresolved", connection_id: null,
    })]);
    await list({ connection_id: "" }).expect(400);
    await list({ connection_id: [a.connection_id, builtin.connection_id] }).expect(400);
    await list({ connection_id: foreign.connection_id }).expect(404);
    await list({ connection_id: removed.connection_id }).expect(409);
    await list({ connection_id: a.connection_id, unresolved_only: 1 }).expect(400);
    expect((await request(app).get("/api/sessions/projects").query({ connection_id: a.connection_id, include_legacy: 1 }).expect(200)).body.items).toEqual(["/private-local"]);
    const direct = await request(app).get("/api/sessions/metadata").query({ id: "cross-engine" }).expect(200);
    expect(direct.body.item).toMatchObject({ connection_id: a.connection_id, engine_session_id: "engine-cross-engine",
      project_id: "legacy-project", project_path: "/private-local", active_workspace_id: "snapshot", workspaces });
    expect(db.prepare("SELECT * FROM sessions ORDER BY id").all()).toEqual(before);
    expect(state.calls).toEqual([]);
    const fork = async (session_id: string) => request(app).post("/api/sessions/fork").send({ session_id, request_id: `fork-${session_id}`, checkpoint_id: "cp-5" }).expect(200);
    const localFork = await fork("builtin");
    expect(localFork.body).toMatchObject({ connection_id: builtin.connection_id, project_id: "legacy-project", project_path: "/private-local" });
    const crossFork = await fork("cross-engine");
    expect(crossFork.body).toMatchObject({ connection_id: a.connection_id, project_id: "legacy-project", project_path: "/private-local" });
    const forked = await request(app).get("/api/sessions/metadata").query({ id: crossFork.body.id }).expect(200);
    expect(forked.body.item).toMatchObject({ active_workspace_id: "snapshot", workspaces, project_id: "legacy-project", project_path: "/private-local" });
  });
});

describe("captured EngineContext through real session Routes and SDK stub", () => {
  it("uses the refreshed local endpoint for an already-bound session after the host restarts", async () => {
    const { app, store, a, services } = setup();
    const connection = store.connection("local-user", a.connection_id)!;
    const local = store.create({ ...connection, kind: "builtin_local", endpoint: "http://127.0.0.1:19010",
      endpoint_policy: "trusted_host_loopback", principal_scope: "backend_service", private_key_pem: "LOCAL" });
    const host = store.create({ ...connection, owner_user_id: "host", kind: "builtin_local", endpoint: "http://127.0.0.1:19011",
      endpoint_policy: "trusted_host_loopback", principal_scope: "backend_service", private_key_pem: "HOST" });
    state.db.prepare("INSERT INTO engine_local_registrations(owner_user_id,connection_id,product_id) VALUES ('host',?,?)").run(host.connection_id, host.product_id);
    const created = await create(app, local.connection_id, "local-before-restart");
    const boundApp = express();
    boundApp.use(express.json());
    boundApp.use((req, _res, next) => { (req as typeof req & { authUserId: string }).authUserId = "local-user"; next(); });
    boundApp.use("/api/sessions", createEngineSessionContextMiddleware(() => services, principal =>
      ensureBuiltinReferenceForPrincipal(services, principal, "host")), timelineRouter);

    state.calls = [];
    const response = await request(boundApp).post("/api/sessions/timeline/read").send({ session_id: created.body.id });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(state.calls).toEqual([{ endpoint: host.endpoint, method: "readSessionTimeline", args: ["identical-engine-session", {}] }]);
    expect(store.session("local-user", created.body.id)?.connection_id).toBe(local.connection_id);
  });

  it("delivers the first Side Chat message on its own connection when the unrelated local primary is unresolved", async () => {
    const { app, store, a, keys, services } = setup();
    store.setConfigurationSharing("local-user", a.connection_id, "1", true);
    vi.spyOn(keys, "seal").mockResolvedValue({ $enc: "sealed-fixture-value" });
    const source = await create(app, a.connection_id, "side-source");
    const boundApp = express();
    boundApp.use(express.json());
    boundApp.use((req, _res, next) => { (req as typeof req & { authUserId: string }).authUserId = "local-user"; next(); });
    boundApp.use("/api/sessions", createEngineSessionContextMiddleware(() => services, principal =>
      ensureBuiltinReferenceForPrincipal(services, principal, "local-user")), sessionsRouter);
    const created = await request(boundApp).post("/api/sessions/create").send({
      connection_id: a.connection_id, window_id: "window", selection_revision: "1", request_id: "background-create",
      side_chat_source: { session_id: source.body.id },
      side_chat_captured: { model_id: "model", thinking: "off", runtime_overrides: { permission: { preset: "readonly" } } },
      workspaces: [],
    }).expect(200);
    expect(store.session("local-user", created.body.id)).toMatchObject({ connection_id: a.connection_id, engine_session_id: "background-engine-session" });

    // Simulate an unresolved local registration without touching the remote connection or its Side Chat binding.
    state.db.prepare("INSERT INTO engine_local_registrations(owner_user_id,connection_id,product_id) VALUES ('local-user','unresolved','different-product')").run();
    state.calls = [];

    const sent = await request(boundApp).post("/api/sessions/chat").send({
      session_id: created.body.id, request_id: "side-first-message", content: "Independent question", model_id: "model", thinking: "off",
      thinking: "off", permission: { preset: "readonly" },
    });
    expect(sent.status, JSON.stringify({ response: sent.body, sdkMethods: state.calls.map(call => call.method) })).toBe(200);
    expect(sent.body).toEqual({ status: "delivered", request_id: "side-first-message" });
    expect(state.calls.filter(call => call.method === "submitSessionInput")).toEqual([{
      endpoint: a.endpoint, method: "submitSessionInput", args: [expect.objectContaining({
        session_id: "background-engine-session", request_id: "side-first-message", input: { kind: "message", text: "Independent question" },
      })],
    }]);
  });

  it("withdraws the original input only on the session's captured Engine", async () => {
    const { app, a, b } = setup();
    const first = await create(app, a.connection_id, "withdraw-a");
    const second = await create(app, b.connection_id, "withdraw-b");
    expect(first.body.id).not.toBe(second.body.id);
    state.calls = [];

    const response = await request(app).post("/api/sessions/withdraw")
      .send({ session_id: second.body.id, request_id: "same-input" }).expect(200);
    expect(response.body).toEqual({ status: "withdrawn" });
    expect(state.calls).toEqual([{
      endpoint: "https://b.test", method: "withdrawSessionInput",
      args: [{ session_id: "identical-engine-session", input_request_id: "same-input" }],
    }]);
  });
  it("projects remote product local workspaces to ws and binds builtin HTTP MCPs without inventing a workspace", async () => {
    const { app, store, a, keys, services } = setup();
    state.db.prepare("UPDATE providers SET api_key='model-fixture' WHERE id='provider'").run();
    store.setConfigurationSharing("local-user", a.connection_id, "1", true);
    vi.spyOn(keys, "seal").mockImplementation(async (_context, plaintext) => ({ $enc: `fixture:${plaintext}` }));
    vi.stubEnv("ANYWHERE_DESKTOP_BROWSER_BRIDGE", "http://127.0.0.1:1");
    vi.stubEnv("ANYWHERE_DESKTOP_BROWSER_TOKEN", "route-browser-secret");
    try {
      const created = await create(app, a.connection_id, "reverse-create");
      for (const workspaces of [[], [{ id: "workspace", device_id: "local", path: "/explicit/project" }]]) {
        await request(app).post("/api/sessions/chat").send({ session_id: created.body.id, request_id: `turn-${workspaces.length}`, content: "hello", model_id: "model", thinking: "off", workspaces }).expect(200);
        // Ordinary /chat now submits through the same-generation input entry: the request is ONE object carrying
        // session_id/input/config (not (sessionId, body)). devices / workspaces / mcps keep their places.
        const call = state.calls.filter(call => call.method === "submitSessionInput").at(-1)!;
        const config = (call.args[0] as { config: Record<string, unknown> }).config;
        expect(config.devices.list).toEqual([expect.objectContaining({ id: "local", type: "ws", endpoint: `de_${a.connection_id}`, token: { $enc: "fixture:reverse-operation-fixture" } })]);
        expect(config.devices.list[0]).not.toHaveProperty("base_url");
        expect(config.mcps.filter((mcp: { name: string }) => ["anywhere-app", "anywhere-browser"].includes(mcp.name))).toEqual(expect.arrayContaining([expect.objectContaining({ name: "anywhere-app", connect_from_device: "local" }), expect.objectContaining({ name: "anywhere-browser", connect_from_device: "local", timeout_s: 150 })]));
        expect(config.workspaces.list).toEqual(workspaces.map(workspace => ({ id: workspace.id, root_uri: deviceFileUri(workspace.device_id, workspace.path) })));
      }
      expect(services.reverseDevices.lookupSelected).toHaveBeenCalledWith(expect.objectContaining({ connection: expect.objectContaining({ connection_id: a.connection_id }) }), expect.objectContaining({ device_id: "local" }), expect.any(Function));
      const current = store.connection("local-user", a.connection_id)!;
      store.setConfigurationSharing("local-user", a.connection_id, current.connection_revision, false);
      const before = state.calls.length;
      await request(app).post("/api/sessions/chat").send({ session_id: created.body.id, content: "revoked", model_id: "model", thinking: "off", workspaces: [], active_workspace_id: "" }).expect(response => expect(response.status, JSON.stringify(response.body)).toBe(403)).expect(response => expect(response.body.code).toBe("ENGINE_RESOURCE_SHARING_REQUIRED"));
      expect(state.calls).toHaveLength(before);
    } finally { vi.unstubAllEnvs(); }
  });

  it("issues complete browser bindings for the same owner/product/engine session on distinct connections", async () => {
    const { app, store, a, b, keys } = setup();
    vi.stubEnv("ANYWHERE_DESKTOP_BROWSER_BRIDGE", "http://127.0.0.1:1");
    vi.stubEnv("ANYWHERE_DESKTOP_BROWSER_TOKEN", "route-browser-secret");
    // Keep the real Route/context/DB binding/sealing entry point; only transport encryption is stubbed.
    vi.spyOn(keys, "seal").mockImplementation(async (_context, plaintext) => ({ $enc: `fixture:${plaintext}` }));
    try {
      for (const connection of [a, b]) store.setConfigurationSharing("local-user", connection.connection_id, "1", true);
      const first = await create(app, a.connection_id, "browser-create-a");
      const second = await create(app, b.connection_id, "browser-create-b");
      expect(first.body.id).not.toBe(second.body.id);
      expect(first.body.id).not.toBe("identical-engine-session");
      expect(state.calls.every(call => call.method === "createSessionNext")).toBe(true);
      const { browserTokenPrincipal } = await import("../../../desktop/src/browser/owner-token");
      const tokens: string[] = [];
      for (const [created, connection] of [[first, a], [second, b]] as const) {
        const response = await request(app).post("/api/sessions/chat").send({ session_id: created.body.id, content: "browser", model_id: "model", thinking: "off", workspaces: [] });
        expect(response.status, JSON.stringify(response.body)).toBe(200);
        const call = state.calls.filter(call => call.method === "submitSessionInput").at(-1)!;
        expect((call.args[0] as { session_id: string }).session_id).toBe("identical-engine-session");
        const sent = call.args[0] as { config: { mcps: Array<{ name: string; timeout_s?: number; headers: { Authorization: { $enc: string } } }> } };
        const browserMcp = sent.config.mcps.find(mcp => mcp.name === "anywhere-browser")!;
        expect(browserMcp.timeout_s).toBe(150);
        const credential = browserMcp.headers.Authorization.$enc;
        expect(credential).toMatch(/^fixture:Bearer anywhere-browser\./);
        // The seal fixture prefixes the plaintext; the full Authorization header is what the Engine returns.
        const authorization = credential.slice("fixture:".length);
        tokens.push(authorization);
        expect(browserTokenPrincipal(authorization)).toEqual({ userId: "local-user", binding: {
          owner_user_id: "local-user", connection_id: connection.connection_id, product_id: "prod",
          product_session_id: created.body.id, engine_session_id: "identical-engine-session",
        } });
      }
      expect(tokens[0]).not.toBe(tokens[1]);
      // Feed the actual Route-issued credentials through the real HTTP MCP handler.
      const http = await import("node:http");
      const { handleBrowserMcpRequest } = await loadBrowserMcpTestRuntime();
      const pages = new Map<string, string>();
      const activities: string[] = [];
      const tabs = new Map<string, { tabId: string; guestId: string; url: string; title: string }>();
      const host = {
        onLifetime() { return () => {}; },
        assertUserScope(userId: string, scopeId?: string) {
          if (userId !== "local-user" || (scopeId !== undefined && scopeId !== "route-http-scope")) throw new Error("wrong owner/scope");
          return { userId, scopeId: "route-http-scope" };
        },
        listTabs(id: string) { const tab = tabs.get(id); return tab ? [{ ...tab, url: pages.get(id) ?? tab.url }] : []; },
        selectedTabId(id: string) { return tabs.get(id)?.tabId; },
        createTab(id: string) { const tab = { tabId: `tab-${id}`, guestId: id, url: "about:blank", title: id }; tabs.set(id, tab); return tab; },
        requestTabFocus(id: string, tabId: string) { if (tabs.get(id)?.tabId !== tabId) throw new Error("foreign tab"); },
        resolveTab(id: string, tabId: string) { if (tabs.get(id)?.tabId !== tabId) throw new Error("foreign tab"); return id; },
        recordToolActivity(id: string) { activities.push(id); },
        async ensure() { return { generation: 1 }; },
        async navigateFromScript(id: string, generation: number, url: string, assertActive: () => void) {
          expect(generation).toBe(1); assertActive(); pages.set(id, url);
        },
        async destroySession(id: string) { pages.delete(id); tabs.delete(id); },
      };
      const server = http.createServer((req, res) => {
        void handleBrowserMcpRequest(req, res, {
          host, vault: {}, token: "route-browser-secret",
        });
      });
      await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("Missing temporary MCP address");
      const base = `http://127.0.0.1:${address.port}`;
      try {
        // Resource discovery without a captured session context must stay v1/probe-only.
        const { collectChatResources } = await import("./_sessionHelpers");
        const discovery = (await collectChatResources(null, "local-user")).mcps.find(mcp => mcp.name === "anywhere-browser")!;
        expect(discovery.timeout_s).toBe(150);
        const discoverAuthorization = String(discovery.headers?.Authorization);
        expect(browserTokenPrincipal(discoverAuthorization)).toEqual({ userId: "local-user" });
        const discoveryHeaders = { Authorization: discoverAuthorization, "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
        const probe = await fetch(base + "/mcp", { method: "POST", headers: discoveryHeaders, body: JSON.stringify({ jsonrpc: "2.0", id: "probe", method: "tools/list", params: {} }) });
        expect(probe.status).toBe(200);
        expect((await probe.json()).result.tools.map((tool: { name: string }) => tool.name)).toEqual(["use"]);
        const forbidden = await fetch(base + "/mcp", { method: "POST", headers: discoveryHeaders, body: JSON.stringify({ jsonrpc: "2.0", id: "unbound", method: "tools/call", params: {
          name: "use", arguments: { code: "const { setupBrowserRuntime } = await import('anywhere:browser'); await setupBrowserRuntime({ globals: globalThis }); await (await agent.browsers.get('iab')).tabs.new();", title: "验证无上下文凭据边界" },
          _meta: { session_id: "identical-engine-session" },
        } }) });
        expect(forbidden.status).toBe(403); expect(await forbidden.text()).toContain("已绑定会话");
        expect([...pages]).toEqual([]); expect(activities).toEqual([]);
        for (const [index, authorization] of tokens.entries()) {
          for (const agent of ["main", "child"]) {
            const response = await fetch(base + "/mcp", { method: "POST", headers: {
              Authorization: authorization, "Content-Type": "application/json", Accept: "application/json, text/event-stream",
            }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
              name: "use", arguments: {
                code: `const { setupBrowserRuntime } = await import('anywhere:browser'); await setupBrowserRuntime({ globals: globalThis }); const browser = await agent.browsers.get('iab'); const tab = await browser.tabs.selected() ?? await browser.tabs.new(); await tab.goto(${JSON.stringify(`https://guest-${index}.example/`)});`,
                title: "验证产品会话的浏览器绑定",
              },
              _meta: { session_id: "identical-engine-session", agent_id: agent },
            } }) });
            expect(response.status).toBe(200);
            expect((await response.json()).result.isError).not.toBe(true);
          }
        }
        expect([...pages]).toEqual([[first.body.id, "https://guest-0.example/"], [second.body.id, "https://guest-1.example/"]]);
        expect(activities).toEqual([first.body.id, first.body.id, second.body.id, second.body.id]);
        const cleanup = await fetch(base + `/internal/session/${first.body.id}/browser`, { method: "DELETE", headers: { Authorization: "Bearer route-browser-secret" } });
        expect(cleanup.status).toBe(200);
        expect([...pages]).toEqual([[second.body.id, "https://guest-1.example/"]]);
      } finally {
        server.closeAllConnections();
        await new Promise<void>(resolve => server.close(() => resolve()));
      }
    } finally { vi.unstubAllEnvs(); }
  });
  it.each([null, {}, { source: "session", nested: { values: [null, false, 7] }, session_id: "identical-engine-session" }])("preserves engine-owned metadata in timeline and SSE: %j", async metadata => {
    const { app, a } = setup();
    const created = await create(app, a.connection_id, "metadata-read");
    const snapshot = observationSnapshot("identical-engine-session", { metadata });
    state.nextOpening = observationOpening(snapshot);
    const opening = await request(app).post("/api/sessions/timeline/read").send({ session_id: created.body.id }).expect(200);
    expect(opening.body.snapshot.metadata).toEqual(metadata ?? undefined);
    state.streamFrames = [{ event: "update", id: "obs_1", data: { snapshot } }];
    const stream = await subscribeToUpdates(app, created.body.id, opening.body.observation_cursor).expect(200);
    expect(observationUpdateData(stream).snapshot.metadata).toEqual(metadata ?? undefined);
  });
  it.each([{}, { source: "product", nested: { list: [null, false, 7, "备注"] }, session_id: "opaque" }])("forwards session metadata alongside background without executing or storing product metadata: %j", async metadata => {
    const { app, a } = setup();
    await request(app).post("/api/sessions/create").send({ connection_id: a.connection_id, window_id: "window", selection_revision: "1", request_id: "metadata-create", workspaces: [], background_messages: backgroundMessages, metadata }).expect(200);
    expect(state.calls.map(call => call.method)).toEqual(["createSessionNext"]);
    expect(state.calls[0]!.args).toEqual([{ main_agent_id: ownerDefaultAgentId("local-user"), request_id: "metadata-create", background_messages: backgroundMessages, metadata }]);
    const columns = state.db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>;
    expect(columns.map(column => column.name)).not.toContain("metadata");
  });
  it.each([{}, { metadata: null }])("omits undeclared session metadata: %j", async extra => {
    const { app, a } = setup();
    await request(app).post("/api/sessions/create").send({ connection_id: a.connection_id, window_id: "window", selection_revision: "1", request_id: "metadata-create", workspaces: [], ...extra }).expect(200);
    expect(state.calls.map(call => call.method)).toEqual(["createSessionNext"]);
    expect(state.calls[0]!.args[0]).not.toHaveProperty("metadata");
  });
  it.each([
    ["no session_id", { request_id: "receipt-create", main_agent_id: ownerDefaultAgentId("local-user"), status: "created" }],
    ["session_id blank", { request_id: "receipt-create", session_id: "   ", main_agent_id: ownerDefaultAgentId("local-user"), status: "created" }],
    ["status not created", { request_id: "receipt-create", session_id: "engine-session", main_agent_id: ownerDefaultAgentId("local-user"), status: "already_exists" }],
    ["request_id not echoed", { request_id: "other-request", session_id: "engine-session", main_agent_id: ownerDefaultAgentId("local-user"), status: "created" }],
    ["main_agent_id differs", { request_id: "receipt-create", session_id: "engine-session", main_agent_id: "someone-else", status: "created" }],
    ["not an object", "created"],
  ])("refuses a same-generation creation receipt that does not match the request (%s) and binds nothing", async (_label, receipt) => {
    const { app, a } = setup();
    state.createReceipt = receipt;
    const refused = await request(app).post("/api/sessions/create").send({ connection_id: a.connection_id, window_id: "window", selection_revision: "1", request_id: "receipt-create", workspaces: [] }).expect(502);
    expect(refused.body.code).toBe("ENGINE_PROTOCOL");
    // No product session row and no engine binding were written for a receipt the product could not trust.
    expect((state.db.prepare("SELECT count(*) AS n FROM sessions").get() as { n: number }).n).toBe(0);
    expect((state.db.prepare("SELECT count(*) AS n FROM engine_session_bindings").get() as { n: number }).n).toBe(0);
    expect(state.calls.map(call => call.method)).toEqual(["createSessionNext"]);
  });
  describe("lost-response recovery (same-generation input contract: queue-only dedupe, no permanent request_id memory)", () => {
    const createAndSeed = async (app: express.Express, a: { connection_id: string }) => {
      const created = await request(app).post("/api/sessions/create").send({ connection_id: a.connection_id, window_id: "window", selection_revision: "1", request_id: "recover-create", workspaces: [] }).expect(200);
      state.db.prepare("UPDATE providers SET api_key='model-fixture' WHERE id='provider'").run();
      return created.body as { id: string };
    };
    const recover = (app: express.Express, sessionId: string, request_id: string) =>
      request(app).post("/api/sessions/chat").send({ session_id: sessionId, model_id: "model", thinking: "off", recover: { request_id } });
    it.each(["queued", "read"])("recovers an input reported as %s by its original ID", async status => {
      const { app, a } = setup();
      const { id } = await createAndSeed(app, a);
      state.inputStatus = { request_id: "lost-input", status };
      const updatedAt = () => state.db.prepare("SELECT updated_at FROM sessions WHERE id=?").get(id);
      const before = updatedAt();
      const recovered = await recover(app, id, "lost-input").expect(200);
      expect(recovered.body).toEqual({ status: "delivered", request_id: "lost-input", recovered: true });
      expect(state.calls.slice(1)).toEqual([{
        endpoint: a.endpoint, method: "readSessionInput", args: ["identical-engine-session", "lost-input"],
      }]);
      expect(updatedAt()).toEqual(before);
    });
    it.each([
      ["no_match", { request_id: "lost-input", status: "unknown" }],
      ["read_failed", new TransportError("observation unavailable")],
    ])("keeps the outcome undetermined for %s", async (reason, receipt) => {
      const { app, a } = setup();
      const { id } = await createAndSeed(app, a);
      state.inputStatus = receipt;
      const response = await recover(app, id, "lost-input").expect(409);
      expect(response.body).toMatchObject({ code: "SUBMISSION_UNDETERMINED", request_id: "lost-input", reason });
      expect(state.calls.map(call => call.method)).toEqual(["createSessionNext", "readSessionInput"]);
    });
    it("returns the public code when the engine refused the input while reading it", async () => {
      const { app, a } = setup();
      const { id } = await createAndSeed(app, a);
      state.inputStatus = { request_id: "lost-input", status: "rejected", error_code: "INVALID_CONFIG" };
      const response = await recover(app, id, "lost-input").expect(409);
      expect(response.body).toMatchObject({ code: "SUBMISSION_REJECTED", request_id: "lost-input", engine_code: "INVALID_CONFIG", retryable: false });
      expect(state.calls.map(call => call.method)).toEqual(["createSessionNext", "readSessionInput"]);
    });
    it("keeps the session ownership check on the recovery path (a session owned by someone else is not observable)", async () => {
      const { app, a } = setup();
      const { id } = await createAndSeed(app, a);
      // This file authenticates every request as "local-user" via middleware; transfer the session to another owner
      // so the recovery path must refuse BEFORE any engine read.
      state.db.prepare("UPDATE sessions SET owner_user_id='someone-else' WHERE id=?").run(id);
      const other = await recover(app, id, "lost-7");
      expect(other.status).toBe(404);
      expect(other.body.code).toBe("SESSION_NOT_FOUND");
      expect(state.calls.filter(call => call.method === "readSessionInput")).toHaveLength(0);
      expect(state.calls.filter(call => call.method === "submitSessionInput")).toHaveLength(0);
    });
  });
  it.each([[], "text", 42, true].map(metadata => ({ metadata })))("rejects non-object session metadata before SDK delivery: $metadata", async ({ metadata }) => {
    const { app, a } = setup();
    const response = await request(app).post("/api/sessions/create").send({ connection_id: a.connection_id, window_id: "window", selection_revision: "1", request_id: "metadata-create", workspaces: [], metadata }).expect(400);
    expect(response.body.code).toBe("INVALID_ARGUMENT");
    expect(state.calls).toEqual([]);
  });
  it("round-trips background tool pairs from context into idempotent creation without execution", async () => {
    const { app, store, a } = setup();
    const source = await create(app, a.connection_id, "source");
    state.calls = [];
    const context = await request(app).get("/api/sessions/context_detail").query({ session_id: source.body.id }).expect(200);
    expect(context.body).toMatchObject({ rev: 17, background_messages: backgroundMessages });
    expect(context.body.items).toEqual([{ role: "tool", content: "display-only entry" }]);
    const input = { connection_id: a.connection_id, window_id: "window", selection_revision: "1", request_id: "background-create", workspaces: [], background_messages: context.body.background_messages };
    const first = await request(app).post("/api/sessions/create").send(input).expect(200);
    const replay = await request(app).post("/api/sessions/create").send(input).expect(200);
    expect(replay.body.id).toBe(first.body.id);
    expect(first.body.id).not.toBe(source.body.id);
    expect(store.session("local-user", first.body.id)?.engine_session_id).toBe("background-engine-session");
    expect(state.calls.map(call => call.method)).toEqual(["context", "createSessionNext", "createSessionNext"]);
    for (const call of state.calls.slice(1)) {
      expect(call.args).toEqual([{ main_agent_id: ownerDefaultAgentId("local-user"), request_id: "background-create", background_messages: backgroundMessages }]);
    }
  });
  it("forwards declared background through the create binding facade unchanged", async () => {
    const { app, a } = setup();
    await request(app).post("/api/sessions/create").send({ connection_id: a.connection_id, window_id: "window", selection_revision: "1", request_id: "with-background", workspaces: [], background_messages: backgroundMessages }).expect(200);
    expect(state.calls.map(call => call.method)).toEqual(["createSessionNext"]);
    expect(state.calls[0]!.args).toEqual([{ main_agent_id: ownerDefaultAgentId("local-user"), request_id: "with-background", background_messages: backgroundMessages }]);
  });
  it.each([{}, { background_messages: null }, { background_messages: [] }])("accepts no background declaration without adding execution: %j", async extra => {
    const { app, a } = setup();
    await request(app).post("/api/sessions/create").send({ connection_id: a.connection_id, window_id: "window", selection_revision: "1", request_id: "empty-background", workspaces: [], ...extra }).expect(200);
    expect(state.calls.map(call => call.method)).toEqual(["createSessionNext"]);
    const sent = state.calls[0]!.args[0] as Record<string, unknown>;
    if (extra.background_messages == null) expect(sent).not.toHaveProperty("background_messages");
    else expect(sent.background_messages).toEqual([]);
  });
  it("separates identical Engine IDs, keeps A stop/approval on A, and groups batch status by deployment", async () => {
    const { app, store, a, b, sdk } = setup();
    const first = await create(app, a.connection_id, "create-a"), second = await create(app, b.connection_id, "create-b");
    expect(first.body.id).not.toBe(second.body.id); expect(first.body.id).not.toBe("identical-engine-session");
    const filtered = await request(app).get("/api/sessions").query({ connection_id: a.connection_id }).expect(200);
    expect(filtered.body.items).toHaveLength(1); expect(filtered.body.items[0]).toMatchObject({ id: first.body.id, binding_state: "bound", connection_id: a.connection_id });
    expect(store.session("local-user", first.body.id)?.engine_session_id).toBe("identical-engine-session");
    const timeline = await request(app).post("/api/sessions/timeline/read").send({ session_id: first.body.id }).expect(200);
    expect(timeline.body.snapshot.session_id).toBe(first.body.id);
    const stop = await request(app).post("/api/sessions/interrupt")
      .send({ session_id: first.body.id, run_id: "previous-run" }).expect(200);
    expect(stop.body).toEqual({ status: "not_active", run_id: "previous-run" });
    const response = { kind: "approval", decision: "approved" };
    const answer = await request(app).post("/api/sessions/confirm")
      .send({ session_id: first.body.id, block_id: "block", response }).expect(200);
    expect(answer.body).toEqual({ status: "recorded", block_id: "block" });
    expect(state.calls.filter(call => call.method === "respondToSessionBlock")).toEqual([
      { endpoint: "https://a.test", method: "respondToSessionBlock", args: [{ session_id: "identical-engine-session", block_id: "block", response }] },
    ]);
    const statuses = await request(app).post("/api/sessions/status").send({ session_ids: [first.body.id, second.body.id] }).expect(200);
    expect(statuses.body.items.map((item: { session_id: string }) => item.session_id)).toEqual([first.body.id, second.body.id]);
    expect(state.calls.filter(c => c.method === "readSessionTimeline")).toEqual([
      { endpoint: "https://a.test", method: "readSessionTimeline", args: ["identical-engine-session", {}] },
    ]);
    expect(state.calls.filter(c => ["stopAgent", "stopSessionRun"].includes(c.method))).toEqual([
      { endpoint: "https://a.test", method: "stopSessionRun", args: [{ session_id: "identical-engine-session", run_id: "previous-run" }] },
    ]);
    expect(state.calls.filter(c => c.method === "readSessionStatuses").map(c => c.endpoint).sort()).toEqual(["https://a.test", "https://b.test"]);
    expect(sdk.signProductJwt).toHaveBeenCalledWith({ privateKeyPem: 'PRIVATE', productId: 'prod', productAuthVersion: "2", productKeyVersion: "3" });
  });
  it("reads the historical tool list and request config from the ordinary journal through the owning session and product credential", async () => {
    const { app, a, b, sdk } = setup();
    const first = (await create(app, a.connection_id, "manifest-a")).body.id;
    const second = (await create(app, b.connection_id, "manifest-b")).body.id;
    state.calls = [];
    vi.mocked(sdk.signProductJwt).mockClear();
    const read = (session_id: string, query: Record<string, string> = {}, headers: Record<string, string> = {}) =>
      request(app).get(`/api/sessions/event_journal?${new URLSearchParams({ session_id, ...query })}`).set(headers);
    const main = ownerDefaultAgentId("local-user");
    // The dynamic MCP list is the tools.resolved row itself, declarations and input schema intact; the config is
    // read from its own input.received row. The product projects nothing and adds no private fields of its own.
    const journal = await read(first).expect(200);
    expect(journal.body).toEqual({ session_id: first, agent_id: main, items: [
      { seq: 3, type: "tool.dispatched", run_id: "old-run", step: 2, source_key: null, occurred_at: 1, payload: { call_id: "call-3", name: "fixture.read" } },
      { seq: 2, type: "tools.resolved", run_id: "old-run", step: 1, source_key: null, occurred_at: 1, payload: { sources: [
        { name: "fixture", kind: "mcp", status: "ok", tools: [
          { name: "fixture.read", title: "<Read>", description: "fixture description", read_only: true,
            input_schema: { type: "object", properties: { path: { type: "string" } }, required: ["path"] } },
        ] },
      ] } },
      { seq: 1, type: "input.received", run_id: "old-run", step: null, source_key: null, occurred_at: 1, payload: {
        messages: [{ role: "user", content: "read it" }],
        config: { model: { name: "fixture-model" }, mcp_servers: { fixture: { transport: "stdio", command: "fixture" } } },
      } },
    ], page: { has_more: false, next_before_seq: null } });
    expect((await read(second, { limit: "1" }).expect(200)).body.items.map((row: { seq: number }) => row.seq)).toEqual([3]);
    expect((await read(first, { before_seq: "2", limit: "1" }).expect(200)).body.items.map((row: { seq: number }) => row.seq)).toEqual([1]);
    // Authorization fences of the owning session route all hold for the ordinary read. A subagent row set is
    // selected by `agent_id` in the query, the same way the subagent observation routes select it. An offline
    // upstream is the ordinary route's own failure (it has no dedicated 502 mapping): no rows are fabricated.
    const offline = await read(first, { agent_id: "offline" }).expect(500);
    expect(offline.body).toMatchObject({ code: "", retryable: false });
    expect(offline.body.items).toBeUndefined();
    expect((await read(first, { limit: "0" }).expect(400)).body.code).toBe("INVALID_ARGUMENT");
    expect((await read(first, { before_seq: "-1" }).expect(400)).body.code).toBe("INVALID_ARGUMENT");
    state.db.exec("INSERT INTO sessions(id,agent_id,owner_user_id,created_at,updated_at) VALUES ('other-session','m','other','','')");
    await read("other-session").expect(404);
    state.db.prepare("UPDATE sessions SET archived=1 WHERE id=?").run(first);
    await read(first).expect(409);
    // The facade converts the product session id to the engine id and passes the window through unchanged.
    expect(state.calls).toEqual([
      { endpoint: a.endpoint, method: "journal", args: ["identical-engine-session", main, {}] },
      { endpoint: b.endpoint, method: "journal", args: ["identical-engine-session", main, { limit: 1 }] },
      { endpoint: a.endpoint, method: "journal", args: ["identical-engine-session", main, { before_seq: 2, limit: 1 }] },
      { endpoint: a.endpoint, method: "journal", args: ["identical-engine-session", "offline", {}] },
    ]);
    expect(sdk.signProductJwt).toHaveBeenCalledWith({ privateKeyPem: "PRIVATE", productId: "prod", productAuthVersion: "2", productKeyVersion: "3" });
  });
  it("isolates an offline Engine in a context-free status batch and never initializes the builtin", async () => {
    const { app, store, a, b, services } = setup();
    const left = (await create(app, a.connection_id, "create-a")).body.id;
    const right = (await create(app, b.connection_id, "create-b")).body.id;
    const getClient = services.clients.get.bind(services.clients);
    const clientSpy = vi.spyOn(services.clients, "get").mockImplementation(context => {
      const client = getClient(context);
      if (context.connection.connection_id !== a.connection_id) return client;
      return Object.assign(client, { readSessionStatuses: vi.fn(async (ids: string[]) => {
        expect(ids).toEqual(["identical-engine-session"]);
        throw new TransportError("offline fixture with sensitive detail");
      }) });
    });
    state.db.exec(`INSERT INTO sessions(id,agent_id,owner_user_id,created_at,updated_at) VALUES
      ('private','m','other','',''),('legacy','m','local-user','','')`);
    const ensure = vi.fn(() => { throw new Error("status must not initialize the builtin"); });
    const primary = vi.spyOn(store, "primaryBuiltin");
    const statusApp = express().use(express.json(), (req, _res, next) => {
      (req as typeof req & { authUserId: string }).authUserId = "local-user";
      next();
    }).use("/api/sessions", createEngineSessionContextMiddleware(() => services, ensure), sessionsRouter);
    const response = await request(statusApp).post("/api/sessions/status").send({ session_ids: [left, right, "legacy", "private"] }).expect(200);
    expect(response.body.items).toMatchObject([
      { id: left, session_id: left, result: "unavailable", code: "ENGINE_UNAVAILABLE" },
      { id: right, session_id: right, result: "ok" },
      { id: "legacy", session_id: "legacy", result: "unavailable", code: "ENGINE_LEGACY_UNRESOLVED" },
      { id: "private", session_id: "private", result: "not_found" },
    ]);
    expect(JSON.stringify(response.body)).not.toContain("sensitive detail");
    expect(clientSpy.mock.calls.map(([context]) => context.connection.connection_id)).toEqual([a.connection_id, b.connection_id]);
    expect(state.calls.filter(call => call.method === "readSessionStatuses")).toEqual([{ method: "readSessionStatuses", endpoint: b.endpoint, args: [["identical-engine-session"]] }]);
    expect(ensure).not.toHaveBeenCalled();
    expect(primary).not.toHaveBeenCalled();
  });
  it("replays the same checkpoint fork inside the original binding and isolates identical engine IDs on another connection", async () => {
    const { app, store, a, b } = setup();
    const sourceA = await create(app, a.connection_id, "same-request");
    const sourceB = await create(app, b.connection_id, "same-request");
    state.calls = [];
    const fork = (session_id: string) => request(app).post("/api/sessions/fork").send({
      session_id, request_id: "fork", checkpoint_id: "cp-5",
    }).expect(200);
    const first = await fork(sourceA.body.id);
    const replay = await fork(sourceA.body.id);
    const other = await fork(sourceB.body.id);
    expect(replay.body).toEqual(first.body);
    expect(first.body.id).not.toBe(other.body.id);
    for (const [result, connection] of [[first, a], [other, b]] as const) {
      expect(store.session("local-user", result.body.id)).toMatchObject({
        connection_id: connection.connection_id, product_id: connection.product_id,
        engine_session_id: "fork-engine-session", main_agent_id: ownerDefaultAgentId("local-user"),
      });
    }
    const upstream = { session_id: "identical-engine-session", request_id: "fork", checkpoint_id: "cp-5" };
    expect(state.calls).toEqual([a.endpoint, a.endpoint, b.endpoint].map(endpoint => ({
      endpoint, method: "forkSessionFromCheckpoint", args: [upstream],
    })));
  });
  it.each([
    { request_id: "different-fork" },
    { main_agent_id: "different-agent" },
    { session_id: "identical-engine-session" },
    { status: "already_exists" },
  ])("rejects mismatched checkpoint fork receipts before binding (%j)", async override => {
    const { app, a } = setup();
    const source = await create(app, a.connection_id, "source-request");
    state.forkReceipt = {
      session_id: "fork-engine-session", request_id: "fork",
      main_agent_id: ownerDefaultAgentId("local-user"), status: "created", ...override,
    };
    const refusal = await request(app).post("/api/sessions/fork")
      .send({ session_id: source.body.id, checkpoint_id: "cp-5", request_id: "fork" }).expect(502);
    expect(refusal.body.code).toBe("ENGINE_PROTOCOL");
    expect(state.db.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 1 });
    expect(state.db.prepare("SELECT COUNT(*) AS n FROM engine_session_bindings").get()).toEqual({ n: 1 });
  });
  it("replays the original fork after the local binding transaction rolls back", async () => {
    const { app, store, a } = setup();
    const source = await create(app, a.connection_id, "source-request");
    state.calls = [];
    state.db.exec(`
      CREATE TRIGGER reject_fork_binding BEFORE INSERT ON engine_session_bindings
      WHEN NEW.engine_session_id = 'fork-engine-session'
      BEGIN
        SELECT RAISE(ABORT, 'simulated fork binding failure');
      END;
    `);
    const body = { session_id: source.body.id, checkpoint_id: "cp-5", request_id: "stable-fork" };
    const fork = () => request(app).post("/api/sessions/fork").send(body);
    await fork().expect(500);
    expect(state.db.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 1 });
    expect(state.db.prepare("SELECT COUNT(*) AS n FROM engine_session_bindings").get()).toEqual({ n: 1 });

    state.db.exec("DROP TRIGGER reject_fork_binding");
    const replay = await fork().expect(200);
    expect(replay.body).toMatchObject({ request_id: body.request_id, status: "created" });
    expect(store.session("local-user", replay.body.id)).toMatchObject({
      connection_id: a.connection_id, engine_session_id: "fork-engine-session",
    });
    const upstream = { ...body, session_id: "identical-engine-session" };
    const call = { endpoint: a.endpoint, method: "forkSessionFromCheckpoint", args: [upstream] };
    expect(state.calls).toEqual([call, call]);
  });
  it("translates fork-marker source sessions to product IDs on the timeline and stream, and leaves unbound sources verbatim", async () => {
    const { app, a } = setup();
    // The fork's source: an older session of the same connection created through the facade, so its binding is live.
    const source = await create(app, a.connection_id, "source-request");
    const forkMarker = {
      item_id: "fork", seq: 3, rev: 3, kind: "session.forked", checkpoint_id: "cp-5",
      source_session_id: "identical-engine-session", copied_through_seq: 2,
    };
    const orphanMarker = {
      ...forkMarker, item_id: "orphan", seq: 4, rev: 4, source_session_id: "engine-id-without-binding",
    };
    const items = [forkMarker, orphanMarker];
    state.nextOpening = observationOpening(observationSnapshot("fork-engine-session"), items);
    state.streamFrames = [{ event: "update", id: "obs_1", data: { upsert_items: items } }];
    const forked = await request(app).post("/api/sessions/fork").send({ session_id: source.body.id, request_id: "fork", checkpoint_id: "cp-5" }).expect(200);
    const page = await request(app).post("/api/sessions/timeline/read").send({ session_id: forked.body.id }).expect(200);
    const expected = [{ ...forkMarker, source_session_id: source.body.id }, orphanMarker];
    expect(page.body.items).toEqual(expected);
    const stream = await subscribeToUpdates(app, forked.body.id, page.body.observation_cursor).expect(200);
    expect(observationUpdateData(stream).upsert_items).toEqual(expected);
  });
  it("forwards the new timeline opening, history page and Run detail through the authorized session binding", async () => {
    const { app, a } = setup();
    const source = await create(app, a.connection_id, "observation-source");
    const forked = await request(app).post("/api/sessions/fork").send({
      session_id: source.body.id, request_id: "observation-fork", checkpoint_id: "cp-5",
    }).expect(200);
    const item = {
      item_id: "fork-1", kind: "session.forked", rev: 9,
      source_session_id: "identical-engine-session", copied_through_seq: 8,
    };
    const requestPage = (options: object) => request(app).post("/api/sessions/timeline/read").send({
      session_id: forked.body.id, ...options,
    });
    const metadata = { session_id: "fork-engine-session" };
    state.nextOpening = {
      ...observationOpening(observationSnapshot("fork-engine-session", { metadata }), [item]),
      before: "opaque-history", observation_cursor: "opaque-observation",
    };
    const opening = await requestPage({ limit: 1 }).expect(200);
    expect(opening.body).toMatchObject({
      snapshot: { session_id: forked.body.id, metadata },
      items: [{ ...item, source_session_id: source.body.id }],
      before: "opaque-history", observation_cursor: "opaque-observation",
    });
    state.nextOpening = { items: [item], before: null };
    const history = await requestPage({ limit: 1, before: "opaque-history" }).expect(200);
    expect(history.body).toEqual({ items: [{ ...item, source_session_id: source.body.id }], before: null });
    const run = { item_id: "finished", rev: 12, kind: "run", agent_id: "m", run_id: "finished", outcome: "completed" };
    const answer = { item_id: "answer", rev: 11, kind: "assistant_message", agent_id: "m", run_id: "finished", text: "done" };
    state.nextOpening = { run, items: [answer] };
    const detail = await requestPage({ run_id: "finished" }).expect(200);
    expect(detail.body).toEqual({ run, items: [answer] });
    state.nextOpening = new EngineError("RUN_NOT_FOUND", "Run not found", 400);
    const missing = await requestPage({ run_id: "absent" }).expect(400);
    expect(missing.body).toMatchObject({ code: "RUN_NOT_FOUND", retryable: false });
    await requestPage({ limit: 0 }).expect(400);
    await requestPage({ before: null }).expect(400);
    await requestPage({ run_id: null }).expect(400);
    await requestPage({ run_id: " " }).expect(400);
    await requestPage({ run_id: "finished", limit: 1 }).expect(400);
    await requestPage({ run_id: "finished", before: "opaque-history" }).expect(400);
    await requestPage({ agent_id: null }).expect(400);
    state.nextOpening = { reset: { reason: "history_changed" } };
    expect((await requestPage({ agent_id: "child", before: "child-history" }).expect(200)).body).toEqual(state.nextOpening);
    await requestPage({ session_id: "missing", run_id: "finished" }).expect(404);
    state.db.prepare("UPDATE sessions SET archived=1 WHERE id=?").run(forked.body.id);
    await requestPage({ run_id: "finished" }).expect(409);
    expect(state.calls.filter(call => call.method === "readSessionTimeline")).toEqual([
      { endpoint: a.endpoint, method: "readSessionTimeline", args: ["fork-engine-session", { limit: 1 }] },
      { endpoint: a.endpoint, method: "readSessionTimeline", args: ["fork-engine-session", { limit: 1, before: "opaque-history" }] },
      { endpoint: a.endpoint, method: "readSessionTimeline", args: ["fork-engine-session", { run_id: "finished" }] },
      { endpoint: a.endpoint, method: "readSessionTimeline", args: ["fork-engine-session", { run_id: "absent" }] },
      { endpoint: a.endpoint, method: "readSessionTimeline", args: ["fork-engine-session", { agent_id: "child", before: "child-history" }] },
    ]);
  });
  it("forwards session updates from the requested cursor and preserves per-frame acknowledgement", async () => {
    const { app, a } = setup();
    const created = await create(app, a.connection_id, "observation-stream");
    const sessionId = created.body.id;
    const engineId = "identical-engine-session";
    const metadata = { session_id: engineId };
    const opening = observationSnapshot(engineId, { agentId: "child", metadata });
    const update = { event: "update", id: "obs-2", data: { snapshot: opening } };
    const preview = { event: "live_snapshot", data: { items: [] } };
    const reset = { event: "reset", data: { reason: "history_changed" } };
    state.streamFrames = [preview, update, reset];

    const subscribe = (body: object) => request(app).post("/api/sessions/updates/subscribe").send(body);
    await subscribe({ session_id: sessionId }).expect(400);
    await subscribe({ session_id: sessionId, observation_cursor: "obs-1", agent_id: " " }).expect(400);
    await subscribe({ session_id: "missing", observation_cursor: "obs-1" }).expect(404);
    const response = await subscribe({ session_id: sessionId, observation_cursor: "obs-1", agent_id: "child" })
      .expect("Content-Type", /text\/event-stream/).expect(200);
    const encode = (event: string, data: unknown, id?: string) =>
      `${id ? `id: ${id}\n` : ""}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
    expect(response.text).toBe(encode(preview.event, preview.data)
      + encode(update.event, { snapshot: { ...opening, session_id: sessionId } }, update.id)
      + encode(reset.event, reset.data));
    expect(state.calls.filter(call => call.method === "streamSessionUpdates")).toEqual([
      { endpoint: a.endpoint, method: "streamSessionUpdates", args: [engineId, "obs-1", { agent_id: "child", signal: expect.any(AbortSignal) }] },
    ]);
    expect(state.calls.filter(call => call.method === "acknowledge").map(call => call.args[0]))
      .toEqual([preview, update, reset]);
    expect(state.calls.filter(call => call.method === "closeStream")).toHaveLength(1);
  });
  it("closes an established session update stream when the product binding is removed", async () => {
    const { app, a } = setup();
    const created = await create(app, a.connection_id, "observation-revoked");
    const sessionId = created.body.id;
    const preview = { event: "live_snapshot", data: { items: [] } };
    const update = { event: "update", id: "obs-2", data: { items: [] } };
    state.streamFrames = [preview, update];
    state.onSessionUpdateAcknowledged = () => {
      state.db.prepare("DELETE FROM engine_session_bindings WHERE product_session_id=?").run(sessionId);
    };

    const response = await request(app).post("/api/sessions/updates/subscribe")
      .send({ session_id: sessionId, observation_cursor: "obs-1" })
      .expect("Content-Type", /text\/event-stream/).expect(200);
    expect(response.text).toBe('event: live_snapshot\ndata: {"items":[]}\n\nevent: closed\ndata: {"reason":"access_revoked"}\n\n');
    expect(state.calls.filter(call => call.method === "acknowledge").map(call => call.args[0]))
      .toEqual([preview]);
    expect(state.calls.filter(call => call.method === "closeStream")).toHaveLength(1);
  });
  it("preserves four-field inherited refs on history and updates and resolves source only inside the current owner/connection/product", async () => {
    const { app, store, a, b } = setup();
    const sourceA = await create(app, a.connection_id, "inherited-source-a");
    const sourceB = await create(app, b.connection_id, "inherited-source-b");
    const forked = await request(app).post("/api/sessions/fork").send({ session_id: sourceA.body.id, request_id: "inherited-fork", checkpoint_id: "cp-5" }).expect(200);
    const refs = [{ source_session_id: "identical-engine-session", agent_id: "old-child", name: "researcher", task_title: "Original task" }];
    const snapshot = observationSnapshot("fork-engine-session", { agent: { rev: 2, inherited_subagents: refs } });
    state.nextOpening = observationOpening(snapshot);
    state.streamFrames = [{ event: "update", id: "obs_1", data: { snapshot } }];
    const page = await request(app).post("/api/sessions/timeline/read").send({ session_id: forked.body.id }).expect(200);
    expect(page.body.snapshot.agents[0].inherited_subagents).toEqual(refs);
    const stream = await subscribeToUpdates(app, forked.body.id, page.body.observation_cursor).expect(200);
    expect(observationUpdateData(stream).snapshot.agents[0].inherited_subagents).toEqual(refs);
    state.calls = [];
    const lookup = (session_id: string, source_engine_session_id = "identical-engine-session") => request(app).post("/api/sessions/inherited-subagent-source").send({ session_id, source_engine_session_id });
    expect((await lookup(forked.body.id).expect(200)).body).toEqual({ status: "available", session_id: sourceA.body.id });
    expect((await lookup(sourceB.body.id).expect(200)).body).toEqual({ status: "available", session_id: sourceB.body.id });
    expect((await lookup(forked.body.id, "missing-source").expect(200)).body).toEqual({ status: "unavailable" });
    state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,created_at,updated_at) VALUES ('deleted-source','m','local-user','','')").run();
    store.bindSession({ owner_user_id: "local-user", product_session_id: "deleted-source", connection_id: a.connection_id, product_id: a.product_id, engine_session_id: "engine-deleted", main_agent_id: "m", binding_revision: "1" });
    state.db.prepare("DELETE FROM sessions WHERE id='deleted-source'").run();
    expect((await lookup(forked.body.id, "engine-deleted").expect(200)).body).toEqual({ status: "unavailable" });
    state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,created_at,updated_at) VALUES ('different-product-source','m','local-user','','')").run();
    state.db.prepare("INSERT INTO engine_session_bindings VALUES ('different-product-source','local-user',?,'different-product','foreign-product-engine','m','1')").run(a.connection_id);
    expect((await lookup(forked.body.id, "foreign-product-engine").expect(200)).body).toEqual({ status: "unavailable" });
    // Another owner with the same connection identity never satisfies this request's source lookup.
    state.db.prepare("UPDATE sessions SET owner_user_id='other-owner' WHERE id=?").run(sourceA.body.id);
    expect((await lookup(forked.body.id).expect(200)).body).toEqual({ status: "unavailable" });
    await lookup(sourceA.body.id).expect(404);
    await request(app).post("/api/sessions/inherited-subagent-source").send({ session_id: forked.body.id, source_engine_session_id: "identical-engine-session", connection_id: b.connection_id }).expect(400);
    expect(store.session("local-user", forked.body.id)?.connection_id).toBe(a.connection_id);
    expect(state.calls).toEqual([]);
  });
  it("reuses a preexisting historical product session ID when the engine replays creation", async () => {
    const { app, store, a } = setup();
    state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,created_at,updated_at) VALUES ('historical-product-session','m','local-user','','')").run();
    store.bindSession({ product_session_id: 'historical-product-session', owner_user_id: 'local-user', connection_id: a.connection_id, product_id: 'prod', engine_session_id: 'identical-engine-session', main_agent_id: 'm', binding_revision: '1' });
    const replay = await create(app, a.connection_id, 'old-request');
    expect(replay.body.id).toBe('historical-product-session');
    expect(store.session('local-user', 'historical-product-session')?.engine_session_id).toBe('identical-engine-session');
    expect(state.db.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 1 });
  });
  it("routes SSE and process logs through the original binding, translates IDs, and closes observation without stopping execution", async () => {
    const { app, a, b } = setup(); const first = await create(app, a.connection_id, "observe-a"); await create(app, b.connection_id, "observe-b"); state.calls = [];
    state.streamFrames = [
      { event: "live_snapshot", data: { items: [] } },
      { event: "update", id: "cursor-a", data: { snapshot: observationSnapshot("identical-engine-session") } },
    ];
    const stream = await subscribeToUpdates(app, first.body.id, "previous-cursor").expect(200);
    expect(stream.text.match(/^id: .*$/gm)).toEqual(["id: cursor-a"]);
    expect(state.calls.filter(c => c.method === "acknowledge").map(c => c.args[0])).toEqual(state.streamFrames);
    expect(observationUpdateData(stream).snapshot.session_id).toBe(first.body.id);
    const log = await request(app).post("/api/sessions/processes/log").send({ session_id: first.body.id, agent_id: "m", process_id: "process", offset: 0 }).expect(200);
    expect(log.text).toContain("fixture-output"); expect(log.text).toContain(first.body.id);
    expect(state.calls.every(c => c.endpoint === "https://a.test")).toBe(true);
    expect(state.calls.map(c => c.method)).toEqual(["streamSessionUpdates", "acknowledge", "acknowledge", "closeStream", "processLog", "closeLog"]);
    expect(state.calls[0]?.args).toEqual(["identical-engine-session", "previous-cursor", { signal: expect.any(AbortSignal) }]);
  });
  it("returns the bound engine's active workspace in history and SSE independently of saved workspace metadata", async () => {
    const { app, a, b } = setup();
    const created = await create(app, a.connection_id, "workspace-readback");
    await create(app, b.connection_id, "other-connection");
    const id = created.body.id;
    const saved = [{ id: "A", device_id: "local", path: "/saved" }];
    state.db.prepare("UPDATE sessions SET active_workspace_id = ?, workspaces = ? WHERE id = ?")
      .run("A", JSON.stringify(saved), id);
    const workspace = {
      id: "B", cwd: "/applied/src",
      list: [{ id: "A", device: "local", cwd: "/saved" }, { id: "B", device: "remote", cwd: "/applied/src" }],
    };
    const agent = { rev: 2, workspace, config_request_id: "applied" };
    const engineSession = "identical-engine-session";
    const snapshot = observationSnapshot(engineSession, { agent });
    state.nextOpening = observationOpening(snapshot);
    state.streamFrames = [{ event: "update", id: "workspace-update", data: { snapshot } }];
    state.calls = [];

    const metadata = await request(app).get("/api/sessions/metadata").query({ id }).expect(200);
    expect(metadata.body.item.workspaces).toEqual(saved);
    expect(metadata.body.item.active_workspace_id).toBe("A");
    const history = await request(app).post("/api/sessions/timeline/read").send({ session_id: id }).expect(200);
    expect(history.body.snapshot.agents[0].workspace).toEqual(workspace);
    const stream = await subscribeToUpdates(app, id, history.body.observation_cursor).expect(200);
    expect(observationUpdateData(stream).snapshot.agents[0].workspace).toEqual(workspace);
    expect(state.calls.filter(call => ["readSessionTimeline", "streamSessionUpdates"].includes(call.method))
      .map(call => [call.method, call.endpoint, call.args[0]])).toEqual([
      ["readSessionTimeline", "https://a.test", engineSession],
      ["streamSessionUpdates", "https://a.test", engineSession],
    ]);
  });
  it("refuses connection overrides and unresolved legacy execution without forwarding", async () => {
    const { app, a } = setup(); const first = await create(app, a.connection_id, "create"); state.calls = [];
    await request(app).post("/api/sessions/interrupt").send({ session_id: first.body.id, endpoint: "https://evil.test" }).expect(400);
    state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,created_at,updated_at) VALUES ('legacy','m','local-user','','')").run();
    const unresolved = await request(app).post("/api/sessions/timeline/read").send({ session_id: "legacy" }).expect(409);
    expect(unresolved.body.code).toBe("ENGINE_LEGACY_UNRESOLVED"); expect(state.calls).toEqual([]);
    const status = await request(app).post("/api/sessions/status").send({ session_ids: [first.body.id, "legacy"] }).expect(200);
    expect(status.body.items[1]).toMatchObject({ id: "legacy", result: "unavailable", code: "ENGINE_LEGACY_UNRESOLVED" });
    const denied = await request(app).post("/api/sessions/chat").send({ session_id: first.body.id, content: "do not send secrets", model_id: "model", thinking: "off", workspaces: [] }).expect(403);
    expect(denied.body.code).toBe("ENGINE_RESOURCE_SHARING_REQUIRED");
    await request(app).get("/api/sessions").expect(200);
  });
});

describe("making sure this computer's channel is open on the request path", () => {
  // Every request names its connection. The middleware asks the device host to make sure that connection's channel
  // is open, so an account other than the host owner gets one on its first request. It is best effort: no shape of
  // the host, and nothing the host does, may turn the request itself into an error.
  // `setup()` seeds one database per test, so each test calls it exactly once and mounts over what it returned.
  function isolated(fixture: ReturnType<typeof setup>, reverseDevices: unknown) {
    const services = { store: fixture.store, resolver: fixture.services.resolver, clients: fixture.services.clients, keys: fixture.services.keys, reverseDevices } as unknown as ReturnType<typeof engineBackendServices>;
    const app = express(); app.use(express.json());
    app.use((req, _res, next) => { (req as typeof req & { authUserId: string }).authUserId = "local-user"; next(); });
    app.use("/api/devices", createEngineSessionContextMiddleware(() => services, undefined, {}), (req, res) => {
      res.json({ ok: true, connection: (req.body as { connection_id?: string } | undefined)?.connection_id });
    });
    return app;
  }
  const status = (app: express.Express, connectionId: string) => request(app).post("/api/devices/status").send({ connection_id: connectionId });

  it("asks the host about the request's remote connection, before the handler runs", async () => {
    const fixture = setup(), ensureChannel = vi.fn();
    const app = isolated(fixture, { ensureChannel });
    const response = await status(app, fixture.a.connection_id).expect(200);
    expect(response.body).toEqual({ ok: true, connection: fixture.a.connection_id });
    expect(ensureChannel).toHaveBeenCalledOnce();
    expect(ensureChannel).toHaveBeenCalledWith(expect.objectContaining({ owner_user_id: "local-user" }),
      expect.objectContaining({ connection_id: fixture.a.connection_id, kind: "manual_remote", local_device_allowed: true }));
  });
  it("hands a connection whose grant is off to the host unchanged; the host decides, not the middleware", async () => {
    // Turn the grant off through the real store first, then mount the middleware over that same store.
    const fixture = setup();
    fixture.store.setLocalDeviceAllowed("local-user", fixture.a.connection_id, fixture.a.connection_revision, false);
    const ensureChannel = vi.fn();
    const app = isolated(fixture, { ensureChannel });
    await status(app, fixture.a.connection_id).expect(200);
    expect(ensureChannel).toHaveBeenCalledWith(expect.objectContaining({ owner_user_id: "local-user" }),
      expect.objectContaining({ connection_id: fixture.a.connection_id, local_device_allowed: false }));
  });
  it("never fails the request: no host, a host without the capability, or a host that throws", async () => {
    // Three requests over one fixture and database: the connection is the same, only the host shape differs.
    const fixture = setup(), connectionId = fixture.a.connection_id;
    // No device host at all (an isolated fixture that never assembled one).
    await status(isolated(fixture, undefined), connectionId).expect(200);
    // A host without the capability (a fixture that provides only the lookup).
    await status(isolated(fixture, { lookupSelected: vi.fn() }), connectionId).expect(200);
    // A host whose capability throws: the request still runs and is answered by its handler.
    const response = await status(isolated(fixture, { ensureChannel: () => { throw new Error("host is not ready"); } }), connectionId).expect(200);
    expect(response.body).toEqual({ ok: true, connection: connectionId });
  });
});
