/** Real engine HTTP + product routes + edit operations; all with isolated in-memory databases and a mock model. */
import Database from "better-sqlite3";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { AnywhereClient, registerProduct, sealValue, type ObservationOpening, type RewindSessionFromCheckpointResponse } from "@anywhere-x/engine-sdk";
import { fixtureEngineServices } from "../../test-fixtures/engine-services";
import { startRustConversationFixture } from "../../test-fixtures/rust-backend";
import { installEngineBackendServicesForTests } from "../services/engine/backend-context";
import { createEngineSessionContextMiddleware } from "./engine-session-context";
import { SCHEMA_SQL } from "../db/schema";

const state = vi.hoisted(() => ({ db: null as unknown as Database.Database, engineUrl: "" }));
vi.mock("../db", () => ({ getDb: () => state.db }));
vi.mock("../config", async importActual => {
  const actual = await importActual<typeof import("../config")>();
  return { ...actual, productConfig: { ...actual.productConfig, get engineUrl() { return state.engineUrl; } } };
});
// The resource directories are controlled to be empty, forbidding scans of the user's real skills, MCPs and project files.
vi.mock("../services/resource-service", () => ({ buildGlobalNamedSkills: () => [], buildGlobalMcps: () => [], buildGlobalSubagents: () => [], buildGlobalRules: () => [], createSubagentResourceResolver: () => ({ resolveSkill: () => undefined, resolveMcp: () => undefined }), listMcp: () => [], listSkills: () => [], listSubagents: () => [] }));
vi.mock("../services/project-resources", () => ({ scanProjectResources: () => ({ rules: [], skills: [], mcps: [], subagents: [] }) }));
// This scenario does not send product state callbacks, avoiding the dev machine's product port.
import sessionsRouter from "./sessions";
import timelineRouter from "./timeline";
import { createEditResends } from "../../../frontend/src/composables/editResend";
import { createSendIntents } from "../../../frontend/src/composables/sendIntent";
import { adoptUserScope } from "../../../frontend/src/utils/userScope";

let fixture: Awaited<ReturnType<typeof startRustConversationFixture>> | undefined;
let info: { engine_base: string; model_base: string; device_root: string };
let model: Record<string, unknown>;
let client: AnywhereClient;
let services: ReturnType<typeof fixtureEngineServices>;
let connection: Awaited<ReturnType<typeof services.directory.ensureBuiltin>>;
const nativeFetch = globalThis.fetch;
let dropRewind = true, dropChat = true;
const rewinds: Array<Record<string, unknown>> = [];
const submits: Array<Record<string, unknown>> = [];
const rewindReceipts: RewindSessionFromCheckpointResponse[] = [];

async function until(ready: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    if (await ready()) return;
    await new Promise(resolveWait => setTimeout(resolveWait, 50));
  }
  throw new Error("isolated engine fixture did not publish completed history");
}
const config = () => ({ models: [{ ...model, id: "model" }], agent: { model_policy: { model_id: "model" } }, permission: { preset: "readonly" }, devices: { list: [] }, workspaces: { list: [] } });

beforeAll(async () => {
  fixture = await startRustConversationFixture("rollback");
  info = { engine_base: fixture.engineBase, model_base: fixture.modelBase, device_root: fixture.deviceRoot };
  state.engineUrl = info.engine_base;
  const registered = await registerProduct({ baseUrl: info.engine_base, name: "isolated-product-rewind-recovery" });
  state.db = new Database(":memory:"); state.db.exec(SCHEMA_SQL);
  services = fixtureEngineServices(state.db, info.device_root);
  installEngineBackendServicesForTests(services);
  const principal = { owner_user_id: "local-user", authentication_mode: "trusted_local_single_user", principal_epoch: "1" } as const;
  connection = await services.directory.ensureBuiltin(principal, { name: "Fixture Engine", endpoint: info.engine_base, product_id: registered.product_id, private_key_pem: registered.private_key_pem });
  const context = services.resolver.resolveForNewSession(principal, { connection_id: connection.connection_id, window_id: "fixture", selection_revision: "1", request_id: "fixture" });
  client = services.clients.get(context);
  const extra_headers = { "x-mock-scenario": "one-run-basic" };
  model = { name: "one-run-basic", provider: "openai-responses", base_url: info.model_base, max_retries: 0,
    api_key: sealValue("fixture-only", await services.keys.publicKey(context)), extra_headers };
  state.db.prepare("INSERT INTO providers(id,owner_user_id,name,provider_type,base_url,api_key,enabled,created_at,updated_at) VALUES('provider','local-user','fixture','openai',?,'fixture-only',1,'now','now')").run(info.model_base);
  state.db.prepare("INSERT INTO models(id,owner_user_id,provider_id,model,api_format,definition,context_size,created_at,updated_at) VALUES('model','local-user','provider','one-run-basic','responses',?,128000,'now','now')").run(JSON.stringify({ extra_headers }));
  state.db.prepare("INSERT INTO agents(id,owner_user_id,name,context_config,limit_config,is_default,created_at,updated_at) VALUES('agent_default','local-user','fixture','{}','{}',1,'now','now')").run();
  state.db.prepare("INSERT INTO devices(id,owner_user_id,device_id,name,type,config,enabled,created_at,updated_at) VALUES('device','local-user','fixture-device','fixture','local',?,1,'now','now')").run(JSON.stringify({ root_path: info.device_root }));
  state.db.prepare("INSERT INTO settings(owner_user_id,key,value,updated_at) VALUES('local-user','engine_hook_token','fixture-token','now')").run();
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    const body = init?.body && typeof init.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : null;
    if (path === "/sessions/rewind" && body) {
      rewinds.push(body);
      const response = await nativeFetch(input, init);
      if (response.ok) rewindReceipts.push(await response.clone().json() as RewindSessionFromCheckpointResponse);
      if (dropRewind && response.ok) { dropRewind = false; await response.arrayBuffer(); throw new TypeError("fixture rewind accepted then disconnected"); }
      return response;
    }
    if (path === "/sessions/inputs/submit" && body?.request_id === "stable-edited-message") {
      submits.push(body);
      const response = await nativeFetch(input, init);
      if (dropChat && response.ok) { dropChat = false; await response.arrayBuffer(); throw new TypeError("fixture message accepted then disconnected"); }
      return response;
    }
    return nativeFetch(input, init);
  });
}, 20_000);

afterAll(async () => {
  vi.unstubAllGlobals();
  state.db?.close();
  installEngineBackendServicesForTests(undefined);
  await fixture?.close();
});

it("rewind and chat each lose one response: after F5 the exact receipt is restored, the rewind is a single line and later history stays alive", async () => {
  const seeded = await client.createSessionNext({ main_agent_id: "agent_default", request_id: "seed-session" });
  const sid = seeded.session_id;
  await client.submitSessionInput({ session_id: sid, request_id: "seed-input", input: { kind: "message", text: "original fixture history" }, config: config() });
  await until(async () => {
    const [status] = (await client.readSessionStatuses([sid])).items;
    return status?.result === "ok" && status.lifecycle === "active" && status.summary.last_completed !== null;
  });
  state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,title,created_at,updated_at) VALUES(?,'agent_default','local-user','fixture','now','now')").run(sid);
  services.store.bindSession({ product_session_id: sid, owner_user_id: "local-user", connection_id: connection.connection_id,
    product_id: connection.product_id, engine_session_id: sid,
    main_agent_id: "agent_default", binding_revision: "1" });
  const app = express(); app.use(express.json());
  app.use("/api/sessions", createEngineSessionContextMiddleware(() => services), sessionsRouter, timelineRouter);
  const readOpening = async () => (await request(app).post("/api/sessions/timeline/read")
    .send({ session_id: sid }).expect(200)).body as Awaited<ReturnType<AnywhereClient["readSessionTimeline"]>> & {
      observation_cursor: string;
    };
  const opening = await readOpening();
  const seedInput = opening.items.find(item => item.kind === "input" && item.request_id === "seed-input");
  expect(seedInput?.run_id).toEqual(expect.any(String));
  const checkpointId = opening.items.find(item => item.kind === "run" && item.run_id === seedInput?.run_id)?.rewind_checkpoint_id;
  if (!checkpointId) throw new Error("The completed source Run did not declare a rewind checkpoint");

  const bindings: Array<{ id: string; device_id: string; path: string }> = [];
  const productChats: Array<Record<string, unknown>> = [];
  const sends = createSendIntents({ requestId: () => "stable-edited-message", create: async () => ({ id: sid }), images: async () => [], chat: async (sessionId, message, overrides) => {
    const body = { session_id: sessionId, ...message, model_id: overrides.model_id, thinking: overrides.thinking, ...overrides.runtime_overrides };
    productChats.push(body);
    const result = await request(app).post("/api/sessions/chat").send(body);
    if (result.status !== 200) throw new Error(String(result.body.error));
    return result.body;
  },
  // The frontend's lost-response recovery goes through the real product entry (observe only, never a write carrier).
  recover: async (sessionId, requestId) => {
    const result = await request(app).post("/api/sessions/chat").send({ session_id: sessionId, recover: { request_id: requestId } });
    if (result.status === 200) return result.body;
    if (result.body.code === "SUBMISSION_UNDETERMINED") return null;
    throw new Error(String(result.body.error ?? result.body.code));
  } });
  const memory = new Map<string, string>();
  const storage = { getItem: (key: string) => memory.get(key) ?? null, setItemDurable: (key: string, value: string) => { memory.set(key, value); return { status: "persisted" as const }; }, removeItem: (key: string) => { memory.delete(key); } };
  const makeStore = () => createEditResends({ storage, requestId: () => "stable-edited-rewind", send: sends.send, rollback: async (sessionId, checkpoint_id, request_id): Promise<RewindSessionFromCheckpointResponse> => {
    const result = await request(app).post("/api/sessions/rollback").send({ session_id: sessionId, checkpoint_id, request_id });
    if (result.status !== 200) throw new Error(String(result.body.error));
    return result.body as RewindSessionFromCheckpointResponse;
  } });
  adoptUserScope("local-user");
  let edits = makeStore();
  try {
    const intent = sends.capture("edit-draft", 1, { sessionId: sid, sourceText: "edited fixture message", content: "edited fixture message", images: [], selectionVersion: 0, workspaceChoiceVersion: 0, overrides: { model_id: "model", thinking: "off", runtime_overrides: { permission: { preset: "workspace_default" }, workspaces: bindings, active_workspace_id: "" } } });
    const operation = edits.capture("seed-input", "edit-draft", "agent_default", checkpointId, intent);
    await expect(edits.send(operation)).rejects.toThrow(/Engine unreachable/);
    expect(operation.rewound).toBe(false);
    expect(submits).toHaveLength(0);
    const reset = await request(app).post("/api/sessions/updates/subscribe").send({
      session_id: sid, observation_cursor: opening.observation_cursor,
    }).expect("Content-Type", /text\/event-stream/).expect(200);
    expect(reset.text).toBe('event: reset\ndata: {"reason":"history_changed"}\n\n');
    const rewoundOpening = await readOpening();
    expect(rewoundOpening.observation_cursor).not.toBe(opening.observation_cursor);
    expect(rewoundOpening.items.some(item => item.request_id === "seed-input")).toBe(false);
    // Write new history after the original rewind has committed. Retrying must preserve it.
    await client.submitSessionInput({ session_id: sid, request_id: "later-input", input: { kind: "message", text: "later history must remain alive" }, config: config() });
    await until(async () => {
      const later = await client.readSessionTimeline(sid);
      const input = later.items.find(item => item.kind === "input" && item.request_id === "later-input");
      return later.snapshot.activity === "idle" && later.items.some(item =>
        item.kind === "run" && item.run_id === input?.run_id && typeof item.fork_checkpoint_id === "string");
    });
    edits.dispose(); edits = makeStore();
    const restored = edits.operations.value[0];
    expect(restored.intent.requestId).toBe("stable-edited-message");
    // The stored record did not mark an attempt (the first send never reached chat), so this is an ordinary send:
    // the rewind is replayed, the chat is posted once and its receipt is lost again.
    await expect(edits.send(restored)).rejects.toThrow();
    expect(restored.rewound).toBe(true);
    expect(restored.intent.attempted).toBe(true);
    expect(submits).toHaveLength(1);
    const rewind = { session_id: sid, checkpoint_id: checkpointId, request_id: "stable-edited-rewind" };
    expect(rewinds).toEqual([rewind, rewind]);
    const receipt = { status: "rewound", session_id: sid, request_id: rewind.request_id };
    expect(rewindReceipts).toEqual([receipt, receipt]);
    await until(async () => (await client.readSessionTimeline(sid)).items.some(item => item.kind === "input" && item.request_id === "stable-edited-message"));
    // Same-generation input contract: the entry dedupes a request_id only while queued, so a blind third POST would
    // execute the edit a second time. The attempted intent now OBSERVES through the product recovery entry: the
    // read input is confirmed, the receipt is restored, and the engine receives exactly ONE write.
    await edits.send(restored);
    expect(restored.intent.receipt?.newlyAccepted).toBe(false);
    expect(submits).toHaveLength(1);
    expect(productChats).toHaveLength(1);
    expect(submits[0]).toMatchObject({ request_id: "stable-edited-message", session_id: sid, input: { kind: "message", text: "edited fixture message" } });
    expect(rewinds).toHaveLength(2);
    const history = (await client.readSessionTimeline(sid)).items;
    expect(history.filter(item => item.kind === "input" && item.request_id === "stable-edited-message")).toHaveLength(1);
    expect(history.some(item => item.kind === "input" && item.request_id === "later-input")).toBe(true);
    const journal = await client.journal(sid, "agent_default");
    const rewindFacts = journal.items.filter(row => row.type === "session.rewound");
    expect(rewindFacts).toHaveLength(1);
    expect(rewindFacts[0]?.payload).toMatchObject({ checkpoint_id: checkpointId, request_id: rewind.request_id });
    expect(edits.operations.value).toHaveLength(0);
  } finally { edits.dispose(); }
}, 30_000);

it("forks through the product checkpoint route and returns the same bound target on retry", async () => {
  const source = await client.createSessionNext({ main_agent_id: "agent_default", request_id: "fork-source-session" });
  const productSourceId = "local-fork-source";
  state.db.prepare(
    "INSERT INTO sessions(id,agent_id,owner_user_id,title,created_at,updated_at) VALUES(?,'agent_default','local-user','fixture','now','now')",
  ).run(productSourceId);
  services.store.bindSession({
    product_session_id: productSourceId, owner_user_id: "local-user",
    connection_id: connection.connection_id, product_id: connection.product_id,
    engine_session_id: source.session_id, main_agent_id: "agent_default", binding_revision: "1",
  });

  await client.submitSessionInput({
    session_id: source.session_id, request_id: "fork-source-input",
    input: { kind: "message", text: "Copy this completed history" }, config: config(),
  });
  await until(async () => {
    const opening = await client.readSessionTimeline(source.session_id);
    return opening.snapshot.activity === "idle" && opening.items.some(item => item.kind === "run" && item.fork_checkpoint_id);
  });

  const app = express();
  app.use(express.json());
  app.use("/api/sessions", createEngineSessionContextMiddleware(() => services), sessionsRouter, timelineRouter);
  const readTimeline = async (session_id: string): Promise<ObservationOpening> =>
    (await request(app).post("/api/sessions/timeline/read").send({ session_id }).expect(200)).body;
  const sourceHistory = (await readTimeline(productSourceId)).items;
  const checkpointId = sourceHistory.find(item => item.kind === "run")?.fork_checkpoint_id;
  if (typeof checkpointId !== "string" || !checkpointId) throw new Error("The source Run did not declare a fork checkpoint");

  const input = { session_id: productSourceId, checkpoint_id: checkpointId, request_id: "stable-product-fork" };
  const fork = () => request(app).post("/api/sessions/fork").send(input).expect(200);
  const first = await fork();
  const replay = await fork();
  expect(first.body).toMatchObject({
    id: expect.any(String), engine_session_id: expect.any(String), binding_state: "bound",
    agent_id: "agent_default", request_id: input.request_id, forked_from_session_id: productSourceId, status: "created",
  });
  expect(first.body.id).not.toBe(productSourceId);
  expect(first.body.engine_session_id).not.toBe(source.session_id);
  expect(replay.body).toEqual(first.body);
  expect(state.db.prepare("SELECT COUNT(*) AS total FROM sessions WHERE forked_from_session_id = ?").get(productSourceId))
    .toEqual({ total: 1 });

  expect((await readTimeline(productSourceId)).items).toEqual(sourceHistory);
  const targetHistory = (await readTimeline(first.body.id)).items;
  expect(targetHistory.some(item => item.kind === "input" && item.request_id === "fork-source-input")).toBe(true);
  const markers = targetHistory.filter(item => item.kind === "session.forked");
  expect(markers).toHaveLength(1);
  expect(markers[0]).toMatchObject({
    source_session_id: productSourceId, checkpoint_id: checkpointId, copied_through_seq: expect.any(Number),
  });
}, 30_000);
