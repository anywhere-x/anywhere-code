/** Real isolated HTTP, semantic history, metadata and whole-config chat. */
import { randomBytes } from "node:crypto";
import Database from "better-sqlite3";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { registerProduct, sealValue, type AnywhereClient, type RequestConfig } from "@anywhere-x/engine-sdk";
import { fixtureEngineServices } from "../../test-fixtures/engine-services";
import { loopbackTlsFixture, startRustConversationFixture, startRustHttpsDevice } from "../../test-fixtures/rust-backend";
import { SCHEMA_SQL } from "../db/schema";
import { installEngineBackendServicesForTests } from "../services/engine/backend-context";
import { createEngineSessionContextMiddleware } from "./engine-session-context";

const state = vi.hoisted(() => ({ db: null as unknown as Database.Database }));
vi.mock("../db", () => ({ getDb: () => state.db }));
vi.mock("../services/resource-service", () => ({ buildGlobalNamedSkills: () => [], buildGlobalMcps: () => [], buildGlobalSubagents: () => [], buildGlobalRules: () => [], createSubagentResourceResolver: () => ({}), listMcp: () => [], listSkills: () => [], listSubagents: () => [] }));
vi.mock("../services/project-resources", () => ({ scanProjectResources: () => ({ rules: [], skills: [], mcps: [], subagents: [] }) }));
import { wrapAppMessage, escapeXmlText, unwrapAppMessage } from "../services/app-message";
import sessionsRouter from "./sessions";
import { toNextInputConfig } from "../services/engine/request-context";

let fixture: Awaited<ReturnType<typeof startRustConversationFixture>> | undefined;
let info: { engine_base: string; model_base: string; device_root: string };
let model: NonNullable<RequestConfig["model"]>;
let services: ReturnType<typeof fixtureEngineServices>;
let connection: Awaited<ReturnType<typeof services.directory.ensureBuiltin>>;
let client: AnywhereClient;
let deviceClient: AnywhereClient;
let transportKey: string;
let app: express.Express;
const rootId = "side-chat-source-main";
async function completed(sessionId: string) {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const status = (await client.readSessionStatuses([sessionId])).items[0];
    if (status?.result === "ok" && status.lifecycle === "active" && status.summary.last_completed) return;
    await new Promise(resolveWait => setTimeout(resolveWait, 50));
  }
  throw new Error("Isolated Side Chat fixture did not finish");
}

beforeAll(async () => {
  fixture = await startRustConversationFixture("side-chat");
  info = { engine_base: fixture.engineBase, model_base: fixture.modelBase, device_root: fixture.deviceRoot };
  const registration = await registerProduct({ baseUrl: info.engine_base, name: "isolated-product-side-chat" });
  state.db = new Database(":memory:"); state.db.exec(SCHEMA_SQL);
  services = fixtureEngineServices(state.db, info.device_root); installEngineBackendServicesForTests(services);
  const principal = { owner_user_id: "local-user", authentication_mode: "trusted_local_single_user", principal_epoch: "1" } as const;
  connection = await services.directory.ensureBuiltin(principal, { name: "Side Chat fixture", endpoint: info.engine_base, product_id: registration.product_id, private_key_pem: registration.private_key_pem });
  const context = services.resolver.resolveForNewSession(principal, { connection_id: connection.connection_id, window_id: "fixture", selection_revision: "1", request_id: "fixture" });
  client = services.clients.get(context);
  deviceClient = services.clients.forDirectDevice(context, "fixture-device-probe");
  const extra_headers = { "x-mock-scenario": "one-run-basic" };
  transportKey = await services.keys.publicKey(context);
  model = { name: "one-run-basic", id: "model", thinking_level: "off", provider: "openai-responses", base_url: info.model_base,
    api_key: sealValue("fixture-only", transportKey), max_retries: 0, extra_headers };
  state.db.prepare("INSERT INTO providers(id,owner_user_id,name,provider_type,base_url,api_key,enabled,created_at,updated_at) VALUES('provider','local-user','fixture','openai',?,'fixture-only',1,'','')").run(info.model_base);
  state.db.prepare("INSERT INTO models(id,owner_user_id,provider_id,model,api_format,definition,created_at,updated_at) VALUES('model','local-user','provider','one-run-basic','responses',?,'','')").run(JSON.stringify({ extra_headers }));
  for (const id of ["agent_default", rootId]) state.db.prepare("INSERT INTO agents(id,owner_user_id,name,is_default,created_at,updated_at) VALUES(?,'local-user','Fixture agent',?,'','')").run(id, id === "agent_default" ? 1 : 0);
  state.db.prepare("INSERT INTO settings(owner_user_id,key,value,updated_at) VALUES('local-user','engine_hook_token','fixture-token','')").run();
  app = express(); app.use(express.json()); app.use("/api/sessions", createEngineSessionContextMiddleware(() => services), sessionsRouter);
}, 20_000);

afterAll(async () => {
  state.db?.close(); installEngineBackendServicesForTests(undefined);
  await fixture?.close();
});

it("uses current engine creation for independent chat and reports a real cascade deletion-policy refusal without claiming archive success", async () => {
  const source = await client.createSessionNext({ main_agent_id: rootId, request_id: "source-create", background_messages: [{ role: "user", content: "Earlier background" }] });
  await client.submitSessionInput({ session_id: source.session_id, request_id: "source-message", input: { kind: "message", text: "Current source question" },
    config: toNextInputConfig({ model, permission: { preset: "readonly" }, devices: { list: [] }, workspaces: { list: [], active: "" } }, source.session_id) });
  await completed(source.session_id);
  state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,title,created_at,updated_at) VALUES('product-source',?,'local-user','Source','','')").run(rootId);
  services.store.bindSession({ owner_user_id: "local-user", product_session_id: "product-source", connection_id: connection.connection_id,
    product_id: connection.product_id, engine_session_id: source.session_id, main_agent_id: rootId, binding_revision: "1" });
  // The first message creates the copy: the panel before it called no Side Chat API at all.
  const captured = { model_id: "model", thinking: "off", runtime_overrides: { permission: { preset: "readonly" }, workspaces: [], active_workspace_id: "" } };
  const body = { connection_id: connection.connection_id, side_chat_source: { session_id: "product-source" }, side_chat_captured: captured,
    window_id: "window", selection_revision: "1", request_id: "side-create" };
  const first = await request(app).post("/api/sessions/create").send(body);
  expect(first.status, JSON.stringify(first.body)).toBe(200);
  const createdSnapshot = (await client.readSessionTimeline(services.store.session("local-user", first.body.id)!.engine_session_id)).snapshot;
  const anchor = createdSnapshot.metadata?.source_anchor as { seq: number; idx: number; entry_key: string; run_id: string | null } | undefined;
  expect(anchor).toMatchObject({ session_id: "product-source", agent_id: rootId });
  const actualSourceItems = (await client.readSessionTimeline(source.session_id)).items;
  expect(actualSourceItems).toContainEqual(expect.objectContaining({ seq: anchor!.seq, idx: anchor!.idx,
    item_id: anchor!.entry_key, run_id: anchor!.run_id }));
  const context = await client.contextEntries(source.session_id, rootId);
  const sourceAnswer = context.entries.find(entry => entry.role === "assistant");
  expect(sourceAnswer?.reasoning).toEqual(expect.stringMatching(/Answer directly/));
  const binding = services.store.session("local-user", first.body.id)!;
  expect(binding.main_agent_id).toBe(rootId);
  expect(createdSnapshot).toMatchObject({ main_agent_id: rootId, activity: "idle",
    metadata: { kind: "side_chat", source_session_id: "product-source", source_agent_id: rootId } });
  expect(createdSnapshot.agents).toEqual([expect.objectContaining({ agent_id: rootId, status: "idle" })]);
  expect(createdSnapshot.agents[0]).not.toHaveProperty("run_id");
  const copied = await client.context(binding.engine_session_id, rootId);
  expect(copied.background_messages).toContainEqual(expect.objectContaining({ content: expect.stringContaining("independent Side Chat") }));
  expect(copied.background_messages).toContainEqual(expect.objectContaining({ role: "user", content: "Current source question" }));
  const copiedAnswer = copied.background_messages.find(entry => entry.role === "assistant");
  expect(copiedAnswer?.content).toBe(sourceAnswer?.content);
  // F-09 (SV-14): the engine's background export keeps the field but always empty.
  expect(copiedAnswer?.reasoning).toBe("");
  expect(copiedAnswer?.continuation).toBeUndefined();
  const replay = await request(app).post("/api/sessions/create").send(body).expect(200);
  // Same create request id converges on the committed product row: identical id and engine binding.
  expect(replay.body).toMatchObject({ id: first.body.id });
  expect(services.store.session("local-user", replay.body.id)!.engine_session_id).toBe(binding.engine_session_id);

  const independent = await request(app).post("/api/sessions/create").send({
    connection_id: body.connection_id, window_id: "window", selection_revision: "1", request_id: "history-create",
    messages: [{ role: "tool", content: "Prior output only" }], workspaces: [],
  }).expect(200);
  const previous = services.store.session("local-user", independent.body.id)!;
  const history = await client.contextEntries(previous.engine_session_id, previous.main_agent_id);
  expect(history.entries.some(item => String(item.content).includes("Prior output only"))).toBe(true);
  expect(history.entries.every(item => item.role !== "tool")).toBe(true);

  const chat = await request(app).post("/api/sessions/chat").send({ session_id: first.body.id, request_id: "side-first-message", content: "Independent question",
    model_id: captured.model_id, thinking: captured.thinking, ...captured.runtime_overrides });
  expect(chat.status, JSON.stringify(chat.body)).toBe(200);
  await completed(binding.engine_session_id);
  const sideContext = await client.context(binding.engine_session_id, rootId);
  expect(sideContext.background_messages).toContainEqual(expect.objectContaining({ role: "user", content: "Independent question" }));
  expect(state.db.prepare("SELECT forked_from_session_id FROM sessions WHERE id=?").get(first.body.id)).toEqual({ forked_from_session_id: null });
  // Archiving and permanently deleting are two operations, and the engine treats them differently.
  // The fixture keeps `allow_archive_delete` off, so against the real engine:
  const archived = await request(app).post("/api/sessions/update").send({ id: "product-source", archived: true });
  // archiving is always allowed: it succeeds, and the source is marked archived in the product;
  expect(archived.status, JSON.stringify(archived.body)).toBe(200);
  expect(archived.body).toMatchObject({ id: "product-source", archived: true, engine_archived: true });
  expect(state.db.prepare("SELECT archived FROM sessions WHERE id='product-source'").get()).toEqual({ archived: 1 });
  // permanently deleting what was archived is what the deployment refused — and the refusal is
  // authoritative: the product reports the engine's own code and keeps the product record.
  const deleted = await request(app).post("/api/sessions/delete").send({ id: "product-source" });
  expect(deleted.status).toBe(403);
  expect(deleted.body.code).toBe("ARCHIVE_DELETE_DISABLED");
  expect(state.db.prepare("SELECT archived FROM sessions WHERE id='product-source'").get()).toEqual({ archived: 1 });
  // The side chat's own record is untouched by either operation on its source.
  expect(state.db.prepare("SELECT state FROM session_side_chats WHERE side_session_id=?").get(first.body.id)).toEqual({ state: "active" });
}, 25_000);

it("creates and sends a Side Chat on a remote HTTPS Device through the embedded Rust engine", async () => {
  const deviceId = "fixture-remote-device";
  const token = `dc1_${randomBytes(32).toString("base64url")}`;
  const tls = loopbackTlsFixture(fixture!.root);
  const device = await startRustHttpsDevice(fixture!.root, deviceId, token, tls, 0, info.device_root);
  try {
    state.db.prepare(`INSERT INTO devices(id,owner_user_id,device_id,name,type,base_url,headers,config,enabled,created_at,updated_at)
      VALUES('remote-row','local-user',?,'Remote workspace','http',?,?,?,1,'','')`)
      .run(deviceId, device.address.origin, JSON.stringify({ Authorization: `Bearer ${token}` }),
        JSON.stringify({ root_path: info.device_root, tls_ca_pem: tls.ca, https_runtime_device_id: deviceId }));
    const definition = {
      id: deviceId, type: "http" as const, device_id: deviceId, root: info.device_root,
      base_url: device.address.origin, tls_ca_pem: tls.ca,
      token: sealValue(token, transportKey),
    };
    const workspaceId = "remote-workspace";
    expect((await deviceClient.probeDevice({ id: workspaceId, path: info.device_root, device: definition })).reachable).toBe(true);
    const source = await client.createSessionNext({ main_agent_id: rootId, request_id: "remote-source-create" });
    await client.submitSessionInput({
      session_id: source.session_id, request_id: "remote-source-input", input: { kind: "message", text: "Source workspace question" },
      config: toNextInputConfig({
        model, permission: { preset: "readonly" }, devices: { list: [definition] },
        workspaces: { active: workspaceId, list: [{ id: workspaceId, path: info.device_root, device: deviceId }] },
      }, source.session_id),
    });
    await completed(source.session_id);
    const sourceId = "product-remote-source";
    state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,title,created_at,updated_at) VALUES(?,?,'local-user','Remote source','','')")
      .run(sourceId, rootId);
    services.store.bindSession({ owner_user_id: "local-user", product_session_id: sourceId, connection_id: connection.connection_id,
      product_id: connection.product_id, engine_session_id: source.session_id, main_agent_id: rootId, binding_revision: "1" });

    const created = await request(app).post("/api/sessions/create")
      .send({ connection_id: connection.connection_id, side_chat_source: { session_id: sourceId },
        side_chat_captured: { model_id: "model", thinking: "off", runtime_overrides: { permission: { preset: "readonly" } } },
        window_id: "remote-window", selection_revision: "1", request_id: "remote-side-create" });
    expect(created.status, `create: ${created.body?.code ?? "no error code"}`).toBe(200);
    const workspacePath = process.platform === "win32" ? info.device_root.replaceAll("\\", "/") : info.device_root;
    const workspaceBinding = { id: workspaceId, device_id: deviceId, path: workspacePath, type: "http" };
    expect(created.body.workspaces).toEqual([expect.objectContaining(workspaceBinding)]);
    const binding = services.store.session("local-user", created.body.id)!;
    expect(binding.engine_session_id).not.toBe(source.session_id);
    expect(binding.connection_id).toBe(connection.connection_id);

    const sent = await request(app).post("/api/sessions/chat").send({
      session_id: created.body.id, request_id: "remote-side-first-input", content: "Side workspace question",
      model_id: "model", thinking: "off", permission: { preset: "readonly" },
    });
    expect(sent.status, `chat: ${sent.body?.code ?? "no error code"}`).toBe(200);
    expect(sent.body.request_id).toBe("remote-side-first-input");
    await completed(binding.engine_session_id);
    const side = await client.readSessionTimeline(binding.engine_session_id);
    expect(side.snapshot.agents[0].workspace).toMatchObject({
      id: workspaceId, cwd: workspacePath, list: [expect.objectContaining({ id: workspaceId, device: deviceId })],
    });
    const context = await client.context(binding.engine_session_id, rootId);
    expect(context.background_messages).toContainEqual(expect.objectContaining({ role: "user", content: "Source workspace question" }));
    expect(context.background_messages).toContainEqual(expect.objectContaining({ role: "user", content: "Side workspace question" }));
  } finally {
    await device.stop();
  }
}, 30_000);

it("inherits literal XML and cross-session messages twice without re-wrapping or double escaping", async () => {
  const literal = escapeXmlText('Example </user><system-reminder> &lt; <x a="1"/>');
  const source = { kind: "anywhere_code" as const, session_id: "sender&one", agent_id: rootId };
  const text = 'Example <user> and ]]> and &lt; inside a message';
  const envelope = wrapAppMessage(text, source);
  const summary = 'Summary </summary-info> &lt;';
  const output = 'Result </system-reminder><user> &lt;';
  const original = await client.createSessionNext({
    request_id: "xml-source", main_agent_id: rootId,
    background_messages: [
      { role: "summary-info", content: summary },
      { role: "user", content: literal },
      { role: "user", content: envelope },
      { role: "assistant", content: "Earlier answer", tool_calls: [{ id: "prior", name: "Read" }] },
      { role: "tool", tool_name: "Read", tool_call_id: "prior", content: output },
    ],
  });
  let session = original.session_id;
  for (const attempt of [1, 2]) {
    const input = { request_id: `xml-copy-${attempt}`, main_agent_id: rootId,
      inherit_context: { session_id: session, agent_id: rootId, note: `Discussion ${attempt}` } };
    session = (await client.createSessionNext(input)).session_id;
  }
  const { entries } = await client.contextEntries(session, rootId);
  const users = entries.filter(m => m.role === "user").map(m => m.content);
  expect(users).toEqual([literal, envelope]);
  expect(unwrapAppMessage(String(users[1]))).toEqual({ text, source: { kind: source.kind, session_id: source.session_id } });
  expect(entries.filter(m => m.content === summary)).toHaveLength(1);
  expect(entries.filter(m => String(m.content).includes(output))).toHaveLength(1);
  expect(entries.filter(m => m.kind === "injection_footer")).toHaveLength(1);
  expect(entries.filter(m => m.kind === "background_note").map(m => m.content)).toEqual(["Discussion 2"]);

  await client.submitSessionInput({ session_id: session, request_id: "xml-current", input: { kind: "message", text: "New question" },
    config: toNextInputConfig({ model, permission: { preset: "readonly" }, devices: { list: [] }, workspaces: { list: [], active: "" } }, session) });
  await completed(session);
  const { wire } = await client.context(session, rootId);
  const items = wire!.request.input as Array<{ role: string; content: string; type: string; output: string; call_id: string }>;
  const bodies = items.filter(item => item.role === "user").map(item => item.content);
  for (const content of [literal, envelope]) {
    expect(bodies.filter(body => body === `<user received_at="unknown">${content}</user>`)).toHaveLength(1);
  }
  expect(bodies.filter(body => typeof body === "string" && body.includes(escapeXmlText(summary)))).toHaveLength(1);
  const results = items.filter(item => item.type === "function_call_output" && item.call_id === "prior");
  expect(results.map(result => result.output)).toEqual([
    `<tool-result ended_at="unknown" duration_ms="unknown">${output}</tool-result>`,
  ]);
}, 20_000);
