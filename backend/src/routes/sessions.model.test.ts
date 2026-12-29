/**chat model resolution → the new engine `model` section, legacy-to-new mapping tests:
  * - the product DB model config (provider/provider_type + api_format + parameters/extra_body)
  *   translates into the new engine's `{name, provider(protocol name), base_url, api_key($enc), temperature,
  *   extra_body}`: `api_key` must be a sealed envelope (plaintext is always rejected), and the protocol name is one of three closed values;
  * - a deleted model / a disabled provider → 409 with an actionable reason, with no engine call;
  * - an unusable model config combination (responses + non-openai) → the model-config 400 as before;
  * - GET /api/models provider_enabled linkage is unchanged (a product-side read surface).
 */

import Database from "better-sqlite3";
import request from "supertest";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SCHEMA_SQL } from "../db/schema";
import type { CatalogSnapshot } from "../services/model-catalog";
import { normalizeModelDefinition } from "../services/model-config";

const { testDb, client, catalogState } = vi.hoisted(() => ({
  catalogState: { current: { items: [], source: 'cache' } as CatalogSnapshot },
  testDb: { current: null as unknown as Database.Database },
  client: {
    submitSessionInput: vi.fn(async (body: { request_id: string; config: { models: Array<Record<string, unknown>>; agent: { model_policy: unknown } } }) => ({ status: "accepted", request_id: body.request_id })),
    // These sessions never ran: the engine's snapshot holds no main agent, so there is no model and tier to keep.
    readSessionTimeline: vi.fn(async () => ({ items: [], snapshot: { agents: [], main_agent_id: null, queued_inputs: [], pending_blocks: [] } })),
  },
}));

vi.mock("../db", () => ({ getDb: () => testDb.current }));
vi.mock("../services/model-catalog", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../services/model-catalog")>()),
  modelCatalogSnapshot: async () => catalogState.current,
}));
vi.mock("../services/engine/connection", () => ({
  getClient: () => client,
  EngineNotRegisteredError: class EngineNotRegisteredError extends Error {},
}));
vi.mock("../services/engine/seal", () => ({
  sealSecret: async (value: string) => ({ $enc: `enc(${value})` }),
}));

import sessionsRouter from "./sessions";
import modelsRouter from "./resources_local";
import providersRouter from "./providers";
import { catalogEntries, createCatalogModelResolver } from "../services/model-catalog";

function makeApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use("/api/sessions", sessionsRouter);
  app.use("/api/models", modelsRouter);
  app.use("/api/providers", providersRouter);
  return app;
}

// Supplier thinking fallback is retired; all tiers and metadata come from the selected record.
it.each(['chat', 'responses'] as const)('one complete catalogue record survives import → model list → chat SDK (%s)', async (format) => {
  insertProvider('catalog-provider')
  insertSession('catalog-session')
  const model = 'deepseek-v4.1-flash'
  const items = catalogEntries({
    deepseek: { models: { [model]: { reasoning: true, limit: { context: 1000000 }, modalities: { input: ['text', 'image'] }, reasoning_options: [{ type: 'effort', values: ['low', 'high', 'max'] }] } } },
  }, format, 'openai')
  expect(items).toHaveLength(1)
  const resolved = createCatalogModelResolver(items, 'https://api.example.com/v1')(model)
  expect(resolved.match).toBe('matched')
  expect(resolved.entry).toEqual(items[0])
  const recommended = resolved.entry!
  const imported = await request(makeApp()).post('/api/providers/catalog-provider/models/import').send({ api_format: format, items: [{ model, context_size: recommended.context_size, definition: recommended.definition }] })
  expect(imported.status).toBe(200)
  const id = imported.body.created[0].id
  const row = testDb.current.prepare('SELECT definition,context_size FROM models WHERE id=?').get(id) as { definition: string; context_size: number }
  expect(JSON.parse(row.definition)).toEqual(recommended.definition)
  expect(row.context_size).toBe(1000000)
  const listing = await request(makeApp()).get('/api/models')
  expect(listing.status).toBe(200)
  expect(listing.body.items.find((entry: { id: string }) => entry.id === id).thinking_options).toEqual(['low', 'high', 'max'].map(value => ({ value, label: value })))
  for (const thinking of ['low', 'high', 'max']) {
    const response = await chatWithDevice('catalog-session', { model_id: id, thinking })
    expect(response.status).toBe(200)
    const config = client.submitSessionInput.mock.calls.at(-1)![0].config
    expect(config.agent.model_policy).toEqual({ model_id: id, thinking_level: thinking })
    expect(config.models[0]).toMatchObject({
      id, name: model, base_url: 'https://api.example.com/v1', api_key: { $enc: 'enc(sk-test)' }, context_window_tokens: 1000000,
      thinking_levels: expect.arrayContaining([{ id: thinking, extra_body: format === 'responses' ? { reasoning: { effort: thinking } } : { reasoning_effort: thinking } }]),
    })
  }
})

it.each(['chat', 'responses'] as const)('returns conflicting whole records and sends explicitly selected rich snapshots through discovery → import → list → SDK (%s)', async format => {
  insertProvider('selected-provider')
  insertSession('selected-session')
  const specs = [
    { group: 'deepseek', model: 'deepseek-v4.1-flash', context: 1000000, tier: 'high', image: 'image/png', tools: true, structured: false, temperature: 0.4, tokens: 8192 },
    { group: 'openai', model: 'gpt-6.1-sol', context: 1050000, tier: 'xhigh', image: 'image/jpeg', tools: true, structured: true, temperature: 0.7, tokens: 16384 },
    { group: 'moonshotai', model: 'kimi-k3', context: 262144, tier: 'max', image: 'image/webp', tools: false, structured: true, temperature: 0.9, tokens: 4096 },
  ]
  const entries = specs.map(spec => ({
    id: `${spec.group}/${spec.model}`, provider_id: spec.group, provider_name: spec.group,
    model: spec.model, name: spec.model, context_size: spec.context,
    definition: normalizeModelDefinition({
      catalog_ref: `${spec.group}/${spec.model}`, input_types: ['text/plain', spec.image],
      capabilities: { tool_calling: spec.tools, structured_output: spec.structured, reasoning: true },
      parameters: { temperature: 0.2, max_tokens: spec.tokens, top_p: 0.85 },
      extra_body: { fixture: { profile: spec.model, keep: true } },
      extra_headers: { 'X-Profile': spec.model, 'X-Mode': 'base' },
      response_header_forwarding: { 'X-Reply': 'X-Next' },
      thinking: { supports_off: false, levels: [{ name: spec.tier,
        parameters: { temperature: spec.temperature },
        extra_body: { fixture: { selected: spec.tier }, ...(format === 'responses' ? { reasoning: { effort: spec.tier } } : { reasoning_effort: spec.tier }) },
        extra_headers: { 'X-Mode': spec.tier }, response_header_forwarding: { 'X-Tier-Reply': 'X-Tier-Next' },
      }] },
    }, undefined, format),
  }))
  const alternatives = entries.map(entry => ({ ...entry, id: `alibaba/${entry.model}`, provider_id: 'alibaba', provider_name: 'Alibaba', context_size: 64000, definition: normalizeModelDefinition({}, undefined, format) }))
  catalogState.current = { source: 'cache', items: [...alternatives, ...entries] }
  const original = structuredClone(catalogState.current)
  vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ data: specs.map(({ model }) => ({ id: model })) }))))
  const discovered = await request(makeApp()).get(`/api/providers/selected-provider/models?api_format=${format}`)
  expect(discovered.status).toBe(200)
  expect(catalogState.current).toEqual(original)
  expect(discovered.body.items).toHaveLength(3)
  for (const [index, entry] of entries.entries()) {
    const result = discovered.body.items[index]
    expect(result.catalog_match).toBe('ambiguous')
    expect(result.definition.catalog_ref).toBeUndefined()
    expect(result.candidates).toHaveLength(2)
    expect(result.candidates).toEqual(expect.arrayContaining([entry, alternatives[index]]))
  }
  expect(testDb.current.prepare('SELECT COUNT(*) AS n FROM models').get()).toEqual({ n: 0 })
  const selected = discovered.body.items.map((result: { candidates: typeof entries }) => {
    const entry = result.candidates.find(candidate => candidate.provider_id !== 'alibaba')!
    return { model: entry.model, context_size: entry.context_size, definition: entry.definition }
  })
  // Import accepts the complete client snapshot even after the catalogue changes.
  catalogState.current = { source: 'unavailable', items: [] }
  const imported = await request(makeApp()).post('/api/providers/selected-provider/models/import').send({ api_format: format, items: selected })
  expect(imported.status).toBe(200)
  expect(imported.body.created).toHaveLength(3)
  const listing = await request(makeApp()).get('/api/models')
  expect(listing.status).toBe(200)
  for (const [index, entry] of entries.entries()) {
    const spec = specs[index]
    const id = imported.body.created.find((row: { model: string }) => row.model === spec.model).id
    const stored = testDb.current.prepare('SELECT context_size,definition FROM models WHERE id=?').get(id) as { context_size: number; definition: string }
    expect(stored.context_size).toBe(entry.context_size)
    expect(JSON.parse(stored.definition)).toEqual(entry.definition)
    expect(listing.body.items.find((row: { id: string }) => row.id === id)).toMatchObject({ context_size: spec.context, input_types: ['text/plain', spec.image], thinking_options: [{ value: spec.tier, label: spec.tier }] })
    const response = await chatWithDevice('selected-session', { model_id: id, thinking: spec.tier })
    expect(response.status, JSON.stringify(response.body)).toBe(200)
    const config = client.submitSessionInput.mock.calls.at(-1)![0].config
    expect(config.agent.model_policy).toEqual({ model_id: id, thinking_level: spec.tier })
    expect(config.models[0]).toMatchObject({
      id, name: spec.model, provider: format === 'responses' ? 'openai-responses' : 'openai-chat',
      base_url: 'https://api.example.com/v1', api_key: { $enc: 'enc(sk-test)' },
      input_types: ['text/plain', spec.image], context_window_tokens: spec.context, max_tokens: spec.tokens,
      temperature: 0.2,
      extra_body: { fixture: { profile: spec.model, keep: true }, top_p: 0.85 },
      thinking_levels: expect.arrayContaining([{ id: spec.tier,
        temperature: spec.temperature,
        extra_body: { fixture: { profile: spec.model, keep: true, selected: spec.tier },
          ...(format === 'responses' ? { reasoning: { effort: spec.tier } } : { reasoning_effort: spec.tier }) }
      }]),
      extra_headers: { 'x-profile': spec.model, 'x-mode': spec.tier },
      response_header_forwarding: { 'x-reply': 'x-next', 'x-tier-reply': 'x-tier-next' },
    })
  }
  expect(JSON.stringify(discovered.body)).not.toContain('sk-test')
})

function insertProvider(id: string, providerType = "openai", enabled = 1): void {
  const ts = new Date().toISOString();
  testDb.current
    .prepare(
      `INSERT INTO providers (id, name, provider_type, base_url, api_key, enabled, created_at, updated_at)
       VALUES (?, ?, ?, 'https://api.example.com/v1', 'sk-test', ?, ?, ?)`,
    )
    .run(id, id, providerType, enabled, ts, ts);
}

function insertModel(
  id: string,
  modelName: string,
  apiFormat: "chat" | "responses",
  providerId: string,
): void {
  const ts = new Date().toISOString();
  testDb.current
    .prepare(
      `INSERT INTO models (id, provider_id, model, api_format, provider, api_key, base_url, context_size, created_at, updated_at, definition)
       VALUES (?, ?, ?, ?, 'openai', NULL, NULL, 256000, ?, ?, ?)`,
    )
    // Every real model declares thinking tiers, and a run names one.
    .run(id, providerId, modelName, apiFormat, ts, ts, JSON.stringify({ thinking: { supports_off: true, off_position: 0,
      levels: [{ name: "low" }, { name: "high" }] } }));
}

function insertSession(id: string): void {
  const ts = new Date().toISOString();
  testDb.current
    .prepare(
      "INSERT INTO sessions (id, agent_id, owner_user_id, title, created_at, updated_at) " +
        "VALUES (?, 'agent', 'local-user', ?, ?, ?)",
    )
    .run(id, id, ts, ts);
}

async function chat(payload: Record<string, unknown>): Promise<request.Response> {
  return request(makeApp()).post("/api/sessions/chat").send(payload);
}

function insertDefaultAgent(): void {
  const now = new Date().toISOString();
  testDb.current.prepare(
    "INSERT INTO agents (id,name,description,is_default,created_at,updated_at) VALUES (?,?,?,1,?,?)",
    ).run("agent_default", "Main agent", "Test main agent", now, now);
}

function insertLocalDevice(root = "/tmp/anywhere-model-test"): void {
  testDb.current.prepare(
    "INSERT INTO devices (id,device_id,name,type,config,created_at,updated_at) VALUES ('d-row','d1','Local','local',?,datetime('now'),datetime('now'))",
  ).run(JSON.stringify({ root_path: root }));
}

/** Send a chat with a device (only a non-empty device list reaches the path after model translation). */
function chatWithDevice(sessionId: string, extra: Record<string, unknown>): Promise<request.Response> {
  return chat({
    session_id: sessionId,
    content: "hi",
    devices: [{ device_id: "d1", workspace: "" }],
    current_device_id: "d1",
    ...extra,
  });
}

beforeEach(() => {
  testDb.current = new Database(":memory:");
  testDb.current.exec(SCHEMA_SQL);
  insertDefaultAgent();
  insertLocalDevice();
  catalogState.current = { items: [], source: 'cache' };
  client.submitSessionInput.mockClear();
});

afterEach(() => {
  testDb.current?.close();
  vi.unstubAllGlobals();
});

describe("chat model → engine model section", () => {
  it("openai + chat → openai-chat; api_key sealed into $enc; context_size into window", async () => {
    insertProvider("p1");
    insertModel("m1", "gpt-4o", "chat", "p1");
    insertSession("s1");

    const res = await chatWithDevice("s1", { model_id: "m1", thinking: "off" });

    expect(res.status).toBe(200);
    const config = client.submitSessionInput.mock.calls[0][0].config;
    const model = config.models[0];
    expect(model.name).toBe("gpt-4o");
    expect(model.id).toBe("m1");
    expect(model.provider).toBe("openai-chat");
        // Plaintext keys are always rejected: only a sealed envelope may be delivered.
    expect(model.api_key).toEqual({ $enc: "enc(sk-test)" });
    expect(typeof model.api_key).not.toBe("string");
    expect(model.context_window_tokens).toBe(256000);
  });

  it("anthropic + chat → anthropic-messages (the protocol name is not the vendor name)", async () => {
    insertProvider("p1", "anthropic");
    insertModel("m1", "claude-sonnet", "chat", "p1");
    insertSession("s1");

    const res = await chatWithDevice("s1", { model_id: "m1", thinking: "high" });

    expect(res.status).toBe(200);
    const model = client.submitSessionInput.mock.calls[0][0].config.models[0];
    expect(model.provider).toBe("anthropic-messages");
  });

  it("api_format=responses → openai-responses", async () => {
    insertProvider("p1");
    insertModel("m1", "gpt-5", "responses", "p1");
    insertSession("s1");

    const res = await chatWithDevice("s1", { model_id: "m1", thinking: "high" });

    expect(res.status).toBe(200);
    const model = client.submitSessionInput.mock.calls[0][0].config.models[0];
    expect(model.provider).toBe("openai-responses");
  });
});

describe("chat model resolution failures (no silent fallback)", () => {
  it("provider disabled → 409 PROVIDER_DISABLED with no engine call", async () => {
    insertProvider("p1", "openai", 0);
    insertModel("m1", "gpt-4o", "chat", "p1");
    insertSession("s1");

    const res = await chatWithDevice("s1", { model_id: "m1", thinking: "high" });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe("PROVIDER_DISABLED");
    expect(res.body.retryable).toBe(false);
    expect(client.submitSessionInput).not.toHaveBeenCalled();
  });

  it("the model row does not exist → 409 MODEL_NOT_FOUND", async () => {
    insertProvider("p1");
    insertSession("s1");

    const res = await chatWithDevice("s1", { model_id: "ghost-model", thinking: "high" });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe("MODEL_NOT_FOUND");
    expect(client.submitSessionInput).not.toHaveBeenCalled();
  });

  it("no model configured at all and no model_id in the request → 409 MODEL_CONFIG_REQUIRED", async () => {
    insertSession("s1");
    const res = await chatWithDevice("s1", {});
    expect(res.status).toBe(409);
    expect(res.body.code).toBe("MODEL_CONFIG_REQUIRED");
  });

  it("responses + a non-openai provider → 400 MODEL_CONFIG_INVALID (an unusable model config combination)", async () => {
    insertProvider("p1", "anthropic");
    insertModel("m1", "claude", "responses", "p1");
    insertSession("s1");

    const res = await chatWithDevice("s1", { model_id: "m1", thinking: "high" });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("MODEL_CONFIG_INVALID");
  });
});

describe("GET /api/models provider_enabled linkage", () => {
  it("when the provider is disabled, its models in the list have provider_enabled=0", async () => {
    insertProvider("p1", "openai", 0);
    insertModel("m1", "gpt-4o", "chat", "p1");

    const res = await request(makeApp()).get("/api/models");

    expect(res.status).toBe(200);
    const item = (res.body.items as Array<Record<string, unknown>>)
      .find((row) => row.id === "m1");
    expect(item?.provider_enabled).toBe(0);
  });
});

it('saved headers and response mappings travel through the real session route and are sealed', async () => {
  insertProvider('p-headers')
  insertModel('m-headers', 'custom-model', 'responses', 'p-headers')
  insertSession('s-headers')
  // The definition under test keeps its tiers: a model without any could not run, and this case is about the
  // headers, not about the tiers.
  const definition = {
    parameters: { temperature: 0.4 },
    extra_headers: { 'X-Private': { secret: 'private-model-header' }, 'X-Custom': 'declared' },
    response_header_forwarding: { 'X-Upstream-State': 'X-Request-State' },
    thinking: { supports_off: true, off_position: 0, levels: [{ name: "low" }, { name: "high" }] },
  }
  testDb.current
    .prepare('UPDATE models SET definition=? WHERE id=?')
    .run(JSON.stringify(definition), 'm-headers')
  const response = await chatWithDevice('s-headers', { model_id: 'm-headers', thinking: "high" })
  expect(response.status).toBe(200)
  const config = client.submitSessionInput.mock.calls[0][0].config.models[0]
  expect(config.temperature).toBe(0.4)
  expect(config.extra_headers).toEqual({
    'user-agent': 'anywhere-code/0.1.0',
    'x-private': { $enc: 'enc(private-model-header)' },
    'x-custom': 'declared',
  })
  expect(config.response_header_forwarding).toEqual({ 'x-upstream-state': 'x-request-state' })
})

it('language only affects the frontend: canonical tier names reach the SDK unchanged', async () => {
  insertProvider('p-names');
  insertModel('m-names','fixture','responses','p-names');
  const definition={thinking:{supports_off:false,levels:['none','high'].map(name=>({name,extra_body:{reasoning:{effort:name}}}))}};
  testDb.current.prepare('UPDATE models SET definition=? WHERE id=?').run(JSON.stringify(definition),'m-names');
  const sent = new Map<string,unknown>();
  for(const lang of ['zh-CN','en']) {
    const listing=await request(makeApp()).get('/api/models/available').set('Accept-Language',lang);
    expect(listing.status).toBe(200);
    expect(listing.body.items.find((item:{id:string})=>item.id==='m-names').thinking_options).toEqual([{value:'none',label:'none'},{value:'high',label:'high'}]);
    for(const name of ['none','high']) {
      const session=`s-${lang}-${name}`;
      insertSession(session);
      const response=await request(makeApp()).post('/api/sessions/chat').set('Accept-Language',lang).send({session_id:session,content:'fixture',model_id:'m-names',thinking:name,devices:[{device_id:'d1',workspace:''}],current_device_id:'d1'});
      expect(response.status).toBe(200);
      const config=client.submitSessionInput.mock.calls.at(-1)![0].config;
      expect(config.agent.model_policy).toEqual({model_id:'m-names',thinking_level:name});
      const model=config.models[0];
      expect(model.thinking_levels).toContainEqual({id:name,extra_body:{reasoning:{effort:name}}});
      if(lang==='zh-CN')sent.set(name,model);
      else expect(model).toEqual(sent.get(name));
    }
  }
});

it('a batch-imported model remains editable and reaches the SDK as a complete independent model', async () => {
 insertProvider('batch-provider');insertSession('batch-session');
 const definition={thinking:{supports_off:false,off:{},levels:[{name:'high',extra_body:{reasoning:{effort:'high'}}}]},extra_headers:{'X-Declared':'from-model'}};
 const imported=await request(makeApp()).post('/api/providers/batch-provider/models/import').send({api_format:'responses',items:[{model:'batch-model',context_size:64000,definition}]});
 expect(imported.status).toBe(200);
 const id=imported.body.created[0].id;
 const edited=await request(makeApp()).post('/api/models/update').send({id,context_size:96000,definition});
 expect(edited.status).toBe(200);
 const response=await chatWithDevice('batch-session',{model_id:id,thinking:'high'});
 expect(response.status).toBe(200);
 const config=client.submitSessionInput.mock.calls.at(-1)![0].config;
 expect(config.agent.model_policy).toEqual({model_id:id,thinking_level:'high'});
 const model=config.models[0];
 expect(model).toMatchObject({id,name:'batch-model',context_window_tokens:96000});
 expect(model.thinking_levels).toContainEqual({id:'high',extra_body:{reasoning:{effort:'high'}}});
  expect(model.extra_headers).toEqual({'x-declared':'from-model','user-agent':'anywhere-code/0.1.0'});
 expect(model.api_key).toEqual({$enc:'enc(sk-test)'});
});
