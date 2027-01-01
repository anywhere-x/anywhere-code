/**
 * PRODUCT PATH acceptance: the fixed-model subagent reaches the engine through the REAL product /chat route —
 * parseSubagentMarkdown → assembleRequest → toNextInputConfig (adapter →
 * `model_policy` + catalogue entry) → real SDK → real engine → the child Run's REAL outbound HTTP.
 * Nothing here is a hand-written SDK payload: the only inputs are the product DB rows and the project subagent
 * definition; every wire byte is produced by the product code under test and read back by the loopback fixture.
 *
 * Mirrors the engine's own `catalogue_dispatch_sends_the_selected_model_and_thinking_level`, but through the product.
 */
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { productCommand } from "../../test-fixtures/product-command";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { buildProductToolsMcp, PRODUCT_TOOLS_MCP_NAME } from "../services/product-tools";
import Database from "better-sqlite3";
import express from "express";
import type { Server } from "node:http";
import { join } from "node:path";
import request from "supertest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { fixtureEngineServices } from "../../test-fixtures/engine-services";
import { startRustConversationFixture } from "../../test-fixtures/rust-backend";
import { startLoopbackModel, type LoopbackModelFixture, type TurnScript } from "../../test-fixtures/loopback-model";
import { installEngineBackendServicesForTests } from "../services/engine/backend-context";
import { parseSubagentMarkdown } from "../services/subagents/adapters";
import { createEngineSessionContextMiddleware } from "./engine-session-context";
import { SCHEMA_SQL } from "../db/schema";
import type { ProjectResources } from "../services/project-resource-types";

const state = vi.hoisted(() => ({ db: null as unknown as Database.Database, engineUrl: "", callbackBase: "",
  auditTool: false, projectSubagents: [] as ProjectResources["subagents"], projectSkills: [] as ProjectResources["skills"] }));
vi.mock("../db", () => ({ getDb: () => state.db }));
vi.mock("../config", async importActual => {
  const actual = await importActual<typeof import("../config")>();
  return { ...actual, productConfig: { ...actual.productConfig, get engineUrl() { return state.engineUrl; }, get hookCallbackBase() { return state.callbackBase; } } };
});
vi.mock("../services/resource-service", () => ({ buildGlobalNamedSkills: () => [], buildGlobalMcps: () => state.auditTool ? [{ name: "fixture", transport: "http", url: `${state.callbackBase}/fixture-mcp` }] : [], buildGlobalSubagents: () => [], buildGlobalRules: () => [], createSubagentResourceResolver: () => ({ resolveSkill: () => undefined, resolveMcp: () => undefined }), listMcp: () => [], listSkills: () => [], listSubagents: () => [] }));
// The pinned child comes in as a PROJECT subagent definition (the product's own definition shape after the scanner).
vi.mock("../services/project-resources", async importOriginal => ({ ...await importOriginal<typeof import("../services/project-resources")>(),
  scanProjectResources: () => ({ rules: [], skills: state.projectSkills, mcps: [], subagents: state.projectSubagents }) }));
import sessionsRouter from "./sessions";
import timelineRouter from "./timeline";
import productToolsRouter from "./product-tools";

const PARENT_WIRE = "product-parent-wire", CHILD_WIRE = "product-child-wire";
const EXPLICIT_WIRE = "product-explicit-wire";
const CHILD_RESULT = "product child review complete (fixture)";
const SKILL_INDEX_ITEM = '<skill name="fixture-guide">Product fixture guide</skill>';
const CHILD_TASK = "Report the synthetic review result.";
let fixture: Awaited<ReturnType<typeof startRustConversationFixture>> | undefined;
let loopback: LoopbackModelFixture;
let app: express.Express;
let callbackServer: Server | undefined;
let childTurn: TurnScript;
let dispatch: NonNullable<TurnScript["tool"]>;

beforeEach(async () => {
  // The engine names the definition to dispatch through `template`; `name` is the child's own optional agent name.
  dispatch = { call_id: "p0-dispatch", name: "DispatchSubagent",
    arguments: { template: "explore", task_title: "P0 product review", task: CHILD_TASK } };
  state.auditTool = false;
  childTurn = { text: CHILD_RESULT };
  loopback = await startLoopbackModel({
    [PARENT_WIRE]: [
      { tool: dispatch },
      { text: "parent collected the child result" }, { text: "parent read the child result" }, { text: "parent done" },
    ],
    [CHILD_WIRE]: [childTurn, { text: CHILD_RESULT }],
    [EXPLICIT_WIRE]: [{ text: CHILD_RESULT }],
  });
  fixture = await startRustConversationFixture("product-path", { startModel: async () => loopback });
  state.engineUrl = fixture.engineBase;
  state.db = new Database(":memory:"); state.db.exec(SCHEMA_SQL);
  const services = fixtureEngineServices(state.db, fixture.deviceRoot);
  installEngineBackendServicesForTests(services);
  const principal = { owner_user_id: "local-user", authentication_mode: "trusted_local_single_user", principal_epoch: "1" } as const;
  const { registerProduct } = await import("@anywhere-x/engine-sdk");
  const registered = await registerProduct({ baseUrl: fixture.engineBase, name: "isolated-product-path" });
  const connection = await services.directory.ensureBuiltin(principal, { name: "Fixture Engine", endpoint: fixture.engineBase, product_id: registered.product_id, private_key_pem: registered.private_key_pem });
  const context = services.resolver.resolveForNewSession(principal, { connection_id: connection.connection_id, window_id: "fixture", selection_revision: "1", request_id: "fixture" });
  void context;
  // Distinct wire model names and context windows expose both the definition
  // choice and the model explicitly selected by DispatchSubagent.
  const providerId = "provider";
  state.db.prepare("INSERT INTO providers(id,owner_user_id,name,provider_type,base_url,api_key,enabled,created_at,updated_at) VALUES(?, 'local-user','fixture','openai',?,'fixture-only',1,'now','now')").run(providerId, loopback.baseUrl);
  // `definition` is a closed set validated by the product (MODEL_CONFIG_INVALID on unknown fields). The product's
  // own tier→wire mapping (resources_local.model-policy.test.ts:37): a named level carries extra_body.reasoning.effort.
  // Only the parent model declares vendor_ranking, even when the child uses the same tier name.
  // Engine derived_model unions entry.extra_body with level.extra_body, so if the adapter published the main agent's
  // merged body as the shared entry body the child would inherit vendor_ranking (cross-level contamination).
  // (`top_k` itself is an engine-owned request-body key the product refuses in extra_body; vendor_ranking is a
  // free-form vendor key, which is exactly the case the product's closed BODY set does not cover.)
  // A level's wire is a closed shape {parameters, extra_body, extra_headers, response_header_forwarding} — the
  // vendor key lives INSIDE extra_body (that is where resolveModelWire merges it under the model).

  const insertModel = (id: string, wire: string, levels: string[], context: number) => state.db.prepare("INSERT INTO models(id,owner_user_id,provider_id,model,api_format,definition,context_size,created_at,updated_at) VALUES(?,'local-user',?,?, 'responses', ?,?,'now','now')")
    .run(id, providerId, wire, JSON.stringify({
      thinking: { supports_off: false, levels: levels.map(name => ({
        name,
        extra_body: { reasoning: { effort: name }, ...(id === "model-main" ? { vendor_ranking: { k: 40 } } : {}) },
      })) },
      ...(id === "model-child" ? { usage_notes: "Review the fixture report" } : {}),
    }), context);
  insertModel("model-main", PARENT_WIRE, ["medium"], 128000);
  insertModel("model-child", CHILD_WIRE, ["high", "medium"], 64000);
  insertModel("model-explicit", EXPLICIT_WIRE, ["low"], 32000);
  state.db.prepare("INSERT INTO agents(id,owner_user_id,name,tool_ids,context_config,limit_config,is_default,created_at,updated_at) VALUES('agent_default','local-user','fixture',?,'{}','{}',1,'now','now')").run(JSON.stringify(["DispatchSubagent", "Read", "Skill"]));
  state.db.prepare("INSERT INTO devices(id,owner_user_id,device_id,name,type,config,enabled,created_at,updated_at) VALUES('device','local-user','fixture-device','fixture','local',?,1,'now','now')").run(JSON.stringify({ root_path: fixture.deviceRoot }));
  state.projectSkills = [{ name: "fixture-guide", description: "Product fixture guide",
    location: { deviceId: "fixture-device", path: join(fixture.deviceRoot, "fixture-guide") } },
  { name: "excluded-guide", description: "Skill from an absent Device",
    location: { deviceId: "fixture-absent", path: join(fixture.deviceRoot, "excluded-guide") } }];
  // A session created the PRODUCT way (POST /create through the real route) and bound like rollback.engine does.
  app = express();
  app.use(express.json());
  app.use("/api/product-tools/mcp", productToolsRouter);
  // A separate external operation exercises child approvals without granting it product controls.
  app.post("/fixture-mcp", (req, res) => {
    const { id, method } = req.body;
    if (method === "notifications/initialized") { res.sendStatus(202); return; }
    const result = method === "initialize"
      ? { protocolVersion: req.body.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" } }
      : { tools: [{ name: "review", description: "Review fixture", inputSchema: { type: "object", properties: {} } }] };
    res.json({ jsonrpc: "2.0", id, result });
  });
  app.use("/api/sessions", createEngineSessionContextMiddleware(() => services), sessionsRouter, timelineRouter);
  await new Promise<void>((resolve, reject) => {
    callbackServer = app.listen(0, "127.0.0.1", resolve).once("error", reject);
  });
  const address = callbackServer?.address();
  if (!address || typeof address === "string") throw new Error("expected an isolated product callback address");
  state.callbackBase = `http://127.0.0.1:${address.port}`;
  const created = await request(app).post("/api/sessions/create").send({ connection_id: connection.connection_id, window_id: "w", selection_revision: "1", request_id: "product-path-create", workspaces: [] }).expect(200);
  const sid = (created.body as { id: string }).id;
  state.db.prepare("INSERT OR IGNORE INTO sessions(id,agent_id,owner_user_id,title,created_at,updated_at) VALUES(?,'agent_default','local-user','fixture','now','now')").run(sid);
  // The engine session created by /create is bound under its own engine id; bind the product id to the SAME id so
  // the raw SDK read below addresses one session (same pattern as sessions.rollback.engine).
  (state as unknown as { sid: string; services: typeof services }).sid = sid;
  (state as unknown as { services: typeof services }).services = services;
}, 40_000);
afterEach(async () => {
  try { await fixture?.close(); }
  finally {
    callbackServer?.closeAllConnections();
    if (callbackServer) await new Promise<void>(resolve => callbackServer!.close(() => resolve()));
    await loopback?.close();
    state.db?.close();
    vi.unstubAllGlobals();
  }
});

async function submitDefinition(declaration: string, requireApproval = false) {
  const parsed = parseSubagentMarkdown({
    sourceKind: "anywhere",
    raw: `---\nname: explore\ndescription: Read the synthetic task\n${declaration}---\nReport.\n`,
  });
  expect(parsed.diagnostics).toEqual([]);
  expect(parsed.definition).toBeDefined();
  state.projectSubagents = [parsed.definition!];
  const sid = (state as unknown as { sid: string }).sid;
  await request(app).post("/api/sessions/chat").send({
    session_id: sid, request_id: "product-path-chat", content: "run the review", model_id: "model-main", thinking: "medium",
    workspaces: [{ id: "fixture-workspace", device_id: "fixture-device", path: fixture!.deviceRoot }], active_workspace_id: "fixture-workspace",
    permission: { preset: "full_access", name: "n", ...(requireApproval ? { rules: [{ tools: "fixture.review", agents: "subagent", decision: "ask" }] } : {}), paths: { write: { allow: ["/tmp"], deny: [] }, read: { deny: [] } }, device_paths: {} },
  }).expect(200);
  return sid;
}

function submittedDefinition() {
  const db = new Database(join(fixture!.root, "engine", "engine.db"), { readonly: true, fileMustExist: true });
  try {
    const row = db.prepare(`SELECT json_extract(config, '$.subagents[0]') AS definition
      FROM view_agent WHERE parent_agent_id IS NULL AND config_request_id = 'product-path-chat'`)
      .get() as { definition: string };
    return JSON.parse(row.definition) as Record<string, unknown>;
  } finally {
    db.close();
  }
}

// `excluded`: with a pure-exclusion `tools` (TL-37) the child gets its ROLE's full built-in set minus that name,
// not the parent's selection minus it. The parent holds only Read + Skill, so the child must still see more than
// those two — which is what tells exclusion apart from inheritance.
function expectInheritedResources(child: LoopbackModelFixture["requests"][number], excluded?: string) {
  const system = (child.input as Array<{ role: string; content: unknown }>)
    .filter(item => item.role === "system").map(item => item.content).join("\n");
  expect(system).toContain(SKILL_INDEX_ITEM);
  expect(system).not.toContain("excluded-guide");
  const names = (child.body.tools as Array<{ name: string }>).map(tool => tool.name);
  if (excluded === undefined) {
    // An undeclared `tools` inherits the PARENT's effective built-in selection (this fixture: Read + Skill).
    expect([...names].sort()).toEqual(["Read", "Skill"]);
    return;
  }
  expect(names).not.toContain(excluded);
  expect(names).toContain("Read");
  expect(names).toContain("Skill");
  expect(names.length).toBeGreaterThan(2);
}

it.each([
  { form: "omitted", declaration: "", mode: "automatic", picked: "model-main:medium" },
  { form: "explicit inheritance", declaration: "tools: $inherit\nskills: $inherit\nmodel: $inherit\nthinking_level: $inherit\n", mode: "inheritFixed", picked: "" },
  { form: "explicit null", declaration: "model: null\n", mode: "inheritFixed", picked: "" },
])("uses the parent's model and thinking with $form", async ({ declaration, mode, picked }) => {
  if (picked) dispatch.arguments.model = picked;
  await submitDefinition(declaration);
  const child = await vi.waitFor(() => {
    const child = loopback.requests.find(turn => (turn.input as Array<{ role: string; content: unknown }>)
      .some(item => item.role === "user" && typeof item.content === "string" && item.content.endsWith(`>${CHILD_TASK}</user>`)));
    expect(child).toBeDefined();
    return child!;
  }, { timeout: 8000, interval: 50 });
  expect(child).toMatchObject({ model: PARENT_WIRE, effort: "medium" });
  expectInheritedResources(child);

  const definition = submittedDefinition();
  expect(definition).toHaveProperty("model_policy", mode);
  expect(definition).not.toHaveProperty("model_selection");
  expect(definition).not.toHaveProperty("tools");
  // TL-37: the removed key is never delivered; the product service is withheld from the child as a service (TL-38).
  expect(definition).not.toHaveProperty("disabled_tools");
  expect(definition.mcps).not.toContain(PRODUCT_TOOLS_MCP_NAME);
  expect(definition.skills).toEqual([{ name: "fixture-guide", description: "Product fixture guide",
    device: "fixture-device", path: process.platform === "win32" ? join(fixture!.deviceRoot, "fixture-guide").replaceAll("\\", "/") : join(fixture!.deviceRoot, "fixture-guide") }]);
}, 120_000);

it.each([
  // The Markdown names the model as a person reads it — `型号:档位` — and the product resolves it to the catalogue identity.
  { declaration: `model: ${CHILD_WIRE}:high\ntools: ["!Bash"]\n`, tier: "high", wire: CHILD_WIRE, modelId: "model-child", expectedWindow: 64000, selection: "", mode: "fixed", tools: ["!Bash"] },
  { declaration: `model: ${CHILD_WIRE}:high\n`, tier: "high", wire: CHILD_WIRE, modelId: "model-child", expectedWindow: 64000, selection: "", mode: "fixed" },
  { declaration: `model: ${CHILD_WIRE}:medium\n`, tier: "medium", wire: CHILD_WIRE, modelId: "model-child", expectedWindow: 64000, selection: "", mode: "fixed" },
  // An older spelling: the catalogue id in `model`, the tier inherited from the main agent.
  { declaration: "model: model-child\nthinking_level: $inherit\n", tier: "medium", wire: CHILD_WIRE, modelId: "model-child", expectedWindow: 64000, selection: "", mode: "fixed" },
  { declaration: "", tier: "low", wire: EXPLICIT_WIRE, modelId: "model-explicit", expectedWindow: 32000, selection: "model-explicit:low", mode: "automatic" },
  { declaration: `model: ${CHILD_WIRE}:high\ntools: ["!Edit"]\n`, tier: "high", wire: CHILD_WIRE, modelId: "model-child", expectedWindow: 64000, selection: "", mode: "fixed", tools: ["!Write"] },
])("uses $wire at tier $tier in $mode mode and delivers one result to the parent", async ({ declaration, tier, wire, modelId, expectedWindow, selection, mode, tools }) => {
  if (selection) dispatch.arguments.model = selection;
  const since = loopback.requests.length;
  const sid = await submitDefinition(declaration);
  const services = (state as unknown as { services: ReturnType<typeof fixtureEngineServices> }).services;
  const parent = await loopback.requestFor(PARENT_WIRE, since);
  expect(parent.effort).toBe("medium");
  const modelNotice = (parent.input as Array<{ content: unknown }>).map(item => item.content)
    .find(content => typeof content === "string" && content.startsWith('<system-reminder kind="model_init"'));
  expect(modelNotice).toEqual(expect.stringContaining("### Available models for subagents"));
  expect(modelNotice).toEqual(expect.stringContaining(CHILD_WIRE));
  expect(modelNotice).toEqual(expect.stringContaining("Review the fixture report"));
  // CF-19: an entry whose display name no other selectable entry carries is listed under its
  // display name and its `display-name:level-id` combinations; the catalogue id is shown only
  // when the display name is shared. Every display name here is unique, so the directory names
  // the model this case ends up on as `<wire>:<tier>`, never as a catalogue id such as
  // `model-child:high`.
  expect(modelNotice).toEqual(expect.stringContaining(`${wire}:${tier}`));
  const child = await loopback.requestFor(wire, since);
  // Check the child model and tier in the actual outgoing request.
  expect(child.model).toBe(wire);
  expect(child.effort).toBe(tier);
  const childToolNames = (child.body.tools as Array<{ name: string }>).map(tool => tool.name);
  const definition = submittedDefinition();
  expect(definition).not.toHaveProperty("model_selection");
  expect(definition).not.toHaveProperty("disabled_tools");
  if (tools) expect(definition.tools).toEqual(tools);
  else expect(definition).not.toHaveProperty("tools");
  // TL-38: the child inherits the session's services except the product MCP, which belongs to mains only.
  expect(definition.mcps).not.toContain(PRODUCT_TOOLS_MCP_NAME);
  // The whole product service is withheld from the child: not one of its tools reaches the child's model request.
  expect(childToolNames.filter(name => name.startsWith(`${PRODUCT_TOOLS_MCP_NAME}__`))).toEqual([]);
  if (mode === "fixed") expect(definition.model_policy).toEqual({ model_id: modelId, thinking_level: tier });
  else expect(definition.model_policy).toBe(mode);
  if (tools) {
    expectInheritedResources(child, tools[0].slice(1));
  } else expectInheritedResources(child);
  for (const turn of [parent, child]) {
    const sections = (turn.input as Array<{ role: string; content: unknown }>).filter(item => item.role === "system");
    expect(sections.map(item => item.content).join("\n"), `${turn.model} system prompt`).toContain(SKILL_INDEX_ITEM);
  }
  // The parent's vendor options are scoped to its model.
  // The engine flattens a level's extra_body into the request body's TOP level (measured: no nested extra_body key).
  const parentBody = parent.body as Record<string, unknown>; const childBody = child.body as Record<string, unknown>;
  expect(parentBody.vendor_ranking).toEqual({ k: 40 });
  expect(parentBody.tools).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: "anywhere-app__use" }),
  ]));
  expect(childBody.vendor_ranking).toBeUndefined();
  expect(childBody.reasoning).toEqual({ effort: tier });
  expect(childBody.tools).toEqual(expect.arrayContaining([
    expect.objectContaining({ name: "Read" }),
    expect.objectContaining({ name: "Skill" }),
  ]));
  expect(childBody.tools).not.toEqual(expect.arrayContaining([
    expect.objectContaining({ name: "DispatchSubagent" }),
  ]));
  console.log(`[product-path] wire parent.vendor_ranking=${JSON.stringify(parentBody.vendor_ranking)} child.vendor_ranking=${JSON.stringify(childBody.vendor_ranking ?? null)} → contamination blocked`);
  const context = services.resolver.resolveForSession(
    { owner_user_id: "local-user", authentication_mode: "trusted_local_single_user", principal_epoch: "1" },
    { product_session_id: sid, request_id: "observation-restore" },
  );
  if (context.target.scope !== "agent_session") throw new Error("expected the bound product session");
  const raw = services.clients.get(context);
  const engineId = context.target.engine_session_id;
  let completedChild: { agent_id: string; run_id: string | null } | undefined;
  await vi.waitFor(async () => {
    const opening = await raw.readSessionTimeline(engineId);
    completedChild = opening.snapshot.subagents.find(child => child.last_outcome === "completed");
    expect(completedChild?.run_id).toEqual(expect.any(String));
  }, { timeout: 8000, interval: 50 });
  if (!completedChild?.run_id) throw new Error("expected a completed child in the main observation directory");
  const { agent_id: childId, run_id: childRunId } = completedChild;
  const detailPanel = await request(app).get("/api/sessions/context_detail").query({ session_id: sid, agent_id: childId }).expect(200);
  expect(detailPanel.body.agent_id).toBe(childId);
  // The read surface shows exactly the tools the child's own model request carried: the inherited selection, or the
  // role's set minus an exclusion (TL-37) — never the main agent's full tool list.
  expect(detailPanel.body.wire.request.tools.map((tool: { name: string }) => tool.name).sort())
    .toEqual([...childToolNames].sort());
  const childIndex = loopback.requests.findIndex((r, i) => i >= since && r.model === wire);
  // Wait for the parent's NEXT request after the child answered — that is the one that must carry the child result.
  let parentCarriers: LoopbackModelFixture["requests"] = [];
  for (let i = 0; i < 80 && !parentCarriers.some(r => JSON.stringify(r.input ?? "").includes(CHILD_RESULT)); i++) {
    parentCarriers = loopback.requests.slice(childIndex + 1).filter(r => r.model === PARENT_WIRE);
    if (!parentCarriers.some(r => JSON.stringify(r.input ?? "").includes(CHILD_RESULT))) await new Promise(r => setTimeout(r, 100));
  }
  const carriers = parentCarriers.filter(r => JSON.stringify(r.input ?? "").includes(CHILD_RESULT));
  // A child result may start a new parent Run. Its tools are still unresolved until that
  // Run has prepared its own catalogue. Read after the fixture receives the parent request.
  const parentOverview = await request(app).get("/api/sessions/context_overview").query({ session_id: sid }).expect(200);
  expect(parentOverview.body).toMatchObject({ session_id: sid, projection_status: "available",
    mounts: { is_main: true, agent_label: "fixture", subagents: [expect.objectContaining({ name: "explore" })] } });
  expect(parentOverview.body.mounts.mcps).toContainEqual(expect.objectContaining({
    name: PRODUCT_TOOLS_MCP_NAME, transport: "http", status: "ok",
    tools: expect.arrayContaining([expect.objectContaining({ name: "use", input_schema: expect.any(Object) })]),
  }));
  const overview = await request(app).get("/api/sessions/context_overview").query({ session_id: sid, agent_id: childId }).expect(200);
  expect(overview.body).toMatchObject({ session_id: sid, agent_id: childId, main_agent_id: parentOverview.body.agent_id,
    mounts: { is_main: false, agent_name: "explore", mcps: [], subagents: [],
      skills: [expect.objectContaining({ name: "fixture-guide", device: "fixture-device" })] } });
  expect(overview.body.mounts.builtins.map((item: { name: string }) => item.name).sort()).toEqual([...childToolNames].sort());
  expect(overview.body.mounts.permission.paths.write.allow).toEqual(["/tmp"]);
  expect(overview.text).not.toContain("fixture-only");
  const opening = await request(app).post("/api/sessions/timeline/read")
    .send({ session_id: sid, agent_id: childId, limit: 1 }).expect(200);
  expect(opening.body.snapshot).toMatchObject({
    session_id: sid,
    agent_id: childId,
    agents: [expect.objectContaining({ agent_id: childId, last_outcome: "completed",
      model: expect.objectContaining({ id: modelId, thinking_level: tier }) })],
  });
  expect(opening.body.snapshot.main_agent_id).not.toBe(childId);
  expect(opening.body.items).toEqual([
    expect.objectContaining({ agent_id: childId, run_id: childRunId, kind: "run" }),
    expect.objectContaining({ agent_id: childId, run_id: childRunId, kind: "input" }),
    expect.objectContaining({ agent_id: childId, run_id: childRunId, kind: "assistant_message", text: CHILD_RESULT }),
  ]);
  const detail = await request(app).post("/api/sessions/timeline/read")
    .send({ session_id: sid, agent_id: childId, run_id: childRunId }).expect(200);
  expect(detail.body.run).toMatchObject({ agent_id: childId, run_id: childRunId, outcome: "completed" });
  expect(detail.body.items).toEqual(expect.arrayContaining([
    expect.objectContaining({ agent_id: childId, kind: "assistant_message", text: CHILD_RESULT }),
  ]));
  await request(app).post("/api/sessions/timeline/read")
    .send({ session_id: sid, run_id: childRunId }).expect(400);
  expect(carriers.length).toBe(1);
  expect(carriers[0].text ?? JSON.stringify(carriers[0].input ?? "")).toContain("subagent_result");

  const facts = new Database(join(fixture!.root, "engine", "engine.db"), { readonly: true, fileMustExist: true });
  try {
    const window = facts.prepare("SELECT json_extract(config, '$.context.window') AS tokens FROM view_agent WHERE agent_id = ?")
      .get(childId);
    expect(window).toEqual({ tokens: expectedWindow });
  } finally {
    facts.close();
  }

  expect(opening.body.before).toBeNull();
  await raw.archiveSessionNext({
    session_id: engineId, request_id: "observation-archive", close_active: true,
  });
  await raw.restoreSession({ session_id: engineId, request_id: "observation-restore" });
  const staleSubscription = await request(app).post("/api/sessions/updates/subscribe")
    .send({ session_id: sid, agent_id: childId, observation_cursor: opening.body.observation_cursor })
    .expect("Content-Type", /text\/event-stream/).expect(200);
  expect(staleSubscription.text).toBe('event: reset\ndata: {"reason":"history_changed"}\n\n');
  const restored = await request(app).post("/api/sessions/timeline/read")
    .send({ session_id: sid, agent_id: childId, run_id: childRunId }).expect(200);
  expect(restored.body).toEqual(detail.body);
}, 120_000);

it.each(["approval", "interrupt"])("APP tools discover child approvals while the owning session retains stop control (%s)", async action => {
  const kind = "approval";
  state.auditTool = true;
  childTurn.tool = { call_id: "child-review", name: "fixture__review", arguments: {} };
  delete childTurn.text;
  const sid = await submitDefinition(`model: ${CHILD_WIRE}:high\n`, true);
  const { services } = state as unknown as { services: ReturnType<typeof fixtureEngineServices> };
  const binding = services.store.session("local-user", sid)!;
  const principal = { owner_user_id: "local-user", authentication_mode: "trusted_local_single_user", principal_epoch: "1" } as const;
  const created = await request(app).post("/api/sessions/create").send({ connection_id: binding.connection_id,
    window_id: "w", selection_revision: "1", request_id: "controller", workspaces: [] }).expect(200);
  const source = services.store.session("local-user", created.body.id)!;
  const auth = buildProductToolsMcp("local-user", services.resolver.resolveForSession(principal, {
    product_session_id: created.body.id, request_id: "coordination",
  }));
  const controller = new Client({ name: "controller", version: "1" });
  try {
    await controller.connect(new StreamableHTTPClientTransport(new URL(auth.url!), { requestInit: { headers: auth.headers! } }));
    const invoke = async (name: string, args: Record<string, unknown>) => {
      const result = await controller.callTool({ ...productCommand(name, args), _meta: {
        role: "main", session_id: source.engine_session_id, agent_id: source.main_agent_id, call_id: name,
      } });
      expect(result.isError, JSON.stringify(result.content)).not.toBe(true);
      return JSON.parse((result.content as Array<{ text: string }>)[0].text);
    };
    const target = { product_session_id: sid };
    const pending = await vi.waitFor(async () => {
      const summary = await invoke("list_pending_requests", {});
      expect(summary.items).toMatchObject([{ session_id: sid, requests: [{ block_id: expect.any(String), kind }] }]);
      expect(summary.items[0].requests[0]).toEqual({ block_id: expect.any(String), kind });
      return summary.items[0].requests[0];
    }, { timeout: 10000, interval: 50 });
    const summary = (await invoke("list_sessions", {})).items.find((row: { session_id: string }) => row.session_id === sid);
    expect(summary).not.toHaveProperty("subagents");
    const context = services.resolver.resolveForSession(principal, { product_session_id: sid, request_id: "internal-check" });
    const raw = services.clients.get(context);
    const directory = () => raw.readSessionSubagents(binding.engine_session_id, {});
    const [child] = (await directory()).items;
    expect(child).toMatchObject({ status: "running", awaits_product: true });
    const coordinate = { ...target, block_id: pending.block_id };
    const details = (await invoke("list_pending_requests", target)).items;
    expect(details[0]).not.toHaveProperty("agent_id");
    expect(details[0]).not.toHaveProperty("role");
    expect(details).toMatchObject([{ block_id: pending.block_id,
      request: { tool: { name: "fixture.review" } } }]);
    if (action === "interrupt") {
      const blocked = await controller.callTool({ name: "use_with_approval",
        arguments: { command: "interrupt_subagent", command_args: { ...target, agent_id: child.agent_id } },
        _meta: { role: "main", session_id: source.engine_session_id, agent_id: source.main_agent_id, call_id: "stop-child" },
      });
      expect(blocked.isError).toBe(true);
      expect((await invoke("list_pending_requests", target)).items).toHaveLength(1);
      await request(app).post("/api/sessions/subagents/stop").send({ session_id: sid, agent_id: child.agent_id }).expect(200);
      await vi.waitFor(async () => {
        const page = await directory();
        expect(page.items).toMatchObject([{ agent_id: child.agent_id, last_outcome: "interrupted", awaits_product: false }]);
      }, { timeout: 10000, interval: 50 });
      return;
    }
    const result = await invoke("resolve_approval", { ...coordinate, decision: "rejected", reason: "Declined by coordinator" });
    expect(result).toMatchObject({ ...coordinate, status: "recorded" });
    expect((await invoke("list_pending_requests", target)).items).toEqual([]);
    await vi.waitFor(() => {
      const followup = loopback.requests.filter(turn => turn.model === CHILD_WIRE)[1];
      expect(JSON.stringify(followup?.input)).toContain("Declined by coordinator");
    }, { timeout: 10000, interval: 50 });
    await vi.waitFor(async () => {
      const page = await directory();
      expect(page.items).toMatchObject([{ agent_id: child.agent_id, last_outcome: "completed", awaits_product: false }]);
    }, { timeout: 10000, interval: 50 });
    const history = await raw.readSessionTimeline(binding.engine_session_id, { agent_id: child.agent_id, expand_recent: 5 });
    expect(history.items).toContainEqual(expect.objectContaining({ kind: "assistant_message", text: CHILD_RESULT }));
  } finally { await controller.close(); }
}, 40000);
