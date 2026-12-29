/** Real-engine fidelity probe: does `toNextInputConfig` preserve what the product ACTUALLY assembles for
 *  subagent fixed model + level, reviewer, context declarations and hooks? The legacy request config is produced by the
 *  REAL `buildEngineRequestConfig`; it travels through the REAL /chat route (facade → same-generation submit); the
 *  frozen engine reads it. Only key names / identities are printed — never content or secrets.
 *  Run: npx vitest run src/routes/sessions.next-config-fidelity.engine.test.ts
 *  The engine and device are the installed pair, resolved through @anywhere-x/engine as the product does.
 *  To probe a frozen build instead, name its pair for the test run only; the product never reads these:
 *    ANYWHERE_TEST_ENGINE_BIN=<frozen>/anywhere-engine ANYWHERE_TEST_DEVICE_BIN=<frozen>/anywhere-device \
 *      npx vitest run src/routes/sessions.next-config-fidelity.engine.test.ts
 */
import Database from "better-sqlite3";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { AnywhereClient, RequestConfigValidationError, registerProduct, sealValue } from "@anywhere-x/engine-sdk";
import { fixtureEngineServices } from "../../test-fixtures/engine-services";
import { startRustConversationFixture } from "../../test-fixtures/rust-backend";
import { installEngineBackendServicesForTests } from "../services/engine/backend-context";
import { toNextInputConfig } from "../services/engine/request-context";
import { createEngineSessionContextMiddleware } from "./engine-session-context";
import { SCHEMA_SQL } from "../db/schema";

const state = vi.hoisted(() => ({ db: null as unknown as Database.Database, engineUrl: "" }));
vi.mock("../db", () => ({ getDb: () => state.db }));
vi.mock("../config", async importActual => {
  const actual = await importActual<typeof import("../config")>();
  return { ...actual, productConfig: { ...actual.productConfig, get engineUrl() { return state.engineUrl; } } };
});
vi.mock("../services/resource-service", () => ({ buildGlobalNamedSkills: () => [], buildGlobalMcps: () => [], buildGlobalSubagents: () => [], buildGlobalRules: () => [], createSubagentResourceResolver: () => ({ resolveSkill: () => undefined, resolveMcp: () => undefined }), listMcp: () => [], listSkills: () => [], listSubagents: () => [] }));
vi.mock("../services/project-resources", () => ({ scanProjectResources: () => ({ rules: [], skills: [], mcps: [], subagents: [] }) }));
import sessionsRouter from "./sessions";

let fixture: Awaited<ReturnType<typeof startRustConversationFixture>> | undefined;
let info: { engine_base: string; model_base: string; device_root: string };

let client: AnywhereClient;
let services: ReturnType<typeof fixtureEngineServices>;
let connection: Awaited<ReturnType<typeof services.directory.ensureBuiltin>>;
let ctx: ReturnType<typeof services.resolver.resolveForNewSession>;
const nativeFetch = globalThis.fetch;
/** Same-generation config the engine actually received (read-only capture). */
let capturedNextConfig: Record<string, unknown> | undefined;

async function until(ready: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) { if (await ready()) return; await new Promise(r => setTimeout(r, 50)); }
  throw new Error("isolated engine fixture did not publish completed history");
}

beforeAll(async () => {
  fixture = await startRustConversationFixture("fidelity");
  info = { engine_base: fixture.engineBase, model_base: fixture.modelBase, device_root: fixture.deviceRoot };
  state.engineUrl = info.engine_base;
  const registered = await registerProduct({ baseUrl: info.engine_base, name: "isolated-product-config-fidelity" });
  state.db = new Database(":memory:"); state.db.exec(SCHEMA_SQL);
  services = fixtureEngineServices(state.db, info.device_root);
  installEngineBackendServicesForTests(services);
  const principal = { owner_user_id: "local-user", authentication_mode: "trusted_local_single_user", principal_epoch: "1" } as const;
  connection = await services.directory.ensureBuiltin(principal, { name: "Fixture Engine", endpoint: info.engine_base, product_id: registered.product_id, private_key_pem: registered.private_key_pem });
  const context = services.resolver.resolveForNewSession(principal, { connection_id: connection.connection_id, window_id: "fixture", selection_revision: "1", request_id: "fixture" });
  ctx = context;
  client = services.clients.get(context);
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname;
    if (/\/sessions\/inputs\/submit$/.test(path) && typeof init?.body === "string") {
      const body = JSON.parse(init.body) as { config?: Record<string, unknown> };
      capturedNextConfig = body.config;
    }
    return nativeFetch(input, init);
  });
}, 30_000);

afterAll(async () => { vi.unstubAllGlobals(); state.db?.close(); installEngineBackendServicesForTests(undefined); await fixture?.close(); });

async function openSession(label: string): Promise<string> {
  const app = express(); app.use(express.json()); app.use("/api/sessions", createEngineSessionContextMiddleware(() => services), sessionsRouter);
  state.db.prepare("INSERT OR REPLACE INTO providers(id,owner_user_id,name,provider_type,base_url,api_key,enabled,created_at,updated_at) VALUES('provider','local-user','fixture','openai',?,'fixture-only',1,'now','now')").run(info.model_base);
  state.db.prepare("INSERT OR REPLACE INTO models(id,owner_user_id,provider_id,model,api_format,definition,context_size,created_at,updated_at) VALUES('model','local-user','provider','one-run-basic','responses',?,128000,'now','now')").run(JSON.stringify({ extra_headers: { "x-mock-scenario": "one-run-basic" },
    // Every real model declares thinking tiers; the children below run on "high", and the AI reviewer takes the first.
    thinking: { supports_off: false, levels: [{ name: "high" }] } }));
  state.db.prepare("INSERT OR REPLACE INTO agents(id,owner_user_id,name,context_config,limit_config,is_default,created_at,updated_at) VALUES('agent_default','local-user','fixture','{\"trigger_ratio\":0.7,\"tool_result_limit\":12000}','{}',1,'now','now')").run();
  // Same pattern as sessions.rollback.engine: create the ENGINE session with the raw SDK, then bind the product id to
  // the SAME value so the product routes and the SDK address one session.
  const sid = (await client.createSessionNext({ main_agent_id: "agent_default", request_id: `fidelity-create-${label}` })).session_id;
  state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,title,created_at,updated_at) VALUES(?,'agent_default','local-user','fixture','now','now')").run(sid);
  services.store.bindSession({ product_session_id: sid, owner_user_id: "local-user", connection_id: connection.connection_id,
    product_id: connection.product_id, engine_session_id: sid, main_agent_id: "agent_default", binding_revision: "1" });
  return sid;
}

it("submits product context and reviewer settings and validates child catalogue selections", async () => {
  const sid = await openSession("route");
  // The product adapter translates this inline model to a catalogue selection.
  const legacyChild: Record<string, unknown> = {
    name: "fixed-child", label: "fixed-child", description: "Fixture", system_prompt: "c", tools: ["Read"],
    model: { id: "one-run-basic", name: "one-run-basic", provider: "openai-responses", base_url: info.model_base, max_retries: 0,
      api_key: sealValue("fixture-child-key", await services.keys.publicKey(ctx)), context_window_tokens: 64000, thinking_level: "high",
      extra_headers: { "x-mock-scenario": "one-run-basic" } },
    budget: { max_steps: 10, max_wall_s: 60 },
  };
  const legacyInheritChild: Record<string, unknown> = { name: "inherit-child", label: "inherit-child", description: "Fixture", system_prompt: "c", context: { tool_result_limit: 9000 }, budget: { max_steps: 10, max_wall_s: 60 } };
  state.db.prepare("INSERT OR REPLACE INTO settings(owner_user_id,key,value,updated_at) VALUES('local-user','engine_hook_token','fixture-token','now')").run();
  const app2 = express(); app2.use(express.json()); app2.use("/api/sessions", createEngineSessionContextMiddleware(() => services), sessionsRouter);
  const chat = await request(app2).post("/api/sessions/chat").send({ session_id: sid, request_id: "fidelity-route", content: "x", model_id: "model", thinking: "high",
    permission: { preset: "workspace_default", attitude: "ai_review", name: "n", paths: { write: { allow: ["/tmp"], deny: [] }, read: { deny: [] } }, device_paths: {} } });
  expect(chat.status, JSON.stringify(chat.body)).toBe(200);
  expect(capturedNextConfig).toMatchObject({
    agent: { context: { trigger_ratio: 0.7, tool_result_limit: 12000 } },
    permission: { attitude: "ai_review", reviewer: { model: { name: "one-run-basic" } } },
  });
  await until(async () => (await client.readSessionTimeline(sid)).items.some(
    item => item.kind === "run" && item.outcome === "completed",
  ));

  const mainModel = { id: "one-run-basic", provider: "openai-responses", name: "one-run-basic",
    base_url: info.model_base, api_key: sealValue("fixture-only", await services.keys.publicKey(ctx)),
    context_window_tokens: 128000, max_tokens: 64, input_types: ["text/plain"],
    extra_headers: { "x-mock-scenario": "one-run-basic" } };
  const fixedSession = await openSession("fixed");
  const fixedConfig = toNextInputConfig({
    model: mainModel, permission: { preset: "readonly" }, subagents: [
      { ...legacyChild, model: { ...legacyChild.model as object, id: "child-model" } }, legacyInheritChild,
    ],
  }, fixedSession);
  expect(fixedConfig).toMatchObject({
    models: expect.arrayContaining([expect.objectContaining({ id: "child-model",
      context_window_tokens: 64000, thinking_levels: [{ id: "high" }] })]),
    subagents: [{ name: "fixed-child", model_policy: { model_id: "child-model", thinking_level: "high" } },
      { name: "inherit-child", model_policy: "automatic", context: { tool_result_limit: 9000 } }].map(item => expect.objectContaining(item)),
  });
  const base = { agent: { name: "m", model_policy: { model_id: "one-run-basic" } },
    models: [mainModel], permission: { preset: "readonly" } };
  const input = { kind: "message" as const, text: "check catalogue" };
  expect(await client.submitSessionInput({ session_id: fixedSession, request_id: "fidelity-child",
    input, config: fixedConfig })).toEqual({ status: "accepted", request_id: "fidelity-child" });
  await until(async () => (await client.readSessionTimeline(fixedSession)).items.some(
    item => item.kind === "run" && item.outcome === "completed",
  ));

  const inlineId = await openSession("inline");
  await expect(client.submitSessionInput({ session_id: inlineId, request_id: "fidelity-inline", input,
    config: { ...base, subagents: [legacyChild] } })).rejects.toBeInstanceOf(RequestConfigValidationError);
  const inlineOpening = await client.readSessionTimeline(inlineId);
  expect(inlineOpening.snapshot.queued_inputs).toEqual([]);
  expect(inlineOpening.items).toEqual([]);

  for (const [request_id, model_policy] of [
    ["fidelity-ghost", { model_id: "ghost" }],
    ["fidelity-level", { model_id: "one-run-basic", thinking_level: "high" }],
  ] as const) {
    const session_id = await openSession(request_id);
    expect(await client.submitSessionInput({ session_id, request_id, input, config: {
      ...base, subagents: [{ name: "worker", description: "Fixture", model_policy }],
    } })).toEqual({ status: "accepted", request_id });
    await until(async () => (await client.readSessionTimeline(session_id)).items.some(
      item => item.kind === "input.rejected" && item.request_id === request_id,
    ));
    const page = await client.readSessionTimeline(session_id);
    expect(page.items).toContainEqual(expect.objectContaining({
      kind: "input.rejected", request_id, error: expect.objectContaining({ code: "INVALID_CONFIG" }),
    }));
    expect(page.items.some(item => item.kind === "run")).toBe(false);
  }
}, 60_000);
