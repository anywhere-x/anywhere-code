/**
  * auth route unit tests (the new engine protocol).
 *
  * This layer no longer hand-builds HTTP: registration and rotation go through `services/engine/connection.ts`
  * (`POST /v1/products` takes a bootstrap token and returns a one-time private key; rotation needs a JWT signed by the old private key).
  * So what is asserted here is **the route's input validation and response shape**, plus "should the engine be touched at all":
 *
  * 1. register: an invalid URL/scheme is a plain 400 with no engine call; existing credentials are 409 with no engine call
  *    (overwriting would lose the only private key; the engine stores only the public key and a lost one cannot be reissued);
  * 2. register success: returns `product_id` as the `product_code` field to the settings page (that is the word the frontend reads);
  * 3. rotate-key: unregistered answers 400 (sending the settings page through registration, not a 500); success answers
  *    `{rotated: true}`; when the engine refuses, the status and reason pass through.
 */

import Database from "better-sqlite3";
import request from "supertest";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EngineError } from "@anywhere-x/engine-sdk";

import { SCHEMA_SQL } from "../db/schema";

const { testDb, ensureRegisteredMock, rotateMock } = vi.hoisted(() => ({
  testDb: { current: null as unknown as Database.Database },
  ensureRegisteredMock: vi.fn(),
  rotateMock: vi.fn(),
}));

vi.mock("../db", () => ({ getDb: () => testDb.current }));

vi.mock("../services/engine/connection", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/engine/connection")>();
  return {
    ...actual,
    engineBaseUrl: () => "http://127.0.0.1:9000",
    ensureProductRegistered: (...args: unknown[]) => ensureRegisteredMock(...args),
    rotateProductCredentials: (...args: unknown[]) => rotateMock(...args),
  };
});

import authRouter from "./auth";

function makeApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use("/api/auth", authRouter);
  return app;
}

beforeEach(() => {
  testDb.current = new Database(":memory:");
  testDb.current.exec(SCHEMA_SQL);
  ensureRegisteredMock.mockReset();
  rotateMock.mockReset();
});

afterEach(() => {
  testDb.current?.close();
});

function registerCredential(): void {
  const now = new Date().toISOString();
  testDb.current
    .prepare(
      `INSERT INTO product_credentials (id, product_code, private_key, engine_url, created_at, updated_at)
       VALUES (1, 'pc-1', 'pk-1', 'http://127.0.0.1:9000', ?, ?)`,
    )
    .run(now, now);
}

describe("POST /api/auth/register", () => {
  it("a non-http/https scheme is 400 with no engine call", async () => {
    for (const engineUrl of ["file:///etc/passwd", "ftp://x/y", "javascript:alert(1)"]) {
      const res = await request(makeApp())
        .post("/api/auth/register")
        .send({ engine_url: engineUrl, product_name: "anywhere" });
      expect(res.status).toBe(400);
    }
    expect(ensureRegisteredMock).not.toHaveBeenCalled();
  });

  it("a malformed URL is 400", async () => {
    const res = await request(makeApp())
      .post("/api/auth/register")
      .send({ engine_url: "not a url", product_name: "x" });
    expect(res.status).toBe(400);
    expect(ensureRegisteredMock).not.toHaveBeenCalled();
  });

  it("existing registered credentials are 409 and never overwritten (a lost private key cannot be reissued)", async () => {
    registerCredential();
    const res = await request(makeApp())
      .post("/api/auth/register")
      .send({ engine_url: "http://evil.example.com:9000", product_name: "anywhere" });
    expect(res.status).toBe(409);
    expect(ensureRegisteredMock).not.toHaveBeenCalled();
  });

  it("registers successfully without credentials and returns product_id as the product_code field", async () => {
    ensureRegisteredMock.mockResolvedValue({
      productId: "prod-abc",
      privateKeyPem: "PEM",
      engineUrl: "http://127.0.0.1:9000",
    });

    const res = await request(makeApp())
      .post("/api/auth/register")
      .send({ engine_url: "http://127.0.0.1:9000", product_name: "anywhere" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      product_code: "prod-abc",
      engine_url: "http://127.0.0.1:9000",
      registered: true,
    });
    expect(ensureRegisteredMock).toHaveBeenCalledWith({ productName: "anywhere" });
  });

  it("wrong bootstrap token (engine 401) → status and reason pass through", async () => {
    ensureRegisteredMock.mockRejectedValue(
      new EngineError("UNAUTHORIZED", "bootstrap token missing or incorrect", 401),
    );

    const res = await request(makeApp())
      .post("/api/auth/register")
      .send({ engine_url: "http://127.0.0.1:9000" });

    expect(res.status).toBe(401);
    expect(res.body.error).toBe("bootstrap token missing or incorrect");
    expect(res.body.retryable).toBe(false);
  });
});

describe("POST /api/auth/rotate-key", () => {
  it("unregistered is 400 (sending the settings page through registration, not 500)", async () => {
    const { EngineNotRegisteredError } = await import("../services/engine/connection");
    rotateMock.mockRejectedValue(new EngineNotRegisteredError());

    const res = await request(makeApp()).post("/api/auth/rotate-key");

    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/not registered/i);
  });

  it("rotation succeeds: returns rotated and the product id", async () => {
    rotateMock.mockResolvedValue({
      productId: "prod-abc",
      privateKeyPem: "NEW-PEM",
      engineUrl: "http://127.0.0.1:9000",
    });

    const res = await request(makeApp()).post("/api/auth/rotate-key");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ rotated: true, product_code: "prod-abc" });
  });

  it("engine refusal (e.g. 429 rate limiting) → status and reason pass through", async () => {
    rotateMock.mockRejectedValue(
      new EngineError("REQUEST_CONFLICT", "key rotation rate limit exceeded", 429),
    );

    const res = await request(makeApp()).post("/api/auth/rotate-key");

    expect(res.status).toBe(429);
    expect(res.body.error).toBe("key rotation rate limit exceeded");
  });
});
