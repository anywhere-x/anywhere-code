/** Real Route -> authorized fixed binding -> installed SDK -> controlled HTTP and exact rewind receipt recovery. */
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { RewindSessionFromCheckpointResponse } from "@anywhere-x/engine-sdk";
import { SCHEMA_SQL } from "../db/schema";
import { fixtureEngineServices } from "../../test-fixtures/engine-services";
import { createEngineSessionContextMiddleware } from "./engine-session-context";
const testDb = { current: null as unknown as Database.Database };
vi.mock("../db", () => ({ getDb: () => testDb.current }));
import sessionsRouter from "./sessions";
const endpoint = "https://rewind-fixture.test";
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const outbound: Array<Record<string, unknown>> = [];
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
const receiptFor = (body: Record<string, unknown>): RewindSessionFromCheckpointResponse => ({
  session_id: String(body.session_id),
  request_id: String(body.request_id),
  status: "rewound",
});
let reply: (body: Record<string, unknown>) => Response | Promise<Response>;
let services: ReturnType<typeof fixtureEngineServices>, root: string;
function makeApp() { const app = express(); app.use(express.json()); app.use("/api/sessions", createEngineSessionContextMiddleware(() => services), sessionsRouter); return app; }
const input = { session_id: "source", checkpoint_id: "published-checkpoint", request_id: "stable-edit-rewind" };
const engineSessionId = "engine-source";
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "rewind-context-fixture-"));
  testDb.current = new Database(":memory:"); testDb.current.exec(SCHEMA_SQL);
  testDb.current.prepare("INSERT INTO sessions (id, agent_id, owner_user_id, title, created_at, updated_at) VALUES ('source', 'agent_default', 'local-user', 'fixture', 'now', 'now')").run();
  outbound.length = 0;
  reply = body => json(receiptFor(body));
  vi.stubGlobal("fetch", vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    expect(String(url)).toBe(endpoint + "/sessions/rewind");
    const authorization = new Headers(init?.headers).get("authorization")!;
    const claims = JSON.parse(Buffer.from(authorization.slice(7).split(".")[1], "base64url").toString());
    expect(claims).toMatchObject({ iss: 'rewind-fixture', aud: 'anywhere-engine', product_auth_version: "7", product_key_version: "11" });
    expect(Object.keys(claims).sort()).toEqual(['aud', 'exp', 'iat', 'iss', 'product_auth_version', 'product_key_version']);
    const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
    outbound.push(body); return reply(body);
  }));
  services = fixtureEngineServices(testDb.current, root);
  const connection = services.store.create({ owner_user_id: "local-user", name: "Rewind controlled HTTP fixture", kind: "manual_remote", endpoint, product_id: "rewind-fixture", product_auth_version: "7", product_key_version: "11", transport_key_revision: "fixture-no-config-delivery", engine_api_version: "1", client_sdk_version: services.sdk.version, endpoint_policy: "verified_https", principal_scope: "user", engine_subject: "local-user", private_key_pem: privateKey.export({ type: "pkcs8", format: "pem" }).toString() });
  services.store.bindSession({ product_session_id: input.session_id, owner_user_id: "local-user", connection_id: connection.connection_id, product_id: connection.product_id, engine_session_id: engineSessionId, main_agent_id: "agent_default", binding_revision: "1" });
});
afterEach(() => { vi.unstubAllGlobals(); testDb.current.close(); fs.rmSync(root, { recursive: true, force: true }); });
describe("rollback real Route -> SDK", () => {
  it("a legal request id passes through as is and both requests keep the same engine identity", async () => {
    const app = makeApp();
    expect((await request(app).post("/api/sessions/rollback").send(input)).status).toBe(200);
    expect((await request(app).post("/api/sessions/rollback").send(input)).status).toBe(200);
    expect(outbound).toEqual([input, input].map(body => ({ ...body, session_id: engineSessionId })));
  });
  it("an invalid id is rejected outright and never quietly replaced with a new engine identity", async () => {
    for (const request_id of [undefined, null, "", "   ", 42, "x".repeat(129), "a\nb"]) {
      const result = await request(makeApp()).post("/api/sessions/rollback").send({ ...input, request_id });
      expect(result.status).toBe(400); expect(result.body.code).toBe("INVALID_REQUEST_ID");
    }
    expect(outbound).toEqual([]);
  });
  it("the first rewind is accepted but the response is lost, and the retry restores the existing result with the explicit completion receipt", async () => {
    let accepted: RewindSessionFromCheckpointResponse | undefined;
    reply = body => {
      if (!accepted) { accepted = receiptFor(body); throw new TypeError("fixture accepted then disconnected"); }
      return json(accepted);
    };
    const app = makeApp();
    expect((await request(app).post("/api/sessions/rollback").send(input)).status).toBe(502);
    const retry = await request(app).post("/api/sessions/rollback").send(input);
    expect(retry.status).toBe(200);
    expect(retry.body).toEqual({ ...accepted, session_id: input.session_id });
    expect(outbound[0]).toEqual(outbound[1]);
  });
  it("a plain REWIND_REJECTED without a completion receipt is still rejected", async () => {
    reply = () => json({ error: "REWIND_REJECTED", detail: "already completed rewind" }, 400);
    const result = await request(makeApp()).post("/api/sessions/rollback").send(input);
    expect(result.status).toBe(400); expect(result.body.code).toBe("REWIND_REJECTED");
  });
  it("rejects an invalid success receipt before translating the engine session identity", async () => {
    for (const mismatch of [{ session_id: "other" }, { request_id: "other" }, { status: "accepted" }, { seq: 12 }]) {
      reply = body => json({ ...receiptFor(body), ...mismatch });
      const result = await request(makeApp()).post("/api/sessions/rollback").send(input);
      expect(result.status).toBe(502);
      expect(result.body.code).toBe("ENGINE_PROTOCOL");
    }
  });
});
