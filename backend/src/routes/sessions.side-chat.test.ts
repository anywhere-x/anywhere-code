import Database from "better-sqlite3";
import express from "express";
import supertest from "supertest";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BackgroundMessage, ContextEntriesResponse, PermissionInput } from "@anywhere-x/engine-sdk";
import { ownerDefaultAgentId } from "../services/agent-service";
import { SCHEMA_SQL } from "../db/schema";

const state = vi.hoisted(() => ({
  db: null as unknown as Database.Database,
  calls: [] as Array<{ method: string; endpoint: string; args: unknown[] }>,
  rev: 17, sourceAnchor: undefined as ContextEntriesResponse["source_anchor"],
  summary: {} as Record<string, unknown>,
  observationAgentId: "root-special",
  background: [] as BackgroundMessage[],
  entries: [] as Record<string, unknown>[],
  created: new Map<string, { body: string; id: string }>(),
  afterRead: undefined as (() => void) | undefined,
  failure: undefined as { method: string; code: string; status: number } | undefined,
  createGate: undefined as (() => Promise<void>) | undefined,
  archiveGate: undefined as (() => Promise<void>) | undefined,
}));
vi.mock("../db", () => ({ getDb: () => state.db }));
vi.mock("../config", async original => {
  const actual = await original<typeof import("../config")>();
  return {
    ...actual,
    productConfig: {
      ...actual.productConfig,
      auth: {
        ...actual.productConfig.auth,
        authEnabled: true,
        userInfoUrl: "https://side-chat-auth.invalid/getUserInfo",
        sessionCookieName: "Authorization",
        cacheTtlMs: 0,
      },
    },
  };
});
vi.mock("@anywhere-x/engine-sdk", async original => {
  const actual = await original<typeof import("@anywhere-x/engine-sdk")>();
  return { ...actual, AnywhereClient: class {
    constructor(private options: { baseUrl: string; auth(): unknown }) {}
    private call(method: string, args: unknown[]) {
      this.options.auth(); state.calls.push({ method, endpoint: this.options.baseUrl, args: structuredClone(args) });
      if (state.failure?.method === method) throw new actual.EngineError(state.failure.code, "fixture read/write failure", state.failure.status);
    }
    async context(...args: unknown[]) { this.call("context", args); const result = { session_id: args[0], agent_id: args[1], rev: state.rev,
      background_messages: structuredClone(state.background), entries: structuredClone(state.entries) }; state.afterRead?.(); return result; }
    async contextEntries(...args: unknown[]) { this.call("contextEntries", args); const result = { session_id: args[0], agent_id: args[1], rev: state.rev, entries: structuredClone(state.entries), source_anchor: structuredClone(state.sourceAnchor) }; state.afterRead?.(); return result; }
    async readSessionTimeline(...args: unknown[]) {
      this.call("readSessionTimeline", args);
      return {
        snapshot: {
          session_id: args[0], main_agent_id: "root-special", agent_id: state.observationAgentId,
          agents: [{ agent_id: state.observationAgentId, ...structuredClone(state.summary) }],
        },
        items: [], before: null, observation_cursor: "source-observation",
      };
    }
    async createSessionNext(input: { request_id: string; main_agent_id: string }) {
      this.call("createSessionNext", [input]);
      const key = `${this.options.baseUrl}:${String(input.request_id)}`;
      const body = JSON.stringify(input), prior = state.created.get(key);
      if (prior && prior.body !== body) throw new actual.EngineError("REQUEST_CONFLICT", "creation payload changed", 409);
      const id = prior?.id ?? `engine-side-${state.created.size + 1}`;
      state.created.set(key, { body, id });
      await state.createGate?.();
      return { request_id: input.request_id, session_id: id, main_agent_id: input.main_agent_id, status: "created" };
    }
    async archiveSessionNext({ session_id, request_id, close_active }: { session_id: string; request_id: string; close_active?: boolean }) {
      this.call("archiveSessionNext", [{ session_id, request_id, close_active }]);
      await state.archiveGate?.();
      return { session_id, request_id, status: "archived" };
    }
    async deleteSession(input: { session_id: string; request_id: string }) { this.call("deleteSession", [input]); return { ...input, status: "deleted" }; }
    async submitSessionInput(input: { request_id: string }) { this.call("submitSessionInput", [input]); return { status: "accepted", request_id: input.request_id }; }
  } };
});
vi.mock("../services/resource-service", () => ({ buildGlobalNamedSkills: () => [], buildGlobalMcps: () => [],
  buildGlobalSubagents: () => [{ name: "worker", label: "Worker", description: "Available source worker", system_prompt: "Help", tools: ["Read"] }],
  buildGlobalRules: () => [], createSubagentResourceResolver: () => ({}), listMcp: () => [], listSkills: () => [], listSubagents: () => [] }));
vi.mock("../services/project-resources", () => ({ scanProjectResources: () => ({ rules: [], skills: [], mcps: [], subagents: [] }) }));

import { productConfig } from "../config";
import { EngineConnectionStore } from "../db/engine-connections";
import { authMiddleware } from "../middleware/auth";
import { EngineCredentialVault } from "../services/engine/credential-vault";
import { EngineContextResolver } from "../services/engine/context";
import { ScopedEngineClients } from "../services/engine/scoped-clients";
import { ScopedTransportKeyCache } from "../services/engine/scoped-seal";
import type { EngineIdentitySDK } from "../services/engine/identity";
import type { engineBackendServices } from "../services/engine/backend-context";
import { createEngineSessionContextMiddleware } from "./engine-session-context";
import sessionsRouter from "./sessions";

let root: string;
const owner = "LOCAL-USER";
let loginReceipts: { owner: string; other: string };
const loginAccounts = new Map<string, string>();
const loginCookie = (receipt: string) => `Authorization=${receipt}`;

function request(app: express.Express, receipt = loginReceipts.owner) {
  return supertest.agent(app).set("Authorization", `Bearer ${receipt}`);
}

const workspaces = [{ id: "workspace", device_id: "remote-device", path: "/workspace", name: "Source" }];
const permission: PermissionInput = { name: "Source custom", presence: "attended", attitude: "cautious", description: "Write only to source project",
  paths: { write: { allow: ["/workspace/safe"], deny: ["/private"] }, read: { deny: ["/private"] } },
  rules: [{ tools: "Bash", decision: "deny", match: { command: "rm" }, reason: "source narrowing" }] };
const sideChatRules = ["DispatchSubagent", "SendSubagentMessage", "ListSubagents", "SubagentStatus"].map(tools => ({
  tools, decision: "deny", reason: expect.stringContaining("This Side Chat does not allow dispatching or managing subagents"),
}));
const captured = () => ({ model_id: "model", thinking: "off", runtime_overrides: { permission: structuredClone(permission), workspaces: structuredClone(workspaces), active_workspace_id: "workspace" } });

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "product-side-chat-"));
  loginReceipts = { owner: randomUUID(), other: randomUUID() };
  loginAccounts.clear();
  loginAccounts.set(loginCookie(loginReceipts.owner), " local-user ");
  loginAccounts.set(loginCookie(loginReceipts.other), " other-user ");
  // Stub the identity provider only. Entry and revalidation both run through AuthService.
  vi.stubGlobal("fetch", (async (input, init) => {
    if (String(input) !== productConfig.auth.userInfoUrl || init?.method !== "GET") {
      throw new Error("Unexpected outbound request in Side Chat fixture");
    }
    const accountNo = loginAccounts.get(new Headers(init.headers).get("Cookie") ?? "");
    return accountNo
      ? Response.json({ success: true, resultValue: { accountNo, timestamp: 0 } })
      : new Response(null, { status: 401 });
  }) satisfies typeof fetch);
  state.db = new Database(":memory:"); state.db.pragma("foreign_keys=ON"); state.db.exec(SCHEMA_SQL);
  state.calls = []; state.rev = 17; state.observationAgentId = "root-special";
  state.sourceAnchor = { context_entry_id: "opaque-answer", seq: 12, idx: 3, entry_key: "committed-answer", run_id: "run-source" };
  state.created = new Map(); state.afterRead = undefined;
  state.failure = undefined; state.createGate = undefined; state.archiveGate = undefined;
  state.summary = { model: { id: "model", name: "fixture-model", provider: "openai-chat", thinking_level: "off" },
    permission: { preset: null, name: "Source custom", presence: "attended", attitude: "cautious" },
    workspace: { id: "workspace", cwd: "/workspace", list: [{ id: "workspace", cwd: "/workspace", device: "remote-device", name: "Source" }] } };
  state.background = [{ role: "user", content: "source question" }, { role: "assistant", content: "source answer", tool_calls: [{ id: "pending", name: "Read", arguments: { path: "/notes" } }] }];
  state.entries = [
    { role: "system-reminder", kind: "model_init", title: "Current Model", content: "source model baseline", id: "context:ctx:1" },
    { role: "system-reminder", kind: "permission_init", title: "Current Permission", content: "source permission baseline", id: "context:ctx:2" },
    { role: "system-reminder", kind: "workspace_init", title: "Current Workspace", content: "source workspace baseline", id: "context:ctx:3" },
    { role: "user", content: "source question", id: "context:ctx:9:0" },
    { role: "assistant", content: "source answer", id: "opaque-answer", tool_calls: [{ id: "pending", name: "Read" }] },
  ];
});
afterEach(() => {
  vi.unstubAllGlobals();
  state.db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

function setup() {
  state.db.prepare("INSERT INTO agents(id,owner_user_id,name,is_default,created_at,updated_at) VALUES('agent_default',?,'Default',1,'','')").run(owner);
  state.db.prepare("INSERT INTO agents(id,owner_user_id,name,tool_ids,limit_config,is_default,created_at,updated_at) VALUES('root-special',?,'Source persona','[\"Read\",\"Bash\"]','{\"max_iters\":17}',0,'','')").run(owner);
  state.db.prepare("INSERT INTO providers(id,owner_user_id,name,provider_type,api_key,enabled,created_at,updated_at) VALUES('provider',?,'Fixture','openai','provider-secret',1,'','')").run(owner);
  state.db.prepare("INSERT INTO models(id,owner_user_id,provider_id,model,created_at,updated_at) VALUES('model',?,'provider','fixture-model','','')").run(owner);
  state.db.prepare("INSERT INTO devices(id,owner_user_id,device_id,name,type,base_url,headers,config,enabled,created_at,updated_at) VALUES('remote-device',?,'remote-device','Remote','http','http://device.test','{\"Authorization\":\"Bearer device-secret\"}','{\"root_path\":\"/device\"}',1,'','')").run(owner);
  state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,title,workspaces,active_workspace_id,created_at,updated_at) VALUES('source-owned','root-special',?,'Source',?,'workspace','','')").run(owner, JSON.stringify(workspaces));
  const vault = new EngineCredentialVault(state.db, root), store = new EngineConnectionStore(state.db, vault), resolver = new EngineContextResolver(store);
  const sdk = { version: "0.4.0", signProductJwt: vi.fn(() => "scoped-jwt") } as unknown as EngineIdentitySDK;
  const clients = new ScopedEngineClients(sdk, vault, context => resolver.assertCurrent(context)), keys = new ScopedTransportKeyCache(sdk, context => resolver.assertCurrent(context));
  vi.spyOn(keys, "seal").mockImplementation(async (_context, plaintext) => ({ $enc: `fixture:${plaintext}` }));
  const a = store.create({ owner_user_id: owner, name: "A", kind: "manual_remote", endpoint: "https://a.test", product_id: "product", product_auth_version: "1", product_key_version: "1", engine_api_version: "1", client_sdk_version: "0.4.0", endpoint_policy: "verified_https", principal_scope: "user", engine_subject: "remote-user", transport_key_revision: "1", private_key_pem: "PRIVATE" });
  const b = store.create({ ...store.connection(owner, a.connection_id)!, name: "B", endpoint: "https://b.test", private_key_pem: "PRIVATE-B" });
  sideConnectionId = a.connection_id;
  for (const connection of [a, b]) store.setConfigurationSharing(owner, connection.connection_id, "1", true);
  store.bindSession({ owner_user_id: owner, product_session_id: "source-owned", connection_id: a.connection_id, product_id: a.product_id, engine_session_id: "engine-source", main_agent_id: "root-special", binding_revision: "1" });
  // This Route/SDK fixture has an already-selected ready local host on A; projection never opens a socket.
  const reverseDevices: Pick<ReturnType<typeof engineBackendServices>["reverseDevices"], "lookupSelected"> = {
    async lookupSelected(context, detail) {
      resolver.assertCurrent(context);
      if (!context.connection.configuration_sharing_allowed) throw Object.assign(new Error("Sharing required"), { code: "ENGINE_RESOURCE_SHARING_REQUIRED", status: 403 });
      if (context.connection.connection_id !== a.connection_id || detail.device_id !== "local" || detail.type !== "local") throw Object.assign(new Error("Device is not selected"), { code: "ENGINE_DEVICE_NOT_SELECTED", status: 409 });
      return { deviceId: "side-chat-physical-local-fixture", endpoint: `dep_${"s".repeat(32)}`, credential: "side-chat-operation-fixture" };
    },
  };
  const services = { vault, store, resolver, clients, keys, reverseDevices } as ReturnType<typeof engineBackendServices>;
  const app = express().use(express.json(), authMiddleware());
  app.use("/api/sessions", createEngineSessionContextMiddleware(() => services, undefined, { metadataReadPaths: ["/", "/metadata", "/catalog-version"] }), sessionsRouter);
  return { app, store, a, b };
}
/** One Side Chat creation through the real route; opening a panel makes no request at all. */
async function createSide(app: express.Express, requestId = "side-create") {
  const result = await request(app).post("/api/sessions/create").send(sideBody(requestId));
  expect(result.status, JSON.stringify(result.body)).toBe(200);
  return result.body;
}
let sideConnectionId = "connection-a";
const sideBody = (requestId = "side-create") => ({ connection_id: sideConnectionId, window_id: "window", selection_revision: "1",
  side_chat_source: { session_id: "source-owned" }, side_chat_captured: captured(), request_id: requestId, title: "Side Chat", workspaces: [] });

describe("independent Side Chat through real authorization middleware and SDK facade", () => {
  it.each(["responses", "anthropic", "offline"])("uses the chosen title model for main chat (%s)", async format => {
    const { app, a } = setup();
    state.db.prepare("UPDATE agents SET id=? WHERE id='agent_default'").run(ownerDefaultAgentId(owner));
    state.db.prepare("INSERT INTO providers(id,owner_user_id,name,provider_type,api_key,base_url,enabled,created_at,updated_at) VALUES('extra',?,'Title',?,'title-key','https://title.test/v1',1,'','')")
      .run(owner, format === "anthropic" ? "anthropic" : "openai");
    state.db.prepare("INSERT INTO models(id,owner_user_id,provider_id,model,api_format,created_at,updated_at,definition) VALUES('title',?,'extra','title-only',?,'','',?)")
      .run(owner, format === "responses" ? "responses" : "chat", JSON.stringify({ thinking: { supports_off: false, levels: [{ name: "low" }] } }));
    state.db.prepare("INSERT INTO settings VALUES (?, 'session_title_model', ?, '')").run(owner, JSON.stringify({ model_id: "title" }));
    const auth = fetch;
    const calls: string[] = [];
    vi.stubGlobal("fetch", (async (input, init) => {
      if (init?.method !== "POST") return auth(input, init);
      calls.push(String(input), JSON.parse(String(init.body)).model);
      if (format === "offline") throw new Error("offline");
      return Response.json(format === "responses"
        ? { output: [{ type: "message", content: [{ type: "output_text", text: "Fix build" }] }] }
        : { content: [{ type: "text", text: "Fix build" }] });
    }) satisfies typeof fetch);
    const title = "How to fix this build?";
    const created = await request(app).post("/api/sessions/create").send({
      connection_id: a.connection_id, window_id: "window", selection_revision: "1", request_id: "main-create",
      title, model_id: "model", generate_title: true, workspaces, active_workspace_id: "workspace",
    });
    expect(created.status, JSON.stringify(created.body)).toBe(200);
    const endpoint = format === "responses" ? "responses" : format === "anthropic" ? "messages" : "chat/completions";
    expect(calls).toEqual([`https://title.test/v1/${endpoint}`, "title-only"]);
    const info = await request(app).get("/api/sessions/metadata").query({ id: created.body.id }).expect(200);
    expect(info.body.item.title).toBe(format === "offline" ? title : "Fix build");
  });

  it.each([false, true])("generates a side title once without blocking creation (manual rename %s)", async rename => {
    const { app } = setup();
    const auth = fetch;
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { finish = resolve; });
    const calls: string[] = [];
    vi.stubGlobal("fetch", (async (input, init) => {
      if (init?.method !== "POST") return auth(input, init);
      calls.push(String(init.body));
      return pending;
    }) satisfies typeof fetch);
    const body = { ...sideBody(), title: "How to fix this build?", generate_title: true, model_id: "model" };
    const { body: { id } } = await request(app).post("/api/sessions/create").send(body).expect(200);
    const metadata = async () => (await request(app).get("/api/sessions/metadata").query({ id }).expect(200)).body;
    expect((await metadata()).title_pending).toBe(true);
    await request(app).post("/api/sessions/create").send(body).expect(200);
    expect(calls).toHaveLength(1);
    expect(JSON.parse(calls[0])).toMatchObject({ model: "fixture-model", messages: [
      { role: "system" }, { role: "user", content: body.title },
    ] });
    if (rename) await request(app).post("/api/sessions/update").send({ id, title: "Manual" }).expect(200);
    finish(Response.json({ choices: [{ message: { content: "Fix build" } }] }));
    await vi.waitFor(async () => expect((await metadata()).title_pending).toBeUndefined());
    expect((await metadata()).item.title).toBe(rename ? "Manual" : "Fix build");
  });

  it("copies a secret-free main-agent background server-side at the first message, closes tools and records exact committed source coordinates", async () => {
    const { app } = setup();
    const sourceAnswer = state.entries.at(-1)!;
    Object.assign(sourceAnswer, { reasoning: "fixture model reasoning", continuation: { opaque: "provider state" } });
    state.entries.splice(3, 0, { id: "context:ctx:4", role: "summary-info", content: "source summary", covered_until: 3 });
    expect(state.calls).toEqual([]);
    // Opening the panel made no request; the first message copies the source inside the create.
    const created = await createSide(app);
    for (const secret of ["provider-secret", "device-secret", "PRIVATE", "scoped-jwt", "$enc"]) expect(JSON.stringify(created)).not.toContain(secret);
    expect(state.calls.map(call => call.method).sort()).toEqual(["contextEntries", "createSessionNext", "readSessionTimeline"]);
    expect(state.calls.find(call => call.method === "contextEntries")!.args).toEqual(["engine-source", "root-special"]);
    expect(state.calls.find(call => call.method === "readSessionTimeline")!.args)
      .toEqual(["engine-source", { agent_id: "root-special", limit: 1 }]);
    const createdCall = state.calls.find(call => call.method === "createSessionNext")!;
    const createdArgs = createdCall.args[0] as { metadata?: { source_anchor?: { seq: number; idx: number; entry_key: string; run_id: string; context_entry_id: string } } };
    expect(createdArgs.metadata, JSON.stringify(createdCall)).toMatchObject({ kind: "side_chat", source_session_id: "source-owned", source_agent_id: "root-special",
      source_anchor: { seq: 12, idx: 3, entry_key: "committed-answer", run_id: "run-source", context_entry_id: "opaque-answer" } });
    const background = (createdCall.args[0] as { background_messages: BackgroundMessage[] }).background_messages;
    const copiedAnswer = background.find(message => message.role === "assistant");
    expect(copiedAnswer).toMatchObject({ content: "source answer", tool_calls: [{ id: "pending", name: "Read" }] });
    expect(copiedAnswer).not.toHaveProperty("reasoning");
    expect(copiedAnswer).not.toHaveProperty("continuation");
    expect(sourceAnswer).toMatchObject({ reasoning: "fixture model reasoning", continuation: { opaque: "provider state" } });
    const copiedSummary = background.find(message => message.role === "summary-info");
    expect(copiedSummary).toMatchObject({ content: "source summary" });
    expect(copiedSummary).not.toHaveProperty("covered_until");
    expect(background.at(-3)).toMatchObject({ role: "tool", tool_call_id: "pending", outcome: "unknown" });
    expect(background.at(-3)).not.toHaveProperty("is_error");
    expect(background.find((message: BackgroundMessage) => message.role === "system-reminder" && message.kind === "model_init")).toMatchObject({ content: "source model baseline" });
    expect(background.find((message: BackgroundMessage) => message.role === "system-reminder" && message.kind === "permission_init")).toMatchObject({ content: "source permission baseline" });
    expect(background.find((message: BackgroundMessage) => message.role === "system-reminder" && message.kind === "workspace_init")).toMatchObject({ content: "source workspace baseline" });
    expect(background.at(-2)).toMatchObject({ role: "system-reminder", kind: "side_chat", payload: { source_session_id: "source-owned", source_agent_id: "root-special" } });
    expect(background.at(-1)).toMatchObject({ role: "system-reminder", kind: "injection_footer" });
  });

  it("inherits account project metadata while keeping the source connection and hiding cross-account projects", async () => {
    const { app, b } = setup();
    const db = state.db;
    db.prepare("INSERT INTO projects VALUES ('project',?,'Project',0,'','')").run(owner);
    db.exec("UPDATE sessions SET project_id='project',project_path='/shared-project' WHERE id='source-owned'");
    db.prepare("INSERT INTO settings VALUES (?,'internal.project_engine_owner.v1:project',?,'')").run(owner, b.connection_id);
    const original = db.prepare("SELECT * FROM sessions WHERE id='source-owned'").get();
    const shared = await createSide(app, "shared-create");
    const sharedRow = db.prepare("SELECT project_id,project_path FROM sessions WHERE id=?").get(shared.id);
    // The project's device workspace is not on the product resource source, so the path stays null while the id inherits.
    expect(sharedRow).toEqual({ project_id: "project", project_path: null });
    expect(db.prepare("SELECT * FROM sessions WHERE id='source-owned'").get()).toEqual(original);

    db.exec("UPDATE projects SET owner_user_id='other' WHERE id='project'");
    const foreign = await createSide(app, "foreign-create");
    const foreignRow = db.prepare("SELECT project_id,project_path FROM sessions WHERE id=?").get(foreign.id);
    expect(foreignRow).toEqual({ project_id: null, project_path: null });
  });

  it("keeps an independent engine main and normal config/schema, but deletes its registered resource when the source is archived", async () => {
    const { app, store, a } = setup();
    const created = await createSide(app);
    const id = created.id as string;
    expect(created.agent_id).toBe("root-special");
    expect(store.session(owner, id)!.main_agent_id).toBe("root-special");
    const row = state.db.prepare("SELECT agent_id,forked_from_session_id,forked_from_reply_id FROM sessions WHERE id=?").get(id);
    expect(row).toEqual({ agent_id: "root-special", forked_from_session_id: null, forked_from_reply_id: null });
    const ordinaryList = await request(app).get("/api/sessions").query({ connection_id: a.connection_id }).expect(200);
    expect(ordinaryList.body.items.map((item: { id: string }) => item.id)).toEqual(["source-owned"]);
    const sideInfo = await request(app).get("/api/sessions/metadata").query({ id }).expect(200);
    expect(sideInfo.body.item).toMatchObject({ id, agent_id: "root-special", side_chat_host_id: "source-owned" });
    expect(state.db.prepare("SELECT host_session_id,state FROM session_side_chats WHERE side_session_id=?").get(id)).toEqual({ host_session_id: "source-owned", state: "active" });
    await request(app).post("/api/sessions/chat").send({ session_id: id, request_id: "side-message", content: "question here", model_id: "model", thinking: "off",
      permission: structuredClone(permission), workspaces: structuredClone(workspaces), active_workspace_id: "workspace" }).expect(response => expect(response.status, JSON.stringify(response.body)).toBe(200));
    const sent = state.calls.find(call => call.method === "submitSessionInput")!.args[0];
    expect(sent).toMatchObject({ session_id: store.session(owner, id)!.engine_session_id, input: { kind: "message", text: "question here" }, config: {
      agent: { name: "root-special", label: "Source persona", tools: ["Read", "Bash"], budget: { max_steps: 17 }, model_policy: { model_id: "model" } },
      models: [expect.objectContaining({ id: "model", api_key: { $enc: "fixture:provider-secret" } })],
      permission: { ...permission, rules: [...permission.rules!, ...sideChatRules] },
      subagents: [expect.objectContaining({ name: "worker" })], workspaces: { active: "workspace" },
    } });
    expect(state.calls.map(call => call.method)).not.toContain("forkSession");
    await request(app).post("/api/sessions/update").send({ id: "source-owned", archived: true }).expect(200);
    expect(state.db.prepare("SELECT 1 FROM sessions WHERE id=?").get(id)).toBeUndefined();
    expect(store.session(owner, id)).toBeUndefined();
    expect(state.db.prepare("SELECT state FROM session_side_chats WHERE side_session_id=?").get(id)).toEqual({ state: "deleted" });
    await request(app).post("/api/sessions/chat").send({ session_id: id, request_id: "late-message", content: "cannot reopen" }).expect(404);
  });

  it("applies the Side Chat permission overlay on every send, independently of client permission choices", async () => {
    const { app } = setup();
    const created = await createSide(app);
    const fields = { model_id: "model", thinking: "off", content: "Question", workspaces, active_workspace_id: "workspace" };
    const requested: PermissionInput = { preset: "full_access", rules: [{ tools: "DispatchSubagent", decision: "allow", reason: "Client choice" }] };
    const send = async (sessionId: string, id: string, selected?: PermissionInput) => {
      await request(app).post("/api/sessions/chat").send({ ...fields, session_id: sessionId, request_id: id, permission: selected }).expect(200);
      return state.calls.filter(call => call.method === "submitSessionInput").at(-1)!.args[0] as {
        config: { permission: PermissionInput; agent: unknown; subagents: unknown };
      };
    };
    const first = await send(created.id, "side-default");
    expect(first.config.permission).toEqual({ preset: "workspace_default", rules: sideChatRules });
    const next = await send(created.id, "side-full-access", requested);
    expect(next.config.permission).toEqual({ preset: "full_access", rules: [...requested.rules!, ...sideChatRules] });
    const source = await send("source-owned", "source-full-access", requested);
    expect(source.config.permission).toEqual(requested);
    expect(next.config.agent).toEqual(source.config.agent);
    expect(next.config.subagents).toEqual(source.config.subagents);
  });

  it("replays the committed engine creation after a product transaction failure; a fresh request recopies the changed source", async () => {
    const { app, store } = setup(); const body = sideBody();
    state.db.exec("CREATE TRIGGER fixture_fail_create BEFORE INSERT ON sessions BEGIN SELECT RAISE(ABORT,'fixture transaction failure'); END");
    await request(app).post("/api/sessions/create").send(body).expect(500);
    expect(state.created.size).toBe(1);
    const firstEngineSessionId = state.created.values().next().value!.id;
    expect(state.db.prepare("SELECT count(*) AS n FROM sessions").get()).toEqual({ n: 1 });
    state.db.exec("DROP TRIGGER fixture_fail_create");
    const retried = await request(app).post("/api/sessions/create").send(body).expect(200);
    expect(retried.body.id).toBeTruthy();
    expect(store.session(owner, retried.body.id)!.engine_session_id).toBe(firstEngineSessionId);
    expect(state.created.size).toBe(1);
    const calls = state.calls.filter(call => call.method === "createSessionNext");
    expect(calls).toHaveLength(2); expect(calls[0]!.args).toEqual(calls[1]!.args);
    expect(calls[0]!.args).toEqual([expect.objectContaining({
      request_id: body.request_id, main_agent_id: "root-special",
      background_messages: expect.arrayContaining([expect.objectContaining({ role: "assistant", content: "source answer" })]),
      metadata: expect.objectContaining({ kind: "side_chat", source_session_id: "source-owned" }),
    })]);
    // The engine deduplicated the retry by request_id; the product re-read the source for it.
    expect(state.calls.filter(call => call.method === "contextEntries")).toHaveLength(2);
    // A fresh create request copies the source as it stands now: the retry's copy is unchanged.
    state.calls = [];
    state.entries.push({ role: "assistant", content: "later source message", id: "context:ctx:18" }); state.rev = 18;
    const later = await createSide(app, "later-create");
    expect(store.session(owner, later.id)!.engine_session_id).not.toBe(firstEngineSessionId);
    const laterCall = state.calls.find(call => call.method === "createSessionNext")!;
    expect((laterCall.args[0] as { background_messages: unknown[] }).background_messages)
      .toEqual(expect.arrayContaining([expect.objectContaining({ content: "later source message" })]));
    expect(state.db.prepare("SELECT count(*) AS n FROM sessions").get()).toEqual({ n: 3 });
  });

  it("rejects other owners, cross-connection copies, forged source agent and source connection overrides before SDK writes", async () => {
    const { app, b } = setup(); state.calls = [];
    const source = sideBody();
    await supertest(app).post("/api/sessions/create").set("X-User-Id", owner).send(source).expect(401);
    const foreign = await request(app, loginReceipts.other).post("/api/sessions/create")
      .set("X-User-Id", owner).send(source).expect(404);
    expect(["SESSION_NOT_FOUND", "ENGINE_CONNECTION_NOT_FOUND"]).toContain(foreign.body.code);
    await request(app).post("/api/sessions/create").send({ ...source, side_chat_source: { session_id: "source-owned", agent_id: "attacker" } }).expect(400);
    await request(app).post("/api/sessions/create").send({ ...source, side_chat_source: { session_id: "not-owned" } }).expect(404);
    await request(app).post("/api/sessions/create").send({ ...source, connection_id: b.connection_id }).expect(403);
    expect(state.calls).toEqual([]);
  });

  it("rejects a login invalidated while resolving the workspace after the source reads", async () => {
    const { app } = setup();
    state.afterRead = () => { loginAccounts.delete(loginCookie(loginReceipts.owner)); };
    const denied = await request(app).post("/api/sessions/create").send(sideBody());
    expect(denied.status, JSON.stringify(denied.body)).toBe(401);
    expect(denied.body.code).toBe("UNAUTHORIZED");
    expect(state.calls.map(call => call.method).sort()).toEqual(["contextEntries", "readSessionTimeline"]);
    expect(state.db.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 1 });
  });

  it("requires an explicit current permission choice instead of silently defaulting, and validates ordinary custom declarations", async () => {
    const { app } = setup();
    state.summary.permission = { preset: "readonly", name: null, presence: "attended", attitude: "cautious" };
    const bare = sideBody("permission-missing"); delete (bare.side_chat_captured as { runtime_overrides?: { permission?: unknown } }).runtime_overrides!.permission;
    const missing = await request(app).post("/api/sessions/create").send(bare).expect(409);
    expect(missing.body.code).toBe("SIDE_CHAT_PERMISSION_REQUIRED");
    const invalid = captured(); invalid.runtime_overrides.permission = { name: "incomplete", paths: { write: { allow: ["/safe"] } } };
    await request(app).post("/api/sessions/create").send({ ...sideBody("permission-invalid"), side_chat_captured: invalid }).expect(400);
    const malformed = captured(); malformed.runtime_overrides.permission = { preset: "readonly", rules: [{ tools: "Bash", decision: "trusted" as "deny" }] };
    await request(app).post("/api/sessions/create").send({ ...sideBody("permission-malformed"), side_chat_captured: malformed }).expect(400);
    expect(state.calls.every(call => call.method !== "createSessionNext" && call.method !== "submitSessionInput")).toBe(true);
  });

  it("applies safe current product model/workspace defaults without engine runtime config cloning", async () => {
    const { app } = setup();
    const created = await createSide(app, "defaults-explicit");
    const call = state.calls.filter(call => call.method === "createSessionNext").at(-1)!;
    expect((call.args[0] as { metadata: unknown }).metadata).toBeDefined();
    expect(created.model_id).toBe("model");
    state.created.clear(); state.calls = []; state.summary = {};
    // The source holds no model and the request captures none: there is no model and tier that anyone chose,
    // so the Side Chat is not created rather than started on a model and a tier picked by default.
    const noCapture = sideBody("defaults-empty"); delete noCapture.side_chat_captured;
    const refused = await request(app).post("/api/sessions/create").send(noCapture);
    expect(refused.status, JSON.stringify(refused.body)).toBe(409);
    expect(refused.body.code).toBe("SIDE_CHAT_MODEL_REQUIRED");
    // With the source's model and tier readable again, the same request is created and keeps them.
    state.summary = { model: { id: "model", name: "fixture-model", provider: "openai-chat", thinking_level: "off" } };
    state.created.clear(); state.calls = [];
    const kept = await request(app).post("/api/sessions/create").send(sideBody("defaults-kept"));
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    state.observationAgentId = "child"; state.created.clear(); state.calls = [];
    const mismatch = await request(app).post("/api/sessions/create").send(sideBody("defaults-mismatch"));
    expect(mismatch.status, JSON.stringify(mismatch.body)).toBe(502);
    expect(mismatch.body.code).toBe("ENGINE_PROTOCOL");
  });

  it("omits absent and unmatched anchors, and rechecks source lifecycle after async reads", async () => {
    const { app } = setup();
    const metadata = () => {
      const call = state.calls.filter(item => item.method === "createSessionNext").at(-1)!;
      return (call.args[0] as { metadata?: { source_anchor?: unknown } }).metadata;
    };
    state.sourceAnchor = undefined;
    state.created.clear(); state.calls = [];
    await createSide(app, "anchor-missing");
    expect(metadata()).not.toHaveProperty("source_anchor");
    state.sourceAnchor = { context_entry_id: "opaque-answer", seq: 12, idx: 3, entry_key: "committed-answer", run_id: "run-source" };
    state.entries = [{ role: "assistant", content: "source answer", id: "different-entry" }];
    state.created.clear(); state.calls = [];
    await createSide(app, "anchor-unmatched");
    expect(metadata()).not.toHaveProperty("source_anchor");
    state.afterRead = () => state.db.prepare("UPDATE sessions SET archived=1 WHERE id='source-owned'").run();
    state.created.clear(); state.calls = [];
    const archived = await request(app).post("/api/sessions/create").send(sideBody("anchor-archived"));
    expect(archived.status, JSON.stringify(archived.body)).toBe(409);
    expect(archived.body.code).toBe("SESSION_ARCHIVED");
    expect(state.calls.every(call => call.method !== "createSessionNext")).toBe(true);
  });

  it("propagates authorization and transport failures from the required source reads", async () => {
    const { app } = setup();
    for (const method of ["contextEntries", "readSessionTimeline"]) {
      state.failure = { method, code: "FORBIDDEN", status: 403 };
      await request(app).post("/api/sessions/create").send(sideBody(`failure-${method}`)).expect(403);
      state.failure = { method, code: "ENGINE_UNAVAILABLE", status: 503 };
      const failed = await request(app).post("/api/sessions/create").send(sideBody(`unavailable-${method}`));
      expect(failed.status, JSON.stringify(failed.body)).toBe(503);
      expect(failed.body.code).toBe("ENGINE_UNAVAILABLE");
    }
  });

  it("rejects nested ownership and persists source/side registration in the creation transaction", async () => {
    const { app } = setup();
    const created = await createSide(app);
    const nested = await request(app).post("/api/sessions/create").send({ ...sideBody("nested"), side_chat_source: { session_id: created.id } });
    expect(nested.status, JSON.stringify(nested.body)).toBe(400);
    expect(nested.body.code).toBe("SIDE_CHAT_NESTING_FORBIDDEN");
  });

  it("captures a side registered after archive middleware entry when creation was already holding the host lock", async () => {
    const { app } = setup();
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    state.createGate = async () => { entered(); await gate; };
    const creating = request(app).post("/api/sessions/create").send(sideBody()).then(response => response);
    await started;
    const archiving = request(app).post("/api/sessions/update").send({ id: "source-owned", archived: true }).then(response => response);
    expect(state.calls.filter(call => call.method === "archiveSessionNext")).toHaveLength(0);
    release();
    const created = await creating; expect(created.status).toBe(200);
    expect((await archiving).status).toBe(200);
    expect(state.db.prepare("SELECT 1 FROM sessions WHERE id=?").get(created.body.id)).toBeUndefined();
    expect(state.calls.filter(call => call.method === "deleteSession")).toHaveLength(1);
  });

  it("blocks a late create queued behind archive instead of publishing a resource after source cleanup", async () => {
    const { app } = setup();
    let entered!: () => void, release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    state.archiveGate = async () => { entered(); await gate; };
    const archiving = request(app).post("/api/sessions/update").send({ id: "source-owned", archived: true }).then(response => response);
    await started;
    const creating = request(app).post("/api/sessions/create").send(sideBody()).then(response => response);
    release(); expect((await archiving).status).toBe(200);
    const late = await creating; expect(late.status).toBe(409); expect(late.body.code).toBe("SESSION_ARCHIVED");
    expect(state.calls.filter(call => call.method === "createSessionNext")).toHaveLength(0);
  });

  it("copies an oversized source background unchanged: size is governed by the engine's context stage, not a transport cap", async () => {
    const { app } = setup();
    // Well past the former fixed 512 KiB refusal, and larger than any single model turn could be.
    const body = "x".repeat(600 * 1024);
    state.entries = [{ role: "user", content: body, id: "context:ctx:big" }];
    const result = await request(app).post("/api/sessions/create").send(sideBody("oversized"));
    expect(result.status, JSON.stringify(result.body)).toBe(200);
    expect(state.db.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 2 });
    const created = state.calls.find(call => call.method === "createSessionNext");
    expect(created).toBeDefined();
    const sent = (created!.args[0] as { background_messages: Array<{ role: string; content?: string }> }).background_messages;
    expect(sent.find(message => message.role === "user")?.content).toBe(body);
  });

  it("answers a committed replay from the engine receipt and never copies twice", async () => {
    const { app } = setup();
    const created = await createSide(app);
    // Same request_id replays idempotently on the ordinary engine create chain.
    const replay = await request(app).post("/api/sessions/create").send(sideBody()).expect(200);
    // The mock engine always answers "created"; idempotency is proven by the identical engine session id.
    expect(replay.body).toMatchObject({ id: created.id });
    expect(state.calls.filter(call => call.method === "createSessionNext")).toHaveLength(2);
    expect(state.created.size).toBe(1);
  });

  it("leaves no persisted Side Chat state when no message was sent", async () => {
    const { app } = setup();
    expect(state.db.prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE 'internal.side_chat_copy.v1:%'").get()).toEqual({ n: 0 });
    // Opening and closing the panel without sending is invisible server-side; nothing to assert but no rows appear.
    await request(app).post("/api/sessions/update").send({ id: "source-owned", archived: false }).expect(200);
    expect(state.db.prepare("SELECT COUNT(*) AS n FROM settings WHERE key LIKE 'internal.side_chat_copy.v1:%'").get()).toEqual({ n: 0 });
  });
});
