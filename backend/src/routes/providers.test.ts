/**providers route tests:
  * - the dependency check when update changes the provider type: with an api_format='responses' model underneath,
  *   switching to a non-openai type must be rejected with 409 (the Responses API only supports openai providers,
  *   and changing the type with responses models present breaks chat); with no responses models (chat only)
  *   the type change succeeds and is really persisted; switching to openai (responses-capable) skips the check.
  * - list serialization: api_key masked plus api_key_configured; base_url echoed in plaintext
  *   (an endpoint address is not a secret — the edit dialog relies on it, and masking would write ****** back on save).
  * - update mask-echo protection: submitting the mask for api_key/base_url counts as unchanged, so the
  *   edit round trip (GET → submit as is) never damages the real values.
 */

import Database from "better-sqlite3";
import request from "supertest";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SCHEMA_SQL } from "../db/schema";

const { testDb } = vi.hoisted(() => ({
  testDb: { current: null as unknown as Database.Database },
}));

vi.mock("../db", () => ({ getDb: () => testDb.current }));
vi.mock("../services/model-catalog", async (importOriginal) => ({ ...(await importOriginal<typeof import("../services/model-catalog")>()), modelCatalogSnapshot: async () => ({items:[],source:"unavailable"}) }));

import providersRouter from "./providers";

function makeApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use("/api/providers", providersRouter);
  return app;
}

function insertProvider(id: string, providerType = "openai", baseUrl: string | null = null): void {
  const ts = new Date().toISOString();
  testDb.current
    .prepare(
      `INSERT INTO providers (id, name, provider_type, base_url, api_key, enabled, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'sk-test', 1, ?, ?)`,
    )
    .run(id, id, providerType, baseUrl, ts, ts);
}

function insertModel(id: string, providerId: string, apiFormat: "chat" | "responses"): void {
  const ts = new Date().toISOString();
  testDb.current
    .prepare(
      `INSERT INTO models (id, provider_id, model, api_format, provider, api_key, base_url, context_size, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'openai', NULL, NULL, NULL, ?, ?)`,
    )
    .run(id, providerId, id, apiFormat, ts, ts);
}

function providerTypeOf(id: string): string | undefined {
  return (testDb.current
    .prepare("SELECT provider_type FROM providers WHERE id = ?")
    .get(id) as { provider_type?: string } | undefined)?.provider_type;
}

beforeEach(() => {
  testDb.current = new Database(":memory:");
  testDb.current.exec(SCHEMA_SQL);
});

afterEach(() => {
  testDb.current?.close();
});

describe("POST /api/providers/update responses dependency check when changing provider_type", () => {
  it("a removed provider type returns 400 and persists nothing", async () => {
    insertProvider("p1", "openai");
    insertModel("m-resp", "p1", "responses");

    const resp = await request(makeApp())
      .post("/api/providers/update")
      .send({ id: "p1", provider_type: "unsupported" });

    expect(resp.status).toBe(400);
    expect(resp.body.error).toContain("openai, anthropic");
    expect(providerTypeOf("p1")).toBe("openai");
  });

  it("with responses models under the provider, switching to anthropic is likewise 409", async () => {
    insertProvider("p2", "openai");
    insertModel("m-resp-2", "p2", "responses");

    const resp = await request(makeApp())
      .post("/api/providers/update")
      .send({ id: "p2", provider_type: "anthropic" });

    expect(resp.status).toBe(409);
    expect(providerTypeOf("p2")).toBe("openai");
  });

  it("with chat models only, changing provider_type succeeds and takes effect", async () => {
    insertProvider("p3", "openai");
    insertModel("m-chat", "p3", "chat");

    const resp = await request(makeApp())
      .post("/api/providers/update")
      .send({ id: "p3", provider_type: "anthropic" });

    expect(resp.status).toBe(200);
    expect(resp.body.updated).toBe(true);
    expect(providerTypeOf("p3")).toBe("anthropic");
  });

  it("switching to openai (responses-capable) skips the responses check and succeeds outright", async () => {
    insertProvider("p4", "anthropic");
    insertModel("m-resp-4", "p4", "chat");

    const resp = await request(makeApp())
      .post("/api/providers/update")
      .send({ id: "p4", provider_type: "openai" });

    expect(resp.status).toBe(200);
    expect(providerTypeOf("p4")).toBe("openai");
  });

  it("omitting provider_type (renaming only) triggers no check", async () => {
    insertProvider("p5", "openai");
    insertModel("m-resp-5", "p5", "responses");

    const resp = await request(makeApp())
      .post("/api/providers/update")
            .send({ id: "p5", name: "new name" });

    expect(resp.status).toBe(200);
    expect(providerTypeOf("p5")).toBe("openai");
  });
});

describe("GET /api/providers serialization: api_key redacted + base_url in plaintext", () => {
  function apiKeyOf(id: string): string | null {
    return (testDb.current
      .prepare("SELECT api_key FROM providers WHERE id = ?")
      .get(id) as { api_key: string | null } | undefined)?.api_key ?? null;
  }

  it("the list returns no plaintext api_key (mask plus a configured flag)", async () => {
    insertProvider("p-mask");

    const resp = await request(makeApp()).get("/api/providers");

    expect(resp.status).toBe(200);
    const item = (resp.body.items as Array<{ id: string; api_key?: string }>).find(
      (i) => i.id === "p-mask",
    );
    expect(item?.api_key).toBe("******");
    expect(
      (resp.body.items as Array<{ id: string; api_key_configured?: boolean }>).find(
        (i) => i.id === "p-mask",
      )?.api_key_configured,
    ).toBe(true);
    expect(JSON.stringify(resp.body)).not.toContain("sk-test");
  });

  it("update with an empty api_key string leaves the real key unchanged", async () => {
    insertProvider("p-empty");

    const resp = await request(makeApp())
      .post("/api/providers/update")
      .send({ id: "p-empty", api_key: "" });

    expect(resp.status).toBe(200);
    expect(apiKeyOf("p-empty")).toBe("sk-test");
  });

  it("update with the redaction mask for api_key does not overwrite the real key", async () => {
    insertProvider("p-echo");

    const resp = await request(makeApp())
      .post("/api/providers/update")
      .send({ id: "p-echo", api_key: "******" });

    expect(resp.status).toBe(200);
    expect(apiKeyOf("p-echo")).toBe("sk-test");
  });

  it("the list returns base_url in plaintext (an endpoint address is not a secret; the edit dialog needs it back)", async () => {
    insertProvider("p-url", "openai", "https://api.example.com/v1");

    const resp = await request(makeApp()).get("/api/providers");

    expect(resp.status).toBe(200);
    const item = (resp.body.items as Array<{ id: string; base_url?: string | null }>).find(
      (i) => i.id === "p-url",
    );
    expect(item?.base_url).toBe("https://api.example.com/v1");
  });

  it("update with the redaction mask for base_url does not overwrite the real URL", async () => {
    insertProvider("p-url-echo", "openai", "https://api.example.com/v1");

    const resp = await request(makeApp())
      .post("/api/providers/update")
      .send({ id: "p-url-echo", base_url: "******" });

    expect(resp.status).toBe(200);
    const row = testDb.current
      .prepare("SELECT base_url FROM providers WHERE id = ?")
      .get("p-url-echo") as { base_url?: string | null };
    expect(row.base_url).toBe("https://api.example.com/v1");
  });

  it("edit round trip: GET values submitted as is damage neither the real URL nor the key", async () => {
        // Reproduce the frontend edit dialog: form values all come from the GET list and are submitted as is
        // (masked api_key/base_url included) — if base_url were overwritten with ****** the real value would be damaged.
    insertProvider("p-roundtrip", "openai", "https://api.example.com/v1");

    const list = await request(makeApp()).get("/api/providers");
    const item = (list.body.items as Array<Record<string, unknown>>).find(
      (i) => i.id === "p-roundtrip",
    );
    expect(item).toBeDefined();

    const resp = await request(makeApp())
      .post("/api/providers/update")
      .send({
        id: item!.id,
        name: item!.name,
        provider_type: item!.provider_type,
        base_url: item!.base_url,
        api_key: item!.api_key,
      });

    expect(resp.status).toBe(200);
    const row = testDb.current
      .prepare("SELECT base_url, api_key FROM providers WHERE id = ?")
      .get("p-roundtrip") as { base_url?: string | null; api_key?: string | null };
    expect(row.base_url).toBe("https://api.example.com/v1");
    expect(row.api_key).toBe("sk-test");
  });
});

describe("POST /api/providers/delete cascades to models", () => {
  function count(sql: string, id: string): number {
    return (testDb.current.prepare(sql).get(id) as { count: number }).count;
  }

  it("deleting a provider that has models deletes its models too", async () => {
    insertProvider("p-delete");
    insertModel("m-delete-1", "p-delete", "chat");
    insertModel("m-delete-2", "p-delete", "chat");

    const resp = await request(makeApp()).post("/api/providers/delete").send({ id: "p-delete" });

    expect(resp.status).toBe(200);
    expect(resp.body.deleted).toBe(true);
    expect(resp.body.deleted_models).toBe(2);
    expect(count("SELECT count(*) AS count FROM providers WHERE id = ?", "p-delete")).toBe(0);
    expect(count("SELECT count(*) AS count FROM models WHERE provider_id = ?", "p-delete")).toBe(0);
  });

  it("deleting a provider does not affect already-created sessions", async () => {
    insertProvider("p-default");
    insertModel("m-default", "p-default", "chat");
    const ts = new Date().toISOString();
    testDb.current.prepare(
      `INSERT INTO sessions (id, agent_id, owner_user_id, created_at, updated_at)
       VALUES ('s-default', 'a1', 'local-user', ?, ?)`,
    ).run(ts, ts);

    const resp = await request(makeApp()).post("/api/providers/delete").send({ id: "p-default" });

    expect(resp.status).toBe(200);
    expect(testDb.current.prepare("SELECT 1 FROM sessions WHERE id = 's-default'").get()).toBeDefined();
  });
});

describe('draft preview and final confirmation', () => {
  const payload = () => ({ name: 'Draft', provider_type: 'openai', base_url: 'https://fixture.invalid/v1', api_key: 'draft-private-key', request_id: 'eddc6d19-9246-4eae-9f30-8e9cc7b2bd43', models: { api_format: 'responses', items: [{ model: 'selected', context_size: 64000, definition: {} }] } })
  it('previews without persistence and hides credentials in success and upstream failures', async () => {
    const fetchMock = vi.fn<typeof fetch>()
    vi.stubGlobal('fetch', fetchMock)
    try {
      fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ data: [{ id: 'selected' }] })))
      const response = await request(makeApp()).post('/api/providers/models/preview').set('X-User-Id', 'alice').send({ ...payload(), api_format: 'responses' })
      expect(response.status).toBe(200)
      expect(response.body.items).toMatchObject([{ model: 'selected', already_added: false }])
      expect(JSON.stringify(response.body)).not.toContain('draft-private-key')
      expect(fetchMock.mock.calls[0][1]?.headers).toMatchObject({ authorization: 'Bearer draft-private-key' })
      fetchMock.mockResolvedValueOnce(new Response('draft-private-key', { status: 401 }))
      const failure = await request(makeApp()).post('/api/providers/models/preview').send({ ...payload(), api_format: 'chat' })
      expect(failure.status).toBe(502)
      expect(failure.body.code).toBe('PROVIDER_MODELS_AUTH_FAILED')
      expect(JSON.stringify(failure.body)).not.toContain('draft-private-key')
      expect(testDb.current.prepare('SELECT COUNT(*) AS n FROM providers').get()).toEqual({ n: 0 })
      expect(testDb.current.prepare('SELECT COUNT(*) AS n FROM models').get()).toEqual({ n: 0 })
    } finally { vi.unstubAllGlobals() }
  })
  it.each([
    [{ api_format: 'invalid' }, 'API_FORMAT_INVALID'],
    [{ provider_type: 'anthropic', api_format: 'responses' }, 'API_FORMAT_INVALID'],
    [{ base_url: 'file:///private', api_format: 'chat' }, 'PROVIDER_MODELS_URL_INVALID'],
  ])('returns input errors before network access (%j)', async (change, code) => {
    const fetchMock = vi.fn()
    vi.stubGlobal('fetch', fetchMock)
    try {
      const response = await request(makeApp()).post('/api/providers/models/preview').send({ ...payload(), ...change })
      expect(response.status).toBe(400)
      expect(response.body.code).toBe(code)
      expect(fetchMock).not.toHaveBeenCalled()
    } finally { vi.unstubAllGlobals() }
  })
  it('confirms atomically and returns stable IDs after concurrent duplicate confirmations', async () => {
    const app = makeApp()
    const responses = await Promise.all([1, 2].map(() => request(app).post('/api/providers/create-with-models').set('X-User-Id', 'alice').send(payload())))
    expect(responses.map(response => response.status)).toEqual([200, 200])
    expect(responses.map(response => response.body.created).sort()).toEqual([false, true])
    expect(responses[0].body.id).toBe(responses[1].body.id)
    const created = responses.flatMap(response => response.body.models.created)
    expect(created).toHaveLength(1)
    expect(responses.flatMap(response => response.body.models.skipped)).toEqual(created)
    expect(JSON.stringify(responses.map(response => response.body))).not.toContain('draft-private-key')
    const conflict = await request(app).post('/api/providers/create-with-models').set('X-User-Id', 'alice').send({ ...payload(), api_key: 'changed' })
    expect(conflict.status).toBe(409)
    expect(conflict.body).toMatchObject({ code: 'PROVIDER_CREATE_CONFLICT', retryable: false })
    const bob = await request(app).post('/api/providers/create-with-models').set('X-User-Id', 'bob').send(payload())
    expect(bob.status).toBe(200)
    expect(bob.body.id).not.toBe(responses[0].body.id)
    expect((await request(app).get(`/api/providers/${responses[0].body.id}/models`).set('X-User-Id', 'bob')).status).toBe(404)
    expect(testDb.current.prepare('SELECT COUNT(*) AS n FROM providers').get()).toEqual({ n: 2 })
  })
  it('rejects a whole invalid confirmation and accepts an empty model selection', async () => {
    const app = makeApp()
    const body = payload()
    const invalid = await request(app).post('/api/providers/create-with-models').send({ ...body, models: { ...body.models, items: [...body.models.items, { model: 'invalid', context_size: 1, definition: {} }] } })
    expect(invalid.status).toBe(400)
    expect(invalid.body.code).toBe('MODEL_IMPORT_INVALID')
    expect(testDb.current.prepare('SELECT COUNT(*) AS n FROM providers').get()).toEqual({ n: 0 })
    expect(testDb.current.prepare('SELECT COUNT(*) AS n FROM models').get()).toEqual({ n: 0 })
    const empty = await request(app).post('/api/providers/create-with-models').send({ ...body, models: { ...body.models, items: [] } })
    expect(empty.status).toBe(200)
    expect(empty.body).toMatchObject({ created: true, models: { created: [], skipped: [] } })
  })
})

it('discovers model IDs through the account-owned provider', async () => {
  insertProvider('discovery','openai','https://fixture.invalid/v1');
  const fetch=vi.fn(async()=>new Response(JSON.stringify({data:[{id:'fixture-model'}]})));
  vi.stubGlobal('fetch',fetch);
  try {
    const response=await request(makeApp()).get('/api/providers/discovery/models');
    expect(response.status).toBe(200);
    expect(response.body.items.map((item:{model:string})=>item.model)).toEqual(['fixture-model']);
    expect(JSON.stringify(response.body)).not.toContain('sk-test');
  } finally {vi.unstubAllGlobals();}
});

it('upstream authentication errors do not log the user out or expose credentials', async () => {
  insertProvider('bad-auth','openai','https://fixture.invalid/v1');
  vi.stubGlobal('fetch',vi.fn(async()=>new Response('sk-test private upstream text',{status:401})));
  try {
    const response=await request(makeApp()).get('/api/providers/bad-auth/models');
    expect(response.status).toBe(502);expect(response.body.code).toBe('PROVIDER_MODELS_AUTH_FAILED');
    expect(JSON.stringify(response.body)).not.toContain('sk-test');
  } finally {vi.unstubAllGlobals();}
});

it('concurrent import requests create each model once and return stable existing IDs', async () => {
  insertProvider('batch','openai','https://fixture.invalid/v1');
  const payload={api_format:'chat',items:['first','second'].map(model=>({model,context_size:64000,definition:{}}))};
  const responses=await Promise.all([request(makeApp()).post('/api/providers/batch/models/import').send(payload),request(makeApp()).post('/api/providers/batch/models/import').send(payload)]);
  expect(responses.map(response=>response.status)).toEqual([200,200]);
  expect(responses.flatMap(response=>response.body.created)).toHaveLength(2);
  expect(responses.flatMap(response=>response.body.skipped)).toHaveLength(2);
  expect(testDb.current.prepare("SELECT COUNT(*) AS n FROM models WHERE provider_id='batch'").get()).toEqual({n:2});
});
