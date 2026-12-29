/** Fidelity red test: the product's REAL subagent definition with a pinned model (`model_config` in the definition
 *  front-matter) is assembled by the REAL buildEngineRequestConfig and adapted by the REAL facade. The frozen engine
 *  only reads a subagent's model through `model_policy` (catalog reference); an inline `model` is accepted and never
 *  consulted (measured: see sessions.next-config-fidelity.engine.test.ts). So the same-generation request must carry
 *  `model_policy` for a pinned child — never the legacy inline `model`. */
import Database from "better-sqlite3";
import express from "express";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import request from "supertest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "../db/schema";

const state = vi.hoisted(() => ({ db: null as unknown as Database.Database, client: null as unknown as { submitSessionInput: ReturnType<typeof vi.fn> },
  projectSubagents: [] as Array<Record<string, unknown>> }));
vi.mock("../db", () => ({ getDb: () => state.db }));
// Hand the assembler a pinned child directly (the product's definition shape after the scanner: `model_config` with the
// safe keys the UI boundary keeps). This isolates the ASSEMBLER → ADAPTER fidelity from file-scan fixture details.
vi.mock("../services/project-resources", async importOriginal => ({ ...await importOriginal<typeof import("../services/project-resources")>(),
  scanProjectResources: () => ({ rules: [], skills: [], mcps: [], subagents: state.projectSubagents }) }));
let root = "";
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-fidelity-route-"));
  vi.stubEnv("ANYWHERE_PRODUCT_DATA_ROOT", root); vi.stubEnv("ANYWHERE_GLOBAL_HOME", root); vi.stubEnv("HOME", root);
  state.db = new Database(":memory:"); state.db.exec(SCHEMA_SQL);
  state.projectSubagents = [{ name: "pinned", description: "pinned child", system_prompt: "Run the task.", tools: ["Read"], skills: [],
    model_config: { id: "m", provider: "openai", model: "sample", api_key: "fixture", thinking_level: "high", context_size: 200000 } }];
});
afterEach(async () => { state.db.close(); vi.unstubAllEnvs(); vi.resetModules(); fs.rmSync(root, { recursive: true, force: true }); });

/** Drive the REAL route with the given project subagent definitions; return the same-generation config the facade sent. */
async function chatThroughRoute(subagents: Array<Record<string, unknown>>, options: { mainDefinition?: Record<string, unknown>; mainThinking?: string; candidateId?: string } = {}) {
  state.projectSubagents = subagents;
  const { productConfig } = await import("../config"); productConfig.resourceSourceDeviceId = "local";
  const project = path.join(root, "project"); fs.mkdirSync(project, { recursive: true });
  state.db.prepare("INSERT INTO agents(id,name,description,is_default,created_at,updated_at) VALUES('agent_default','Main','Main',1,'now','now')").run();
  state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,project_path,created_at,updated_at) VALUES('s','agent_default','local-user',?,'now','now')").run(project);
  state.db.prepare("INSERT INTO providers(id,owner_user_id,name,provider_type,api_key,base_url,created_at,updated_at) VALUES('p','local-user','P','openai','fixture','https://fixture.example/v1','now','now')").run();
  if (options.mainDefinition) state.db.prepare("INSERT INTO models(id,owner_user_id,provider_id,model,api_format,definition,context_size,created_at,updated_at) VALUES('m','local-user','p','sample','responses',?,200000,'now','now')").run(JSON.stringify(options.mainDefinition));
  else state.db.prepare("INSERT INTO models(id,owner_user_id,provider_id,model,context_size,created_at,updated_at) VALUES('m','local-user','p','sample',200000,'now','now')").run();
  if (options.candidateId) state.db.prepare("INSERT INTO models(id,owner_user_id,provider_id,model,context_size,created_at,updated_at) VALUES(?,'local-user','p','sample',200000,'now','now')").run(options.candidateId);
  // The main agent's own level comes from the request (`thinking`), default "off" as the UI sends it.
  const mainThinking = options.mainThinking ?? "off";
  state.db.prepare("INSERT INTO devices(id,device_id,name,type,config,owner_user_id,created_at,updated_at) VALUES('d','local','Local','local',?,'local-user','now','now')").run(JSON.stringify({ root_path: root }));
  const { fixtureEngineServices } = await import("../../test-fixtures/engine-services");
  const { createEngineSessionContextMiddleware } = await import("./engine-session-context");
  const services = fixtureEngineServices(state.db, root);
  const engine = services.store.create({ owner_user_id: "local-user", name: "Fixture engine", kind: "builtin_local",
    endpoint: "http://127.0.0.1:18231", product_id: "fixture", product_auth_version: "1", product_key_version: "1",
    engine_api_version: "1", client_sdk_version: "1", endpoint_policy: "trusted_host_loopback", principal_scope: "user",
    engine_subject: "local-user", transport_key_revision: "1", private_key_pem: "resource-fixture" });
  services.store.bindSession({ owner_user_id: "local-user", product_session_id: "s", connection_id: engine.connection_id,
    product_id: engine.product_id, engine_session_id: "s", main_agent_id: "agent_default", binding_revision: "1" });
  state.client = { submitSessionInput: vi.fn().mockResolvedValue({ status: "accepted" }) };
  // Sealing is a transport concern (needs the engine's real public key); stub it like the sibling resource tests do.
  vi.spyOn(services.clients, "get").mockReturnValue(state.client as unknown as ReturnType<typeof services.clients.get>);
  vi.spyOn(services.keys, "seal").mockImplementation(async (_context: unknown, plaintext: string) => ({ $enc: `fixture:${plaintext}` }));
  const app = express(); app.use(express.json());
  app.use("/api/sessions", createEngineSessionContextMiddleware(() => services), (await import("./sessions")).default);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const result = await request(app).post("/api/sessions/chat").send({ session_id: "s", model_id: "m", content: "hi", thinking: mainThinking, workspaces: [{ id: "local", device_id: "local", path: project }], active_workspace_id: "local" });
    const sent = state.client.submitSessionInput.mock.calls[0]?.[0] as { config: Record<string, unknown> } | undefined;
    return { status: result.status, body: result.body, config: (sent?.config ?? {}) as Record<string, unknown> };
  } finally { warn.mockRestore(); }
}
type CatalogueEntry = { id: string; thinking_levels?: Array<{ id: string }>; api_key?: unknown };
type Child = { name: string; model_policy?: { model_id: string; thinking_level?: string } };
const pinned = (name: string, level: string, over: Record<string, unknown> = {}) => ({ name, description: "d", system_prompt: "s", tools: ["Read"], skills: [],
  model_config: { id: "m", provider: "openai", model: "sample", base_url: "https://fixture.example/v1", api_key: "fixture", thinking_level: level, context_size: 200000, ...over } });
const inherit = (name: string) => ({ name, description: "d", system_prompt: "s", tools: ["Read"], skills: [] });
const childrenOf = (config: Record<string, unknown>) => config.subagents as Child[];
const catalogueOf = (config: Record<string, unknown>) => config.models as CatalogueEntry[];

it("sends all three explicit model selection rules and the shared candidate range through chat", async () => {
  const { subagentsDir } = await import("../services/resource-paths");
  fs.mkdirSync(subagentsDir(), { recursive: true });
  for (const name of ["global-inherit", "global-fixed"]) {
    fs.writeFileSync(path.join(subagentsDir(), `${name}.md`), `---\nname: ${name}\ndescription: Fixture\n---\nRun the task.\n`);
  }
  const writeLegacy = state.db.prepare("INSERT INTO settings(owner_user_id,key,value,updated_at) VALUES ('local-user',?,?,'legacy')");
  writeLegacy.run("subagent_model:product/global-inherit", "null");
  writeLegacy.run("subagent_model:product/global-fixed", JSON.stringify({ model_id: "m", thinking: "off" }));
  const { parseSubagentMarkdown, serializeAnywhereSubagent } = await import("../services/subagents/adapters");
  const projectInherited = ["model: null", "model: $inherit"].map((declaration, index) => {
    const parsed = parseSubagentMarkdown({ sourceKind: "anywhere", raw: `---\nname: project-inherit-${index}\ndescription: Fixture\n${declaration}\n---\nRun the task.\n` });
    expect(parsed.diagnostics).toEqual([]);
    return parseSubagentMarkdown({ sourceKind: "anywhere", raw: serializeAnywhereSubagent(parsed.definition!) }).definition!;
  });
  const { status, config } = await chatThroughRoute([inherit("project-default"), pinned("project-fixed", "high"), ...projectInherited]);
  expect(status).toBe(200);
  const children = Object.fromEntries(childrenOf(config).map((child) => [child.name, child]));
  expect(children["project-default"]).toMatchObject({ model_policy: "automatic" });
  expect(children["global-inherit"]).toMatchObject({ model_policy: "inheritFixed" });
  for (const item of projectInherited) expect(children[item.name]).toMatchObject({ model_policy: "inheritFixed" });
  expect(children["project-fixed"]).toMatchObject({ model_policy: { model_id: "m", thinking_level: "high" } });
  expect(children["global-fixed"]).toMatchObject({ model_policy: { model_id: "m", thinking_level: "off" } });
  for (const child of Object.values(children)) {
    expect(child).not.toHaveProperty("model");
    expect(child).not.toHaveProperty("model_selection");
  }
  expect(config.agent).toMatchObject({ model_policy: { model_id: "m", thinking_level: "off" } });
  expect(config.subagent_model_ids).toEqual(["m"]);
  const { AnywhereClient } = await import("@anywhere-x/engine-sdk");
  const fetch = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
    const posted = JSON.parse(String(init?.body));
    expect(posted.config).toEqual(config);
    return Response.json({ status: "accepted", request_id: posted.request_id });
  });
  const sdk = new AnywhereClient({ baseUrl: "http://127.0.0.1:18231", auth: () => ({}), fetch });
  const submission = state.client.submitSessionInput.mock.calls[0][0] as Parameters<typeof sdk.submitSessionInput>[0];
  await expect(sdk.submitSessionInput(submission)).resolves.toMatchObject({ status: "accepted" });
  expect(fetch).toHaveBeenCalledTimes(1);
});

it("a fixed model is written 型号:档位; there is no default tier, and only an older tier-less definition inherits the parent tier", async () => {
  const { parseSubagentMarkdown } = await import("../services/subagents/adapters");
  const markdown = (name: string, fields: string) =>
    parseSubagentMarkdown({ sourceKind: "anywhere", raw: `---\nname: ${name}\ndescription: Fixture\n${fields}---\nRun the task.\n` });
  const options = { mainDefinition: { thinking: { supports_off: false, levels: [{ name: "low" }, { name: "high" }] } }, mainThinking: "high" };
  // The Markdown names the model the way a person reads it: model name, colon, tier. One field, no catalogue id.
  const named = ["sample:low", "sample:high"].map((reference, index) => {
    const parsed = markdown(`named-${index}`, `model: ${reference}\n`);
    expect(parsed.diagnostics).toEqual([]);
    return parsed.definition!;
  });
  // Written before the tier moved into the reference: the model is a catalogue id and the tier is inherited.
  const inherited = markdown("legacy-inherit", "model: m\nthinking_level: $inherit\n");
  expect(inherited.diagnostics).toEqual([]);
  const { status, config } = await chatThroughRoute([...named, inherited.definition!], options);
  expect(status).toBe(200);
  expect(childrenOf(config)).toMatchObject([
    { name: "named-0", model_policy: { model_id: "m", thinking_level: "low" } },
    { name: "named-1", model_policy: { model_id: "m", thinking_level: "high" } },
    { name: "legacy-inherit", model_policy: { model_id: "m", thinking_level: "high" } },
  ]);

});

it.each([
  // A model without any tier is not a choice: there is no default tier to fall back on.
  { what: "a tier-less model", fields: "model: m\n", code: "INVALID_ARGUMENT", reason: /must be written as 型号:档位; there is no default thinking tier/ },
  { what: "a tier the model does not have", fields: "model: sample:ultra\n", code: "MODEL_NOT_FOUND", reason: /the model "sample" has no thinking tier "ultra"; choose from: low, high/ },
  { what: "a model that is not in the catalogue", fields: "model: no-such-model:high\n", code: "MODEL_NOT_FOUND", reason: /matches no enabled model/ },
])("refuses $what in a definition instead of dispatching with it", async ({ fields, code, reason }) => {
  const { parseSubagentMarkdown } = await import("../services/subagents/adapters");
  const parsed = parseSubagentMarkdown({ sourceKind: "anywhere", raw: `---\nname: bad\ndescription: Fixture\n${fields}---\nRun the task.\n` });
  expect(parsed.diagnostics).toEqual([]);
  const { status, body } = await chatThroughRoute([parsed.definition!], {
    mainDefinition: { thinking: { supports_off: false, levels: [{ name: "low" }, { name: "high" }] } }, mainThinking: "high",
  });
  expect(status).toBe(400);
  expect(body.code).toBe(code);
  expect(String(body.error)).toMatch(reason);
});

it("same-generation request must express a pinned subagent model as model_policy (catalog reference), never as the legacy inline model", async () => {
  const { status, config } = await chatThroughRoute([pinned("pinned", "high")]);
  expect(status).toBe(200);
  const child = childrenOf(config).find(item => item.name === "pinned");
  expect(child, "the pinned child must reach the same-generation request").toBeDefined();
  // Legacy passthrough left an inline `model` (full definition) — the engine ignores it and the child silently
  // inherits the main model. The same-generation shape is `model_policy.model_id` ∈ catalogue.
  expect(child).not.toHaveProperty("model");
  expect(child!.model_policy).toEqual({ model_id: "m", thinking_level: "high" });
  expect(catalogueOf(config).map(m => m.id)).toContain("m");
  // A pinned thinking level must be a level the engine can select for THAT model in the catalogue.
  expect(catalogueOf(config).find(m => m.id === "m")?.thinking_levels?.some(l => l.id === "high")).toBe(true);
});

it("unions the thinking levels of the SAME model pinned at different levels into ONE catalogue identity", async () => {
  const { status, config } = await chatThroughRoute([pinned("low-child", "low"), pinned("high-child", "high")]);
  expect(status).toBe(200);
  expect(catalogueOf(config).map(m => m.id)).toEqual(["m"], "one catalogue identity per model id");
  // The main agent's own level ("off" from the request default) shares the same catalogue identity.
  expect(catalogueOf(config)[0].thinking_levels?.map(l => l.id).sort()).toEqual(["high", "low", "off"]);
  expect(childrenOf(config).find(c => c.name === "low-child")?.model_policy).toEqual({ model_id: "m", thinking_level: "low" });
  expect(childrenOf(config).find(c => c.name === "high-child")?.model_policy).toEqual({ model_id: "m", thinking_level: "high" });
});

it("keeps main and child identities distinct when a child pins a DIFFERENT model", async () => {
  const { status, config } = await chatThroughRoute([pinned("other-child", "high", { id: "m2", model: "other" })]);
  expect(status).toBe(200);
  expect(catalogueOf(config).map(m => m.id).sort()).toEqual(["m", "m2"]);
  expect((config.agent as { model_policy: { model_id: string } }).model_policy.model_id).toBe("m", "the main agent keeps its own model");
  expect(childrenOf(config)[0].model_policy).toEqual({ model_id: "m2", thinking_level: "high" });
});

it("REFUSES an incompatible definition that reuses an existing catalogue id (never overwrites a model identity)", async () => {
  // Same id "m" but a different base_url → a different model hiding behind the same identity.
  const { status, body } = await chatThroughRoute([pinned("impostor", "high", { base_url: "https://other.example/v1" })]);
  expect(status).toBe(400);
  expect((body as { code?: string }).code).toBe("INVALID_CONFIG");
  expect((body as { error?: string }).error).toMatch(/already declared with a different base_url/);
});

it("refuses a fixed inline definition whose ID conflicts with an account candidate on a different endpoint", async () => {
  const candidateId = "candidate";
  const { status, body } = await chatThroughRoute([pinned("conflicting-child", "high", {
    id: candidateId, base_url: "https://other.example/v1",
  })], { candidateId });
  expect(status).toBe(400);
  expect(body).toMatchObject({ code: "INVALID_CONFIG", error: expect.stringContaining("already declared with a different base_url") });
  expect(state.client.submitSessionInput).not.toHaveBeenCalled();
});

it("sends the automatic model policy without an inline model for an undeclared child", async () => {
  const { status, config } = await chatThroughRoute([inherit("automatic-child")]);
  expect(status).toBe(200);
  const child = childrenOf(config)[0];
  expect(child.model_policy).toBe("automatic");
  expect(child).not.toHaveProperty("model");
  expect(catalogueOf(config).length).toBe(1);
});

it("keeps EVERY vendor parameter of the selected level on the child's catalogue level, not only the effort keys (product authoritative: model extra_body ∪ level extra_body)", async () => {
  // The product merges model-level and level-level request bodies (resolveModelWire: def.extra_body ∪ level.extra_body,
  // level keys winning). A provider tier may carry anything: effort AND vendor knobs (top_k, service_tier, custom keys).
  const { status, config } = await chatThroughRoute([pinned("vendor-child", "high", { extra_body: {
    reasoning: { effort: "high" }, top_k: 40, service_tier: "priority", "vendor.beta": { flags: ["x"] } } })]);
  expect(status).toBe(200);
  // Same id as the main model → ONE catalogue identity; the child's level is a level of that identity.
  const entry = catalogueOf(config).find(m => m.id === "m")!;
  const level = (entry.thinking_levels as Array<{ id: string; extra_body?: Record<string, unknown> }>).find(l => l.id === "high")!;
  expect(level.extra_body).toEqual({ reasoning: { effort: "high" }, top_k: 40, service_tier: "priority", "vendor.beta": { flags: ["x"] } });
  // The main agent's own level ("off") is untouched and carries no vendor body.
  expect((entry.thinking_levels as Array<{ id: string; extra_body?: unknown }>).find(l => l.id === "off")?.extra_body).toBeUndefined();
});

it("keeps the model-level extra_body on a child that pins a DIFFERENT model (its own catalogue identity, top-level body intact)", async () => {
  const { status, config } = await chatThroughRoute([pinned("other-vendor-child", "high", { id: "m2", model: "other", extra_body: {
    reasoning: { effort: "high" }, top_p: 0.9 } })]);
  expect(status).toBe(200);
  const entry = catalogueOf(config).find(m => m.id === "m2")!;
  // Top-level body (model-level) AND the level body are both present on the child's own identity.
  expect(entry.extra_body).toEqual({ reasoning: { effort: "high" }, top_p: 0.9 });
  expect((entry.thinking_levels as Array<{ id: string; extra_body?: Record<string, unknown> }>)[0]).toMatchObject({ id: "high", extra_body: { reasoning: { effort: "high" }, top_p: 0.9 } });
});

it("same id, main level carries a level-specific key the child's level lacks: the child's level must NOT inherit it (engine derived_model merges model-level body under the level)", async () => {
  // Product authoritative: the main agent's request body = merge(model.extra_body, mainLevel.extra_body). The engine's
  // derived_model does the SAME merge at the catalogue level (model.extra_body ∪ level.extra_body, level keys winning).
  // If the adapter publishes the main agent's ALREADY-MERGED body as the shared catalogue entry's model-level body, then
  // a child level that never declared `top_k` inherits it from the main agent's level — cross-level contamination.
  const mainDefinition = { thinking: { supports_off: true, levels: [{ name: "medium", extra_body: { reasoning: { effort: "medium" }, top_k: 40 } }] } };
  const { status, config } = await chatThroughRoute([pinned("child-high", "high", { api_format: "responses", extra_body: { reasoning: { effort: "high" }, service_tier: "priority" } })],
    { mainDefinition, mainThinking: "medium" });
  expect(status).toBe(200);
  const entry = catalogueOf(config).find(m => m.id === "m")!;
  const levels = entry.thinking_levels as Array<{ id: string; extra_body?: Record<string, unknown> }>;
  const high = levels.find(l => l.id === "high")!;
  const medium = levels.find(l => l.id === "medium")!;
  // The child's own level body is intact (vendor keys included).
  expect(high.extra_body).toEqual({ reasoning: { effort: "high" }, service_tier: "priority" });
  // No adapter bookkeeping leaks into the catalogue (the engine's closed() would refuse it).
  expect(entry).not.toHaveProperty("declaredBodies");
  // The main agent's level-specific key stays on ITS level only.
  expect(medium.extra_body).toMatchObject({ top_k: 40 });
  // The shared catalogue entry's MODEL-LEVEL body must not carry either level's specific keys — otherwise the engine's
  // derived_model union re-introduces them into every level (child inherits top_k; main inherits service_tier).
  const topLevel = (entry.extra_body ?? {}) as Record<string, unknown>;
  expect(topLevel).not.toHaveProperty("top_k");
  expect(topLevel).not.toHaveProperty("service_tier");
});

it("same id: a genuine MODEL-LEVEL body (declared on the model, not on a level) still applies to every level (engine union)", async () => {
  // Model-level `extra_body` lives on the definition itself; resolveModelWire merges it under every level. The adapter
  // must keep it as the catalogue entry's top-level body so the engine's union re-applies it to main AND child.
  // A REAL selection-source child (buildModelConfigFromModelId) also merges the model-level body under its level,
  // so the model-level key appears in EVERY declaration → the adapter's intersection keeps it as the entry body.
  const mainDefinition = { extra_body: { vendor_model_option: true }, thinking: { supports_off: true, levels: [{ name: "medium" }] } };
  const { status, config } = await chatThroughRoute([pinned("child-high-2", "high", { api_format: "responses", extra_body: { vendor_model_option: true, reasoning: { effort: "high" } } })],
    { mainDefinition, mainThinking: "medium" });
  expect(status).toBe(200);
  const entry = catalogueOf(config).find(m => m.id === "m")!;
  expect((entry.extra_body as Record<string, unknown> | undefined)?.vendor_model_option).toBe(true);
});

it("MIXED off/level: a model-level key survives when the main agent runs 'off' (no level body) — no intersection inference", async () => {
  // Intersection inference lost this: main(off) body ∩ child(high) body = {} → the model-level key vanished.
  const mainDefinition = { extra_body: { vendor_opt: true }, thinking: { supports_off: true, levels: [{ name: "high", extra_body: { reasoning: { effort: "high" } } }] } };
  const mixed = await chatThroughRoute([pinned("child-mixed", "high", { api_format: "responses", extra_body: { vendor_opt: true, reasoning: { effort: "high" } } })],
    { mainDefinition, mainThinking: "off" });
  if (mixed.status !== 200) console.log("[mixed] " + mixed.status + " " + JSON.stringify(mixed.body).slice(0, 300));
  const { status, config } = mixed;
  expect(status).toBe(200);
  const entry = catalogueOf(config).find(m => m.id === "m")!;
  const levels = entry.thinking_levels as Array<{ id: string; extra_body?: Record<string, unknown> }>;
  // Model-level key is the entry body (engine union re-applies it to 'off' AND 'high').
  expect(entry.extra_body).toEqual({ vendor_opt: true });
  expect(levels.find(l => l.id === "high")?.extra_body).toEqual({ reasoning: { effort: "high" } });
  expect(levels.find(l => l.id === "off")?.extra_body).toBeUndefined();
});

it("OVERLAPPING key: two levels that each declare the same key do NOT make it model-level (a third level must not inherit it)", async () => {
  // Intersection inference got this wrong: medium.top_k == high.top_k → "model-level" → 'off' inherited top_k.
  const mainDefinition = { thinking: { supports_off: true, levels: [
    { name: "medium", extra_body: { top_k: 40, reasoning: { effort: "medium" } } },
    { name: "high", extra_body: { top_k: 40, reasoning: { effort: "high" } } }] } };
  const { status, config } = await chatThroughRoute([pinned("child-overlap", "high", { api_format: "responses", extra_body: { top_k: 40, reasoning: { effort: "high" } } })],
    { mainDefinition, mainThinking: "medium" });
  expect(status).toBe(200);
  const entry = catalogueOf(config).find(m => m.id === "m")!;
  const levels = entry.thinking_levels as Array<{ id: string; extra_body?: Record<string, unknown> }>;
  expect(entry.extra_body ?? {}).toEqual({});
  expect(levels.find(l => l.id === "off")?.extra_body).toBeUndefined();
  expect(levels.find(l => l.id === "medium")?.extra_body?.top_k).toBe(40);
  expect(levels.find(l => l.id === "high")?.extra_body?.top_k).toBe(40);
});

it("REFUSES two declarations of the same id+level whose bodies differ (never merges two definitions into one identity)", async () => {
  const mainDefinition = { thinking: { supports_off: true, levels: [{ name: "high", extra_body: { reasoning: { effort: "high" } } }] } };
  const { status, body } = await chatThroughRoute([pinned("child-conflict", "high", { api_format: "responses", extra_body: { reasoning: { effort: "low" } } })],
    { mainDefinition, mainThinking: "high" });
  expect(status).toBe(400);
  expect(body).toMatchObject({ code: "INVALID_CONFIG" });
  expect(String(body.error)).toMatch(/level high is declared with two different request bodies/);
});

it("legacy wire unchanged: the symbol side channel never serialises and never reaches the legacy model's enumerable keys", async () => {
  const mainDefinition = { extra_body: { vendor_opt: true }, thinking: { supports_off: true, levels: [{ name: "medium", extra_body: { reasoning: { effort: "medium" } } }] } };
  const { status, config } = await chatThroughRoute([], { mainDefinition, mainThinking: "medium" });
  expect(status).toBe(200);
  const entry = catalogueOf(config).find(m => m.id === "m")!;
  // No symbol/no bookkeeping key on the catalogue entry the engine receives.
  expect(Object.getOwnPropertySymbols(entry)).toEqual([]);
  expect(Object.keys(entry)).not.toContain("declaredBodies");
  expect(JSON.parse(JSON.stringify(entry))).toEqual(entry);
});

it("keeps the sealed envelope opaque on the child's catalogue entry (never re-wrapped or decoded)", async () => {
  const { config } = await chatThroughRoute([pinned("sealed-child", "high")]);
  const entry = catalogueOf(config).find(m => m.id === "m")!;
  expect(entry.api_key).toMatchObject({ $enc: expect.stringMatching(/^fixture:/) });
  expect(Object.keys(entry.api_key as object)).toEqual(["$enc"]);
});
