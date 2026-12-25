/**GET/POST /api/settings preference surface whitelist (read surface = write surface) plus the behavior after legacy /api/model-config removal. */

import Database from "better-sqlite3";
import request from "supertest";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SCHEMA_SQL } from "../db/schema";

const { testDb } = vi.hoisted(() => ({
  testDb: { current: null as unknown as Database.Database },
}));

vi.mock("../db", () => ({ getDb: () => testDb.current }));

import miscRouter from "./misc";
const SANDBOX_DEFAULTS_KEY = "sandbox_defaults";
import { BROWSER_SETTINGS_KEY } from "../services/browser-settings";

function makeApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use("/api", miscRouter);
  return app;
}

beforeEach(() => {
  testDb.current = new Database(":memory:");
  testDb.current.exec(SCHEMA_SQL);
});

afterEach(() => {
  testDb.current?.close();
});

describe("POST /api/settings", () => {
  it("sandbox_defaults is retired while browser_settings remains writable", async () => {
    const retired = await request(makeApp()).post("/api/settings").send({ sandbox_defaults: {} });
    expect(retired.status).toBe(400);
    const saved = await request(makeApp()).post("/api/settings").send({ browser_settings: { enabled: false } });
    expect(saved.status).toBe(200);
    expect(saved.body.updated).toBe(true);
  });

  it("an unknown key returns 400 and is not written", async () => {
    const res = await request(makeApp()).post("/api/settings").send({
      arbitrary_key: "boom",
    });
    expect(res.status).toBe(400);
    const row = testDb.current
      .prepare("SELECT key FROM settings WHERE owner_user_id = 'local-user' AND key = ?")
      .get("arbitrary_key");
    expect(row).toBeUndefined();
  });

  it("keeps retired project markers private and rejects mixed requests before writing any preference", async () => {
    const key = "internal.project_engine_owner.v1:project-a";
    testDb.current.prepare("INSERT INTO settings VALUES ('local-user', ?, 'stable-engine-id', 'before')").run(key);
    const app = makeApp();
    for (const invalid of [key, "__proto__", "constructor", "hasOwnProperty"]) {
      // Send raw JSON so the HTTP fixture preserves the own __proto__ property.
      const result = await request(app).post("/api/settings").type("json").send(JSON.stringify({
        browser_settings: { enabled: false }, [invalid]: "replacement-engine-id",
      })).expect(400);
      expect(result.body).toMatchObject({ code: "VALIDATION_FAILED" });
      expect(result.body.error).toBe(`Unknown settings key: ${invalid}`);
    }
    expect(testDb.current.prepare("SELECT owner_user_id, key, value, updated_at FROM settings").all()).toEqual([
      { owner_user_id: "local-user", key, value: "stable-engine-id", updated_at: "before" },
    ]);
    const publicRead = await request(app).get("/api/settings").query({ key }).expect(200);
    expect(publicRead.body).toEqual({ browser_settings: { enabled: true } });
    const publicWrite = await request(app).post("/api/settings").send({ browser_settings: { enabled: false } }).expect(200);
    expect(publicWrite.body).toEqual({ updated: true, browser_settings: { enabled: false } });
  });

  it("model_config is not whitelisted: writing returns 400 and persists nothing", async () => {
    const res = await request(makeApp())
      .post("/api/settings")
      .send({ model_config: { model: "gpt", api_key: "sk-should-not-write" } });
    expect(res.status).toBe(400);
    expect(res.body.error).toContain("Unknown settings key");
    const row = testDb.current
      .prepare("SELECT key FROM settings WHERE owner_user_id = 'local-user' AND key = ?")
      .get("model_config");
    expect(row).toBeUndefined();
  });
});

describe("the legacy /api/model-config endpoint is removed", () => {
  it("GET /api/model-config returns 404", async () => {
    const res = await request(makeApp()).get("/api/model-config");
    expect(res.status).toBe(404);
  });

  it("POST /api/model-config returns 404 and persists nothing", async () => {
    const res = await request(makeApp())
      .post("/api/model-config")
      .send({ provider: "openai", model: "test-model", api_key: "sk-secret-123" });
    expect(res.status).toBe(404);
    const row = testDb.current
      .prepare("SELECT key FROM settings WHERE owner_user_id = 'local-user' AND key = ?")
      .get("model_config");
    expect(row).toBeUndefined();
  });
});

describe("GET /api/settings whitelist narrowing (read surface = write surface)", () => {
  function insertSetting(key: string, value: unknown): void {
    testDb.current
      .prepare(
        "INSERT INTO settings (owner_user_id, key, value, updated_at) VALUES ('local-user',?,?,?) " +
          "ON CONFLICT(owner_user_id, key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at",
      )
      .run(key, JSON.stringify(value), new Date().toISOString());
  }

  it("returns exactly the preference registry key set, symmetric with the POST write whitelist", async () => {
    const res = await request(makeApp()).get("/api/settings");
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(
      [BROWSER_SETTINGS_KEY],
    );
  });

  it("domain keys and unknown legacy keys are not delivered", async () => {
    insertSetting("model_policy", [{ id: "gpt", protocols: {} }]);
    insertSetting("unknown_retired_key", "gpt");

    const res = await request(makeApp()).get("/api/settings");

    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty("model_policy");
    expect(res.body).not.toHaveProperty("unknown_retired_key");
        // Domain data read through its dedicated endpoints is unaffected (this only locks the preference interface to its own surface).
    expect(res.body).not.toHaveProperty(SANDBOX_DEFAULTS_KEY);
    expect(res.body[BROWSER_SETTINGS_KEY]).toBeDefined();
  });

  it("a legacy row holding sensitive values is not delivered at all (non-whitelisted keys never appear, so plaintext cannot leak)", async () => {
        // Simulate a legacy row cleanup missed: non-whitelisted keys are simply absent, which is stronger than per-value redaction.
    insertSetting("model_config", {
      provider: "openai",
      model: "test-model",
      api_key: "sk-secret-123",
    });

    const res = await request(makeApp()).get("/api/settings");
    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty("model_config");
    expect(JSON.stringify(res.body)).not.toContain("sk-secret-123");
  });

  it("internal keys (credentials such as engine_hook_token) are not delivered", async () => {
    insertSetting("engine_hook_token", "a".repeat(64));

    const res = await request(makeApp()).get("/api/settings");

    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty("engine_hook_token");
    expect(JSON.stringify(res.body)).not.toContain("a".repeat(64));
  });
});



describe("schema consistency", () => {
  it("SCHEMA_SQL creates product_credentials_history (matching the inline table in index.ts)", () => {
    const cols = testDb.current
      .prepare("PRAGMA table_info(product_credentials_history)")
      .all() as Array<{ name: string }>;
    expect(cols.map((c) => c.name)).toEqual([
      "id",
      "product_code",
      "private_key",
      "engine_url",
      "replaced_at",
    ]);
  });
});
