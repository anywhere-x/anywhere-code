/** The account's AI approval model: read lists what may be chosen, write refuses what cannot be, and the
 * default is `null` (the session's model reviews). */
import Database from "better-sqlite3";
import request from "supertest";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SCHEMA_SQL } from "../db/schema";

const { testDb } = vi.hoisted(() => ({ testDb: { current: null as unknown as Database.Database } }));
vi.mock("../db", () => ({ getDb: () => testDb.current }));
vi.mock("../services/engine/connection", () => { throw new Error("the AI approval model preference must not call the engine"); });

import permissionPresetRoutes from "./permission-presets";

function makeApp() { const app = express(); app.use(express.json()); app.use("/api", permissionPresetRoutes); return app; }

beforeEach(() => {
  testDb.current = new Database(":memory:");
  testDb.current.exec(SCHEMA_SQL);
  const ts = new Date().toISOString();
  testDb.current.prepare(
    `INSERT INTO providers (id, owner_user_id, name, provider_type, base_url, api_key, enabled, created_at, updated_at)
     VALUES ('p1','local-user','p1','openai','https://api.example.com/v1','sk-test',1,?,?)`,
  ).run(ts, ts);
  testDb.current.prepare(
    `INSERT INTO providers (id, owner_user_id, name, provider_type, base_url, api_key, enabled, created_at, updated_at)
     VALUES ('p-off','local-user','p-off','openai','https://api.example.com/v1','sk-test',0,?,?)`,
  ).run(ts, ts);
});
afterEach(() => { testDb.current?.close(); });

function insertModel(id: string, provider: string, model: string): void {
  const ts = new Date().toISOString();
  testDb.current.prepare(
    `INSERT INTO models (id, owner_user_id, provider_id, model, api_format, context_size, created_at, updated_at, definition)
     VALUES (?,'local-user',?,?,'chat',128000,?,?,?)`,
  ).run(id, provider, model, ts, ts, JSON.stringify({ thinking: { supports_off: false, levels: [{ name: "low" }, { name: "high" }] } }));
}

describe("GET /api/permission/ai-review-model", () => {
  it("defaults to no chosen model and lists only models on an enabled provider", async () => {
    insertModel("m-on", "p1", "reviewer-on");
    insertModel("m-off", "p-off", "reviewer-off");
    const response = await request(makeApp()).get("/api/permission/ai-review-model").expect(200);
    expect(response.body).toEqual({ model_id: null, available: [{ id: "m-on", model: "reviewer-on" }] });
  });

  it("returns a saved model as saved even when it is no longer selectable, so the picker can show it unavailable", async () => {
    insertModel("m-on", "p1", "reviewer-on");
    await request(makeApp()).put("/api/permission/ai-review-model").send({ model_id: "m-on" }).expect(200);
    // The provider is disabled afterwards: the choice stays visible rather than silently becoming the default.
    testDb.current.prepare("UPDATE providers SET enabled = 0 WHERE id = 'p1'").run();
    const response = await request(makeApp()).get("/api/permission/ai-review-model").expect(200);
    expect(response.body).toEqual({ model_id: "m-on", available: [] });
  });

  it("reads an unreadable stored row as the default", async () => {
    testDb.current.prepare("INSERT INTO settings (owner_user_id, key, value, updated_at) VALUES ('local-user','ai_review_model','not json','x')").run();
    const response = await request(makeApp()).get("/api/permission/ai-review-model").expect(200);
    expect(response.body.model_id).toBeNull();
  });
});

describe("PUT /api/permission/ai-review-model", () => {
  it("saves a selectable model and returns it with the current options", async () => {
    insertModel("m-on", "p1", "reviewer-on");
    const response = await request(makeApp()).put("/api/permission/ai-review-model").send({ model_id: "m-on" }).expect(200);
    expect(response.body).toEqual({ model_id: "m-on", available: [{ id: "m-on", model: "reviewer-on" }] });
    const stored = testDb.current.prepare("SELECT value FROM settings WHERE owner_user_id='local-user' AND key='ai_review_model'").get() as { value: string };
    expect(JSON.parse(stored.value)).toEqual({ model_id: "m-on" });
  });

  it("restores the default with null", async () => {
    insertModel("m-on", "p1", "reviewer-on");
    await request(makeApp()).put("/api/permission/ai-review-model").send({ model_id: "m-on" }).expect(200);
    const response = await request(makeApp()).put("/api/permission/ai-review-model").send({ model_id: null }).expect(200);
    expect(response.body.model_id).toBeNull();
    expect(JSON.parse((testDb.current.prepare("SELECT value FROM settings WHERE owner_user_id='local-user' AND key='ai_review_model'").get() as { value: string }).value)).toEqual({ model_id: null });
  });

  it("refuses a model on a disabled provider and an unknown model, writing nothing", async () => {
    insertModel("m-on", "p1", "reviewer-on");
    insertModel("m-off", "p-off", "reviewer-off");
    for (const model_id of ["m-off", "no-such-model"]) {
      const response = await request(makeApp()).put("/api/permission/ai-review-model").send({ model_id }).expect(400);
      expect(response.body.code).toBe("MODEL_NOT_FOUND");
    }
    expect(testDb.current.prepare("SELECT COUNT(*) AS n FROM settings WHERE key='ai_review_model'").get()).toEqual({ n: 0 });
  });

  it.each([undefined, {}, { model_id: "" }, { model_id: 7 }, { model_id: "m-on", tier: "high" }, [], "m-on"])("refuses the shape %j without writing", async (body) => {
    insertModel("m-on", "p1", "reviewer-on");
    const response = await request(makeApp()).put("/api/permission/ai-review-model").send(body as never).expect(400);
    expect(response.body.code).toBe("INVALID_ARGUMENT");
    expect(testDb.current.prepare("SELECT COUNT(*) AS n FROM settings WHERE key='ai_review_model'").get()).toEqual({ n: 0 });
  });
});

it("keeps the title model independent of approval and refuses disabled providers", async () => {
  insertModel("m-on", "p1", "title");
  insertModel("m-off", "p-off", "disabled");
  const app = makeApp();
  const path = "/api/models/session-title-model";
  await request(app).put(path).send({ model_id: "m-on" }).expect(200);
  await request(app).put(path).send({ model_id: "m-off" }).expect(400);
  expect((await request(app).get(path).expect(200)).body.model_id).toBe("m-on");
  expect((await request(app).get("/api/permission/ai-review-model").expect(200)).body.model_id).toBeNull();
  await request(app).put(path).send({ model_id: null }).expect(200);
  expect((await request(app).get(path).expect(200)).body.model_id).toBeNull();
});
