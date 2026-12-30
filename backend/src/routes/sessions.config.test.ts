/**Request config assembly (product-side config → the new engine's declared top-level keys):
 *
  * This layer is the migration's core assertion surface — the new engine answers **400 INVALID_CONFIG** for unknown keys, so
  * "what shape do we actually send" must be locked section by section:
  * - the top-level key set stays within the declared contract (no legacy field such as project_rules/global_rules/runtime_instructions/
  *   devices[].device_id may leak out);
  * - model keys, device tokens, MCP auth and the hook auth_secret may only be `$enc` envelopes;
  * - a skill item is `{name, device, path}` and device must be in this config's device list;
  * - a subagent definition carries only keys the new engine knows (description passes through verbatim; legacy mcps/hooks are not delivered);
  * - hook ids carry a timing suffix (the engine dedupes across timings), covering both wait.* timings;
  * - the system prompt is the only landing point for product instructions: global/project rules are spliced into system_prompt.
 */

import Database from "better-sqlite3";
import request from "supertest";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openEngineConfigFacts, registerConfigFixture, startRustLocalConfigFixture, startRustPermissionChatFixture, waitForEngineFact } from "../../test-fixtures/rust-config-facts";

import { SCHEMA_SQL } from "../db/schema";
import { buildModelConfigFromModelId, buildReviewerModelConfig, listModelInCatalogue, resolveModelWire, storedModelDefinition } from "../services/model-config";

const { testDb, client, resourcesFixture, lastPolicy } = vi.hoisted(() => ({
  resourcesFixture: { localSkillPath: "/skills/browser", real: undefined as undefined | { modelBase: string; seal(value: string): { $enc: string } } },
  testDb: { current: null as unknown as Database.Database },
  // The engine holds the model and tier a session last ran on, and a request that names neither keeps them. The
  // stub does the same: it remembers the policy of the latest submission per session and shows it on the main
  // agent, so "keep the session's" is exercised against what was really submitted. A case that sets its own
  // snapshot with mockResolvedValueOnce still gets exactly that.
  lastPolicy: new Map<string, { model_id: string; thinking_level: string }>(),
  client: {
    submitSessionInput: vi.fn(async (input: { request_id: string; session_id: string; config?: { agent?: { model_policy?: { model_id?: string; thinking_level?: string } } } }) => {
      const policy = input.config?.agent?.model_policy;
      if (policy?.model_id && policy.thinking_level) lastPolicy.set(input.session_id, { model_id: policy.model_id, thinking_level: policy.thinking_level });
      return { status: "accepted", request_id: input.request_id };
    }),
    readSessionInput: vi.fn(),
    readSessionTimeline: vi.fn(async (sessionId: string) => {
      const policy = lastPolicy.get(sessionId);
      return { items: [], before: null, observation_cursor: "stub",
        snapshot: { session_id: sessionId, main_agent_id: "agent_default", agent_id: "agent_default", queued_inputs: [], pending_blocks: [],
          agents: policy ? [{ agent_id: "agent_default", ...policy }] : [] } };
    }),
  },
}));

vi.mock("../db", () => ({ getDb: () => testDb.current }));
vi.mock("../services/engine/connection", () => ({
  getClient: () => client,
  EngineNotRegisteredError: class EngineNotRegisteredError extends Error {},
}));
vi.mock("../services/engine/request-context", async importOriginal => {
  const actual = await importOriginal<typeof import("../services/engine/request-context")>();
  const context = { connection: { kind: "builtin_local" }, principal: { owner_user_id: "local-user" }, target: { scope: "agent_session", product_session_id: "s1", engine_session_id: "s1", main_agent_id: "agent_default", connection_id: "fixture", product_id: "fixture", binding_revision: "1" } };
  return { ...actual, currentEngineRequest: () => ({ context, principal: context.principal, sessions: new Map() }) };
});
vi.mock("../services/product-tools-scope", async importOriginal => {
  const actual = await importOriginal<typeof import("../services/product-tools-scope")>();
  return { ...actual, captureProductToolsScope: () => undefined };
});
vi.mock("../services/engine/seal", () => ({
  sealSecret: async (value: string) => resourcesFixture.real?.seal(value) ?? { $enc: `enc(${value})` },
}));
// Resource pools and hooks: controlled lists are used (the real implementations scan the disk, which is irrelevant to shape assertions).
vi.mock("../services/resource-service", () => ({
  buildGlobalNamedSkills: () => [
        { name: "browser-guide", description: "Browser guide", config: { location: { deviceId: "d-local", path: resourcesFixture.localSkillPath } } },
        { name: "remote-skill", description: "Remote guide", config: { location: { deviceId: "d-absent", path: "/skills/remote" } } },
  ],
  buildGlobalMcps: () => resourcesFixture.real ? [] : [
    { name: "local-bridge", transport: "stdio", command: "node", args: ["bridge.js"], env: { TOKEN: "x" } },
    { name: "remote-mcp", transport: "http", url: "https://mcp.example/mcp", headers: { Authorization: "Basic mcp-token", "X-Tenant": "t1" }, meta: { tenant: { id: "t1" } } },
  ],
  buildGlobalSubagents: () => [{
    name: "researcher",
        label: "Researcher",
        description: "Handles search and investigation",
        system_prompt: "You are a researcher.",
    tools: resourcesFixture.real ? ["Bash"] : ["Read"],
    skills: [{ location: { deviceId: "d-local", path: resourcesFixture.localSkillPath } }],
    model_config: resourcesFixture.real
      ? { provider: "openai", api_format: "chat", model: "child-model", id: "child-fixture-model", api_key: "child-secret", base_url: resourcesFixture.real.modelBase }
      : { provider: "anthropic", model: "child-model", id: "child-fixture-model", api_key: "child-secret", base_url: "https://child.example" },
    limit_config: { max_iters: 20 },
        permission: { preset: "readonly", name: "Product child reading mode" },
  }, {
        // The definition states no run limit at all: everything inherits the system-level run config.
    name: "note-taker",
        label: "Scribe",
        system_prompt: "You are a scribe.",
  }],
    buildGlobalRules: () => ["global rule one"],
  createSubagentResourceResolver: () => ({ resolveSkill: () => undefined, resolveMcp: () => undefined }),
  listMcp: () => [],
  listSkills: () => [],
  listSubagents: () => [],
}));
vi.mock("../services/project-resources", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/project-resources")>();
  return {
    ...actual,
    scanProjectResources: () => ({
            rules: ["project rule one"],
      skills: [],
      mcps: [],
      subagents: [],
    }),
  };
});

import sessionsRouter from "./sessions";
import agentsRouter from "./agents";
import { buildEngineRequestConfig, collectChatResources, toEngineReviewerModel } from "./_sessionHelpers";
import { toNextInputConfig } from "../services/engine/request-context";
import { saveSubagentModelScope } from "../services/subagent-models";
import { saveAiReviewModel } from "../services/ai-review-model";

it("sends one Write grant for both roles, preserving restrictions and unrelated tools", () => {
  const rules = [{ tools: "Edit", decision: "deny", match: { path_matches: "private/*" } }];
  const config = toNextInputConfig({
    model: { id: "m1", name: "fixture", base_url: "https://model.example/v1" },
    tools: ["Read", "Write", "Edit", "apply_patch", "ApplyPatch", "docs.Edit"],
    permission: { rules }, subagents: [{ name: "worker", tools: ["Edit", "Write"],
      permission: { rules } }],
  }, "fixture");
  const permission = { rules: [{ ...rules[0], tools: "Write" }] };
  expect(config.agent).toMatchObject({ tools: ["Read", "Write", "docs.Edit"] });
  // TL-37: the removed key is never produced, on the main agent or on a subagent.
  expect(config.agent).not.toHaveProperty("disabled_tools");
  expect(config.permission).toEqual(permission);
  expect(config.subagents).toMatchObject([{ tools: ["Write"], permission }]);
  expect(config.subagents[0]).not.toHaveProperty("disabled_tools");
  expect(rules[0].tools).toBe("Edit");
});

it("normalizes the Write grant behind a '!'-prefixed exclusion and keeps the array purely exclusive", () => {
  const config = toNextInputConfig({
    model: { id: "m1", name: "fixture", base_url: "https://model.example/v1" },
    tools: ["!Edit"], permission: { preset: "readonly" },
    subagents: [{ name: "worker", tools: ["!apply_patch", "!Read"], mcps: ["docs"] }],
  }, "fixture");
  expect(config.agent).toMatchObject({ tools: ["!Write"] });
  expect(config.subagents).toMatchObject([{ tools: ["!Write", "!Read"], mcps: ["docs"] }]);
});

it("passes the literal \"all\" and an explicit empty selection through untouched", () => {
  const base = { model: { id: "m1", name: "fixture", base_url: "https://model.example/v1" }, permission: { preset: "readonly" } };
  expect(toNextInputConfig({ ...base, tools: "all" }, "fixture").agent).toMatchObject({ tools: "all" });
  expect(toNextInputConfig({ ...base, tools: [] }, "fixture").agent).toMatchObject({ tools: [] });
});

it("refuses the removed disabled_tools key by name on the main agent and on every subagent (TL-37)", () => {
  const base = { model: { id: "m1", name: "fixture", base_url: "https://model.example/v1" }, permission: { preset: "readonly" } };
  for (const [source, where] of [
    [{ ...base, disabled_tools: ["Read"] }, "Configuration"],
    [{ ...base, subagents: [{ name: "worker", description: "d", system_prompt: "s", disabled_tools: ["Read"] }] }, "subagents[0]"],
  ] as const) {
    const literal = where.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    expect(() => toNextInputConfig(source, "fixture")).toThrow(expect.objectContaining({
      status: 400, code: "INVALID_CONFIG", retryable: false, message: expect.stringMatching(
        new RegExp(`^${literal} key disabled_tools has been removed; use the tools selection instead`),
      ),
    }));
  }
  // A null value is still a present key: it is refused rather than silently accepted.
  expect(() => toNextInputConfig({ ...base, disabled_tools: null }, "fixture")).toThrow(expect.objectContaining({ code: "INVALID_CONFIG" }));
});

it("omits absent agent details and preserves the workspace list without an active selection", () => {
  const source = {
    model: { id: "m1", name: "fixture", base_url: "https://model.example/v1" },
    permission: { preset: "readonly" },
    agent_name: "agent_default",
    workspaces: { active: "", list: [{ id: "dev", path: "/fixture", device: "local" }] },
  };
  const config = toNextInputConfig(source, "fixture");
  expect(config.agent).toStrictEqual({ name: "agent_default", model_policy: { model_id: "m1" } });
  const list = [{ id: "dev", root_uri: "file://local/fixture" }];
  expect(config.workspaces).toStrictEqual({ list });
  expect(source.workspaces.active).toBe("");
  expect(toNextInputConfig({ ...source, workspaces: { ...source.workspaces, active: "dev" } }, "fixture").workspaces)
    .toStrictEqual({ list, active: "dev" });
});

/** The new engine request config's closed top-level keys (anything else is an immediate 400). */
const CONFIG_KEYS = [
  "agent_name", "agent_label", "system_prompt", "model", "context", "tools",
  "mcps", "skills", "budget", "subagents", "devices", "workspaces", "hooks", "permission", "max_running_subagents",
];

function makeApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use("/api/sessions", sessionsRouter);
  app.use("/api/agents", agentsRouter);
  return app;
}

function insertSession(id: string): void {
  const now = new Date().toISOString();
  testDb.current
    .prepare(
      "INSERT INTO sessions (id, agent_id, owner_user_id, title, project_path, created_at, updated_at) "
        + "VALUES (?, 'agent_default', 'local-user', ?, '/tmp/proj', ?, ?)",
    )
    .run(id, id, now, now);
}

function insertDefaultAgent(overrides: { tool_ids?: string | null; context_config?: string; limit_config?: string } = {}): void {
  const now = new Date().toISOString();
  testDb.current.prepare(
    "INSERT INTO agents (id,name,description,tool_ids,context_config,limit_config,is_default,created_at,updated_at) "
      + "VALUES (?,?,?,?,?,?,1,?,?)",
  ).run(
    "agent_default",
        "Main agent",
        "Test main agent",
    overrides.tool_ids === undefined ? null : overrides.tool_ids,
    overrides.context_config ?? "{}",
    overrides.limit_config ?? "{}",
    now,
    now,
  );
}

function insertModel(): void {
  const ts = new Date().toISOString();
  testDb.current.prepare(
    `INSERT INTO providers (id, owner_user_id, name, provider_type, base_url, api_key, enabled, created_at, updated_at)
     VALUES ('p1','local-user','p1','openai','https://api.example.com/v1','sk-test',1,?,?)`,
  ).run(ts, ts);
  testDb.current.prepare(
    // Every real model declares thinking tiers, and a run names one.
    `INSERT INTO models (id, owner_user_id, provider_id, model, api_format, context_size, created_at, updated_at, definition)
     VALUES ('m1','local-user','p1','gpt-4o-mini','chat',128000,?,?,?)`,
  ).run(ts, ts, JSON.stringify({ thinking: { supports_off: true, off_position: 2, levels: [{ name: "low" }, { name: "high" }] } }));
}

function insertDevice(deviceId: string, type: "local" | "http", config: Record<string, unknown>, headers: Record<string, string> = {}): void {
  const now = new Date().toISOString();
  testDb.current.prepare(
    "INSERT INTO devices (id, device_id, name, type, base_url, headers, config, enabled, owner_user_id, created_at, updated_at) "
      + "VALUES (?,?,?,?,?,?,?,1,'local-user',?,?)",
  ).run(
    `row_${deviceId}`,
    deviceId,
    deviceId,
    type,
    type === "http" ? "https://device.example" : null,
    JSON.stringify(headers),
    JSON.stringify(config),
    now,
    now,
  );
}

beforeEach(() => {
  resourcesFixture.localSkillPath = "/skills/browser";
  resourcesFixture.real = undefined;
  testDb.current = new Database(":memory:");
  testDb.current.exec(SCHEMA_SQL);
  insertDefaultAgent();
  insertModel();
  testDb.current.prepare("INSERT INTO settings(owner_user_id,key,value,updated_at) VALUES ('local-user','engine_hook_token','hook-token','now')").run();
  client.submitSessionInput.mockClear();
  client.readSessionInput.mockReset();
  client.readSessionTimeline.mockClear();
  lastPolicy.clear();
});

afterEach(() => {
  testDb.current?.close();
});

describe("message metadata forwarding", () => {
  it("attributes HTML answers only on a validated card submission, including queued and consumed replies", async () => {
    insertSession("s1");
    const app = makeApp();
    const html_action = { answer_id: "a1", block: 0, data: { choice: "B" } };
    const body = { session_id: "s1", content: JSON.stringify(html_action.data), model_id: "m1", thinking: "high" };
    await request(app).post("/api/sessions/chat").send({ ...body, metadata: { anywhere_html: html_action, custom: 7 } }).expect(200);
    expect(client.submitSessionInput.mock.calls[0]![0].input.metadata).toEqual({ custom: 7 });
    const answer = { kind: "assistant_message", item_id: "a1", seq: 4, text: "```html\n<button>B</button>\n```" };
    const opening = { snapshot: { queued_inputs: [] }, items: [answer] };
    client.readSessionTimeline.mockResolvedValueOnce(opening)
      .mockResolvedValueOnce({ ...opening, snapshot: { queued_inputs: [{ kind: "user_message" }] } })
      .mockResolvedValueOnce({ ...opening, items: [answer, { kind: "input", seq: 5 }] });
    const submit = () => request(app).post("/api/sessions/chat").send({ ...body, html_action });
    await submit().expect(200);
    expect(client.submitSessionInput.mock.calls[1]![0].input).toMatchObject({ text: body.content, metadata: { anywhere_html: html_action } });
    await submit().expect(409);
    await submit().expect(409);
    await request(app).post("/api/sessions/chat").send({ ...body, content: "other", html_action }).expect(400);
    expect(client.submitSessionInput).toHaveBeenCalledTimes(2);
  });
  it("sends only the visible card answer to the model and keeps the UI state in metadata", async () => {
    insertSession("s1");
    const app = makeApp();
    const html_action = { answer_id: "a3", block: 0, text: "今天选 B", data: { selected: "B", history: ["A", "B"] } };
    const body = { session_id: "s1", content: html_action.text, model_id: "m1", thinking: "high", html_action };
    client.readSessionTimeline.mockResolvedValueOnce({ snapshot: { queued_inputs: [] }, items: [
      { kind: "assistant_message", item_id: "a3", seq: 4, text: "```html\n<button>B</button>\n```" },
    ] });
    await request(app).post("/api/sessions/chat").send(body).expect(200);
    expect(client.submitSessionInput.mock.calls[0]![0].input).toEqual({ kind: "message", text: html_action.text, metadata: { anywhere_html: html_action } });
    await request(app).post("/api/sessions/chat").send({ ...body, content: "different text" }).expect(400);
    await request(app).post("/api/sessions/chat").send({ ...body, html_action: { ...html_action, text: "  " } }).expect(400);
    expect(client.submitSessionInput).toHaveBeenCalledTimes(1);
  });
  it("keeps result HTML and replay state in metadata and delivers only the declared text", async () => {
    insertSession("s1");
    const app = makeApp();
    const html_action = { answer_id: "a4", block: 0, text: "选择 B，编号 b<3", html: '<b style="color:purple">选项 B</b>',
      data: { choiceId: "b<3", history: ["private-draft"] } };
    const body = { session_id: "s1", content: html_action.text, model_id: "m1", thinking: "high", html_action };
    client.readSessionTimeline.mockResolvedValueOnce({ snapshot: { queued_inputs: [] }, items: [
      { kind: "assistant_message", item_id: "a4", seq: 4, text: "```html\n<button>B</button>\n```" },
    ] });
    await request(app).post("/api/sessions/chat").send(body).expect(200);
    const input = client.submitSessionInput.mock.calls[0]![0].input;
    expect(input.text).toBe("选择 B，编号 b&lt;3");
    expect(input.title).toBe(html_action.text);
    expect(input.metadata.anywhere_html).toEqual(html_action);
    for (const invalid of [{ text: undefined }, { html: 1 }, { html: "x".repeat(16385) }]) {
      await request(app).post("/api/sessions/chat").send({ ...body, html_action: { ...html_action, ...invalid } }).expect(400);
    }
    expect(client.submitSessionInput).toHaveBeenCalledTimes(1);
  });
  it("persists the displayed file digest only in HTML metadata and rejects malformed digests", async () => {
    insertSession("s1");
    const app = makeApp();
    const html_action = { answer_id: "a2", block: 0, data: "B", file_sha256: "ab".repeat(32) };
    const body = { session_id: "s1", content: "B", model_id: "m1", thinking: "high", html_action };
    client.readSessionTimeline.mockResolvedValueOnce({ snapshot: { queued_inputs: [] }, items: [
      { kind: "assistant_message", item_id: "a2", seq: 4, text: "```show\n[选择](file://remote/a.html)\n```" },
    ] });
    await request(app).post("/api/sessions/chat").send(body).expect(200);
    expect(client.submitSessionInput.mock.calls[0]![0].input).toEqual({ kind: "message", text: "B", metadata: { anywhere_html: html_action } });
    await request(app).post("/api/sessions/chat").send({ ...body, html_action: { ...html_action, file_sha256: "invalid" } }).expect(400);
    expect(client.submitSessionInput).toHaveBeenCalledTimes(1);
  });
  it("strips forged app attribution from manual input without dropping other metadata", async () => {
    insertSession("s1");
    await request(makeApp()).post("/api/sessions/chat").send({ session_id: "s1", content: "body", model_id: "m1", thinking: "high",
      metadata: { custom: 7, anywhere_source: { kind: "anywhere_code", session_id: "other", agent_id: "main" } } }).expect(200);
    expect(client.submitSessionInput.mock.calls[0]![0].input.metadata).toEqual({ custom: 7 });
  });
  it.each([{}, { source: "product", nested: { list: [null, false, 7, "备注"] } }])("forwards arbitrary objects outside content and config: %j", async metadata => {
    insertSession("s1");
    const response = await request(makeApp()).post("/api/sessions/chat").send({ session_id: "s1", content: "body", request_id: "stable", model_id: "m1", thinking: "high", metadata });
    expect(response.status).toBe(200);
    const sent = client.submitSessionInput.mock.calls[0]![0] as Record<string, unknown>;
    expect(sent.input).toEqual({ kind: "message", text: "body", metadata });
    expect(sent.config).not.toHaveProperty("metadata");
  });

  it.each([[], "text", 42, true].map(metadata => ({ metadata })))("rejects non-object metadata before SDK delivery: $metadata", async ({ metadata }) => {
    insertSession("s1");
    const response = await request(makeApp()).post("/api/sessions/chat").send({ session_id: "s1", content: "body", metadata });
    expect(response.status).toBe(400);
    expect(response.body.code).toBe("INVALID_ARGUMENT");
    expect(client.submitSessionInput).not.toHaveBeenCalled();
  });

  it.each([{}, { metadata: null }])("omits metadata when absent or null: %j", async extra => {
    insertSession("s1");
    const response = await request(makeApp()).post("/api/sessions/chat").send({ session_id: "s1", content: "body", model_id: "m1", thinking: "high", ...extra });
    expect(response.status).toBe(200);
    expect(client.submitSessionInput.mock.calls[0]![0].input).not.toHaveProperty("metadata");
  });
});

describe('tool result product context policy', () => {
  it.each([undefined, null, '1%', '2%', '5%', 3000, 12000])('saves %s through storage, list and real chat assembly', async value => {
    insertSession('s-tool-context');
    const context = { trigger_ratio: 0.7, reserve_ratio: 0.3, retained: { extra: true }, ...(value === undefined ? {} : { tool_result_limit: value }) };
    const expected = value == null ? '2%' : value;
    const update = await request(makeApp()).post('/api/agents/update').send({ context_config: context });
    expect(update.status).toBe(200);
    const stored = JSON.parse((testDb.current.prepare("SELECT context_config FROM agents WHERE id='agent_default'").get() as { context_config: string }).context_config);
    expect(stored).toEqual({ ...context, tool_result_limit: expected });
    const listing = await request(makeApp()).post('/api/agents/list').send({}).expect(200);
    expect(listing.body.items[0].context_config).toEqual(stored);
    expect(listing.body.items[0].tool_result_limit_adjusted).toBe(false);
    await request(makeApp()).post('/api/sessions/chat').send({ session_id: 's-tool-context', model_id: 'm1', thinking: 'high', content: 'tool context' }).expect(200);
    expect(client.submitSessionInput.mock.calls.at(-1)![0].config.agent.context).toMatchObject({ tool_result_limit: expected, trigger_ratio: 0.7, reserve_ratio: 0.3 });
  });

  it('does not forward a stored user_message_limit: the engine contract declares no user message size limit', async () => {
    insertSession('s-stale-user-limit');
    // A product database written before the key was removed from the engine's request contract still carries it.
    // Two whitelists sit in series on the chat path (toEngineContext, then the legacy → current config conversion in
    // request-context.ts): restoring the key in either one alone is masked by the other, so this case stays green
    // with a single-hole regression and only goes red when both forward it again.
    testDb.current.prepare("UPDATE agents SET context_config=? WHERE id='agent_default'").run(JSON.stringify({ trigger_ratio: 0.7, tool_result_limit: '3%', user_message_limit: '3%' }));
    await request(makeApp()).post('/api/sessions/chat').send({ session_id: 's-stale-user-limit', model_id: 'm1', thinking: 'high', content: 'stale key is not forwarded' }).expect(200);
    const context = client.submitSessionInput.mock.calls.at(-1)![0].config.agent.context;
    expect(context).toMatchObject({ trigger_ratio: 0.7, tool_result_limit: '3%' });
    expect(context).not.toHaveProperty('user_message_limit');
  });

  it.each(['6%', '7%', '10%'])('rejects new %s atomically without changing context or limits', async value => {
    testDb.current.prepare("UPDATE agents SET context_config=?, limit_config=? WHERE id='agent_default'").run('{"tool_result_limit":"4%","reserve_ratio":"0.3"}', '{"max_retries":3}');
    await request(makeApp()).post('/api/agents/update').send({ context_config: { tool_result_limit: value }, limit_config: { max_retries: 7 } }).expect(400);
    const stored = testDb.current.prepare("SELECT context_config,limit_config FROM agents WHERE id='agent_default'").get() as { context_config: string; limit_config: string };
    expect(JSON.parse(stored.context_config)).toEqual({ tool_result_limit: '4%', reserve_ratio: '0.3' });
    expect(JSON.parse(stored.limit_config)).toEqual({ max_retries: 3 });
    expect(client.submitSessionInput).not.toHaveBeenCalled();
  });

  it('keeps context objects non-null and retains full replacement semantics', async () => {
    testDb.current.prepare("UPDATE agents SET context_config=? WHERE id='agent_default'").run('{"tool_result_limit":"4%","old_field":true}');
    await request(makeApp()).post('/api/agents/update').send({ context_config: null }).expect(400);
    const update = await request(makeApp()).post('/api/agents/update').send({ context_config: { tool_result_limit: '1%' } }).expect(200);
    expect(update.body.context_config).toEqual({ trigger_ratio: 0.8, tool_result_limit: '1%' });
    expect(update.body.context_config).not.toHaveProperty('old_field');
  });

  it('reads legacy 10 as effective 5 with notice, never mutates on reads, and confirms normalization on the next context save', async () => {
    insertSession('s-tool-legacy');
    const raw = { tool_result_limit: '10%', reserve_ratio: 0.3, retained: { extra: true } };
    testDb.current.prepare("UPDATE agents SET context_config=? WHERE id='agent_default'").run(JSON.stringify(raw));
    const listing = await request(makeApp()).post('/api/agents/list').send({}).expect(200);
    expect(listing.body.items[0]).toMatchObject({ context_config: { ...raw, trigger_ratio: 0.8, tool_result_limit: '5%' }, tool_result_limit_adjusted: true });
    await request(makeApp()).post('/api/agents/update').send({ limit_config: { max_retries: 4 } }).expect(200);
    expect(JSON.parse((testDb.current.prepare("SELECT context_config FROM agents WHERE id='agent_default'").get() as { context_config: string }).context_config)).toEqual(raw);
    await request(makeApp()).post('/api/sessions/chat').send({ session_id: 's-tool-legacy', model_id: 'm1', thinking: 'high', content: 'legacy tool context' }).expect(200);
    expect(client.submitSessionInput.mock.calls.at(-1)![0].config.agent.context.tool_result_limit).toBe('5%');
    const update = await request(makeApp()).post('/api/agents/update').send({ context_config: { ...listing.body.items[0].context_config, trigger_ratio: 0.75 } }).expect(200);
    expect(update.body).toMatchObject({ context_config: { ...raw, tool_result_limit: '5%', trigger_ratio: 0.75 }, tool_result_limit_adjusted: false });
  });

  it.each(['4%', 3000])('keeps child fragments partial so absent limits inherit parent %s rather than product default 2', async parentLimit => {
    const config = await buildEngineRequestConfig({ agentName: 'm', agentLabel: 'M', systemPrompt: 's', modelConfig: { model: 'm', api_key: 'k' }, contextConfig: { tool_result_limit: parentLimit }, resources: { skills: [], mcps: [], subagents: [      { name: 'inherit', description: 'inherit', system_prompt: 's' },
      { name: 'fragment', description: 'fragment', system_prompt: 's', context: { window: 64000, reserve_ratio: 0.2 } },
      { name: 'legacy', description: 'legacy', system_prompt: 's', context: { tool_result_limit: '10%', window: 32000 } },
      { name: 'fixed', description: 'fixed', system_prompt: 's', context: { tool_result_limit: 12000 } },
    ] } });
    expect(config.context).toMatchObject({ tool_result_limit: parentLimit });
    const children = config.subagents as Array<Record<string, unknown>>;
    expect(children[0]).not.toHaveProperty('context');
    expect(children[1].context).toEqual({ window: 64000, reserve_ratio: 0.2 });
    expect(children[2].context).toEqual({ tool_result_limit: '5%', window: 32000 });
    expect(children[3].context).toEqual({ tool_result_limit: 12000 });
  });
});

describe('runtime retry policy', () => {
  it.each([undefined, null, 1, 3, 10, 20, Number.MAX_SAFE_INTEGER])('subagent concurrency %s survives update → storage → list → SDK at config top level', async max_running_subagents => {
    insertSession('s-concurrency');
    const update = await request(makeApp()).post('/api/agents/update').send({ limit_config: max_running_subagents === undefined ? {} : { max_running_subagents } });
    expect(update.status).toBe(200);
    const stored = JSON.parse((testDb.current.prepare("SELECT limit_config FROM agents WHERE id='agent_default'").get() as { limit_config: string }).limit_config);
    expect(stored.max_running_subagents).toBe(max_running_subagents ?? null);
    expect(stored.max_iters).toBeNull();
    const listing = await request(makeApp()).post('/api/agents/list').send({});
    expect(listing.body.items[0].limit_config).toEqual(stored);
    const chat = await request(makeApp()).post('/api/sessions/chat').send({ session_id: 's-concurrency', model_id: 'm1', thinking: 'high', content: 'concurrency' });
    expect(chat.status).toBe(200);
    const config = client.submitSessionInput.mock.calls.at(-1)![0].config;
    expect(config).toHaveProperty('max_running_subagents', max_running_subagents ?? null);
    expect(config.agent.budget).toEqual({ max_steps: null, max_wall_s: 86400 });
    for (const child of config.subagents) {
      expect(child).not.toHaveProperty('max_running_subagents');
      expect(child.budget).not.toHaveProperty('max_running_subagents');
    }
  });
  it.each([0, -1, 1.5, '10', true, Number.MAX_SAFE_INTEGER + 1])('rejects invalid subagent concurrency %s atomically', async max_running_subagents => {
    testDb.current.prepare("UPDATE agents SET context_config=?, limit_config=? WHERE id='agent_default'").run('{"trigger_ratio":0.8}', '{"max_iters":500,"max_running_subagents":3}');
    const response = await request(makeApp()).post('/api/agents/update').send({ context_config: { trigger_ratio: 0.6 }, limit_config: { max_iters: null, max_running_subagents } });
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('INVALID_ARGUMENT');
    const stored = testDb.current.prepare("SELECT context_config, limit_config FROM agents WHERE id='agent_default'").get() as { context_config: string; limit_config: string };
    expect(JSON.parse(stored.context_config)).toEqual({ trigger_ratio: 0.8 });
    expect(JSON.parse(stored.limit_config)).toEqual({ max_iters: 500, max_running_subagents: 3 });
    expect(client.submitSessionInput).not.toHaveBeenCalled();
  });
  it('switching limits and restoring null values updates storage, reload and each SDK delivery', async () => {
    insertSession('s-runtime-toggle');
    for (const limits of [
      { max_iters: 2000, max_running_subagents: 10 },
      { max_iters: 500, max_running_subagents: 3 },
      { max_iters: null, max_running_subagents: null },
      { max_iters: 500, max_running_subagents: 3 },
      { max_iters: null, max_running_subagents: null },
    ]) {
      await request(makeApp()).post('/api/agents/update').send({ limit_config: limits }).expect(200);
      const listing = await request(makeApp()).post('/api/agents/list').send({}).expect(200);
      expect(listing.body.items[0].limit_config).toMatchObject(limits);
      const stored = JSON.parse((testDb.current.prepare("SELECT limit_config FROM agents WHERE id='agent_default'").get() as { limit_config: string }).limit_config);
      expect(listing.body.items[0].limit_config).toEqual(stored);
      await request(makeApp()).post('/api/sessions/chat').send({ session_id: 's-runtime-toggle', model_id: 'm1', thinking: 'high', content: 'toggle' }).expect(200);
      const config = client.submitSessionInput.mock.calls.at(-1)![0].config;
      expect(config.max_running_subagents).toBe(limits.max_running_subagents);
      expect(config.agent.budget).toEqual({ max_steps: limits.max_iters, max_wall_s: 86400 });
      for (const child of config.subagents) expect(child).not.toHaveProperty('max_running_subagents');
    }
  });
  it.each([{ max_iters: null, max_wall_s: null }, { max_iters: null, max_wall_s: 7200 }, { max_iters: 42, max_wall_s: null }])('explicit disabled budgets survive update, storage, list and SDK: %j', async limits => {
    insertSession('s-budget');
    const update = await request(makeApp()).post('/api/agents/update').send({ limit_config: limits });
    expect(update.status).toBe(200);
    const stored = JSON.parse((testDb.current.prepare("SELECT limit_config FROM agents WHERE id='agent_default'").get() as {limit_config: string}).limit_config);
    expect(stored).toMatchObject({ ...limits, max_retries: 10, model_timeout_s: 120, model_output_idle_timeout_s: 180 });
    const listing = await request(makeApp()).post('/api/agents/list').send({}); expect(listing.body.items[0].limit_config).toEqual(stored);
    const response = await request(makeApp()).post('/api/sessions/chat').send({ session_id: 's-budget', model_id: 'm1', thinking: 'high', content: 'budget' });
    expect(response.status).toBe(200);
    const config = client.submitSessionInput.mock.calls.at(-1)![0].config;
    expect(config.agent.budget).toEqual({ max_steps: limits.max_iters, max_wall_s: limits.max_wall_s });
    expect(config.subagents.find((item: {name: string}) => item.name === 'note-taker').budget).toEqual(config.agent.budget);
    expect(config.subagents.find((item: {name: string}) => item.name === 'researcher').budget).toEqual({ max_steps: 20, max_wall_s: limits.max_wall_s });
    expect(config.models[0]).toMatchObject({ max_retries: 10, timeout_s: 120 });
  });
  it.each([{ max_iters: 0 }, { max_iters: -1 }, { max_iters: true }, { max_iters: 1.5 }, { max_iters: '2000' }, { max_iters: Number.MAX_SAFE_INTEGER + 1 }, { max_wall_s: 0 }, { max_wall_s: '24' }])('rejects invalid budget input without partially saving null concurrency or context: %j', async limits => {
    testDb.current.prepare("UPDATE agents SET context_config=?, limit_config=? WHERE id='agent_default'").run('{"trigger_ratio":0.8}', '{"max_iters":500,"max_running_subagents":3}');
    const response = await request(makeApp()).post('/api/agents/update').send({ context_config: { trigger_ratio: 0.6 }, limit_config: { max_running_subagents: null, ...limits } });
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('INVALID_ARGUMENT');
    const stored = testDb.current.prepare("SELECT context_config, limit_config FROM agents WHERE id='agent_default'").get() as { context_config: string; limit_config: string };
    expect(JSON.parse(stored.context_config)).toEqual({ trigger_ratio: 0.8 });
    expect(JSON.parse(stored.limit_config)).toEqual({ max_iters: 500, max_running_subagents: 3 });
    expect(client.submitSessionInput).not.toHaveBeenCalled();
  });
  it.each([undefined, 0.25, 120])('model timeout %s survives update → list → SDK for main, child and reviewer', async model_timeout_s => {
    insertSession('s-timeout');
    insertDevice('d-local', 'local', { root_path: '/tmp' });
    const updated = await request(makeApp()).post('/api/agents/update').send({ limit_config: model_timeout_s === undefined ? {} : { model_timeout_s } });
    expect(updated.status).toBe(200);
    const listing = await request(makeApp()).post('/api/agents/list').send({});
    expect(listing.body.items[0].limit_config.model_timeout_s).toBe(model_timeout_s ?? 120);
    const response = await request(makeApp()).post('/api/sessions/chat').send({ session_id: 's-timeout', model_id: 'm1', thinking: 'high', content: 'timeout', permission: { preset: 'workspace_default', attitude: 'ai_review' }, workspaces: [{ id: 'd-local', device_id: 'd-local', path: '/tmp' }], active_workspace_id: 'd-local' });
    expect(response.status).toBe(200);
    const config = client.submitSessionInput.mock.calls.at(-1)![0].config;
    for (const model of [...config.models, config.permission.reviewer.model]) {
      expect(model.timeout_s).toBe(model_timeout_s ?? 120);
      expect(model.extra_body ?? {}).not.toHaveProperty('timeout_s');
    }
    expect(config).not.toHaveProperty('timeouts');
  });
  it.each([0, -1, '120', null, true])('rejects invalid model timeout %s atomically', async model_timeout_s => {
    const response = await request(makeApp()).post('/api/agents/update').send({ limit_config: { model_timeout_s } });
    expect(response.status).toBe(400);
    expect(JSON.parse((testDb.current.prepare("SELECT limit_config FROM agents WHERE id='agent_default'").get() as {limit_config: string}).limit_config)).toEqual({});
  });
  it.each([undefined, 0.25, 180])('output idle timeout %s survives update → list → SDK independently of request timeout', async model_output_idle_timeout_s => {
    insertSession('s-output-idle');
    insertDevice('d-local', 'local', { root_path: '/tmp' });
    const updated = await request(makeApp()).post('/api/agents/update').send({ limit_config: { model_timeout_s: 17, ...(model_output_idle_timeout_s === undefined ? {} : { model_output_idle_timeout_s }) } });
    expect(updated.status).toBe(200);
    const listing = await request(makeApp()).post('/api/agents/list').send({});
    expect(listing.body.items[0].limit_config.model_output_idle_timeout_s).toBe(model_output_idle_timeout_s ?? 180);
    const response = await request(makeApp()).post('/api/sessions/chat').send({ session_id: 's-output-idle', model_id: 'm1', thinking: 'high', content: 'idle', permission: { preset: 'workspace_default', attitude: 'ai_review' }, workspaces: [{ id: 'd-local', device_id: 'd-local', path: '/tmp' }], active_workspace_id: 'd-local' });
    expect(response.status).toBe(200);
    const config = client.submitSessionInput.mock.calls.at(-1)![0].config;
    for (const model of [...config.models, config.permission.reviewer.model]) {
      expect(model.output_idle_timeout_s).toBe(model_output_idle_timeout_s ?? 180);
      expect(model.timeout_s).toBe(17);
      expect(model.extra_body ?? {}).not.toHaveProperty('output_idle_timeout_s');
    }
    expect(config.permission.reviewer.timeout_s).toBe(120);
    expect(config.agent.budget).not.toHaveProperty('output_idle_timeout_s');
    expect(config.agent.budget).not.toHaveProperty('model_output_idle_timeout_s');
  });
  it.each([0, -1, '180', null, true])('rejects invalid output idle timeout %s atomically', async model_output_idle_timeout_s => {
    const response = await request(makeApp()).post('/api/agents/update').send({ limit_config: { model_output_idle_timeout_s } });
    expect(response.status).toBe(400);
    expect(JSON.parse((testDb.current.prepare("SELECT limit_config FROM agents WHERE id='agent_default'").get() as {limit_config: string}).limit_config)).toEqual({});
  });
  // @scenario RUNTIME-RETRY-01: one product runtime setting supplies every explicit model.
  it.each([undefined, 0, 4])('runtime max_retries %s survives update → list → session SDK for main, child and reviewer', async (max_retries) => {
    insertSession('s-runtime-retry');
    insertDevice('d-local', 'local', { root_path: '/tmp' });
    const updated = await request(makeApp()).post('/api/agents/update').send({ limit_config: { max_iters: 600, ...(max_retries === undefined ? {} : { max_retries }) } });
    expect(updated.status).toBe(200);
    const listing = await request(makeApp()).post('/api/agents/list').send({});
    expect(listing.body.items[0].limit_config.max_retries).toBe(max_retries ?? 10);
    const response = await request(makeApp()).post('/api/sessions/chat').send({
      session_id: 's-runtime-retry', model_id: 'm1', thinking: 'high', content: 'runtime retry',
      permission: { preset: 'workspace_default', attitude: 'ai_review' },
      workspaces: [{ id: 'd-local', device_id: 'd-local', path: '/tmp' }], active_workspace_id: 'd-local',
    });
    expect(response.status).toBe(200);
    const config = client.submitSessionInput.mock.calls.at(-1)![0].config;
    for (const model of [...config.models, config.permission.reviewer.model]) {
      expect(model.max_retries).toBe(max_retries ?? 10);
      expect(model.extra_body ?? {}).not.toHaveProperty('max_retries');
    }
    expect(config.agent.budget).not.toHaveProperty('max_retries');
  });
  it.each([-1, 1.5, '2', null, true, Number.MAX_SAFE_INTEGER + 1])('rejects invalid runtime retry count %s atomically', async (max_retries) => {
    const response = await request(makeApp()).post('/api/agents/update').send({ limit_config: { max_retries } });
    expect(response.status).toBe(400);
    const row = testDb.current.prepare("SELECT limit_config FROM agents WHERE id='agent_default'").get() as { limit_config: string };
    expect(JSON.parse(row.limit_config)).toEqual({});
  });
  it('output idle runtime policy overrides stray main, child and independent reviewer values', async () => {
    const model = { provider: 'openai', model: 'main', api_key: 'fixture', output_idle_timeout_s: 999 };
    const resources = await collectChatResources('/tmp/proj', 'local-user');
    resources.subagents[0].modelConfig = { ...model, model: 'child' };
    for (const model_output_idle_timeout_s of [undefined, 0.25, 180]) {
      const config = await buildEngineRequestConfig({ agentName: 'a', agentLabel: 'A', systemPrompt: '',
        modelConfig: model, reviewerModelConfig: { ...model, model: 'independent-reviewer' },
        limitConfig: { model_timeout_s: 17, ...(model_output_idle_timeout_s === undefined ? {} : { model_output_idle_timeout_s }) },
        resources, permission: { preset: 'workspace_default', attitude: 'ai_review' },
      });
      const permission = config.permission as { reviewer: { model: Record<string, unknown>; timeout_s: number } };
      const models = [config.model, (config.subagents as Array<{ model: unknown }>)[0].model, permission.reviewer.model] as Array<Record<string, unknown>>;
      expect(permission.reviewer.model.name).toBe('independent-reviewer');
      expect(permission.reviewer.timeout_s).toBe(120);
      for (const item of models) expect(item).toMatchObject({ output_idle_timeout_s: model_output_idle_timeout_s ?? 180, timeout_s: 17 });
    }
  });
  it('runtime policy controls an independent reviewer model and overrides stray resource values', async () => {
    const model = { provider: 'openai', model: 'main', api_key: 'fixture', max_retries: 99 };
    const resources = await collectChatResources('/tmp/proj', 'local-user');
    resources.subagents[0].modelConfig = { ...model, model: 'child' };
    for (const max_retries of [undefined, 0, 4]) {
      const config = await buildEngineRequestConfig({ agentName: 'a', agentLabel: 'A', systemPrompt: '',
        modelConfig: model, reviewerModelConfig: { ...model, model: 'independent-reviewer' },
        limitConfig: max_retries === undefined ? {} : { max_retries },
        resources, permission: { preset: 'workspace_default', attitude: 'ai_review' },
      });
      const models = [config.model, (config.subagents as Array<{ model: unknown }>)[0].model,
        (config.permission as { reviewer: { model: unknown } }).reviewer.model] as Array<Record<string, unknown>>;
      expect(models[2].name).toBe('independent-reviewer');
      for (const item of models) {
        expect(item.max_retries).toBe(max_retries ?? 10);
      }
    }
  });
});

describe("buildEngineRequestConfig assembly", () => {
  it("keeps Custom Tools support per Responses model in the submitted catalogue, outside the provider body", async () => {
    const model = { provider: "openai", api_format: "responses", model: "fixture", base_url: "https://model.example/v1", api_key: "fixture" };
    const config = await buildEngineRequestConfig({
      agentName: "m", agentLabel: "Main", systemPrompt: "", toolIds: ["Write"],
      modelConfig: { ...model, id: "parent", supports_custom_tools: false },
      subagentModelConfigs: [{ ...model, id: "child", supports_custom_tools: true }],
    });
    const submitted = toNextInputConfig(config, "fixture");
    expect(submitted.agent).toMatchObject({ tools: ["Write"] });
    expect(submitted.models).toMatchObject([
      { id: "parent", provider: "openai-responses", supports_custom_tools: false },
      { id: "child", provider: "openai-responses", supports_custom_tools: true },
    ]);
    for (const entry of submitted.models as Record<string, unknown>[]) expect(entry.extra_body ?? {}).not.toHaveProperty("supports_custom_tools");
  });
  it("inherits the parent's effective tier when a child definition explicitly inherits the tier", async () => {
    const setDefinition = testDb.current.prepare("UPDATE models SET definition = ? WHERE id = 'm1'");
    setDefinition.run(JSON.stringify({ thinking: {
      supports_off: false, levels: [{ name: "low" }, { name: "high" }],
    } }));
    const resources = await collectChatResources("/tmp/proj", "local-user");
    resources.subagents = [{ ...resources.subagents[0], modelId: "m1", thinkingLevel: null }];
    const assemble = (thinking_level: string) => buildEngineRequestConfig({
      agentName: "agent_default", agentLabel: "Main agent", systemPrompt: "system",
      modelConfig: { id: "parent", provider: "openai", model: "parent-model", api_key: "fixture", thinking_level },
      resources, userId: "local-user",
    });

    expect((await assemble("high")).subagents).toEqual([
      expect.objectContaining({ model: expect.objectContaining({ id: "m1", thinking_level: "high" }) }),
    ]);
    await expect(assemble("off")).rejects.toMatchObject({ code: "MODEL_CONFIG_INVALID" });
    await expect(assemble("missing")).rejects.toMatchObject({ code: "MODEL_CONFIG_INVALID" });
  });

  it("an empty context_config delivers the shared product trigger_ratio so the engine can report context usage", async () => {
    // The context ring stayed empty because the engine projects context usage from `context.trigger_ratio`
    // and reports nothing when the key is absent. The product default must therefore reach the wire.
    const resources = await collectChatResources("/tmp/proj", "local-user");
    const assemble = (contextConfig: Record<string, unknown> | null | undefined) => buildEngineRequestConfig({
      agentName: "agent_default",
      agentLabel: "Main agent",
      systemPrompt: "system",
      modelConfig: { provider: "openai", api_format: "chat", model: "gpt-4o-mini", api_key: "sk-test", context_size: 128000 },
      resources,
      toolIds: ["Read"],
      contextConfig,
      permission: "workspace_default",
      devices: { devices: { list: [] }, workspaces: { active: "", list: [] } },
    });
    expect((await assemble({})).context).toEqual({ window: 128000, trigger_ratio: 0.8, tool_result_limit: "2%" });
    expect((await assemble(undefined)).context).toEqual({ window: 128000, trigger_ratio: 0.8, tool_result_limit: "2%" });
    expect((await assemble(null)).context).toEqual({ window: 128000, trigger_ratio: 0.8, tool_result_limit: "2%" });
    // An explicit ratio is the user's decision and must not be replaced by the default.
    expect((await assemble({ trigger_ratio: 0.66 })).context).toEqual({ window: 128000, trigger_ratio: 0.66, tool_result_limit: "2%" });
  });

  it("a stored '{}' context_config reaches the SDK wire with trigger_ratio 0.8", async () => {
    // The column is TEXT: the stored JSON text is parsed by readAgentRunSettings and the default is applied on the way out.
    testDb.current.prepare("UPDATE agents SET context_config = ? WHERE id = 'agent_default'").run("{}");
    insertSession("s-trigger-default");
    insertDevice("d-local", "local", { root_path: "/tmp/anywhere-cfg" });

    const res = await request(makeApp()).post("/api/sessions/chat").send({
      session_id: "s-trigger-default",
      model_id: "m1",
      thinking: "high",
      content: "hi",
      workspaces: [{ id: "d-local", device_id: "d-local", path: "/tmp" }],
      active_workspace_id: "d-local",
    });

    expect(res.status).toBe(200);
    const context = client.submitSessionInput.mock.calls[0]![0].config.agent.context as Record<string, unknown>;
    expect(context.trigger_ratio).toBe(0.8);
    // window comes from the selected model's context_size; the stored '{}' contributed no other context key.
    expect(context).toEqual({ trigger_ratio: 0.8, tool_result_limit: "2%" });
    expect(client.submitSessionInput.mock.calls[0][0].config.models[0].context_window_tokens).toBe(128000);
  });

  it("top-level keys stay within the declared contract (no legacy protocol field leaks out)", async () => {
    const resources = await collectChatResources("/tmp/proj", "local-user");
    const config = await buildEngineRequestConfig({
      agentName: "agent_default",
            agentLabel: "Main agent",
      systemPrompt: "system",
      modelConfig: { provider: "openai", api_format: "chat", model: "gpt-4o-mini", api_key: "sk-test" },
      resources,
      toolIds: ["Read", "Bash"],
      limitConfig: { max_iters: 12, reply_token_budget: 999 },
      contextConfig: { trigger_ratio: 0.7, unknown_key: "x" },
      permission: "workspace_default",
      projectRules: ["p-rule"],
      globalRules: ["g-rule"],
      devices: { devices: { list: [] }, workspaces: { active: "", list: [] } },
    });

    for (const key of Object.keys(config)) expect(CONFIG_KEYS).toContain(key);
        // Explicit legacy protocol fields must not appear.
    for (const legacy of [
      "project_rules", "global_rules", "runtime_instructions", "disabled_tools",
      "agent", "session_id", "model_id", "model_config", "context_config", "limit_config",
    ]) {
      expect(config).not.toHaveProperty(legacy);
    }
    expect(config.budget).toEqual({ max_steps: 12, max_wall_s: 86400 });
    expect(config.context).toEqual({ trigger_ratio: 0.7, tool_result_limit: '2%' });
    expect(config.tools).toEqual(["Read", "Bash"]);
        // Rules are spliced as XML blocks after the session prompt (the new engine has no separate rules section).
    expect(String(config.system_prompt)).toContain("system");
        // The tag carries a literal backslash (the same shape as the engine's own envelope), so the assertion is written literally too.
    expect(String(config.system_prompt)).toContain("<\\global-rules>");
    expect(String(config.system_prompt)).toContain("- g-rule");
    expect(String(config.system_prompt)).toContain("<\\/global-rules>");
    expect(String(config.system_prompt)).toContain("<\\project-rules>");
    expect(String(config.system_prompt)).toContain("- p-rule");
  });

  it("delivers the main agent's tool selection to its wire declaration and never the removed disabled_tools", async () => {
    const base = {
      agentName: "main", agentLabel: "Main", systemPrompt: "fixture",
      modelConfig: { id: "m1", provider: "openai", api_format: "chat", model: "fixture", api_key: "fixture-only" },
    };
    // A pure exclusion selection is the replacement for the removed key; it reaches the engine verbatim.
    const excluded = await buildEngineRequestConfig({ ...base, toolIds: ["!Read", "!Bash"] });
    expect(toNextInputConfig(excluded, "fixture").agent).toMatchObject({ tools: ["!Read", "!Bash"] });
    expect(toNextInputConfig(excluded, "fixture").agent).not.toHaveProperty("disabled_tools");
    // No selection at all: the key is absent, which the engine reads as the role's full built-in set.
    expect(toNextInputConfig(await buildEngineRequestConfig(base), "fixture").agent).not.toHaveProperty("tools");
  });

  it("budget defaults to unlimited steps and 24 hours, while concurrency is independently top-level", async () => {
    const base = { agentName: "a", agentLabel: "A", systemPrompt: "s", modelConfig: { provider: "openai", api_format: "chat", model: "m", api_key: "k" } };
    const initial = await buildEngineRequestConfig(base);
    expect(initial.budget).toEqual({ max_steps: null, max_wall_s: 86400 });
    expect(initial).toHaveProperty("max_running_subagents", null);
    const enabled = await buildEngineRequestConfig({ ...base, limitConfig: { max_iters: 2000, max_running_subagents: 10 } });
    expect(enabled.budget).toEqual({ max_steps: 2000, max_wall_s: 86400 });
    expect(enabled.max_running_subagents).toBe(10);
    expect((await buildEngineRequestConfig({ ...base, limitConfig: { max_iters: 500, max_wall_s: 7200 } })).budget).toEqual({ max_steps: 500, max_wall_s: 7200 });
    expect((await buildEngineRequestConfig({ ...base, limitConfig: { max_iters: null, max_wall_s: null } })).budget).toEqual({ max_steps: null, max_wall_s: null });
    for (const limits of [{ max_iters: 0, max_wall_s: 0 }, { max_iters: -1, max_wall_s: "abc" }]) {
      expect((await buildEngineRequestConfig({ ...base, limitConfig: limits })).budget).toEqual({ max_steps: null, max_wall_s: 86400 });
    }
  });

  it("tool whitelist: neither NULL nor an explicit empty is delivered (the new engine reads an empty array as all, the opposite of the old semantics)", async () => {
    const base = {
      agentName: "a", agentLabel: "A", systemPrompt: "s",
      modelConfig: { provider: "openai", api_format: "chat", model: "m", api_key: "k" },
    };
    expect(await buildEngineRequestConfig({ ...base, toolIds: null })).not.toHaveProperty("tools");
    expect(await buildEngineRequestConfig({ ...base, toolIds: [] })).not.toHaveProperty("tools");
  });

  it("model: the protocol name is one of three closed values, the key is sealed into $enc, and parameters land where they belong", async () => {
    const config = await buildEngineRequestConfig({
      agentName: "a", agentLabel: "A", systemPrompt: "s",
      modelConfig: {
        provider: "anthropic",
        api_format: "chat",
        model: "claude-x",
        api_key: "sk-ant",
        base_url: "https://api.anthropic.com",
        context_size: 200000,
        parameters: { temperature: 0.3, reasoning_effort: "high", stream: true },
        extra_body: { thinking: { type: "enabled" } },
      },
    });

    expect(config.model).toEqual({
      name: "claude-x",
      provider: "anthropic-messages",
      max_retries: 10,
      timeout_s: 120,
      output_idle_timeout_s: 180,
      api_key: { $enc: "enc(sk-ant)" },
      base_url: "https://api.anthropic.com",
      temperature: 0.3,
            // Non-sampling parameters go into extra_body; request-body fields the engine writes itself (stream) are dropped.
      extra_body: { thinking: { type: "enabled" }, reasoning_effort: "high" },
    });
    // No context_config was supplied, so the shared product trigger_ratio default reaches the wire alongside the window.
    expect(config.context).toEqual({ window: 200000, trigger_ratio: 0.8, tool_result_limit: '2%' });
  });

  it("skills: only items in the device list survive, shaped {name, device, path}", async () => {
    const resources = await collectChatResources("/tmp/proj", "local-user");
    const config = await buildEngineRequestConfig({
      agentName: "a", agentLabel: "A", systemPrompt: "s",
      modelConfig: { provider: "openai", api_format: "chat", model: "m", api_key: "k" },
      resources,
      devices: { devices: { list: [{ id: "d-local", type: "local", root: "/tmp" }] }, workspaces: { active: "d-local", list: [{ id: "d-local", path: "/tmp", device: "d-local" }] } },
    });

    expect(config.skills).toEqual([
            { name: "browser-guide", description: "Browser guide", device: "d-local", path: "/skills/browser" },
    ]);
  });

  it("MCP: a stdio command folds into an array, every env value is sealed into $enc, http keeps url, and the token is sealed into $enc", async () => {
    const resources = await collectChatResources("/tmp/proj", "local-user");
    const config = await buildEngineRequestConfig({
      agentName: "a", agentLabel: "A", systemPrompt: "s",
      modelConfig: { provider: "openai", api_format: "chat", model: "m", api_key: "k" },
      resources,
      devices: { devices: { list: [] }, workspaces: { active: "", list: [] } },
    });

    const mcps = config.mcps as Array<Record<string, unknown>>;
    const stdio = mcps.find((m) => m.name === "local-bridge");
    expect(stdio).toEqual({
      name: "local-bridge",
      transport: "stdio",
      command: ["node", "bridge.js"],
            // env values are all sealed: never guess which one is the secret by key name (one miss persists plaintext)
      env: { TOKEN: { $enc: "enc(x)" } },
    });
    const http = mcps.find((m) => m.name === "remote-mcp");
    expect(http).toEqual({
      name: "remote-mcp",
      transport: "http",
      url: "https://mcp.example/mcp",
      headers: { Authorization: { $enc: "enc(Basic mcp-token)" }, "X-Tenant": { $enc: "enc(t1)" } },
      meta: { tenant: { id: "t1" } },
    });
  });

  it("subagents: only keys the new engine knows, skills translated by the device list, budget from max_iters", async () => {
    const resources = await collectChatResources("/tmp/proj", "local-user");
    const config = await buildEngineRequestConfig({
      agentName: "a", agentLabel: "A", systemPrompt: "s",
      modelConfig: { provider: "openai", api_format: "chat", model: "m", api_key: "k" },
      resources,
      devices: { devices: { list: [{ id: "d-local", type: "local", root: "/tmp" }] }, workspaces: { active: "d-local", list: [{ id: "d-local", path: "/tmp", device: "d-local" }] } },
    });

    const [subagent] = config.subagents as Array<Record<string, unknown>>;
    expect(subagent).toMatchObject({
      name: "researcher",
            label: "Researcher",
            description: "Handles search and investigation",
            system_prompt: "You are a researcher.",
      tools: ["Read"],
      // TL-38: an undeclared selection becomes an explicit array of the session's services minus the product MCP,
      // which belongs to session mains only. The engine has no exclusion syntax, so the product computes it.
      mcps: ["local-bridge", "remote-mcp"],
            skills: [{ name: "browser-guide", description: "Browser guide", device: "d-local", path: "/skills/browser" }],
            // The definition writes max_iters (→ max_steps) and the total run time is filled in from the run config.
      budget: { max_steps: 20, max_wall_s: 86400 },
    });
    // `mcps` is a current subagent field (TL-38); `disabled_tools` is removed (TL-37). Neither is a leaked legacy key.
    for (const legacy of ["hooks", "context_config", "limit_config", "model_config", "disabled_tools"]) {
      expect(subagent).not.toHaveProperty(legacy);
    }
    expect(config.mcps).toEqual(expect.arrayContaining([expect.objectContaining({ name: "anywhere-app" })]));
        // The read-only tier → tightened write paths (the engine rejects allow rules and paths wider than the parent's).
        expect(subagent.permission).toEqual({ preset: "readonly", name: "Product child reading mode" });
  });

  it("a subagent's MCP selection is an exact, existing set and never contains the product service (TL-38)", async () => {
    // The mocked pools yield exactly these session services (collectChatResources adds the product MCP for an owner).
    const SESSION_SERVICES = ["anywhere-app", "local-bridge", "remote-mcp"];
    const assemble = async (subagents: Array<Record<string, unknown>>) => {
      const resources = await collectChatResources("/tmp/proj", "local-user");
      const config = await buildEngineRequestConfig({
        agentName: "a", agentLabel: "A", systemPrompt: "s",
        modelConfig: { provider: "openai", api_format: "chat", model: "m", api_key: "k" },
        resources: { skills: [], mcps: resources.mcps, subagents },
        devices: { devices: { list: [] }, workspaces: { active: "", list: [] } },
      });
      return {
        main: (config.mcps as Array<{ name: string }>).map((mcp) => mcp.name).sort(),
        children: (config.subagents as Array<Record<string, unknown>>).map((item) => [item.name, item.mcps] as const),
      };
    };
    const definition = (name: string, extra: Record<string, unknown> = {}) => ({ name, description: "d", system_prompt: "s", ...extra });

    const result = await assemble([
      definition("undeclared"),
      definition("picked", { mcps: ["remote-mcp", "local-bridge"] }),
      // A service the session does not hold is dropped: the engine refuses the whole config on an unknown name.
      definition("with-unknown", { mcps: ["local-bridge", "not-in-session"] }),
      // The product MCP is mains-only and is withheld even when a definition explicitly asks for it.
      definition("wants-product", { mcps: ["anywhere-app", "local-bridge"] }),
      definition("only-product", { mcps: ["anywhere-app"] }),
      // An explicit empty selection stays empty: it must not widen back into inheritance.
      definition("none", { mcps: [] }),
    ]);

    // The main agent keeps every service, the product MCP included.
    expect(result.main).toEqual(SESSION_SERVICES);
    expect(result.children).toEqual([
      ["undeclared", ["local-bridge", "remote-mcp"]],
      ["picked", ["remote-mcp", "local-bridge"]],
      ["with-unknown", ["local-bridge"]],
      ["wants-product", ["local-bridge"]],
      ["only-product", []],
      ["none", []],
    ]);
    // Every delivered name is a service the session actually holds (TL-38: an unknown name rejects the config).
    const held = new Set(SESSION_SERVICES);
    for (const [, names] of result.children) for (const name of names) expect(held.has(name)).toBe(true);
  });

  it("run config overrides subagents: keys the definition writes win, everything else is fully inherited", async () => {
    const resources = await collectChatResources("/tmp/proj", "local-user");
    const config = await buildEngineRequestConfig({
      agentName: "a", agentLabel: "A", systemPrompt: "s",
      modelConfig: { provider: "openai", api_format: "chat", model: "m", api_key: "k" },
      resources,
            // System-level run config: 500 steps / 2 hours.
      limitConfig: { max_iters: 500, max_wall_s: 7200 },
    });

    expect(config.budget).toEqual({ max_steps: 500, max_wall_s: 7200 });
    const subagents = config.subagents as Array<Record<string, unknown>>;
        // The definition writes max_iters → steps use the definition value while the duration still follows the run config.
    expect(subagents.find((s) => s.name === "researcher")).toMatchObject({
      budget: { max_steps: 20, max_wall_s: 7200 },
    });
        // Nothing written in the definition → both steps and duration inherit the explicit custom run config.
    expect(subagents.find((s) => s.name === "note-taker")).toMatchObject({
      budget: { max_steps: 500, max_wall_s: 7200 },
    });
  });


  it("permission: a built-in group delivers only a preset; a custom group uses name plus the full structure", async () => {
    const builtin = await buildEngineRequestConfig({
      agentName: "a", agentLabel: "A", systemPrompt: "s",
      modelConfig: { provider: "openai", api_format: "chat", model: "m", api_key: "k" },
      permission: "workspace_auto",
    });
    expect(builtin.permission).toEqual({ preset: "workspace_auto" });

    const custom = await buildEngineRequestConfig({
      agentName: "a", agentLabel: "A", systemPrompt: "s",
      modelConfig: { provider: "openai", api_format: "chat", model: "m", api_key: "k" },
            permission: { name: "my_custom_group", presence: "attended", attitude: "cautious", paths: { write: { allow: ["{workspace}", "{tmp}"] } }, description: "Product custom-group permission" },
    });
    expect(custom.permission).toMatchObject({
      name: "my_custom_group",
      presence: "attended",
      attitude: "cautious",
      paths: { write: { allow: ["{workspace}", "{tmp}"] }, read: { deny: [] } },
    });
    expect(typeof (custom.permission as Record<string, unknown>).description).toBe("string");
    expect(custom.permission).not.toHaveProperty("preset");
  });
});

describe("POST /api/sessions/chat end to end: config shape and error codes", () => {
  it("sends managed settings, never retired session overrides, to the workspace device", async () => {
    insertSession("s-env");
    insertDevice("d-local", "local", { root_path: "/tmp" });
    const values = (value: string) => JSON.stringify({ MODE: { secret: false, value } });
    testDb.current.prepare("INSERT INTO session_device_exec_env VALUES('local-user','s-env','d-local',?,'now')").run(values("legacy-only"));
    testDb.current.prepare("INSERT INTO agent_exec_env_settings VALUES('local-user',?,'now')").run(values("shared"));
    testDb.current.prepare("INSERT INTO device_exec_env VALUES('local-user','d-local',?,'now')").run(values("selected"));
    await request(makeApp()).post("/api/sessions/chat").send({
      session_id: "s-env", model_id: "m1", thinking: "high", content: "hi",
      workspaces: [{ id: "w", device_id: "d-local", path: "/tmp" }], active_workspace_id: "w",
    }).expect(200);
    const config = client.submitSessionInput.mock.calls[0][0].config;
    expect(config.devices.list).toContainEqual(expect.objectContaining({ id: "d-local", exec: { env: { MODE: "selected" } } }));
    expect(JSON.stringify(config)).not.toContain("legacy-only");
  });
  it("leaves the catalog time to engine status for sends, compaction and receipt recovery", async () => {
    insertSession("s-activity");
    const db = testDb.current;
    const readTime = () => (db.prepare("SELECT updated_at FROM sessions WHERE id='s-activity'").get() as { updated_at: string }).updated_at;
    const catalogTime = "2020-01-01T00:00:00.000Z";
    db.prepare("UPDATE sessions SET updated_at=? WHERE id='s-activity'").run(catalogTime);
    const send = () => request(makeApp()).post("/api/sessions/chat").send({ session_id: "s-activity", model_id: "m1", thinking: "high", content: "activity", request_id: "stable-activity" });
    await send().expect(200);
    expect(readTime()).toBe(catalogTime);
    client.readSessionInput.mockResolvedValueOnce({ status: "read", request_id: "stable-activity" });
    await request(makeApp()).post("/api/sessions/chat").send({ session_id: "s-activity", recover: { request_id: "stable-activity" } }).expect(200);
    expect(client.submitSessionInput).toHaveBeenCalledTimes(1);
    expect(readTime()).toBe(catalogTime);
    await request(makeApp()).post("/api/sessions/chat").send({
      session_id: "s-activity", model_id: "m1", thinking: "high", request_id: "compact-activity", content: "", command: { name: "compact" },
    }).expect(200);
    expect(readTime()).toBe(catalogTime);
  });
  it.each([false, true])("AI approval selects the current model tier array index 0 (supports_off=%s)", async (supportsOff) => {
    insertSession("s-ai");
    insertDevice("d-local", "local", { root_path: "/tmp" });
    // The tiers transcribe a non-effort key; the reviewer must not carry it (the engine's reviewer whitelist rejects it).
    const definition = {
      extra_body: { shared: true }, extra_headers: { "x-secret": { secret: "review-secret" } },
      thinking: { supports_off: supportsOff, off: { extra_body: { tier: "off" } },
        levels: [{ name: "expensive-first", extra_body: { tier: "first" } }, { name: "cheap-second", extra_body: { tier: "second" } }] },
    };
    testDb.current.prepare("UPDATE models SET definition=? WHERE id='m1'").run(JSON.stringify(definition));
    const permission = { preset: "workspace_default", name: "ai_review", attitude: "ai_review", description: "Workspace default permissions with AI approval using the current model's first thinking tier" };
    const response = await request(makeApp()).post("/api/sessions/chat").send({
      session_id: "s-ai", model_id: "m1", thinking: "cheap-second", content: "review",
      permission, workspaces: [{ id: "d-local", device_id: "d-local", path: "/tmp" }], active_workspace_id: "d-local",
    });
    expect(response.status).toBe(200);
    const config = client.submitSessionInput.mock.calls[0][0].config;
    expect(config.agent.model_policy).toEqual({ model_id: "m1", thinking_level: "cheap-second" });
    expect(config.models[0]).toMatchObject({ extra_body: { shared: true }, thinking_levels: expect.arrayContaining([{ id: "cheap-second", extra_body: { tier: "second" } }]) });
    // supports_off decides which tier index 0 resolves to for the main model; the reviewer is narrowed in both cases.
    expect(resolveModelWire(storedModelDefinition({ definition, api_format: "chat" }), supportsOff ? "off" : "expensive-first").extra_body)
      .toEqual({ shared: true, tier: supportsOff ? "off" : "first" });
    // RV-01/RV-04: the reviewer's model carries no thinking_level and only whitelisted extra_body keys — the engine's
    // parse_reviewer rejects the whole model otherwise, and every AI approval then ends "审查模型不可用".
    expect(config.permission).toMatchObject({ name: "ai_review", attitude: "ai_review", reviewer: { model: {
      id: "m1", name: "gpt-4o-mini", provider: "openai-chat",
      api_key: { $enc: "enc(sk-test)" },
      extra_headers: { "x-secret": { $enc: "enc(review-secret)" } },
    } } });
    const reviewerModel = config.permission.reviewer.model as Record<string, unknown>;
    expect(reviewerModel).not.toHaveProperty("thinking_level");
    // The definition's `shared`/`tier` extras are not on the engine's reviewer whitelist, so they are not forwarded.
    expect(reviewerModel).not.toHaveProperty("extra_body");
    expect(config.permission.preset).toBe("workspace_default");
    for (const field of ["presence", "paths", "rules"]) expect(config.permission).not.toHaveProperty(field);
    expect(JSON.stringify(config.permission)).not.toContain('"review-secret"');

    const now = new Date().toISOString();
    testDb.current.prepare(`INSERT INTO models (id, owner_user_id, provider_id, model, api_format, context_size, definition, created_at, updated_at)
      VALUES ('m2','local-user','p1','next-model','chat',128000,?,?,?)`).run(JSON.stringify({
      thinking: { supports_off: false, levels: [{ name: "next-first" }, { name: "next-higher" }] },
    }), now, now);
    const switched = await request(makeApp()).post("/api/sessions/chat").send({
      session_id: "s-ai", model_id: "m2", thinking: "next-higher", content: "review after model switch",
      permission, workspaces: [{ id: "d-local", device_id: "d-local", path: "/tmp" }], active_workspace_id: "d-local",
    });
    expect(switched.status).toBe(200);
    const nextConfig = client.submitSessionInput.mock.calls[1][0].config;
    expect(nextConfig.agent.model_policy).toEqual({ model_id: "m2", thinking_level: "next-higher" });
    // The main model's entry declares the tier the run is on, and no other: a catalogue default that differs from
    // the running tier is how a session without a tier came to run on the lowest one.
    expect(nextConfig.models[0]).toMatchObject({ id: "m2", name: "next-model", default_thinking_level: "next-higher" });
    expect(nextConfig.permission).toMatchObject({ preset: "workspace_default", name: "ai_review", attitude: "ai_review",
      reviewer: { model: { id: "m2", name: "next-model" } } });
    expect(nextConfig.permission.reviewer.model).not.toHaveProperty("thinking_level");
    for (const field of ["presence", "paths", "rules"]) expect(nextConfig.permission).not.toHaveProperty(field);
  });
  describe("AI approval: the reviewer is the account's chosen model", () => {
    const aiPermission = { preset: "workspace_default", name: "ai_review", attitude: "ai_review",
      description: "Workspace default permissions with AI approval" };
    const workspaces = [{ id: "d-local", device_id: "d-local", path: "/tmp" }];
    function insertSecondModel(): void {
      const now = new Date().toISOString();
      testDb.current.prepare(`INSERT INTO models (id, owner_user_id, provider_id, model, api_format, context_size, definition, created_at, updated_at)
        VALUES ('m-review','local-user','p1','judge-model','chat',128000,?,?,?)`).run(JSON.stringify({
        thinking: { supports_off: false, levels: [
          { name: "review-low", extra_body: { reasoning: { effort: "low" } } },
          { name: "review-high", extra_body: { reasoning: { effort: "high" } } },
        ] },
      }), now, now);
    }
    async function send(session: string, content: string) {
      return request(makeApp()).post("/api/sessions/chat").send({
        session_id: session, model_id: "m1", thinking: "high", content, permission: aiPermission,
        workspaces, active_workspace_id: "d-local",
      });
    }
    beforeEach(() => { insertSession("s-reviewer"); insertDevice("d-local", "local", { root_path: "/tmp" }); });

    it("with no model chosen the session's model reviews, as before", async () => {
      expect((await send("s-reviewer", "default reviewer")).status).toBe(200);
      expect(client.submitSessionInput.mock.calls[0][0].config.permission.reviewer.model).toMatchObject({ id: "m1", name: "gpt-4o-mini" });
    });

    it("a chosen model reviews every session on its first tier, and no tier is sent to the engine", async () => {
      insertSecondModel();
      saveAiReviewModel("local-user", { model_id: "m-review" });
      expect((await send("s-reviewer", "chosen reviewer")).status).toBe(200);
      const reviewer = client.submitSessionInput.mock.calls[0][0].config.permission.reviewer.model as Record<string, unknown>;
      expect(reviewer).toMatchObject({ id: "m-review", name: "judge-model" });
      // The main model is untouched: the reviewer is a second model, not a replacement for the session's.
      expect(client.submitSessionInput.mock.calls[0][0].config.agent.model_policy).toEqual({ model_id: "m1", thinking_level: "high" });
      // The first tier of the list is chosen on purpose (a run would have to name one) and reaches the engine the
      // way its reviewer parser accepts: the tier's effort is narrowed to `reasoning_effort`, never a `thinking_level`.
      expect(reviewer).not.toHaveProperty("thinking_level");
      expect(reviewer.extra_body).toEqual({ reasoning_effort: "low" });
    });

    it("a chosen model that was deleted or disabled refuses the request instead of quietly reviewing on another model", async () => {
      insertSecondModel();
      saveAiReviewModel("local-user", { model_id: "m-review" });
      testDb.current.prepare("UPDATE models SET provider_id='p-off' WHERE id='m-review'").run();
      testDb.current.prepare(
        `INSERT INTO providers (id, owner_user_id, name, provider_type, base_url, api_key, enabled, created_at, updated_at)
         VALUES ('p-off','local-user','p-off','openai','https://api.example.com/v1','sk-test',0,?,?)`,
      ).run(new Date().toISOString(), new Date().toISOString());
      const response = await send("s-reviewer", "stale reviewer");
      expect(response.status).toBe(409);
      expect(response.body.code).toBe("MODEL_NOT_FOUND");
      expect(response.body.error).toMatch(/AI approval model again/);
      // Nothing reached the engine: a refusal is not a fallback.
      expect(client.submitSessionInput).not.toHaveBeenCalled();
    });

    it("clearing the choice restores the session's model as reviewer", async () => {
      insertSecondModel();
      saveAiReviewModel("local-user", { model_id: "m-review" });
      saveAiReviewModel("local-user", { model_id: null });
      expect((await send("s-reviewer", "cleared reviewer")).status).toBe(200);
      expect(client.submitSessionInput.mock.calls[0][0].config.permission.reviewer.model).toMatchObject({ id: "m1" });
    });

    it("the choice is not consulted when the attitude is not ai_review", async () => {
      // Written past the write endpoint on purpose: a stale row is exactly what this case must survive.
      testDb.current.prepare("INSERT INTO settings (owner_user_id, key, value, updated_at) VALUES ('local-user','ai_review_model',?,?)")
        .run(JSON.stringify({ model_id: "a-model-that-does-not-exist" }), new Date().toISOString());
      const response = await request(makeApp()).post("/api/sessions/chat").send({
        session_id: "s-reviewer", model_id: "m1", thinking: "high", content: "no ai review",
        permission: { preset: "workspace_default" }, workspaces, active_workspace_id: "d-local",
      });
      expect(response.status).toBe(200);
      expect(client.submitSessionInput.mock.calls[0][0].config.permission).not.toHaveProperty("reviewer");
    });
  });

  it("a model whose provider is disabled is refused for the AI reviewer exactly as for a run (RV-01)", () => {
    // The reviewer chooses the first tier by name, through the same lookup a run uses; it must not be a second,
    // weaker path that reads the model without its provider.
    const ts = new Date().toISOString();
    testDb.current.prepare(
      `INSERT INTO providers (id, owner_user_id, name, provider_type, base_url, api_key, enabled, created_at, updated_at)
       VALUES ('p-off','local-user','p-off','openai','https://api.example.com/v1','sk-test',0,?,?)`,
    ).run(ts, ts);
    testDb.current.prepare(
      `INSERT INTO models (id, owner_user_id, provider_id, model, api_format, context_size, created_at, updated_at, definition)
       VALUES ('m-off','local-user','p-off','disabled-model','responses',128000,?,?,?)`,
    ).run(ts, ts, JSON.stringify({ thinking: { supports_off: false, levels: [{ name: "low" }, { name: "high" }] } }));
    expect(buildReviewerModelConfig("m-off", testDb.current, "local-user")).toBeNull();
    expect(buildModelConfigFromModelId("m-off", "low", testDb.current, "local-user")).toBeNull();
    expect(listModelInCatalogue("m-off", testDb.current, "local-user")).toBeNull();
    // The same model on an enabled provider is offered: the refusal above is the provider's, not the model's.
    testDb.current.prepare("UPDATE models SET provider_id='p1' WHERE id='m-off'").run();
    const reviewer = buildReviewerModelConfig("m-off", testDb.current, "local-user");
    expect(reviewer).not.toBeNull();
    expect(reviewer!.thinking_level).toBe("low");
  });

  it("with thinking off selected, the main model sends no effort and the reviewer stays narrow", async () => {
    insertSession("s-ai-off");
    insertDevice("d-local", "local", { root_path: "/tmp" });
    testDb.current.prepare("UPDATE models SET definition=? WHERE id='m1'").run(JSON.stringify({
      extra_body: { shared: true },
      thinking: { supports_off: true, off: { extra_body: { tier: "off" } },
        levels: [{ name: "expensive-first", extra_body: { reasoning: { effort: "high" }, tier: "first" } }] },
    }));
    const permission = { preset: "workspace_default", name: "ai_review", attitude: "ai_review", description: "Workspace default permissions with AI approval using the current model's first thinking tier" };
    const response = await request(makeApp()).post("/api/sessions/chat").send({
      session_id: "s-ai-off", model_id: "m1", thinking: "off", content: "review with thinking off",
      permission, workspaces: [{ id: "d-local", device_id: "d-local", path: "/tmp" }], active_workspace_id: "d-local",
    });
    expect(response.status).toBe(200);
    const config = client.submitSessionInput.mock.calls[0][0].config;
    expect(config.agent.model_policy).toEqual({ model_id: "m1", thinking_level: "off" });
    expect(config.models[0]).toMatchObject({ extra_body: { shared: true }, thinking_levels: expect.arrayContaining([{ id: "off", extra_body: { tier: "off" } }]) });
    const reviewer = config.permission.reviewer.model as Record<string, unknown>;
    expect(reviewer).not.toHaveProperty("thinking_level");
    // `tier` is not on the engine's reviewer whitelist; with thinking off there is no effort to map either.
    expect(reviewer).not.toHaveProperty("extra_body");
  });

  // Regression for "AI Review 模型不可以": the product reused the main model object verbatim as the reviewer, so the
  // thinking tier's transcription (thinking_level + extra_body.reasoning.effort) reached permission.reviewer.model and the
  // engine's parse_reviewer (RV-01/RV-04 whitelist) rejected the whole model at review time.
  describe("AI approval: reviewer.model is narrowed to the engine's reviewer whitelist", () => {
    const base = { id: "m1", name: "gpt-4o-mini", provider: "openai-chat", api_key: { $enc: "enc(k)" }, max_retries: 10, timeout_s: 120, output_idle_timeout_s: 180 };
    const engineWhitelist = ["top_p", "top_k", "seed", "reasoning_effort"];

    it("reasoning.effort (the shape the DeepSeek/GPT tier transcribes) maps onto the whitelisted reasoning_effort", () => {
      const reviewer = toEngineReviewerModel({ ...base, thinking_level: "low", extra_body: { reasoning: { effort: "low" } } });
      expect(reviewer.extra_body).toEqual({ reasoning_effort: "low" });
      expect(reviewer).not.toHaveProperty("thinking_level");
      for (const key of Object.keys(reviewer.extra_body)) expect(engineWhitelist).toContain(key);
    });

    it("the live repro shape (deepseek via token.example.com): reasoning.effort + thinking_level both dropped/mapped", () => {
      // Exactly what the dev DB stored for session s-e1fd939f640fc9e3: three approvals ended "审查模型不可用".
      const reviewer = toEngineReviewerModel({ ...base, name: "deepseek-chat", thinking_level: "low",
        extra_body: { reasoning: { effort: "low" }, stream_options: { include_usage: true }, enable_thinking: true } });
      expect(reviewer.extra_body).toEqual({ reasoning_effort: "low" });
      expect(reviewer).not.toHaveProperty("thinking_level");
      expect(reviewer).toMatchObject({ name: "deepseek-chat", api_key: { $enc: "enc(k)" } });
    });

    it.each(["minimal", "low", "medium", "high"])("keeps an effort already in whitelisted form (%s)", (level) => {
      expect(toEngineReviewerModel({ ...base, thinking_level: level, extra_body: { reasoning_effort: level } }).extra_body)
        .toEqual({ reasoning_effort: level });
    });

    it("drops thinking_level, maps the effort and keeps only the whitelisted passive keys — other extras are dropped", () => {
      const reviewer = toEngineReviewerModel({ ...base, thinking_level: "high",
        extra_body: { reasoning: { effort: "high" }, top_p: 0.9, top_k: 7, seed: 11, shared: true, tier: "first" } });
      expect(reviewer.extra_body).toEqual({ top_p: 0.9, top_k: 7, seed: 11, reasoning_effort: "high" });
      expect(reviewer).not.toHaveProperty("thinking_level");
      expect(reviewer).toMatchObject({ id: "m1", name: "gpt-4o-mini", provider: "openai-chat", api_key: { $enc: "enc(k)" }, max_retries: 10 });
    });

    // A key outside the whitelist makes the engine reject the WHOLE reviewer model, so an unmappable effort must be
    // dropped rather than forwarded — a reviewer that runs without the knob beats "审查模型不可用".
    it.each([
      ["reasoning", { type: "enabled", budget_tokens: 2048 }],
      ["thinking", { type: "enabled", budget_tokens: 2048 }],
      ["reasoning", "xhigh"],
      ["reasoning", { effort: "xhigh" }],
      ["reasoning", { effort: "none" }],
      ["thinking", { type: "disabled" }],
    ])("an effort outside minimal|low|medium|high is dropped rather than sent (%s=%j)", (key, value) => {
      const reviewer = toEngineReviewerModel({ ...base, thinking_level: "max", extra_body: { [key]: value, top_k: 5 } });
      expect(reviewer.extra_body).toEqual({ top_k: 5 });
      expect(reviewer).not.toHaveProperty("thinking_level");
    });

    it("an already-whitelisted reasoning_effort wins over a non-whitelisted effort elsewhere in extra_body", () => {
      expect(toEngineReviewerModel({ ...base, extra_body: { reasoning_effort: "medium", reasoning: { effort: "xhigh" } } }).extra_body)
        .toEqual({ reasoning_effort: "medium" });
    });

    it("a whitelisted key with a value the engine would reject is dropped too (the whitelist is typed, not just named)", () => {
      const reviewer = toEngineReviewerModel({ ...base, extra_body: { top_p: "0.9", top_k: 7, seed: 11, reasoning_effort: "xhigh" } });
      expect(reviewer.extra_body).toEqual({ top_k: 7, seed: 11 });
    });

    it("omits extra_body entirely once nothing whitelisted remains", () => {
      expect(toEngineReviewerModel({ ...base, thinking_level: "max", extra_body: { thinking: { type: "enabled" }, shared: true } })).not.toHaveProperty("extra_body");
      expect(toEngineReviewerModel({ ...base, thinking_level: "off" })).not.toHaveProperty("extra_body");
      expect(toEngineReviewerModel(base)).not.toHaveProperty("extra_body");
    });

    it("does not mutate the main model object it narrows", () => {
      const main = { ...base, thinking_level: "high", extra_body: { reasoning: { effort: "high" }, shared: true } };
      const snapshot = structuredClone(main);
      toEngineReviewerModel(main);
      expect(main).toEqual(snapshot);
    });

    it("under ai_review the delivered config keeps the main model's thinking_level passthrough and narrows only the reviewer", async () => {
      const modelConfig = { id: "m1", model: "gpt-4o-mini", provider: "openai", api_format: "chat", api_key: "fixture", base_url: "https://api.example.com/v1",
        thinking_level: "high", extra_body: { reasoning: { effort: "high" }, shared: true } };
      const config = await buildEngineRequestConfig({ agentName: "a", agentLabel: "A", systemPrompt: "s",
        modelConfig, reviewerModelConfig: structuredClone(modelConfig),
        permission: { preset: "workspace_default", attitude: "ai_review" },
      });
      expect(config.model).toMatchObject({ thinking_level: "high", extra_body: { reasoning: { effort: "high" }, shared: true } });
      const reviewer = (config.permission as { reviewer: { model: Record<string, unknown>; timeout_s: number } }).reviewer;
      expect(reviewer.timeout_s).toBe(120);
      expect(reviewer.model).not.toHaveProperty("thinking_level");
      expect(reviewer.model.extra_body).toEqual({ reasoning_effort: "high" });
      expect(modelConfig).toEqual({ ...modelConfig });
    });
  });

  it("does not inject retired stored rules and preserves explicit current rules and permission name", async () => {
    insertSession("s-old-rules");
    insertDevice("d-local", "local", { root_path: "/tmp" });
    testDb.current.prepare("UPDATE sessions SET accepted_permission_rules=? WHERE id='s-old-rules'").run(JSON.stringify([
      { tool_name: "Bash", rule_content: "sudo *", behavior: "allow" },
      { tool_name: "Write", rule_content: "*", behavior: "deny" },
    ]));
    const rule = { tools: "Bash", decision: "deny", match: { command_contains: "explicit" } };
    const response = await request(makeApp()).post("/api/sessions/chat").send({
      session_id: "s-old-rules", model_id: "m1", thinking: "high", content: "hello",
      permission: { preset: "workspace_default", name: "Full access display only", rules: [rule] },
      workspaces: [{ id: "d-local", device_id: "d-local", path: "/tmp" }], active_workspace_id: "d-local",
    });
    expect(response.status).toBe(200);
    expect(client.submitSessionInput.mock.calls[0][0].config.permission).toEqual({ preset: "workspace_default", name: "Full access display only", rules: [rule] });
  });
  it.each(["workspace_default", "readonly_deny", "full_auto"])("sending preserves the frontend's current permission preset=%s", async (preset) => {
    insertSession("s-permission-send");
    insertDevice("d-local", "local", { root_path: "/tmp" });
    const result = await request(makeApp()).post("/api/sessions/chat").send({
      session_id: "s-permission-send", model_id: "m1", thinking: "high", content: "permission send regression",
      permission: { preset }, workspaces: [{ id: "d-local", device_id: "d-local", path: "/tmp" }], active_workspace_id: "d-local",
    });
    expect(result.status).toBe(200);
    expect(client.submitSessionInput).toHaveBeenCalledTimes(1);
    expect(client.submitSessionInput.mock.calls[0][0].config.permission.preset).toBe(preset);
    expect(client.submitSessionInput.mock.calls[0][0].config.permission).not.toHaveProperty("mode");
  });

  it("the config sent to the engine has only the declared top-level keys and the model key is $enc", async () => {
    insertSession("s1");
    insertDevice("d-local", "local", { root_path: "/tmp/anywhere-cfg" });

    const res = await request(makeApp()).post("/api/sessions/chat").send({
      session_id: "s1",
      model_id: "m1",
      thinking: "high",
      content: "hi",
      workspaces: [{ id: "d-local", device_id: "d-local", path: "/tmp" }],
      active_workspace_id: "d-local",
    });

    expect(res.status).toBe(200);
    const config = client.submitSessionInput.mock.calls[0][0].config;
    for (const key of Object.keys(config)) expect(["agent", "models", "permission", "devices", "workspaces", "mcps", "hooks", "subagents", "max_running_subagents", "subagent_model_ids"]).toContain(key);
    expect(config.subagent_model_ids).toEqual(["m1"]);
    expect(config.agent.model_policy).toMatchObject({ model_id: "m1" });
    expect(config.models[0]).toMatchObject({ id: "m1", api_key: { $enc: "enc(sk-test)" } });
    expect((config.permission as Record<string, unknown>).preset).toBe("workspace_default");
        expect(config.agent.skills).toEqual([{ name: "browser-guide", description: "Browser guide", source_uri: "file://d-local/skills/browser" }]);
    const subagents = config.subagents as Array<Record<string, unknown>>;
    expect(subagents[0].skills).toEqual(config.agent.skills);
    expect(subagents.find((item) => item.name === "note-taker")?.skills).toEqual(config.agent.skills);
    expect(config).not.toHaveProperty("hooks");
    const child = config.models.find((item: { name: string }) => item.name === "child-model");
    expect(child).toMatchObject({ provider: "anthropic-messages", api_key: { $enc: "enc(child-secret)" } });
    expect(subagents[0].model_policy).toMatchObject({ model_id: child.id });
    expect(JSON.stringify(config)).not.toContain('"child-secret"');
  });

  it("sends the account model range separately from the models needed by agent defaults", async () => {
    insertSession("s-scope");
    insertDevice("d-local", "local", { root_path: "/tmp" });
    testDb.current.prepare(
      "INSERT INTO models (id, owner_user_id, provider_id, model, api_format, context_size, definition, created_at, updated_at) "
        + "VALUES ('selectable','local-user','p1','second-fixture','chat',32000,?,'now','now')",
    ).run(JSON.stringify({ usage_notes: "Review multiple files" }));
    saveSubagentModelScope("local-user", { mode: "selected", model_ids: ["selectable"] });
    const response = await request(makeApp()).post("/api/sessions/chat").send({
      session_id: "s-scope", model_id: "m1", thinking: "high", content: "Use the shared account selection",
      workspaces: [{ id: "d-local", device_id: "d-local", path: "/tmp" }], active_workspace_id: "d-local",
    });
    expect(response.status).toBe(200);
    const config = client.submitSessionInput.mock.calls[0][0].config;
    expect(config.subagent_model_ids).toEqual(["selectable"]);
    expect(config.agent.model_policy.model_id).toBe("m1");
    expect(config.subagents[0].model_policy.model_id).toBe("child-fixture-model");
    expect(config.models).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "m1" }),
      expect.objectContaining({ id: "child-fixture-model" }),
      expect.objectContaining({ id: "selectable", context_window_tokens: 32000, description: "Review multiple files", api_key: { $enc: "enc(sk-test)" } }),
    ]));
    const selectable = config.models.find((model: { id: string }) => model.id === "selectable");
    expect(selectable.extra_body).not.toHaveProperty("usage_notes");
  });

  it("a real chat carries all bound devices' separate directory choices and preserves them when switching devices", async () => {
    insertSession("s-directories");
    insertDevice("d-local", "local", { root_path: "/tmp" });
    insertDevice("d-other", "local", { root_path: "/tmp" });
    const setting = testDb.current.prepare("INSERT INTO settings(owner_user_id,key,value,updated_at) VALUES(?,?,?,'now')");
    setting.run("local-user", "device_directory_permissions:d-local", JSON.stringify({ write: ["downloads"], deny: ["documents"] }));
    setting.run("local-user", "device_directory_permissions:d-other", JSON.stringify({ write: ["desktop"], deny: [] }));
    setting.run("another-user", "device_directory_permissions:d-local", JSON.stringify({ write: ["documents"], deny: [] }));
    setting.run("local-user", "sandbox_defaults", JSON.stringify({ unguarded_ask_patterns: ["cargo*"], extra_writable_roots: ["/old"] }));
    const workspaces = [
      { id: "one", device_id: "d-local", path: "/tmp" },
      { id: "two", device_id: "d-other", path: "/tmp" },
    ];
    for (const active_workspace_id of ["one", "two"]) {
      const response = await request(makeApp()).post("/api/sessions/chat").send({ session_id: "s-directories", model_id: "m1", thinking: "high", content: "hi", permission: "workspace_default", workspaces, active_workspace_id });
      expect(response.status).toBe(200);
    }
    for (const [message] of client.submitSessionInput.mock.calls) {
      expect(message.config.permission).toMatchObject({
        preset: "workspace_default",
        device_paths: {
          "d-local": { write: { allow: ["{workspace}", "{tmp}", "{downloads}"], deny: ["{documents}"] }, read: { deny: ["{documents}"] } },
          "d-other": { write: { allow: ["{workspace}", "{tmp}", "{desktop}"], deny: [] }, read: { deny: [] } },
        },
      });
      expect(message.config.permission).not.toHaveProperty("rules");
      expect(JSON.stringify(message.config.permission)).not.toContain("/old");
    }
  });

  it("current permission paths survive a real chat and retired global paths are not injected", async () => {
    insertSession("s-paths"); insertDevice("d-local", "local", { root_path: "/tmp" });
    testDb.current.prepare("INSERT INTO settings(owner_user_id,key,value,updated_at) VALUES ('local-user','sandbox_defaults',?,'now')").run(JSON.stringify({ extra_writable_roots: ["/extra"], extra_denied_paths: ["/blocked"] }));
        const permission = { preset: "workspace_default", description: "Write only to the safe directory", paths: { write: { allow: ["/safe"], deny: ["/private"] }, read: { deny: ["/private"] } } };
    const result = await request(makeApp()).post("/api/sessions/chat").send({ session_id: "s-paths", model_id: "m1", thinking: "high", content: "hi", permission, workspaces: [{ id: "d-local", device_id: "d-local", path: "/tmp" }], active_workspace_id: "d-local" });
    expect(result.status).toBe(200);
        expect(client.submitSessionInput.mock.calls[0][0].config.permission).toEqual({ preset: "workspace_default", description: "Write only to the safe directory", paths: { write: { allow: ["/safe"], deny: ["/private"] }, read: { deny: ["/private"] } } });
        const denyOnly = await request(makeApp()).post("/api/sessions/chat").send({ session_id: "s-paths", model_id: "m1", thinking: "high", content: "deny only", permission: { preset: "workspace_default", description: "Hide private paths", paths: { write: { deny: ["/private"] }, read: { deny: ["/private"] } } }, workspaces: [{ id: "d-local", device_id: "d-local", path: "/tmp" }], active_workspace_id: "d-local" });
    expect(denyOnly.status).toBe(200);
        expect(client.submitSessionInput.mock.calls[1][0].config.permission).toEqual({ preset: "workspace_default", description: "Hide private paths", paths: { write: { deny: ["/private"] }, read: { deny: ["/private"] } } });
    for (const invalid of [{ sandbox: { read: { deny: ["/private"] } } }, { paths: { read: { allow: ["*"] } } }, { paths: { write: { deny: "bad" } } }, { description: 42 }]) {
      const response = await request(makeApp()).post("/api/sessions/chat").send({ session_id: "s-paths", model_id: "m1", thinking: "high", content: "bad", permission: { preset: "workspace_default", ...invalid }, workspaces: [{ id: "d-local", device_id: "d-local", path: "/tmp" }], active_workspace_id: "d-local" });
      expect(response.status).toBe(400); expect(response.body.code).toBe("INVALID_CONFIG");
    }
    expect(client.submitSessionInput).toHaveBeenCalledTimes(2);
  });

  it("run config: JSON text from the DB is parsed and explicit custom limits are delivered", async () => {
        // The column is TEXT: the assembly layer must parse it, otherwise the whole budget is lost (historically the main agent stayed at the engine's 50-step default of the time).
    testDb.current
      .prepare("UPDATE agents SET limit_config = ?, context_config = ? WHERE id = 'agent_default'")
      .run('{"max_iters":2000}', '{"trigger_ratio":0.66}');
    insertSession("s1");
    insertDevice("d-local", "local", { root_path: "/tmp/anywhere-cfg" });

    const res = await request(makeApp()).post("/api/sessions/chat").send({
      session_id: "s1",
      model_id: "m1",
      thinking: "high",
      content: "hi",
      workspaces: [{ id: "d-local", device_id: "d-local", path: "/tmp" }],
      active_workspace_id: "d-local",
    });

    expect(res.status).toBe(200);
    const config = client.submitSessionInput.mock.calls[0][0].config;
    expect(config.agent.budget).toEqual({ max_steps: 2000, max_wall_s: 86400 });
        // context_config is a text column too: the compaction ratio must also be parsed before delivery.
    expect(config.agent.context.trigger_ratio).toBe(0.66);
        // Subagents take the same run config (a definition without a budget inherits all of it).
    const subagents = config.subagents as Array<Record<string, unknown>>;
    expect(subagents.find((s) => s.name === "note-taker")).toMatchObject({
      budget: { max_steps: 2000, max_wall_s: 86400 },
    });
  });

  it("the system prompt comes from the built-in persona in code (the agents table no longer has a system_prompt column)", async () => {
    insertSession("s1");
    insertDevice("d-local", "local", { root_path: "/tmp/anywhere-cfg" });

    const res = await request(makeApp()).post("/api/sessions/chat").send({
      session_id: "s1",
      model_id: "m1",
      thinking: "high",
      content: "hi",
      workspaces: [{ id: "d-local", device_id: "d-local", path: "/tmp" }],
      active_workspace_id: "d-local",
    });

    expect(res.status).toBe(200);
    const config = client.submitSessionInput.mock.calls[0][0].config;
    const prompt = String(config.agent.system_prompt);
    expect(prompt).toMatch(/^你是 Anywhere/);
    expect(prompt).toContain("从任意地方发起任务，在任意地方执行");
    expect(prompt).toContain("DispatchSubagent 和 SendSubagentMessage 的 task_title 都用短语");
    expect(prompt).toContain("<anywhere_ai_message>");
    // The model writes only the body: the reply rule names `message`, forbids the envelope tags and XML escaping.
    const replyRule = prompt.split("\n").find(line => line.includes("send_message") && line.includes("message 只写正文"));
    expect(replyRule).toBeTruthy();
    expect(replyRule).toContain("上述标签");
    expect(replyRule).toContain("不做 XML 转义");
    expect(prompt).toContain("<anywhere_ai_message>"); // the tags the reply rule refers to are named on the line above
    // The product tools take exactly two fields; the prompt must say so, give an example in that shape,
    // and must not teach the retired `args` name or the flat shape.
    expect(prompt).toContain("入参固定两个字段");
    expect(prompt).toContain("command_args 是对象");
    expect(prompt).toContain('"command":"ask_user_question","command_args":{');
    expect(prompt).not.toMatch(/(?<![_a-z])args(?![_a-z])/);
    expect(prompt).toContain("不能代替用户授权");
    expect(prompt).toContain("request_environment_variables");
    expect(prompt).not.toContain("create_session 必填");
    // The bound is on the persona alone: the rule blocks that follow it are not under its control.
    const persona = prompt.split("\n\n<\\global-rules>")[0].split("\n\n<\\project-rules>")[0];
    expect(persona).toMatch(/^你是 Anywhere/);
    expect(persona.length).toBeLessThan(1500);
        // No persona copy is readable from the DB.
    const cols = testDb.current.prepare("PRAGMA table_info(agents)").all() as Array<{ name: string }>;
    expect(cols.map((c) => c.name)).not.toContain("system_prompt");
  });

  it("content as a block array → 400 INVALID_ARGUMENT with the shape spelled out and no engine call", async () => {
    insertSession("s1");
    insertDevice("d-local", "local", { root_path: "/tmp/anywhere-cfg" });

    const res = await request(makeApp()).post("/api/sessions/chat").send({
      session_id: "s1",
      model_id: "m1",
      thinking: "high",
      content: [{ type: "text", text: "hi" }],
      workspaces: [{ id: "d-local", device_id: "d-local", path: "/tmp" }],
      active_workspace_id: "d-local",
    });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
            error: "content must be a string; images go in the images field",
      code: "INVALID_ARGUMENT",
      retryable: false,
    });
    expect(client.submitSessionInput).not.toHaveBeenCalled();
  });

  it("content as an object → the same 400 INVALID_ARGUMENT", async () => {
    insertSession("s1");
    insertDevice("d-local", "local", { root_path: "/tmp/anywhere-cfg" });

    const res = await request(makeApp()).post("/api/sessions/chat").send({
      session_id: "s1",
      model_id: "m1",
      thinking: "high",
      content: { type: "text", text: "hi" },
      workspaces: [{ id: "d-local", device_id: "d-local", path: "/tmp" }],
      active_workspace_id: "d-local",
    });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("INVALID_ARGUMENT");
    expect(client.submitSessionInput).not.toHaveBeenCalled();
  });

  it("images go in the top-level images field, not in content: shape {media_type, data}", async () => {
    insertSession("s1");
    insertDevice("d-local", "local", { root_path: "/tmp/anywhere-cfg" });

    const res = await request(makeApp()).post("/api/sessions/chat").send({
      session_id: "s1",
      model_id: "m1",
      thinking: "high",
            content: "look at this image",
      images: [{ media_type: "image/png", data: "iVBORw0KGgo=", id: "img-1", name: "a.png" }],
      workspaces: [{ id: "d-local", device_id: "d-local", path: "/tmp" }],
      active_workspace_id: "d-local",
    });

    expect(res.status).toBe(200);
    const [sent] = client.submitSessionInput.mock.calls[0];
    expect(sent).toMatchObject({ session_id: "s1", input: { kind: "message", text: "look at this image" } });
        // The engine's image input knows only {media_type, data}: the product-side id/name are not carried out.
    expect(sent.input.images).toEqual([{ media_type: "image/png", data: "iVBORw0KGgo=" }]);
  });

  it("a frontend data URL image: the prefix is stripped and bare base64 delivered (the engine accepts pure base64 only)", async () => {
    insertSession("s1");
    insertDevice("d-local", "local", { root_path: "/tmp/anywhere-cfg" });

    const res = await request(makeApp()).post("/api/sessions/chat").send({
      session_id: "s1",
      model_id: "m1",
      thinking: "high",
            content: "look at this image",
            // The frontend queue/preview shape is a data URL (a readAsDataURL product; restoring a withdrawn message rebuilds the prefix).
      images: [
        { media_type: "image/png", data: "data:image/png;base64,iVBORw0KGgo=" },
        { media_type: "image/jpeg", data: "/9j/4AAQ" },
      ],
      workspaces: [{ id: "d-local", device_id: "d-local", path: "/tmp" }],
      active_workspace_id: "d-local",
    });

    expect(res.status).toBe(200);
    const [sent] = client.submitSessionInput.mock.calls[0];
    expect(sent.input.images).toEqual([
      { media_type: "image/png", data: "iVBORw0KGgo=" },
      { media_type: "image/jpeg", data: "/9j/4AAQ" },
    ]);
  });

  it("a legal request_id passes through (idempotent resend); a malformed one gets a freshly generated key", async () => {
    insertSession("s1");
    insertDevice("d-local", "local", { root_path: "/tmp/anywhere-cfg" });

    await request(makeApp()).post("/api/sessions/chat").send({
      session_id: "s1", model_id: "m1", thinking: "high", content: "hi",
      workspaces: [{ id: "d-local", device_id: "d-local", path: "/tmp" }], active_workspace_id: "d-local",
      request_id: "req-good-1",
    });
    await request(makeApp()).post("/api/sessions/chat").send({
      session_id: "s1", model_id: "m1", thinking: "high", content: "hi",
      workspaces: [{ id: "d-local", device_id: "d-local", path: "/tmp" }], active_workspace_id: "d-local",
      request_id: "bad\nkey",
    });

    expect(client.submitSessionInput.mock.calls[0][0].request_id).toBe("req-good-1");
        // A malformed key must become a new one: an explicit undefined overrides the SDK's default fill-in (measured engine 400).
    const generated = client.submitSessionInput.mock.calls[1][0].request_id;
    expect(typeof generated).toBe("string");
    expect(generated).not.toBe("bad\nkey");
  });

  it("an engine INVALID_CONFIG is reported to the frontend truthfully (code keeps its value from the closed catalogue)", async () => {
    insertSession("s1");
    insertDevice("d-local", "local", { root_path: "/tmp/anywhere-cfg" });
    client.submitSessionInput.mockRejectedValueOnce(Object.assign(
            new Error("config field model.provider is invalid"),
      { status: 400, code: "INVALID_CONFIG", retryable: false },
    ));

    const res = await request(makeApp()).post("/api/sessions/chat").send({
      session_id: "s1", model_id: "m1", thinking: "high", content: "hi",
      workspaces: [{ id: "d-local", device_id: "d-local", path: "/tmp" }], active_workspace_id: "d-local",
    });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
            error: "config field model.provider is invalid",
      code: "INVALID_CONFIG",
      retryable: false,
    });
  });

  it("no device selected still delivers an empty device list; execution checks capability at call time", async () => {
    insertSession("s1");
    const res = await request(makeApp()).post("/api/sessions/chat").send({
      session_id: "s1", model_id: "m1", thinking: "high", content: "hi",
    });
    expect(res.status).toBe(200);
    expect(client.submitSessionInput).toHaveBeenCalled();
    const sent = client.submitSessionInput.mock.calls[0][0] as { config: { devices: { list: unknown[] } } };
    expect(sent.config.devices.list).toEqual([]);
  });
});

it("the authenticated account declaration enters the stable built-in browser credential, and SDK requests carry only a sealed value", async () => {
  const oldBase = process.env.ANYWHERE_DESKTOP_BROWSER_BRIDGE, oldToken = process.env.ANYWHERE_DESKTOP_BROWSER_TOKEN;
  process.env.ANYWHERE_DESKTOP_BROWSER_BRIDGE = "http://127.0.0.1:1";
  process.env.ANYWHERE_DESKTOP_BROWSER_TOKEN = "isolated-browser-bridge-key";
  try {
    insertSession("browser-owner"); insertDevice("d-local", "local", { root_path: "/tmp/browser-owner" });
    const response = await request(makeApp()).post("/api/sessions/chat").send({ session_id: "browser-owner", model_id: "m1", thinking: "high", content: "fixture", workspaces: [{ id: "d-local", device_id: "d-local", path: "/tmp" }], active_workspace_id: "d-local" });
    expect(response.status).toBe(200);
    const config = client.submitSessionInput.mock.calls[0][0].config;
    const browser = (config.mcps as Array<{ name: string; headers: { Authorization: { $enc: string } } }>).find(item => item.name === "anywhere-browser")!;
    expect(browser.headers.Authorization.$enc.startsWith("enc(")).toBe(true);
    const credential = browser.headers.Authorization.$enc.slice(4, -1);
    expect(credential.startsWith("Bearer anywhere-browser.")).toBe(true);
    const { browserTokenPrincipal } = await import("../../../desktop/src/browser/owner-token");
    const { browserOwnerCredential } = await import("../services/browser-owner-token");
    // Catalogue discovery (a new session) yields the account-only credential, with no launch secret in it.
    expect(browserTokenPrincipal(credential)).toEqual({ userId: "local-user" });
    expect(credential).toBe(browserOwnerCredential("local-user"));
    expect(JSON.stringify(response.body)).not.toContain("anywhere-browser.");
    expect(JSON.stringify(config)).not.toContain("isolated-browser-bridge-key");
  } finally {
    if (oldBase === undefined) delete process.env.ANYWHERE_DESKTOP_BROWSER_BRIDGE; else process.env.ANYWHERE_DESKTOP_BROWSER_BRIDGE = oldBase;
    if (oldToken === undefined) delete process.env.ANYWHERE_DESKTOP_BROWSER_TOKEN; else process.env.ANYWHERE_DESKTOP_BROWSER_TOKEN = oldToken;
  }
});


it("observes a lost receipt by the original request ID without submitting again", async () => {
  insertSession("send-once"); insertDevice("d-local", "local", { root_path: "/tmp/send-once" });
  client.submitSessionInput.mockRejectedValueOnce(Object.assign(new Error("accepted response lost"), {
    status: 503, code: "ENGINE_UNAVAILABLE", retryable: true,
  }));
  client.readSessionInput.mockResolvedValueOnce({ status: "queued", request_id: "logical-send-1" });
  const body = { session_id: "send-once", request_id: "logical-send-1", content: "once", model_id: "m1", thinking: "high", permission: { preset: "readonly_deny" }, workspaces: [{ id: "d-local", device_id: "d-local", path: "/tmp" }], active_workspace_id: "d-local" };
  const app = makeApp();
  await request(app).post("/api/sessions/chat").send(body).expect(503);
  const recovered = await request(app).post("/api/sessions/chat").send({
    session_id: body.session_id, recover: { request_id: body.request_id },
  }).expect(200);
  expect(recovered.body).toEqual({ status: "delivered", request_id: body.request_id, recovered: true });
  expect(client.submitSessionInput).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ request_id: body.request_id }));
  expect(client.readSessionInput).toHaveBeenCalledExactlyOnceWith(body.session_id, body.request_id);
});

it.each(["preset", "ai", "legacy-ai"])("PM-25/26/28 real product route preserves Rust intake, derivation, restore and approval (%s)", async mode => {
  const { join } = await import("node:path");
  const ai = mode !== "preset";
  const needsApproval = mode !== "legacy-ai";
  const dispatchId = "dispatch-researcher";
  const bashIds = ["check-root", "check-child"];
  const command = "printf '%s\\n' 'git push origin main'"; // Matches the named rule. The Shell only prints inert text.
  const reviews: Array<{ effort: string | undefined; action: unknown }> = [];
  const shellCatalogues = new Map<string, boolean>();
  const fixture = await startRustLocalConfigFixture(() => startRustPermissionChatFixture(turn => {
    const last = turn.messages.at(-1);
    const reviewBody = last?.role === "user" && typeof last.content === "string"
      ? /^<user received_at="[^"]+">(\{.*\})<\/user>$/s.exec(last.content)?.[1]
      : undefined;
    if (reviewBody) {
      const { action } = JSON.parse(reviewBody);
      reviews.push({ effort: turn.reasoning_effort, action });
      return { text: JSON.stringify({ decision: "deny", risk: "high", reason: "This fixture rejects the proposed command." }) };
    }
    const child = turn.model === "child-model";
    const hasResult = (id: string) => turn.messages.some(entry => entry.role === "tool" && entry.tool_call_id === id);
    if (!child && !hasResult(dispatchId)) {
      return { tool: { id: dispatchId, name: "DispatchSubagent", arguments: { template: "researcher", task_title: "Check permissions", task: "Check the declared ask rule" } } };
    }
    const id = child ? bashIds[1] : bashIds[0];
    if (needsApproval && !hasResult(id)) {
      shellCatalogues.set(id, Boolean(turn.tools?.some(tool => tool.function.name === "Bash")));
      return { tool: { id, name: "Bash", arguments: { command } } };
    }
    return { text: "Permission fixture completed." };
  }));
  try {
    const permission = mode === "ai"
      ? { preset: "workspace_default", name: "ai_review", attitude: "ai_review", description: "Workspace default permissions with AI approval using the current model's first thinking tier" }
      : mode === "legacy-ai"
        ? { name: "ai_review", presence: "attended", attitude: "ai_review", paths: { write: { allow: ["*"] } }, description: "AI approval" }
        : { preset: "workspace_default", name: "  Product reading mode  " };
    const received: unknown[] = [];
    const registration = await registerConfigFixture(fixture.engineBase, "permission-policy", async (url, options) => {
      if (String(url) === `${fixture.engineBase}/sessions/inputs/submit`) {
        const declared = JSON.parse(String(options?.body)).config.permission;
        delete declared.reviewer;
        received.push(declared);
      }
      return fetch(url, options);
    });
    const sdk = registration.client;
    const mainId = "agent_default";
    const { session_id: sid } = await sdk.createSessionNext({ main_agent_id: mainId, request_id: "permission-create" });
    resourcesFixture.real = { modelBase: fixture.modelBase, seal: registration.seal };
    resourcesFixture.localSkillPath = join(fixture.deviceRoot, "skills", "browser");
    insertSession(sid);
    insertDevice("d-local", "local", { root_path: fixture.deviceRoot });
    testDb.current.prepare("UPDATE providers SET base_url=? WHERE id='p1'").run(fixture.modelBase);
    testDb.current.prepare("UPDATE agents SET tool_ids=?, limit_config=? WHERE id='agent_default'")
      .run(JSON.stringify(["DispatchSubagent", "Bash"]), JSON.stringify({ max_retries: 0 }));
    testDb.current.prepare("UPDATE models SET definition=? WHERE id='m1'").run(JSON.stringify({
      thinking: { supports_off: false, levels: [
        { name: "first-tier", extra_body: { reasoning_effort: "low" } },
        { name: "selected-higher", extra_body: { reasoning_effort: "high" } },
      ] },
    }));
    client.submitSessionInput.mockImplementationOnce(input => sdk.submitSessionInput(input as Parameters<typeof sdk.submitSessionInput>[0]));
    const response = await request(makeApp()).post("/api/sessions/chat").send({
      session_id: sid, request_id: "permission-first", model_id: "m1", thinking: "selected-higher", content: "validate permission only",
      permission, workspaces: [{ id: "d-local", device_id: "d-local", path: fixture.deviceRoot }], active_workspace_id: "d-local",
    });
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body.status).toBe("delivered");
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject(permission);

    const facts = openEngineConfigFacts(fixture.root);
    try {
      const { parent, child } = await waitForEngineFact("root and researcher intake", () => {
        const agents = facts.agents(sid);
        const parent = agents.find(agent => agent.agent_id === mainId);
        const child = agents.find(agent => agent.parent_agent_id === mainId);
        return parent && child ? { parent, child } : undefined;
      });
      const root = parent.permission;
      const childIdentity = { preset: "readonly", name: "Product child reading mode" };
      const attitude = ai ? "ai_review" : "cautious";
      const expectedRules = mode === "legacy-ai" ? [] : ["git push", "git commit", "sudo", "| sh", "| bash"];
      const assertEffective = (scope: unknown) => {
        expect(scope).toMatchObject({ attitude, presence: "attended", rules: expectedRules.map(command_contains => ({ decision: "ask", match: { command_contains } })) });
        if (ai) expect(scope).toMatchObject({ reviewer: { model: {
          // The reviewer is narrowed to the engine's RV-01/RV-04 whitelist: no thinking_level, and an effort tier is
          // carried as the whitelisted reasoning_effort string (so the review still runs at the product-selected tier).
          id: "m1", name: "gpt-4o-mini", provider: "openai-chat", extra_body: { reasoning_effort: "low" },
        }, timeout_s: 120 } });
      };
      expect(parent.config_request_id).toBe("permission-first");
      expect(root).toMatchObject(permission);
      expect(root).toHaveProperty("paths", {
        write: { allow: mode === "legacy-ai" ? ["*"] : ["{workspace}", "{tmp}"], deny: [] }, read: { deny: [] },
      });
      expect(parent.researcherPermission).toEqual(childIdentity);
      expect(child.permission).toMatchObject({ ...childIdentity, paths: { write: { allow: ["{tmp}"] } } });
      assertEffective(root);
      assertEffective(child.permission);

      const initialCalls = needsApproval ? await waitForEngineFact("Bash permission decisions", () => {
        const calls = bashIds.map(id => facts.calls(sid, id));
        return calls.every(rows => rows.some(row => row.type === "tool.ended" || (!ai && row.type === "approval.started"))) ? calls : undefined;
      }) : [];
      if (mode === "legacy-ai" || ai) {
        // A delivery can start another parent Run before this poll sees its projection.
        const outcomes = await waitForEngineFact("the first permission Run for both agents to end", () => {
          const states = [mainId, child.agent_id].map(agentId => facts.firstRunOutcome(sid, agentId));
          return states.every(state => state !== undefined) ? states : undefined;
        });
        expect(outcomes).toEqual(["completed", "completed"]);
      }
      const restored = registration.connect(await fixture.restart());
      expect(facts.agents(sid).find(agent => agent.agent_id === mainId)?.permission).toEqual(root);
      expect(facts.agents(sid).find(agent => agent.agent_id === child.agent_id)?.permission).toEqual(child.permission);
      const view = async (agentId: string) => {
        const opening = await restored.readSessionTimeline(sid, { agent_id: agentId });
        return opening.snapshot.agents.find(agent => agent.agent_id === agentId)?.permission;
      };
      expect(await view(mainId)).toEqual({ preset: mode === "legacy-ai" ? null : "workspace_default", name: permission.name, presence: "attended", attitude });
      expect(await view(child.agent_id)).toEqual({ ...childIdentity, presence: "attended", attitude });
      if (needsApproval) {
        for (const [index, id] of bashIds.entries()) {
          expect.soft(shellCatalogues.get(id), id).toBe(true);
          const rows = facts.calls(sid, id);
          const start = initialCalls[index].find(row => row.type === "approval.started");
          expect.soft(rows, id).toEqual(initialCalls[index]);
          expect.soft(start, JSON.stringify(rows)).toMatchObject({ agent_id: index === 0 ? mainId : child.agent_id, verdict: "ask", reviewer: ai ? "ai" : "user" });
          if (start?.block_id && !ai) {
            expect(await restored.respondToSessionBlock({
              session_id: sid, block_id: start.block_id,
              response: { kind: "approval", decision: "rejected" },
            })).toEqual({ status: "recorded", block_id: start.block_id });
          }
          const settled = await waitForEngineFact(`terminal Bash result for ${id}`, () => {
            const seen = facts.calls(sid, id);
            return seen.some(row => row.type === "tool.ended") ? seen : undefined;
          });
          expect.soft(settled, id).toContainEqual(expect.objectContaining({ type: "approval.ended", outcome: "rejected",
            ...(ai ? { review_model: "gpt-4o-mini", review_risk: "high", conclusion_reason: "This fixture rejects the proposed command." } : {}),
          }));
          expect(settled.map(row => row.type)).not.toContain("tool.dispatched");
        }
        if (ai) {
          expect(reviews).toHaveLength(2);
          for (const review of reviews) expect(review).toMatchObject({ effort: "low", action: {
            tool: "Bash", arguments: { command }, verdict: "ask", in_sandbox: true,
          } });
        }
      }
    } finally { facts.close(); }
  } finally { await fixture.close(); }
}, 15_000);
