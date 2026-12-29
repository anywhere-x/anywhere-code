/** Product dependency integration: real SDK lifecycle, live main/child runs and queued side input. */
import Database from "better-sqlite3";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { registerProduct, sealValue, type AnywhereClient, type RequestConfig } from "@anywhere-x/engine-sdk";
import type { SessionResourceCleanupDTO } from "../../../contracts/side-chat";
import { fixtureEngineServices } from "../../test-fixtures/engine-services";
import { startRustConversationFixture } from "../../test-fixtures/rust-backend";
import { startRustResponsesFixture, type FixtureTurn } from "../../test-fixtures/rust-responses";
import { SCHEMA_SQL } from "../db/schema";
import { installEngineBackendServicesForTests } from "../services/engine/backend-context";
import { createEngineSessionContextMiddleware } from "./engine-session-context";

const state = vi.hoisted(() => ({ db: null as unknown as Database.Database }));
vi.mock("../db", () => ({ getDb: () => state.db }));
vi.mock("../services/resource-service", () => ({ buildGlobalNamedSkills: () => [], buildGlobalMcps: () => [],
  buildGlobalSubagents: () => [{ name: "worker", label: "Worker", description: "A configured fixture worker", system_prompt: "Return a fixture result" }],
  buildGlobalRules: () => [], createSubagentResourceResolver: () => ({}), listMcp: () => [], listSkills: () => [], listSubagents: () => [] }));
vi.mock("../services/project-resources", () => ({ scanProjectResources: () => ({ rules: [], skills: [], mcps: [], subagents: [] }) }));
import sessionsRouter from "./sessions";
import { toNextInputConfig } from "../services/engine/request-context";

let fixture: Awaited<ReturnType<typeof startRustConversationFixture>> | undefined;
let info: { engine_base: string; model_base: string; device_root: string };
let dispatchModel: NonNullable<RequestConfig["model"]>, blockingModel: NonNullable<RequestConfig["model"]>;
let services: ReturnType<typeof fixtureEngineServices>;
let connection: Awaited<ReturnType<typeof services.directory.ensureBuiltin>>;
let client: AnywhereClient;
let app: express.Express;
const rootId = "close-active-product-main";
type ArchiveRequest = { session_id: string; request_id: string; close_active?: boolean };
const archiveRequests: ArchiveRequest[] = [];
const restoreRequests: Array<Omit<ArchiveRequest, "close_active">> = [];
let dropArchiveFor: string | undefined;
let dropRestoreFor: string | undefined;
const nativeFetch = globalThis.fetch;
const permissionTurns: FixtureTurn[] = [];

async function until(ready: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await ready()) return;
    await new Promise(resolveWait => setTimeout(resolveWait, 25));
  }
  throw new Error("Isolated closeActive fixture did not publish running main/child state");
}

beforeAll(async () => {
  fixture = await startRustConversationFixture("close-active", { allowArchiveDelete: true,
    startModel: () => startRustResponsesFixture(turn => {
      if (turn.model === "side-chat-permission") {
        permissionTurns.push(turn);
        const outputs = new Set(turn.input.filter(item => item.type === "function_call_output").map(item => item.call_id));
        if (!outputs.has("side-dispatch")) return { tool: { id: "side-dispatch", name: "DispatchSubagent",
          arguments: { template: "worker", task_title: "Run fixture worker", task: "This call should be denied" } } };
        if (!outputs.has("side-unknown-definition")) return { tool: { id: "side-unknown-definition", name: "DispatchSubagent",
          arguments: { template: "missing-worker", task_title: "Run unknown worker", task: "This call should also be denied" } } };
        if (!outputs.has("side-list")) return { tool: { id: "side-list", name: "ListSubagents", arguments: {} } };
        if (!outputs.has("side-send")) return { tool: { id: "side-send", name: "SendSubagentMessage",
          arguments: { agent_id: "missing-child", task_title: "Continue fixture worker", task: "This call should be denied" } } };
        if (!outputs.has("side-status")) return { tool: { id: "side-status", name: "SubagentStatus", arguments: { agent_id: "missing-child" } } };
        if (!outputs.has("side-wait")) return { tool: { id: "side-wait", name: "WaitMailbox", arguments: { timeout_ms: 5000 } } };
        return { text: "Answered in this Side Chat" };
      }
      if (turn.model === "product-side-chat-blocking") return undefined;
      if (turn.model !== "sdk-subagent-parent") throw new Error("Unexpected closeActive fixture model");
      if (turn.input.some(item => item.type === "function_call_output" && item.call_id === "dispatch-worker")) {
        return { text: "Dispatched the fixture worker" };
      }
      return { tool: { id: "dispatch-worker", name: "DispatchSubagent",
        arguments: { template: "worker", task_title: "Run the worker fixture", task: "Wait for cancellation" } } };
    }),
  });
  info = { engine_base: fixture.engineBase, model_base: fixture.modelBase, device_root: fixture.deviceRoot };
  const registration = await registerProduct({ baseUrl: info.engine_base, name: "product-side-chat-close-active-dependency" });
  state.db = new Database(":memory:"); state.db.pragma("foreign_keys=ON"); state.db.exec(SCHEMA_SQL);
  services = fixtureEngineServices(state.db, info.device_root); installEngineBackendServicesForTests(services);
  const principal = { owner_user_id: "local-user", authentication_mode: "trusted_local_single_user", principal_epoch: "1" } as const;
  connection = await services.directory.ensureBuiltin(principal, { name: "CloseActive fixture", endpoint: info.engine_base, product_id: registration.product_id, private_key_pem: registration.private_key_pem });
  const context = services.resolver.resolveForNewSession(principal, { connection_id: connection.connection_id, window_id: "fixture", selection_revision: "1", request_id: "fixture" });
  client = services.clients.get(context);
  const api_key = sealValue("fixture-only", await services.keys.publicKey(context));
  const baseModel = { provider: "openai-responses" as const, base_url: info.model_base, api_key, max_retries: 0, output_idle_timeout_s: 60 };
  dispatchModel = { ...baseModel, id: "dispatch-model", name: "sdk-subagent-parent" };
  blockingModel = { ...baseModel, id: "blocking-model", name: "product-side-chat-blocking" };
  state.db.prepare("INSERT INTO providers(id,owner_user_id,name,provider_type,base_url,api_key,enabled,created_at,updated_at) VALUES('provider','local-user','fixture','openai',?,'fixture-only',1,'','')").run(info.model_base);
  state.db.prepare("INSERT INTO models(id,owner_user_id,provider_id,model,api_format,created_at,updated_at) VALUES('blocking-model','local-user','provider','product-side-chat-blocking','responses','','')").run();
  state.db.prepare("INSERT INTO devices(id,owner_user_id,device_id,name,type,config,enabled,created_at,updated_at) VALUES('fixture-local','local-user','fixture-local','Isolated local device','local',?,1,'','')")
    .run(JSON.stringify({ root_path: info.device_root }));
  for (const id of ["agent_default", rootId]) state.db.prepare("INSERT INTO agents(id,owner_user_id,name,is_default,created_at,updated_at) VALUES(?,'local-user','Fixture agent',?,'','')").run(id, id === "agent_default" ? 1 : 0);
  state.db.prepare("INSERT INTO settings(owner_user_id,key,value,updated_at) VALUES('local-user','engine_hook_token','fixture-token','')").run();
  app = express(); app.use(express.json()); app.use("/api/sessions", createEngineSessionContextMiddleware(() => services), sessionsRouter);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const pathname = new URL(String(input)).pathname;
    const response = await nativeFetch(input, init);
    if (response.ok && typeof init?.body === "string") {
      if (pathname === "/sessions/archive") {
        const body = JSON.parse(init.body) as ArchiveRequest;
        archiveRequests.push(body);
        if (dropArchiveFor === body.session_id) {
          dropArchiveFor = undefined;
          await response.arrayBuffer();
          throw new TypeError("fixture archive accepted then disconnected");
        }
      }
      if (pathname === "/sessions/restore") {
        const body = JSON.parse(init.body) as Omit<ArchiveRequest, "close_active">;
        restoreRequests.push(body);
        if (dropRestoreFor === body.session_id) {
          dropRestoreFor = undefined;
          await response.arrayBuffer();
          throw new TypeError("fixture restore accepted then disconnected");
        }
      }
    }
    return response;
  });
}, 20_000);

afterAll(async () => {
  vi.unstubAllGlobals(); state.db?.close(); installEngineBackendServicesForTests(undefined);
  await fixture?.close();
});

it("keeps subagent tools visible while denying their execution with the Side Chat reason", async () => {
  const hostId = "permission-host";
  const host = await client.createSessionNext({ main_agent_id: rootId, request_id: "permission-host-create" });
  state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,title,created_at,updated_at) VALUES(?,?,'local-user','Permission host','','')")
    .run(hostId, rootId);
  services.store.bindSession({ owner_user_id: "local-user", product_session_id: hostId, connection_id: connection.connection_id,
    product_id: connection.product_id, engine_session_id: host.session_id, main_agent_id: rootId, binding_revision: "1" });
  // Every real model declares thinking tiers; "off" is one of them here, which the captures below name.
  state.db.prepare("INSERT INTO models(id,owner_user_id,provider_id,model,api_format,created_at,updated_at,definition) VALUES('permission-model','local-user','provider','side-chat-permission','responses','','',?)")
    .run(JSON.stringify({ thinking: { supports_off: true, off_position: 0, levels: [{ name: "low" }, { name: "high" }] } }));
  const side = await request(app).post("/api/sessions/create").send({
    connection_id: connection.connection_id, side_chat_source: { session_id: hostId },
    side_chat_captured: { model_id: "permission-model", thinking: "off", runtime_overrides: { permission: { preset: "full_access" }, workspaces: [], active_workspace_id: "" } },
    window_id: "window", selection_revision: "1", request_id: "permission-side-create",
  }).expect(200);
  const binding = services.store.session("local-user", side.body.id)!;
  await request(app).post("/api/sessions/chat").send({ session_id: side.body.id, request_id: "permission-side-input",
    model_id: "permission-model", thinking: "off", permission: { preset: "full_access" }, workspaces: [], active_workspace_id: "", content: "Answer independently",
    permission: { preset: "full_access", rules: [{ tools: "DispatchSubagent", decision: "allow" }] },
  }).expect(200);
  await until(async () => (await client.contextEntries(binding.engine_session_id, rootId)).entries
    .some(entry => entry.role === "assistant" && entry.content === "Answered in this Side Chat"));
  expect(permissionTurns[0]?.tools?.map(tool => tool.name)).toEqual(expect.arrayContaining([
    "DispatchSubagent", "SendSubagentMessage", "ListSubagents", "SubagentStatus", "WaitMailbox",
  ]));
  const outputs = permissionTurns.at(-1)!.input.filter(item => item.type === "function_call_output");
  for (const call of ["side-dispatch", "side-unknown-definition", "side-list", "side-send", "side-status"]) {
    expect(outputs.find(item => item.call_id === call)?.output).toContain("This Side Chat does not allow dispatching or managing subagents");
  }
  expect(outputs.find(item => item.call_id === "side-wait")?.output).toContain("no_waitable_source");
  expect((await client.readSessionTimeline(binding.engine_session_id)).snapshot.subagents).toEqual([]);
}, 25_000);

it.each(["single", "batch"])("%s archive closes an actually running host, its child and a running side with queued input, then returns product cleanup IDs", async mode => {
  const source = await client.createSessionNext({ main_agent_id: rootId, request_id: `${mode}-source-create` });
  const hostId = `${mode}-product-host`;
  state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,title,created_at,updated_at) VALUES(?,?,'local-user','Host','','')").run(hostId, rootId);
  services.store.bindSession({ owner_user_id: "local-user", product_session_id: hostId, connection_id: connection.connection_id,
    product_id: connection.product_id, engine_session_id: source.session_id, main_agent_id: rootId, binding_revision: "1" });
  const side = await request(app).post("/api/sessions/create").send({ connection_id: connection.connection_id,
    side_chat_source: { session_id: hostId },
    side_chat_captured: { model_id: "blocking-model", thinking: "off", runtime_overrides: { permission: { preset: "full_access" },
      workspaces: [{ id: "workspace", device_id: "fixture-local", path: info.device_root }], active_workspace_id: "workspace" } },
    window_id: "window", selection_revision: "1", request_id: `${mode}-side-create` }).expect(200);
  const sideId = String(side.body.id), binding = services.store.session("local-user", sideId)!;
  const sourceConfig: RequestConfig = {
    model: dispatchModel, permission: { preset: "full_access" },
    subagents: [{ name: "worker", label: "Worker", description: "Hold a real child execution open", system_prompt: "Wait for cancellation", model: blockingModel }],
    devices: { list: [{ id: "fixture-local", type: "local", root: info.device_root }] },
    workspaces: { list: [{ id: "workspace", path: info.device_root, device: "fixture-local" }], active: "workspace" },
  };
  await client.submitSessionInput({ session_id: source.session_id, request_id: `${mode}-dispatch`, input: { kind: "message", text: "dispatch" }, config: toNextInputConfig(sourceConfig, source.session_id) });
  const chatBody = { session_id: sideId, model_id: "blocking-model", thinking: "off", permission: { preset: "full_access" },
    workspaces: [{ id: "workspace", device_id: "fixture-local", path: info.device_root }], active_workspace_id: "workspace" };
  await request(app).post("/api/sessions/chat").send({ ...chatBody, request_id: `${mode}-side-running`, content: "Keep the side running" }).expect(200);
  // Dispatch is asynchronous: after its child starts, explicitly start a blocking main
  // turn as well. This observes real running main AND child rather than guessing from dispatch.
  await until(async () => (await client.readSessionTimeline(source.session_id)).snapshot.subagents.some(agent => agent.status === "running"));
  await client.submitSessionInput({ session_id: source.session_id, request_id: `${mode}-source-running`, input: { kind: "message", text: "Keep source main running" },
    config: toNextInputConfig({ ...sourceConfig, model: blockingModel }, source.session_id) });
  let activeChildIds: string[] = [];
  let lastState: unknown;
  try {
    await until(async () => {
      const { snapshot: host } = await client.readSessionTimeline(source.session_id);
      const sideStatus = (await client.readSessionStatuses([binding.engine_session_id])).items[0];
      lastState = { host, sideStatus };
      if ([...host.agents, ...host.subagents].some(agent => agent.last_outcome === "failed")
        || (sideStatus?.result === "ok" && sideStatus.lifecycle === "active" && sideStatus.summary.last_outcome === "failed")) {
        throw new Error("Fixture execution failed before archive");
      }
      activeChildIds = host.subagents.filter(agent => agent.status === "running" && agent.run_id).map(agent => agent.agent_id);
      return host.agents.some(agent => agent.agent_id === rootId && agent.status === "running") && activeChildIds.length > 0
        && sideStatus?.result === "ok" && sideStatus.lifecycle === "active" && sideStatus.activity === "running";
    });
  } catch (error) {
    const history = await client.readSessionTimeline(source.session_id, { agent_id: rootId, limit: 10 });
    throw new Error(`${(error as Error).message}: ${JSON.stringify({ lastState, history })}`);
  }
  // Accepted but unread input must not restart either main after archive settles active work.
  await client.submitSessionInput({ session_id: source.session_id, request_id: `${mode}-host-queued`, input: { kind: "message", text: "queued source input" }, config: toNextInputConfig(sourceConfig, source.session_id) });
  const withdrawnId = `${mode}-side-withdrawn`;
  await request(app).post("/api/sessions/chat").send({ ...chatBody, request_id: withdrawnId, content: "Withdraw this input" }).expect(200);
  await request(app).post("/api/sessions/chat").send({ ...chatBody, request_id: `${mode}-side-queued`, content: "queued side input" }).expect(200);
  const before = await client.readSessionTimeline(binding.engine_session_id);
  expect(before.snapshot.queued_inputs.map(input => input.request_id)).toEqual([withdrawnId, `${mode}-side-queued`]);
  const withdrawal = await request(app).post("/api/sessions/withdraw").send({ session_id: sideId, request_id: withdrawnId }).expect(200);
  expect(withdrawal.body).toEqual({ status: "withdrawn" });
  const after = await client.readSessionTimeline(binding.engine_session_id);
  expect(after.snapshot.queued_inputs.map(input => input.request_id)).toEqual([`${mode}-side-queued`]);
  const repeat = await request(app).post("/api/sessions/withdraw").send({ session_id: sideId, request_id: withdrawnId }).expect(200);
  expect(repeat.body).toEqual({ status: "not_found" });

  // Without the user's confirmation the product only checks: the real engine refuses because the host,
  // its child and the side chat are running, states what is pending, and stops nothing.
  const checked = mode === "single"
    ? await request(app).post("/api/sessions/update").send({ id: hostId, archived: true })
    : await request(app).post("/api/sessions/batch-update").send({ ids: [hostId, sideId], archived: true });
  expect(checked.status, JSON.stringify(checked.body)).toBe(mode === "single" ? 400 : 200);
  if (mode === "single") expect(checked.body).toMatchObject({ code: "ARCHIVE_BLOCKED", retryable: false,
    details: { activity: "running", pending_block_count: 0, queued_input_count: expect.any(Number) } });
  else {
    expect(checked.body.updated).toEqual([]);
    expect(checked.body.failed).toHaveLength(2);
    for (const [id, queued] of [[hostId, 1], [sideId, 1]] as const) {
      expect(checked.body.failed.find((item: { id: string }) => item.id === id)).toEqual({ id, code: "ARCHIVE_BLOCKED",
        details: { activity: "running", pending_block_count: 0, queued_input_count: queued } });
    }
  }
  expect(archiveRequests.filter(item => item.session_id === source.session_id).every(item => item.close_active !== true)).toBe(true);
  expect(state.db.prepare("SELECT archived FROM sessions WHERE id=?").get(hostId)).toEqual({ archived: 0 });
  expect(state.db.prepare("SELECT archived FROM sessions WHERE id=?").get(sideId)).toEqual({ archived: 0 });
  const stillRunning = await client.readSessionStatuses([source.session_id, binding.engine_session_id]);
  expect(stillRunning.items.find(item => item.session_id === source.session_id)).toMatchObject({ lifecycle: "active", activity: "running" });
  const checksSoFar = archiveRequests.length;

  // The user confirms stopping the session: only then does the product send the explicit wind-down. In the
  // single mode its receipt is lost after the engine committed, so the retry must confirm the same request.
  if (mode === "single") dropArchiveFor = source.session_id;
  const result = mode === "single"
    ? await request(app).post("/api/sessions/update").send({ id: hostId, archived: true, force: true })
    : await request(app).post("/api/sessions/batch-update").send({ ids: [hostId, sideId], archived: true, force: true });
  expect(result.status, JSON.stringify(result.body)).toBe(mode === "single" ? 502 : 200);
  // A lost receipt is never read as success: nothing is archived until the retry confirms the engine's commit.
  if (mode === "single") {
    expect(result.body).toMatchObject({ code: "ENGINE_UNAVAILABLE", removal_confirmation_id: expect.any(String) });
    expect(state.db.prepare("SELECT archived FROM sessions WHERE id=?").get(hostId)).toEqual({ archived: 0 });
    const opposite = await request(app).post("/api/sessions/update").send({ id: hostId, archived: false }).expect(409);
    expect(opposite.body.code).toBe("SESSION_ARCHIVE_PENDING");
  }
  const cleanup: SessionResourceCleanupDTO = mode === "single"
    ? (await request(app).post("/api/sessions/update").send({ id: hostId, archived: true }).expect(200)).body.resource_cleanup
    : result.body.resource_cleanup;
  expect(cleanup).toEqual({ closed_session_ids: [hostId, sideId], deleted_side_chat_ids: [sideId] });
  if (mode === "batch") expect(result.body).toMatchObject({ updated: [hostId, sideId], failed: [] });
  expect(state.db.prepare("SELECT archived FROM sessions WHERE id=?").get(hostId)).toEqual({ archived: 1 });
  expect(state.db.prepare("SELECT 1 FROM sessions WHERE id=?").get(sideId)).toBeUndefined();
  expect(services.store.session("local-user", sideId)).toBeUndefined();
  // The wind-down is a new request after the refused check, never the check's request id under another mode.
  const hostArchives = archiveRequests.slice(checksSoFar).filter(item => item.session_id === source.session_id);
  expect(hostArchives).toHaveLength(mode === "single" ? 2 : 1);
  expect(hostArchives.every(item => item.close_active === true && item.request_id === hostArchives[0]?.request_id)).toBe(true);
  expect(new Set(archiveRequests.slice(0, checksSoFar).filter(item => item.session_id === source.session_id).map(item => item.request_id))
    .has(hostArchives[0]!.request_id)).toBe(false);
  expect(archiveRequests.slice(checksSoFar).find(item => item.session_id === binding.engine_session_id)?.close_active).toBe(true);
  const statuses = await client.readSessionStatuses([source.session_id, binding.engine_session_id]);
  expect(statuses.items).toMatchObject([
    { session_id: source.session_id, result: "ok", lifecycle: "archived", activity: "idle" },
    { session_id: binding.engine_session_id, result: "not_found" },
  ]);
  const retry = await request(app).post("/api/sessions/update").send({ id: hostId, archived: true }).expect(200);
  expect(retry.body.resource_cleanup).toEqual(cleanup);
  expect(archiveRequests.filter(item => item.session_id === source.session_id)).toEqual(hostArchives);

  if (mode === "single") {
    dropRestoreFor = source.session_id;
    await request(app).post("/api/sessions/update").send({ id: hostId, archived: false }).expect(502);
    expect(state.db.prepare("SELECT archived FROM sessions WHERE id=?").get(hostId)).toEqual({ archived: 1 });
    await request(app).post("/api/sessions/update").send({ id: hostId, archived: false }).expect(200);
    expect(restoreRequests.filter(item => item.session_id === source.session_id)).toEqual([
      expect.objectContaining({ request_id: expect.any(String) }),
      expect.objectContaining({ request_id: restoreRequests[0]?.request_id }),
    ]);
    expect(state.db.prepare("SELECT archived FROM sessions WHERE id=?").get(hostId)).toEqual({ archived: 0 });
    for (const agentId of [rootId, ...activeChildIds]) {
      const { snapshot: restored } = await client.readSessionTimeline(source.session_id, { agent_id: agentId });
      expect(restored.agents).toEqual([expect.objectContaining({ agent_id: agentId, status: "idle", last_outcome: "interrupted" })]);
    }
    const history = await client.readSessionTimeline(source.session_id);
    expect(history.snapshot.queued_inputs).toEqual([
      expect.objectContaining({ request_id: `${mode}-host-queued` }),
      expect.objectContaining({ kind: "subagent_result", origin: { agent_id: activeChildIds[0] } }),
    ]);
  }
}, 25_000);
