import Database from "better-sqlite3";
import express from "express";
import http from "node:http";
import { join } from "node:path";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { generateKeyPairSync } from "node:crypto";
import { applyObservationFrame, applyObservationOpening, emptyObservation, AnywhereClient, deviceFileUri, probeProductIdentity, registerProduct, signProductJwt } from "@anywhere-x/engine-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { productCommand, retiredCall, retiredShapes } from "../../test-fixtures/product-command";
import { SHAPE_ERROR } from "../services/product-tools";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "../db/schema";
import { startRustConversationFixture } from "../../test-fixtures/rust-backend";
import { startRustResponsesFixture } from "../../test-fixtures/rust-responses";
import { fixtureEngineServices } from "../../test-fixtures/engine-services";
import { closeLocalTerminalRuntime, configureProductLocalRuntimeScope } from "../services/local-device-runtime";
import { installEngineBackendServicesForTests } from "../services/engine/backend-context";
import { createEngineSessionContextMiddleware } from "./engine-session-context";

// Every real model declares its thinking tiers; a model without any is not a valid definition. The fixture
// models declare the same tiers the real catalogue does.
const TIERS = JSON.stringify({ thinking: { supports_off: false, levels: [{ name: "low" }, { name: "high" }, { name: "max" }] } }).replaceAll("'", "''");
const releaseQuestion = {
  title: "发布设置",
  questions: [{ id: "environment", title: "Where are we releasing to?", type: "single_select", options: ["staging", "prod"] }],
};
const state = vi.hoisted(() => ({ db: null as unknown as Database.Database, base: "", engineUrl: "", deviceRoot: "" }));
vi.mock("../db", () => ({ getDb: () => state.db }));
vi.mock("../config", async importActual => {
  const actual = await importActual<typeof import("../config")>();
  return { ...actual, productConfig: { ...actual.productConfig,
    get dataRoot() { return credentialRoot; }, defaultDeviceId: "local", get localDeviceDataRoot() { return state.deviceRoot; },
    get hookCallbackBase() { return state.base; }, get engineUrl() { return state.engineUrl; } } };
});
vi.mock("../services/resource-service", () => ({ buildGlobalNamedSkills: () => [], buildGlobalMcps: () => [], buildGlobalSubagents: () => [], buildGlobalRules: () => [], createSubagentResourceResolver: () => ({ resolveSkill: () => undefined, resolveMcp: () => undefined }), listMcp: () => [], listSkills: () => [], listSubagents: () => [] }));
vi.mock("../services/project-resources", () => ({ scanProjectResources: () => ({ rules: [], skills: [], mcps: [], subagents: [] }) }));
import router from "./product-tools";
import sessionsRouter from "./sessions";
import modelsRouter from "./resources_local";
import { buildProductToolsMcp } from "../services/product-tools";

let server: http.Server;
let engineFixture: Awaited<ReturnType<typeof startRustConversationFixture>> | undefined;
let credentialRoot: string;
let services: ReturnType<typeof fixtureEngineServices>;
const ownerPrincipal = (owner: string) => ({ owner_user_id: owner, authentication_mode: "authenticated_user" as const, principal_epoch: "1" });
const fixtureEngineIds = new Map([["alice-session", "alice-engine-session"], ["bob-session", "bob-engine-session"]]);
const ownerContext = (owner: string) => services.resolver.resolveForSession(ownerPrincipal(owner), { product_session_id: `${owner}-session`, request_id: "product-question-fixture" });
let app: express.Express;
const engineCalls: Array<Record<string, unknown>> = [];
beforeAll(async () => {
  state.db = new Database(":memory:"); state.db.exec(SCHEMA_SQL);
  credentialRoot = mkdtempSync(join(tmpdir(), "product-question-credentials-"));
  services = fixtureEngineServices(state.db, credentialRoot);
  const privateKeyPem = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }).toString();
  for (const owner of ["alice", "bob"]) {
    state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,title,created_at,updated_at) VALUES(?,'fixture',?,'fixture','now','now')").run(`${owner}-session`, owner);
    const connection = services.store.create({ owner_user_id: owner, name: `Question fixture ${owner}`, kind: "manual_remote", endpoint: `https://${owner}.question-fixture.test`, product_id: `question-product-${owner}`, product_auth_version: "7", product_key_version: "11", transport_key_revision: "fixture-no-config-delivery", engine_api_version: "1", client_sdk_version: services.sdk.version, endpoint_policy: "verified_https", principal_scope: "user", engine_subject: owner, private_key_pem: privateKeyPem });
    services.store.bindSession({ product_session_id: `${owner}-session`, owner_user_id: owner, connection_id: connection.connection_id, product_id: connection.product_id, engine_session_id: fixtureEngineIds.get(`${owner}-session`)!, main_agent_id: "fixture", binding_revision: "1" });
  }
  app = express(); app.use(express.json());
  app.use("/api/product-tools/mcp", (req, _res, next) => {
    if (req.body?.method === "tools/call") engineCalls.push(req.body.params._meta);
    next();
  }, router);
  app.use("/api/models", modelsRouter);
  app.use("/api/sessions", createEngineSessionContextMiddleware(() => services), sessionsRouter);
  server = app.listen(0, "127.0.0.1");
  await new Promise<void>(resolve => server.once("listening", resolve));
  state.base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
afterAll(async () => {
  try { await closeLocalTerminalRuntime(); await engineFixture?.close(); }
  finally {
    server?.closeAllConnections();
    if (server) await new Promise<void>(resolve => server.close(() => resolve()));
    state.db?.close();
    if (credentialRoot) rmSync(credentialRoot, { recursive: true, force: true });
  }
});

it("real product Route → real MCP → engine SSE → product answer → original tool result; a repeat answer settles once", async () => {
  const appTurns: Array<{ wire: string; model: string }> = [];
  let questionHelp: string | undefined;
  const modelTurns: { model: string; questionTool: boolean; output: boolean }[] = [];
  engineFixture = await startRustConversationFixture("product-question", {
    startModel: () => startRustResponsesFixture(turn => {
      const input = turn.input.findLast(item => item.role === "user"
        && typeof item.content === "string" && item.content.startsWith("<user"));
      const wire = String(input?.content ?? "");
      if (wire.includes("environment-form-probe")) {
        const output = turn.input.find(item => item.call_id === "env-form" && item.type === "function_call_output");
        if (output) {
          if (JSON.stringify(turn).includes("synthetic-env-test-value")) throw new Error("Environment value leaked to model");
          return { text: "Environment confirmed" };
        }
        return { tool: { id: "env-form", name: "anywhere-app__use",
          arguments: { command: "request_environment_variables", command_args: { scope: "device", device_id: "fixture-device", keys: ["ENV_A", "ENV_B"] } } } };
      }
      if (wire.includes("retired-shape-probe")) {
        // Every shape a model actually sent in production, in the order the journal recorded them, then the
        // declared two-field shape. The Engine refuses the ones that break the schema before dispatch
        // (`required`, `additionalProperties`); the others reach the product, which refuses them by name.
        const sequence = [
          { id: "retired-old-args-name", arguments: retiredShapes.oldArgsName("list_models") },
          { id: "retired-command-inside", arguments: retiredShapes.commandInsideOldArgs("list_models") },
          { id: "retired-flat", arguments: retiredShapes.flat("ask_user_question", releaseQuestion) },
          { id: "retired-missing-command-args", arguments: retiredShapes.missingCommandArgs("list_models") },
          { id: "retired-empty-object", arguments: {} },
          { id: "declared-list-models", arguments: { command: "list_models", command_args: {} } },
        ];
        if (turn.input.some(item => item.type === "function_call_output" && item.call_id === "declared-list-models")) return { text: "Models listed" };
        const seen = new Set(turn.input.filter(item => item.type === "function_call_output").map(item => String(item.call_id)));
        const next = sequence.find(step => !seen.has(step.id));
        if (!next) return { text: "Models listed" };
        return { tool: { id: next.id, name: "anywhere-app__use", arguments: next.arguments } };
      }
      if (wire.includes("interrupt-probe")) return { tool: { id: "interrupt-question", name: "anywhere-app__use", arguments: { command: "ask_user_question", command_args: releaseQuestion } } };
      if (wire.includes("cross-question-probe")) {
        const output = turn.input.find(item => item.call_id === "cross-question" && item.type === "function_call_output");
        if (output) return { text: String(output.output).includes('"answer":"staging"') ? "Cross answer received" : "Wrong answer" };
        return { tool: { id: "cross-question", name: "anywhere-app__use", arguments: { command: "ask_user_question", command_args: releaseQuestion } } };
      }
      if (wire.includes("manual-xml-probe")) {
        appTurns.push({ wire, model: turn.model });
        return { text: "Manual XML received" };
      }
      if (wire.includes("orchid-reply-to-sender")) {
        appTurns.push({ wire, model: turn.model });
        return { text: "Orchid sender received the reply" };
      }
      if (wire.includes("project-permission-probe")) return { text: "Project ready" };
      if (wire.includes("rename-approval-probe")) {
        if (turn.input.some(item => item.call_id === "rename" && item.type === "function_call_output")) return { text: "Rename approved" };
        return { tool: { id: "rename", name: "anywhere-app__use_with_approval",
          arguments: { command: "rename_session", command_args: { target: "current", title: "Orchid" } } } };
      }
      if (wire.includes("orchid-reply-probe")) {
        appTurns.push({ wire, model: turn.model });
        if (turn.input.some(item => item.call_id === "orchid-reply" && item.type === "function_call_output")) {
          return { text: "Orchid replied to the sender" };
        }
        const target = /<product_session_id>([^<]+)<\/product_session_id>/.exec(wire)?.[1];
        const tool = turn.tools?.find(entry => entry.name === "anywhere-app__use")?.name;
        if (target && tool) return { tool: { name: tool, id: "orchid-reply", arguments: { command: "send_message", command_args: { product_session_id: target, message: "orchid-reply-to-sender" } } } };
      }
      if (/orchid-(search-probe|followup|override)/.test(wire)) {
        appTurns.push({ wire, model: turn.model });
        return { text: "Orchid reply" };
      }
      modelTurns.push({ model: turn.model, questionTool: Boolean(turn.tools?.some(entry => entry.name === "anywhere-app__use")),
        output: turn.input.some(item => item.type === "function_call_output") });
      if (turn.model !== "product-question") throw new Error("Unexpected question fixture model");
      if (turn.input.some(item => item.type === "function_call_output" && item.call_id === "question-call")) {
        return { text: "收到回答，继续执行。" };
      }
      const question = turn.tools?.find(entry => entry.name === "anywhere-app__use") as
        { name?: string; description?: string; parameters?: unknown } | undefined;
      questionHelp = question?.description ?? "";
      if (question) {
        const parameters = question.parameters as { required?: string[]; properties?: Record<string, unknown>; additionalProperties?: boolean };
        // Keep the closed interface on the wire and command syntax in the guide.
        expect(parameters.required).toEqual(["command", "command_args"]);
        expect(Object.keys(parameters.properties ?? {})).toEqual(["command", "command_args"]);
        expect(parameters.additionalProperties).toBe(false);
        expect((parameters.properties?.command_args as { type?: string }).type).toBe("object");
        const help = question?.description ?? "";
        expect(help).toContain("read sessions");
        expect(help).not.toMatch(/command_args|ask_user_question|limit|app-control/);
        expect(help).not.toMatch(/\bargs\b(?!_)/);
      }
      const tool = question?.name;
      if (!tool) throw new Error("The question MCP tool is missing from the real model request");
      return { tool: { id: "question-call", name: tool, arguments: { command: "ask_user_question", command_args: releaseQuestion } } };
    }),
  });
  const info = { engine_base: engineFixture.engineBase, model_base: engineFixture.modelBase };
  const fixtureRoot = engineFixture.deviceRoot;
  state.deviceRoot = fixtureRoot;
  configureProductLocalRuntimeScope({ operations: ["capabilities", "file.stat", "file.mkdir"],
    read_roots: [fixtureRoot], write_roots: [fixtureRoot], deny_roots: [], allow_unsandboxed: false });
  state.engineUrl = info.engine_base;
  const registered = await registerProduct({ baseUrl: info.engine_base, name: "product-question-fixture" });
  const { discovery, identity: authenticated } = await probeProductIdentity({ baseUrl: info.engine_base, productId: registered.product_id, privateKeyPem: registered.private_key_pem });
  const engineSubject = "local-user";
  const client = new AnywhereClient({ baseUrl: info.engine_base, auth: () => ({ Authorization: `Bearer ${signProductJwt({ privateKeyPem: registered.private_key_pem, productId: registered.product_id, productAuthVersion: authenticated.product_auth_version, productKeyVersion: authenticated.product_key_version })}` }) });
  const connection = services.store.create({ owner_user_id: "local-user", name: "Real question Engine", kind: "builtin_local", endpoint: info.engine_base, product_id: authenticated.product_id, product_auth_version: authenticated.product_auth_version, product_key_version: authenticated.product_key_version, transport_key_revision: discovery.transport_key_revision, engine_api_version: authenticated.engine_api_version, client_sdk_version: services.sdk.version, endpoint_policy: "trusted_host_loopback", principal_scope: "backend_service", engine_subject: engineSubject, private_key_pem: registered.private_key_pem });
  state.db.prepare("INSERT INTO providers(id,owner_user_id,name,provider_type,base_url,api_key,enabled,created_at,updated_at) VALUES('qp','local-user','fixture','openai',?,'fixture-only',1,'now','now')").run(info.model_base);
  state.db.prepare(`INSERT INTO models(id,owner_user_id,provider_id,model,api_format,context_size,created_at,updated_at,definition) VALUES('qm','local-user','qp','product-question','responses',128000,'now','now','${TIERS}')`).run();
  state.db.prepare(`INSERT INTO models(id,owner_user_id,provider_id,model,api_format,context_size,created_at,updated_at,definition) VALUES('qm-orchid','local-user','qp','product-orchid','responses',128000,'earlier','earlier','${TIERS}')`).run();
  state.db.prepare("INSERT INTO agents(id,owner_user_id,name,context_config,limit_config,is_default,created_at,updated_at) VALUES('agent_default','local-user','fixture','{}','{}',1,'now','now')").run();
  state.db.prepare("INSERT INTO devices(id,owner_user_id,device_id,name,type,config,enabled,created_at,updated_at) VALUES('qd','local-user','fixture-device','fixture','local',?,1,'now','now')").run(JSON.stringify({ root_path: fixtureRoot }));
  const created = await client.createSessionNext({ main_agent_id: "agent_default", request_id: "question-session" });
  const sid = created.session_id, productSid = "product-question-main";
  expect(productSid).not.toBe(sid);
  state.db.transaction(() => {
    state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,title,created_at,updated_at) VALUES(?,'agent_default','local-user','fixture','now','now')").run(productSid);
    services.store.bindSession({ product_session_id: productSid, owner_user_id: "local-user", connection_id: connection.connection_id, product_id: connection.product_id, engine_session_id: sid, main_agent_id: "agent_default", binding_revision: "1" });
  })();
  const opening = await client.readSessionTimeline(sid);
  const stream = await client.streamSessionUpdates(sid, opening.observation_cursor);
  let observation = applyObservationOpening(emptyObservation(sid), opening).state;
  let pending: { block_id: string; block: { kind: string; payload: unknown } } | undefined;
  let streamFailure: string | undefined;
  let observedStatus: unknown;
  const eventKinds = new Set<string>();
  const read = (async () => { try {
    for await (const event of stream.events) {
      eventKinds.add(event.event);
      const update = applyObservationFrame(observation, event);
      if (!update.applied) throw new Error(`Question observation failed: ${update.reason}`);
      observation = update.state;
      for (const item of observation.snapshot?.pending_blocks ?? []) {
        const block = item.block as { kind?: string; payload?: unknown } | undefined;
        if (block?.kind === "question" && typeof item.block_id === "string") {
          pending = { block_id: item.block_id, block: { kind: block.kind, payload: block.payload } };
        }
      }
      stream.acknowledge(event);
    }
  } catch (error) { streamFailure = (error as Error).name; } })();
  function configuredProductMcp(): boolean {
    const database = new Database(join(engineFixture!.root, "engine", "engine.db"), { readonly: true, fileMustExist: true });
    try {
      const row = database.prepare(`SELECT EXISTS (
        SELECT 1 FROM json_each(config, '$.mcps') WHERE json_extract(value, '$.name')='anywhere-app'
          AND json_extract(value, '$.url')=?
      ) AS configured FROM view_agent WHERE session_id=? AND agent_id='agent_default'`)
        .get(`${state.base}/api/product-tools/mcp`, sid) as { configured: number } | undefined;
      return row?.configured === 1;
    } finally { database.close(); }
  }
  const until = async (condition: () => Promise<boolean>) => {
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      if (await condition()) return;
      if (modelTurns.some(turn => !turn.questionTool && !turn.output)) {
        throw new Error(`Rust model catalogue omitted the product question tool (MCP configured: ${configuredProductMcp()}, calls: ${engineCalls.length})`);
      }
      await new Promise(resolveTick => setTimeout(resolveTick, 50));
    }
    throw new Error(`Question fixture did not publish the expected committed fact: ${JSON.stringify({
      modelTurns, mcpCalls: engineCalls.length, frames: [...eventKinds], streamFailure, observedStatus,
    })}`);
  };
  try {
    const chat = await fetch(`${state.base}/api/sessions/chat`, { method: "POST", headers: { "Content-Type": "application/json", "X-User-Id": "local-user" }, body: JSON.stringify({
      session_id: productSid, request_id: "question-message", model_id: "qm", thinking: "high", content: "asking about the release environment", permission: { preset: "full_ask" },
      workspaces: [{ id: "qw", device_id: "fixture-device", path: fixtureRoot }], active_workspace_id: "qw",
    }) });
    if (!chat.ok) throw new Error(`question route fixture: ${String((await chat.json()).error)}`);
    expect(chat.status).toBe(200);
    await until(async () => {
      if (pending) return true;
      const current = (await client.readSessionStatuses([sid])).items[0];
      observedStatus = current.result === "ok" && current.lifecycle === "active"
        ? { result: current.result, status: current.activity, waitKinds: current.summary.attention.map(item => item.kind) }
        : { result: current.result };
      if (current.result === "ok" && current.lifecycle === "active" && current.summary.last_completed) {
        const page = await client.readSessionTimeline(sid, { run_id: current.summary.last_completed.run_id });
        const ended = page.items.find(item => item.kind === "tool.ended") as { outcome?: string; message?: { content?: string } } | undefined;
        throw new Error(`Expected a suspended product question, but Engine completed first: ${ended?.outcome ?? "no tool fact"}; ${ended?.message?.content?.slice(0, 300) ?? "no tool result"}`);
      }
      return false;
    });
    expect(questionHelp).toContain("ask questions");
    expect(pending!.block_id).toMatch(/^b-/);
    expect(pending!.block).toEqual({ kind: "question", payload: releaseQuestion });
    const waiting = await fetch(`${state.base}/api/sessions/status`, { method: "POST", headers: { "Content-Type": "application/json", "X-User-Id": "local-user" }, body: JSON.stringify({ session_ids: [productSid] }) });
    expect(waiting.status).toBe(200);
    expect((await waiting.json()).items[0].summary.attention).toEqual([
      { agent_id: "agent_default", block_id: pending!.block_id, kind: "question" },
    ]);

    const answer = () => fetch(`${state.base}/api/sessions/confirm`, { method: "POST", headers: { "Content-Type": "application/json", "X-User-Id": "local-user" }, body: JSON.stringify({
      session_id: productSid, block_id: pending!.block_id,
      response: { kind: "tool_result", outcome: "resolved", content: "prod" },
    }) });
    const firstAnswer = await answer();
    const firstReceipt = await firstAnswer.json();
    expect(firstAnswer.status, JSON.stringify({ code: firstReceipt?.code, error: firstReceipt?.error })).toBe(200);
    expect(firstReceipt).toEqual({ status: "recorded", block_id: pending!.block_id });
    const secondAnswer = await answer();
    expect(secondAnswer.status).toBe(400);
    expect(await secondAnswer.json()).toMatchObject({ code: "BLOCK_NOT_FOUND", retryable: false });
    await until(async () => { const item = (await client.readSessionStatuses([sid])).items[0]; return item.result === "ok" && item.lifecycle === "active" && item.summary.last_completed !== null; });
    const summary = (await client.readSessionStatuses([sid])).items[0];
    if (summary.result !== "ok" || summary.lifecycle !== "active" || !summary.summary.last_completed) throw new Error("completed run unavailable");
    const detail = await client.readSessionTimeline(sid, { run_id: summary.summary.last_completed.run_id });
    const [tool] = detail.items.filter(item => item.kind === "tool.ended");
    expect(detail.items.filter(item => item.kind === "tool.ended")).toHaveLength(1);
    const ended = tool as typeof tool & { message: { content: string }; wait_request: { block_id: string }; wait_result: { block_id: string } };
    expect(ended.wait_request.block_id).toBe(pending!.block_id);
    expect(ended.wait_result.block_id).toBe(pending!.block_id);
    expect(ended.message.content).toBe("prod");
    const mark = await fetch(`${state.base}/api/sessions/mark-read`, { method: "POST", headers: { "Content-Type": "application/json", "X-User-Id": "local-user" }, body: JSON.stringify({ id: productSid, completed_run_id: summary.summary.last_completed.run_id, rev: summary.summary.agent_rev }) });
    expect(mark.status).toBe(200);
    expect((await mark.json()).last_read_completed_run_id).toBe(summary.summary.last_completed.run_id);

    const context = engineCalls.find(meta => meta.session_id === sid)!;
    expect(context.permission).toEqual({ preset: "full_ask", name: null, presence: "attended", attitude: "cautious" });
    expect(context.workspace).toEqual({ id: "qw", device: "fixture-device",
      cwd: process.platform === "win32" ? fixtureRoot.replaceAll("\\", "/") : fixtureRoot,
      cwd_uri: deviceFileUri("fixture-device", fixtureRoot) });
    expect(context.role).toBe("main");
    expect(context.run_id).toBe(tool.run_id);

    const send = (path: string, data: object) => fetch(`${state.base}/api/sessions/${path}`, { method: "POST",
      headers: { "Content-Type": "application/json", "X-User-Id": "local-user" }, body: JSON.stringify({ session_id: productSid, ...data }) });
    const previousBlock = pending!.block_id;
    expect((await send("chat", { request_id: "env-form-message", model_id: "qm", thinking: "high", content: "environment-form-probe",
      permission: { preset: "full_ask" } })).status).toBe(200);
    await until(async () => {
      const { snapshot } = await client.readSessionTimeline(sid, { limit: 1 });
      if (snapshot.pending_blocks.some(item => item.kind === "approval")) throw new Error("Environment tool entered a separate approval");
      return !!pending && pending.block_id !== previousBlock;
    });
    expect(pending!.block.payload).toMatchObject({ form: "environment", scope: "device", device_id: "fixture-device", keys: ["ENV_A", "ENV_B"] });
    const block_id = pending!.block_id;
    expect((await send("confirm-environment", { block_id, values: { ENV_A: "x", UNREQUESTED: "x" } })).status).toBe(400);
    const submission = { block_id, values: { ENV_A: "synthetic-env-test-value", ENV_B: "second-synthetic-value" } };
    // A signed form cannot modify a device removed since the question was issued.
    const saved = state.db.prepare("SELECT workspaces FROM sessions WHERE id=?").get(productSid) as { workspaces: string };
    const updateWorkspaces = state.db.prepare("UPDATE sessions SET workspaces=? WHERE id=?");
    updateWorkspaces.run(JSON.stringify([{ id: "qw", device_id: "local", path: fixtureRoot }]), productSid);
    expect((await send("confirm-environment", submission)).status).toBe(400);
    expect(state.db.prepare("SELECT 1 FROM device_exec_env WHERE device_id='fixture-device'").get()).toBeUndefined();
    updateWorkspaces.run(saved.workspaces, productSid);
    const result = await send("confirm-environment", submission);
    expect(await result.json()).toEqual({ block_id, status: "recorded" });
    await until(async () => (await client.readSessionTimeline(sid)).items.some(item => item.kind === "assistant_message" && item.text === "Environment confirmed"));
    const stored = state.db.prepare("SELECT env_json FROM device_exec_env WHERE owner_user_id='local-user' AND device_id='fixture-device'").get() as { env_json: string };
    expect(stored.env_json.includes(submission.values.ENV_A)).toBe(false);
    expect(JSON.parse(stored.env_json)).toMatchObject({ ENV_A: { secret: true }, ENV_B: { secret: true } });
    expect((await send("confirm-environment", submission)).status).toBe(400);
    const engineDb = new Database(join(engineFixture!.root, "engine", "engine.db"), { readonly: true, fileMustExist: true });
    try {
      const applied = engineDb.prepare(`SELECT EXISTS (SELECT 1 FROM json_each(config,'$.devices.list')
        WHERE json_extract(value,'$.id')='fixture-device' AND json_type(value,'$.exec.env.ENV_A."$secret"')='object') AS ok
        FROM view_agent WHERE session_id=? AND agent_id='agent_default'`).get(sid);
      expect(applied).toEqual({ ok: 1 });
    } finally { engineDb.close(); }
    // Retired shapes on the real Engine: the declaration is closed (`command` and `command_args` only), so
    // the Engine refuses every one of them before dispatch and names the schema violation in the tool result
    // the model reads; none reaches the product. The declared call is dispatched and runs.
    expect((await send("chat", { request_id: "retired-shape-message", model_id: "qm", thinking: "high", content: "retired-shape-probe",
      permission: { preset: "full_ask" } })).status).toBe(200);
    await until(async () => (await client.readSessionTimeline(sid)).items.some(item => item.kind === "assistant_message" && item.text === "Models listed"));
    const retiredDb = new Database(join(engineFixture!.root, "engine", "engine.db"), { readonly: true, fileMustExist: true });
    try {
      const probeRows = (retiredDb.prepare("SELECT type, content FROM journal WHERE session_id=? AND (content LIKE '%retired-%' OR content LIKE '%declared-list-models%') ORDER BY seq")
        .all(sid) as Array<{ type: string; content: string }>).map(row => ({ type: row.type, ...JSON.parse(row.content) }));
      const dispatched = probeRows.filter(r => r.type === "tool.dispatched").map(r => r.call_id).sort();
      // Every retired shape is refused by the Engine before dispatch; the declared call alone is dispatched.
      expect(dispatched).toEqual(["declared-list-models"]);
      const ended = (retiredDb.prepare("SELECT content FROM journal WHERE session_id=? AND type='tool.ended' AND content LIKE '%retired-%' ORDER BY seq")
        .all(sid) as Array<{ content: string }>).map(row => JSON.parse(row.content));
      expect(ended.map(row => row.call_id).sort()).toEqual(["retired-command-inside", "retired-empty-object", "retired-flat", "retired-missing-command-args", "retired-old-args-name"]);
      const refused = ended.filter(row => row.call_id !== "declared-list-models");
      expect(refused.every(row => row.outcome === "failed")).toBe(true);
      // Each refusal names the schema violation and says the tool was not dispatched, so the model can fix it.
      for (const row of refused) {
        expect(row.message.content, row.call_id).toMatch(/The tool was not dispatched\.$/);
        expect(row.message.content, row.call_id).toMatch(/required|additionalProperties|Expected tool arguments/);
      }
      expect(refused.find((row: { call_id: string }) => row.call_id === "retired-old-args-name").message.content)
        .toContain('additionalProperties');
      // The declared call is the one that runs, and the model reads its result.
      const declared = probeRows.find(r => r.type === "tool.ended" && r.call_id === "declared-list-models");
      expect(declared.outcome).toBe("completed");
      expect(String(declared.message.content)).toContain('"model_id":"qm"');
    } finally { retiredDb.close(); }

    const unattended = await client.createSessionNext({ main_agent_id: "agent_default", request_id: "unattended-session" });
    const usid = unattended.session_id, productUsid = "product-question-unattended";
    expect(productUsid).not.toBe(usid);
    state.db.transaction(() => {
      state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,title,created_at,updated_at) VALUES(?,'agent_default','local-user','fixture','now','now')").run(productUsid);
      services.store.bindSession({ product_session_id: productUsid, owner_user_id: "local-user", connection_id: connection.connection_id, product_id: connection.product_id, engine_session_id: usid, main_agent_id: "agent_default", binding_revision: "1" });
    })();
    const unattendedOpening = await client.readSessionTimeline(usid);
    const unstream = await client.streamSessionUpdates(usid, unattendedOpening.observation_cursor);
    let unattendedObservation = applyObservationOpening(emptyObservation(usid), unattendedOpening).state;
    const observedWaits: unknown[] = [];
    const unread = (async () => { try {
      for await (const event of unstream.events) {
        const update = applyObservationFrame(unattendedObservation, event);
        if (!update.applied) throw new Error(`Unattended observation failed: ${update.reason}`);
        unattendedObservation = update.state;
        observedWaits.push(...(unattendedObservation.snapshot?.pending_blocks ?? []));
        unstream.acknowledge(event);
      }
    } catch { /* closed below */ } })();
    try {
      const response = await fetch(`${state.base}/api/sessions/chat`, { method: "POST", headers: { "Content-Type": "application/json", "X-User-Id": "local-user" }, body: JSON.stringify({
        session_id: productUsid, request_id: "unattended-message", model_id: "qm", thinking: "high", content: "run automatically", permission: { preset: "full_auto" },
        workspaces: [{ id: "qw", device_id: "fixture-device", path: fixtureRoot }], active_workspace_id: "qw",
      }) });
      expect(response.status).toBe(200);
      await until(async () => { const item = (await client.readSessionStatuses([usid])).items[0]; return item.result === "ok" && item.lifecycle === "active" && item.summary.last_completed !== null; });
      const item = (await client.readSessionStatuses([usid])).items[0];
      if (item.result !== "ok" || item.lifecycle !== "active" || !item.summary.last_completed) throw new Error("completion missing");
      const completedRunId = item.summary.last_completed.run_id;
      await until(async () => unattendedObservation.items.get(completedRunId)?.outcome === "completed");
      expect(item.pending_block_count).toBe(0);
      expect(observedWaits).toHaveLength(0);
      const detail = await client.readSessionTimeline(usid, { run_id: completedRunId });
      const result = detail.items.find(entry => entry.kind === "tool.ended") as (typeof detail.items)[number] & {
        outcome: string; message: { content: string }; wait_request?: unknown; wait_result?: unknown;
      };
      expect(result.wait_request).toBeUndefined(); expect(result.wait_result).toBeUndefined();
      expect(result.outcome).toBe("failed");
      expect(result.message.content).toContain("The session is unattended");
      expect(item.summary.last_completed.outcome).toBe("completed");
    } finally { unstream.close(); await unread; }

    installEngineBackendServicesForTests(services as Parameters<typeof installEngineBackendServicesForTests>[0]);
    const sourceEngine = await startRustConversationFixture("control-source");
    const control = new Client({ name: "control-test", version: "1" });
    try {
      // The signed callback originates on a separate Engine from the requested destination.
      const baseUrl = sourceEngine.engineBase;
      const registration = await registerProduct({ baseUrl, name: "control-source" });
      const { identity, discovery: sourceDiscovery } = await probeProductIdentity({ baseUrl,
        productId: registration.product_id, privateKeyPem: registration.private_key_pem });
      const sourceConnection = services.store.create({ owner_user_id: "local-user", name: "Control source", kind: "manual_remote",
        endpoint: baseUrl, product_id: identity.product_id, product_auth_version: identity.product_auth_version,
        product_key_version: identity.product_key_version, transport_key_revision: sourceDiscovery.transport_key_revision,
        engine_api_version: identity.engine_api_version, client_sdk_version: services.sdk.version, endpoint_policy: "explicit_http",
        principal_scope: "user", engine_subject: "local-user", private_key_pem: registration.private_key_pem });
      const sourceClient = services.clients.get(services.resolver.resolveForNewSession(ownerPrincipal("local-user"), {
        connection_id: sourceConnection.connection_id, window_id: "test", selection_revision: "1", request_id: "source-session",
      }));
      const source = await sourceClient.createSessionNext({ main_agent_id: "source-main", request_id: "source-session" });
      const sourceId = "source-product-session";
      state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,title,created_at,updated_at) VALUES(?,'source-main','local-user','source','now','now')").run(sourceId);
      services.store.bindSession({ product_session_id: sourceId, owner_user_id: "local-user", connection_id: sourceConnection.connection_id,
        product_id: sourceConnection.product_id, engine_session_id: source.session_id, main_agent_id: "source-main", binding_revision: "1" });
      const auth = buildProductToolsMcp("local-user", services.resolver.resolveForSession(ownerPrincipal("local-user"), {
        product_session_id: sourceId, request_id: "app-control-test",
      }));
      await control.connect(new StreamableHTTPClientTransport(new URL(auth.url!), { requestInit: { headers: auth.headers! } }));
      const call = async (name: string, args: Record<string, unknown>, callId = `check-${name}`) => {
        const response = await control.callTool({ ...productCommand(name, args), _meta: { ...context, session_id: source.session_id, agent_id: "source-main", call_id: callId } });
        expect(response.isError, `${name} ${JSON.stringify(response.content)}`).not.toBe(true);
        return JSON.parse((response.content as Array<{ text: string }>)[0].text);
      };
      const { createProject } = await import("../services/projects-service");
      const project = createProject(state.db, "local-user", { title: "Workspace", workspaces: [{ device_id: "fixture-device", path: fixtureRoot }] });
      const privateProject = createProject(state.db, "alice", { title: "Private", workspaces: [{ device_id: "fixture-device", path: fixtureRoot }] });
      const filter = { project_id: project.id };
      expect((await call("list_projects", {})).items).toMatchObject([{ ...filter, title: "Workspace" }]);
      const origin = { kind: "anywhere_code", session_id: sourceId, agent_id: "source-main" };
      const engines = await call("list_engines", {});
      expect(engines.items).toMatchObject([{ connection_id: connection.connection_id, current: false }, { connection_id: sourceConnection.connection_id, current: true }]);
      expect(engines.items[0]).not.toHaveProperty("endpoint");
      const catalogVersion = async () => (await (await fetch(`${state.base}/api/sessions/catalog-version`)).json()).catalog_version;
      const available = await (await fetch(`${state.base}/api/models/available`)).json();
      const modelList = await call("list_models", {});
      expect(modelList.items.map((row: { model_id: string }) => row.model_id)).toEqual(available.items.map((row: { id: string }) => row.id));
      // list_models shows each model's tiers: the model writes one of them, since a session is never created
      // without a tier.
      expect(modelList.items).toContainEqual(expect.objectContaining({ model_id: "qm-orchid", model: "product-orchid", provider_name: "fixture",
        thinking_options: [{ value: "low", label: "low" }, { value: "high", label: "high" }, { value: "max", label: "max" }] }));
      const beforeCreate = await catalogVersion();
      const omitted = await control.callTool({ ...productCommand("create_session", { title: "Missing model", message: "Test", ...filter }), _meta: {
        ...context, session_id: source.session_id, agent_id: "source-main", call_id: "missing-model",
      } });
      expect(omitted.isError).toBe(true);
      const unknown = await control.callTool({ ...productCommand("create_session", { title: "Unavailable model", model: "not-listed:high", message: "Test", ...filter }), _meta: {
        ...context, session_id: source.session_id, agent_id: "source-main", call_id: "unknown-model",
      } });
      expect(unknown.isError).toBe(true);
      const invalidPermission = await control.callTool({ ...productCommand("create_session", {
        title: "Invalid permission", model: "qm:high", message: "Test", permission: "readonly", ...filter,
      }), _meta: { ...context, session_id: source.session_id, agent_id: "source-main", call_id: "invalid-permission" } });
      expect(invalidPermission).toMatchObject({ isError: true, content: [{ type: "text",
        text: 'INVALID_ARGUMENT: "permission" must be one of: workspace_default, ai_review, full_access.' }] });
      const missingMessage = await control.callTool({ ...productCommand("create_session", { title: "Missing message", model: "qm:high", ...filter }), _meta: { ...context, session_id: source.session_id, agent_id: "source-main", call_id: "missing-message" } });
      expect(missingMessage).toMatchObject({ isError: true, content: [{ type: "text",
        text: 'INVALID_ARGUMENT: Missing the required field "message".' }] });
      for (const [call_id, workspace, errorCode] of [
        ["missing-project", {}, "INVALID_ARGUMENT"],
        ["standalone-device", { ...filter, standalone_device_id: "local" }, "INVALID_ARGUMENT"],
        ["private-project", { project_id: privateProject.id }, "NOT_FOUND"],
      ] as const) {
        const rejected = await control.callTool({ ...productCommand("create_session", { title: "Project required", model: "qm:high", message: "Test", ...workspace }), _meta: { ...context, session_id: source.session_id, agent_id: "source-main", call_id } });
        expect(rejected).toMatchObject({ isError: true, content: [{ type: "text", text: expect.stringMatching(new RegExp(`^${errorCode}: \\S`)) }] });
      }
      expect(await catalogVersion()).toBe(beforeCreate);
      const created = await call("create_session", { connection_id: connection.connection_id, title: "Orchid", model: "qm-orchid:high", message: "orchid-search-probe", ...filter });
      expect(await catalogVersion()).not.toBe(beforeCreate);
      expect(created).toMatchObject({ title: "Orchid", model_id: "qm-orchid", status: "created" });
      expect(created.message.status).toBe("delivered");
      expect(created.project_id).toBe(project.id);
      const binding = services.store.session("local-user", created.session_id)!;
      expect(binding.connection_id).toBe(connection.connection_id);
      expect((await client.readSessionStatuses([binding.engine_session_id])).items[0].result).toBe("ok");
      expect((await sourceClient.readSessionStatuses([binding.engine_session_id])).items[0].result).toBe("not_found");
      expect(state.db.prepare("SELECT active_workspace_id FROM sessions WHERE id=?").get(created.session_id)).toEqual({ active_workspace_id: project.workspaces[0].id });
      expect(created.session_id).not.toBe(productSid);
      const target = { session_id: created.session_id };
      expect((await call("list_sessions", filter)).items).toEqual([{ ...target, title: "Orchid", project_title: "Workspace" }]);
      await until(async () => (await call("read_session", target)).messages.some((row: { text: string }) => row.text === "Orchid reply"));
      expect((await client.readSessionTimeline(binding.engine_session_id)).snapshot.agents[0].permission?.preset).toBe("workspace_default");
      const originalTurn = appTurns.find(turn => turn.wire.includes("orchid-search-probe"))!;
      expect(originalTurn.model).toBe("product-orchid");
      expect(originalTurn.wire).toContain("<anywhere_ai_message>");
      expect(originalTurn.wire).toContain(`<product_session_id>${sourceId}</product_session_id>`);
      expect(originalTurn.wire).not.toContain("<agent_id>");
      expect(originalTurn.wire).toContain("<message><![CDATA[orchid-search-probe]]></message>");
      const message = { ...target, message: "orchid-followup" };
      const receipt = await call("send_message", message);
      expect(receipt).toMatchObject({ session_id: created.session_id, title: "Orchid", status: "delivered" });
      expect(receipt.status).toBe("delivered");
      await until(async () => (await call("read_session", target)).messages.filter((row: { text: string }) => row.text === "Orchid reply").length === 2);
      const history = await call("read_session", target);
      expect(history.sources).toEqual({ s1: sourceId });
      expect(history.messages.filter((row: {kind: string}) => row.kind === "input")).toMatchObject([
        { text: "orchid-search-probe", from: "s1" }, { text: message.message, from: "s1" },
      ]);
      const older = await call("read_session", (await call("read_session", { ...target, limit: 1 })).next);
      expect(older.sources).toEqual({ s1: sourceId });
      expect(older.messages[0]).toMatchObject({ text: "orchid-search-probe", from: "s1" });
      expect(await call("send_message", message)).toEqual(receipt);
      expect(appTurns.find(turn => turn.wire.includes("<![CDATA[orchid-followup]]>"))?.model).toBe("product-orchid");
      const override = await control.callTool({ ...productCommand("send_message", { ...target, message: "orchid-override", model: "qm:high" }),
        _meta: { ...context, session_id: source.session_id, agent_id: "source-main", call_id: "check-override" } });
      expect(override).toMatchObject({ isError: true, content: [{ text: expect.stringContaining('Unknown field "model"') }] });
      expect((await call("read_session", target)).title).toBe("Orchid");
      expect((await call("list_sessions", filter)).items).toMatchObject([{ ...target, title: "Orchid" }]);
      const search = await call("search_sessions", { query: "search-probe" });
      expect(search.items).toHaveLength(1);
      expect(search.items[0]).toMatchObject({ ...target, matches: [{ kind: "input", snippet: "orchid-search-probe" }] });
      const scoped = await call("search_sessions", { ...filter, query: "search-probe" });
      expect(scoped.items).toMatchObject([{ ...target, title: "Orchid" }]);
      const hit = scoped.items[0].matches[0];
      expect(hit).toEqual({ kind: "input", snippet: "orchid-search-probe", cursor: expect.any(String) });
      const slice = await call("read_session", { cursor: hit.cursor, max_chars: "search-probe".length });
      expect(slice.messages[0].text).toBe("search-probe");
      const wrapper = await call("search_sessions", { query: "anywhere_ai_message" });
      expect(wrapper.items).toHaveLength(0);
      const route = await fetch(`${state.base}/api/sessions/search`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ query: "search-probe" }) });
      const ui = await route.json();
      expect(ui.items[0].matches[0]).toMatchObject({ run_id: expect.any(String), item_id: expect.any(String), offset: 7,
        snippet: hit.snippet, length: "search-probe".length, snippet_offset: 7 });

      // Receive a message from a second product session with a live local Device, then reply using the model's observed source.
      const localSender = new Client({ name: "local-reply-source", version: "1" });
      try {
        const localAuth = buildProductToolsMcp("local-user", services.resolver.resolveForSession(ownerPrincipal("local-user"), {
          product_session_id: productSid, request_id: "reply-source",
        }));
        await localSender.connect(new StreamableHTTPClientTransport(new URL(localAuth.url!), { requestInit: { headers: localAuth.headers! } }));
        const outgoing = await localSender.callTool({ ...productCommand("send_message", { ...target, message: "orchid-reply-probe" }), _meta: { ...context, call_id: "reply-probe" } });
        expect(outgoing.isError).not.toBe(true);
      } finally { await localSender.close(); }
      await until(async () => {
        const { snapshot } = await client.readSessionTimeline(binding.engine_session_id);
        expect(snapshot.pending_blocks.some(block => block.kind === "approval")).toBe(false);
        return (await call("read_session", target)).messages.some((row: { text: string }) => row.text === "Orchid replied to the sender");
      });
      const replyPage = await client.readSessionTimeline(binding.engine_session_id, { expand_recent: 1 });
      const replyTool = replyPage.items.find(row => row.kind === "tool.ended" && row.call_id === "orchid-reply");
      expect(replyTool).toMatchObject({ outcome: "completed", message: { content: expect.stringContaining(productSid) } });
      await until(async () => (await call("read_session", { product_session_id: productSid })).messages.some(
        (row: { text: string }) => row.text === "Orchid sender received the reply"));
      const senderHistory = await call("read_session", { product_session_id: productSid });
      expect(senderHistory.messages).toContainEqual(expect.objectContaining({ text: "orchid-reply-to-sender",
        from: expect.any(String),
      }));

      expect(senderHistory.sources[senderHistory.messages.find((m: {text:string}) => m.text === "orchid-reply-to-sender").from]).toBe(created.session_id);
      await call("send_message", { ...target, message: "rename-approval-probe" }, "rename-probe");
      const pendingRename = await vi.waitFor(async () => {
        const { snapshot } = await client.readSessionTimeline(binding.engine_session_id);
        const approval = snapshot.pending_blocks.find(block => block.kind === "approval");
        if (!approval) throw new Error("Waiting for rename approval");
        return approval;
      }, { timeout: 12000, interval: 50 });
      expect(pendingRename.request).toMatchObject({ basis: { code: "external_operation" } });
      const coordinate = { product_session_id: created.session_id, block_id: pendingRename.block_id };
      expect((await call("list_pending_requests", filter)).items).toContainEqual(expect.objectContaining({ ...target,
        requests: [{ block_id: pendingRename.block_id, kind: "approval" }] }));
      expect((await call("list_pending_requests", target)).items).toMatchObject([{ block_id: pendingRename.block_id, request: pendingRename.request }]);
      expect(await call("resolve_approval", { ...coordinate, decision: "approved" })).toMatchObject({ ...coordinate, status: "recorded" });
      await until(async () => (await call("read_session", target)).messages.some((row: { text: string }) => row.text === "Rename approved"));
      await call("send_message", { ...target, message: "cross-question-probe" }, "ask-again");
      await until(async () => (await call("list_pending_requests", {})).items.some((item: { session_id: string; requests: { kind: string }[] }) =>
        item.session_id === created.session_id && item.requests.some(request => request.kind === "question")));
      const [panel] = (await call("list_pending_requests", target)).items;
      expect(panel).toMatchObject({ kind: "question", question: releaseQuestion });
      const answered = await call("answer_question", { ...target, block_id: panel.block_id,
        answers: [{ id: "environment", answer: "staging" }] });
      expect(answered.status).toBe("recorded");
      await until(async () => (await call("read_session", target)).messages.some((row: { text: string }) => row.text === "Cross answer received"));
      expect((await call("list_pending_requests", target)).items).toEqual([]);

      const manualText = "🪴 manual-xml-probe <anywhere_ai_message> &lt;";
      const manual = await fetch(`${state.base}/api/sessions/chat`, {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ...target, content: manualText, model_id: "qm-orchid", thinking: "high", metadata: { anywhere_source: origin },
          permission: { preset: "readonly", name: "User-selected review" } }),
      });
      expect(manual.status).toBe(200);
      await until(async () => (await call("read_session", target)).messages.some((row: { text: string }) => row.text === "Manual XML received"));
      expect(appTurns.find(turn => turn.wire.includes("manual-xml-probe"))?.wire)
        .toMatch(/^<user [^>]+>🪴 manual-xml-probe &lt;anywhere_ai_message&gt; &amp;lt;<\/user>$/);
      const literalQuery = "<anywhere_ai_message> &lt;";
      const literalSearch = await call("search_sessions", { ...filter, query: literalQuery });
      expect(literalSearch.items).toMatchObject([{ ...target, matches: [{
        snippet: manualText, cursor: expect.any(String),
      }] }]);
      const literalHit = literalSearch.items[0].matches[0];
      const literalRead = await call("read_session", { cursor: literalHit.cursor });
      expect(literalRead.messages[0].text).toBe(literalQuery);
      expect(literalRead.messages[0]).not.toHaveProperty("from");
      const attemptedOverride = await control.callTool({ ...productCommand("send_message", {
        ...target, message: "orchid-followup", permission: "full_access",
      }), _meta: { ...context, session_id: source.session_id, agent_id: "source-main", call_id: "permission-override" } });
      expect(attemptedOverride).toMatchObject({ isError: true, content: [{ type: "text",
        text: 'INVALID_ARGUMENT: Unknown field "permission". Accepted fields: session_id, product_session_id, target, message.' }] });
      const kept = await call("send_message", { ...target, message: "orchid-override" }, "keep-permission");
      await until(async () => (await client.readSessionInput(binding.engine_session_id, kept.request_id)).status === "read");
      const active = (await client.readSessionTimeline(binding.engine_session_id)).snapshot.agents[0];
      expect(active.model_id).toBe("qm-orchid");
      expect(active.thinking_level).toBe("high");
      expect(active.permission).toMatchObject({ preset: "readonly", name: "User-selected review" });

      for (const [permission, expected] of [
        ["full_access", { preset: "full_access", attitude: "proceed" }],
        ["ai_review", { preset: "workspace_default", name: "ai_review", attitude: "ai_review" }],
      ] as const) {
        const args = {
          connection_id: connection.connection_id, ...filter, title: permission,
          model: "qm:high", permission, message: "project-permission-probe",
        };
        const first = await call("create_session", args, "create-" + permission);
        expect(first).toMatchObject({ ...filter, message: { status: "delivered" } });
        const bound = services.store.session("local-user", first.session_id)!;
        await until(async () => (await client.readSessionInput(bound.engine_session_id, first.message.request_id)).status === "read");
        const firstPage = await client.readSessionTimeline(bound.engine_session_id);
        expect(firstPage.snapshot.agents[0].workspace).toMatchObject({
          id: project.workspaces[0].id, cwd: fixtureRoot.replaceAll("\\", "/"),
          list: expect.arrayContaining([expect.objectContaining({
            id: project.workspaces[0].id, device: "fixture-device",
            cwd: fixtureRoot.replaceAll("\\", "/"), root_uri: deviceFileUri("fixture-device", fixtureRoot),
          })]),
        });
        expect(firstPage.snapshot.agents[0].permission).toMatchObject(expected);
        const repeated = await call("create_session", args, "create-" + permission);
        expect(repeated).toMatchObject({ session_id: first.session_id, message: first.message });
      }
      // A registered side stays out of discovery but is a first-class destination when the ID is known.
      const { registerHostedSideChat } = await import("../services/side-chat-registry");
      registerHostedSideChat("local-user", productSid, created.session_id);
      expect((await call("list_sessions", filter)).items.map((row: { session_id: string }) => row.session_id)).not.toContain(created.session_id);
      expect((await call("read_session", { ...target, include_messages: false })).side_chat_host_id).toBe(productSid);
      const deliver = async (from: string, to: string, text: string) => {
        const bound = services.store.session("local-user", from)!;
        const config = buildProductToolsMcp("local-user", services.resolver.resolveForSession(ownerPrincipal("local-user"), {
          product_session_id: from, request_id: "side-messages",
        }));
        const sender = new Client({ name: "side-messages", version: "1" });
        try {
          await sender.connect(new StreamableHTTPClientTransport(new URL(config.url!), { requestInit: { headers: config.headers! } }));
          const response = await sender.callTool({ ...productCommand("send_message", { product_session_id: to, message: text }), _meta: { ...context, session_id: bound.engine_session_id, agent_id: bound.main_agent_id, call_id: text } });
          expect(response.isError, JSON.stringify(response.content)).not.toBe(true);
        } finally { await sender.close(); }
        await until(async () => {
          const page = await call("read_session", { product_session_id: to });
          return page.messages.some((row: { text: string; from: string }) => row.text === text && page.sources?.[row.from] === from);
        });
      };
      await deliver(created.session_id, productSid, "orchid-followup-side-to-main");
      await deliver(productSid, created.session_id, "orchid-followup-main-to-side");
      await call("send_message", { ...target, message: "interrupt-probe" }, "interrupt-request");
      await until(async () => (await call("list_pending_requests", target)).items.some((item: { kind: string }) => item.kind === "question"));
      const running = await call("read_session", target);
      expect(running.status).toBe("running");
      expect(await call("interrupt_session", { ...target, interrupt_ref: running.interrupt_ref })).toEqual({ ...target, status: "accepted",
        presentation: { type: "app_command", command: "interrupt_session", status: "done" } });
      await until(async () => (await client.readSessionTimeline(binding.engine_session_id)).snapshot.agents[0].last_outcome === "interrupted");
      expect(await call("interrupt_session", { ...target, interrupt_ref: running.interrupt_ref }, "repeat-interrupt")).toMatchObject({ status: "not_active" });
    } finally { await control.close(); installEngineBackendServicesForTests(undefined); await sourceEngine.close(); }
  } finally { stream.close(); await read; }
}, 25000);

async function withClient(owner: string, run: (client: Client) => Promise<void>): Promise<void> {
  const config = buildProductToolsMcp(owner, ownerContext(owner));
  const client = new Client({ name: "product-question-test", version: "1" });
  try {
    await client.connect(new StreamableHTTPClientTransport(new URL(config.url!), {
      requestInit: { headers: config.headers! },
    }));
    await run(client);
  } finally { await client.close(); }
}
const identity = (sessionId: string) => ({ session_id: fixtureEngineIds.get(sessionId) ?? sessionId, agent_id: "fixture", call_id: "call-question", role: "main",
  permission: { preset: "full_ask", name: null, presence: "attended", attitude: "cautious" } });

it("an unattended session and a missing or illegal permission return an error at once without creating a product wait", async () => {
  await withClient("alice", async client => {
    for (const permission of [undefined, null, { presence: "unattended" }, { presence: "unknown" }]) {
      const result = await client.callTool({ ...productCommand("ask_user_question", releaseQuestion), _meta: { ...identity("alice-session"), permission } });
      expect(result.isError).toBe(true);
      expect(result._meta).toBeUndefined();
      if (permission?.presence === "unattended") expect(JSON.stringify(result.content)).toContain("The session is unattended");
    }
  });
});

it("a valid tool credential for the same account stays stable, so a retry does not change the request config via a new iat", () => {
  const context = ownerContext("alice");
  const first = buildProductToolsMcp("alice", context);
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + 2000);
  try {
    const second = buildProductToolsMcp("alice", context);
    expect(first.headers!.Authorization === second.headers!.Authorization).toBe(true);
  } finally { clock.mockRestore(); }
});

/** The block a question suspends with (engine TL-10): the form, and the two fields the engine reads
 *  from it — the deadline, and the sentence put in the failed tool result when nobody answers in time.
 *  Exact shape: nothing else may ride on the block. The clock reading is checked by its distance
 *  from now, not as a literal. */
function expectSuspendedBlock(meta: unknown, payload: unknown) {
  const block = (meta as { outcome: string; block: Record<string, unknown> }).block;
  expect((meta as { outcome: string }).outcome).toBe("suspended");
  expect(Object.keys(block).sort()).toEqual(["deadline_at", "kind", "payload", "timeout_result"]);
  expect({ ...block, deadline_at: null }).toEqual({ kind: "question", payload, deadline_at: null,
    timeout_result: "用户在 10 分钟内没有回答，已超时结束。" });
  const left = (block.deadline_at as number) - Date.now() / 1000;
  expect(left).toBeGreaterThan(9 * 60); expect(left).toBeLessThan(10 * 60 + 30);
}

it("the product MCP advertises session controls and the structured question contract and suspends with all question types", async () => {
  await withClient("alice", async client => {
    const listed = await client.listTools();
    expect(listed._meta).toEqual({ protocol: "anywhere-v2", product_toolbox: "Anywhere" });
    expect(listed.tools.map(tool => tool.name)).toEqual(["use", "use_with_approval"]);
    expect(listed.tools[1].inputSchema.properties?.command.enum).toEqual([
      "create_session", "resolve_approval", "answer_question", "rename_session", "interrupt_session",
    ]);
    const schema = listed.tools[0].inputSchema;
    expect(schema.properties?.command.enum).toContain("send_message");
    expect(schema.properties?.command.enum).not.toContain("list_session_subagents");
    // Two declared fields and a closed top level: the model fills `command` and `command_args`, nothing else.
    expect(schema.required).toEqual(["command", "command_args"]);
    expect(Object.keys(schema.properties!)).toEqual(["command", "command_args"]);
    expect(schema.additionalProperties).toBe(false);
    expect((schema.properties?.command_args as { type?: string }).type).toBe("object");
    expect(schema.properties?.command.enum).toContain("ask_user_question");
    const wrongEntry = await client.callTool({ name: "use_with_approval", arguments: { command: "ask_user_question", command_args: releaseQuestion }, _meta: identity("alice-session") });
    expect(wrongEntry.isError).toBe(true);
    expect(wrongEntry._meta).toBeUndefined();
    const payload = { ...releaseQuestion, questions: [
      ...releaseQuestion.questions,
      { id: "checks", title: "Which checks?", type: "multi_select", options: ["tests", "lint"] },
      { id: "notes", title: "Release notes?", type: "text" },
    ] };
    const result = await client.callTool({ name: "use", arguments: { command: "ask_user_question", command_args: payload }, _meta: identity("alice-session") });
    expect(result.isError).not.toBe(true);
    expectSuspendedBlock(result._meta, payload);
    expect(JSON.stringify(result).includes("block_id")).toBe(false);
  });
});

it("accepts the shipped ask_user_question examples from the skill and reference over MCP HTTP", async () => {
  const guide = join(__dirname, "../../builtin-skills/anywhere-usage-guide");
  await withClient("alice", async client => {
    for (const file of ["SKILL.md", "references/app-control.md"]) {
      const text = readFileSync(join(guide, file), "utf8");
      const examples = [...text.matchAll(/```json\r?\n([\s\S]*?)\r?\n```/g)].map(match => JSON.parse(match[1]));
      const calls = (file === "SKILL.md" ? examples.map(input => ({ name: "use", arguments: input })) : examples)
        .filter(call => call.arguments.command === "ask_user_question");
      expect(calls.length, file).toBeGreaterThan(0);
      for (const call of calls) {
        const result = await client.callTool({ ...call, _meta: identity("alice-session") });
        expect(result.isError).not.toBe(true);
        expectSuspendedBlock(result._meta, call.arguments.command_args);
      }
    }
  });
});

it("no account credential, a cross-account session or a missing engine identity can create a wait", async () => {
  expect((await fetch(`${state.base}/api/product-tools/mcp`, { method: "POST" })).status).toBe(401);
  await withClient("alice", async client => {
    for (const args of [
      { arguments: releaseQuestion, _meta: identity("bob-session") },
      { arguments: releaseQuestion },
    ]) {
      const result = await client.callTool({ ...productCommand("ask_user_question", args.arguments), _meta: args._meta });
      expect(result.isError).toBe(true);
      expect(result._meta).toBeUndefined();
    }
  });
});

it("any input other than command plus command_args is refused with the shape named, and creates no wait", async () => {
  await withClient("alice", async client => {
    const meta = identity("alice-session");
    // Each shape is one a model actually sent to the product: the old `args` name, the command nested inside
    // it, fields beside `command` (the flat shape), `command_args` left out, and `command_args` not an object.
    const retired = [
      retiredShapes.oldArgsName("ask_user_question", releaseQuestion),
      retiredShapes.commandInsideOldArgs("list_models"),
      retiredShapes.commandInside("ask_user_question", releaseQuestion),
      retiredShapes.flat("ask_user_question", releaseQuestion),
      retiredShapes.missingCommandArgs("ask_user_question"),
      retiredShapes.commandArgsNotObject("ask_user_question"),
      { command: "ask_user_question", command_args: releaseQuestion, title: "beside command_args" },
    ].map(retiredCall);
    for (const call of retired) {
      const result = await client.callTool({ ...call, _meta: meta });
      expect(result.isError, JSON.stringify(call.arguments)).toBe(true);
      expect(result._meta, JSON.stringify(call.arguments)).toBeUndefined();
      expect((result.content as Array<{ text: string }>)[0].text, JSON.stringify(call.arguments)).toBe(SHAPE_ERROR);
      expect(SHAPE_ERROR).toContain('"command_args"');
    }
    // The declared shape is accepted: the fields reach the command as given, and an empty object for a
    // command without fields is accepted too.
    const declared = await client.callTool({ ...productCommand("ask_user_question", releaseQuestion), _meta: meta });
    expect(declared.isError).not.toBe(true);
    expectSuspendedBlock(declared._meta, releaseQuestion);
    const noFields = await client.callTool({ ...productCommand("list_environment_variables"), _meta: meta });
    expect(noFields.isError, JSON.stringify(noFields.content)).not.toBe(true);
  });
});

it("invalid structured questions and legacy arguments fail without creating a wait", async () => {
  const choice = releaseQuestion.questions[0];
  const invalid: Array<Record<string, unknown>> = [
    {},
    { question: "Legacy question", options: ["a"] },
    { header: "域名", question: "绑定哪个域名？", answers: ["用 IP 访问", "绑定域名"], multi: false, required: true },
    { questions: [{ options: [{ description: "delete", id: "d" }], question: "How?", title: "T" }] },
    { ...releaseQuestion, title: "" },
    { ...releaseQuestion, title: " \n " },
    { ...releaseQuestion, title: 42 },
    { ...releaseQuestion, extra: true },
    { title: "Panel" },
    { title: "Panel", questions: [] },
    { title: "Panel", questions: {} },
    { title: "Panel", questions: [null] },
    { title: "Panel", questions: [[]] },
    { title: "Panel", questions: [choice, choice] },
    { title: "Panel", questions: [choice, { ...choice, id: " environment " }] },
    ...[
      { ...choice, id: "" }, { ...choice, id: "  " }, { ...choice, id: 1 },
      { ...choice, title: " " }, { ...choice, title: null },
      { ...choice, type: "unknown" }, { ...choice, extra: "bad" },
      { id: "q", title: "Missing type" },
      { id: "q", title: "Missing options", type: "single_select" },
      { id: "q", title: "Missing options", type: "multi_select" },
      { ...choice, options: [] }, { ...choice, options: "a" },
      // A model wrote options as objects with their own description; an option is the sentence itself.
      { ...choice, options: [{ id: "keep", description: "Leave it" }] },
      { ...choice, options: [42] }, { ...choice, options: [""] }, { ...choice, options: [" "] },
      { ...choice, options: ["prod", "prod"] }, { ...choice, options: ["prod", " prod "] },
      { ...choice, type: "multi_select", options: ["tests", "tests"] },
      { id: "q", title: "Text", type: "text", options: [] },
      { id: "q", title: "Text", type: "text", options: ["a"] },
      { id: "q", title: "Text", type: "text", options: null },
    ].map(question => ({ title: "Panel", questions: [question] })),
  ];
  await withClient("alice", async client => {
    for (const args of invalid) {
      const result = await client.callTool({ ...productCommand("ask_user_question", args), _meta: identity("alice-session") });
      expect(result.isError, JSON.stringify(args)).toBe(true);
      expect(result._meta, JSON.stringify(args)).toBeUndefined();
    }
  });
});
