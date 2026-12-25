/** Product history routes forward engine-declared checkpoints and stable request IDs. */

import Database from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EngineConnectionStore } from "../db/engine-connections";
import { EngineContextResolver } from "../services/engine/context";
import { EngineCredentialVault } from "../services/engine/credential-vault";
import type { engineBackendServices } from "../services/engine/backend-context";
import { createEngineSessionContextMiddleware } from "./engine-session-context";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SCHEMA_SQL } from "../db/schema";

const { testDb, client } = vi.hoisted(() => ({
  testDb: { current: null as unknown as Database.Database },
  client: {
    rewindSessionFromCheckpoint: vi.fn(async (input: Record<string, unknown>) => ({
      status: "rewound", request_id: input.request_id, session_id: input.session_id,
    })),
    forkSessionFromCheckpoint: vi.fn(async (input: Record<string, unknown>) => ({
      session_id: "sess_fork",
      request_id: input.request_id,
      main_agent_id: "agent_default",
      status: "created",
    })),
  },
}));

vi.mock("../db", () => ({ getDb: () => testDb.current }));
vi.mock("../services/engine/connection", async () => {
  const { requestEngineClient } = await import("../services/engine/request-context");
  return { getClient: () => requestEngineClient() ?? client, EngineNotRegisteredError: class EngineNotRegisteredError extends Error {} };
});
vi.mock("../services/engine/seal", () => ({
  sealSecret: async (value: string) => ({ $enc: `enc(${value})` }),
}));

import sessionsRouter from "./sessions";

function makeApp(forkContext?: express.RequestHandler): express.Express {
  const app = express();
  app.use(express.json());
  if (forkContext) app.use("/api/sessions", forkContext);
  app.use("/api/sessions", sessionsRouter);
  return app;
}

function projectForkContext(root: string, sessionId: string): express.RequestHandler {
  const db = testDb.current;
  const store = new EngineConnectionStore(db, new EngineCredentialVault(db, root));
  const engine = store.create({ owner_user_id: "local-user", name: "Builtin fixture", kind: "builtin_local",
    endpoint: "http://127.0.0.1:1", product_id: "fixture", product_auth_version: "1", product_key_version: "1",
    engine_api_version: "1", client_sdk_version: "1", endpoint_policy: "trusted_host_loopback", principal_scope: "user",
    engine_subject: "local-user", transport_key_revision: "1", private_key_pem: "fork-fixture" });
  db.exec("INSERT INTO projects VALUES ('proj_1','local-user','Project',0,'','')");
  store.bindSession({ product_session_id: sessionId, owner_user_id: "local-user", connection_id: engine.connection_id,
    product_id: engine.product_id, engine_session_id: `engine-${sessionId}`, main_agent_id: "agent_default", binding_revision: "1" });
  const resolver = new EngineContextResolver(store);
  const clients = { get: () => client, assert: resolver.assertCurrent.bind(resolver) };
  return createEngineSessionContextMiddleware(() => ({ store, resolver, clients }) as unknown as ReturnType<typeof engineBackendServices>);
}

function insertSession(id: string, title = "session"): void {
  const now = new Date().toISOString();
  testDb.current
    .prepare(
      "INSERT INTO sessions (id, agent_id, owner_user_id, title, group_name, project_path, project_id, created_at, updated_at) "
        + "VALUES (?, 'agent_default', 'local-user', ?, 'g1', '/proj', 'proj_1', ?, ?)",
    )
    .run(id, title, now, now);
}

function forkRow(id: string): Record<string, unknown> | undefined {
  return testDb.current.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as
    | Record<string, unknown>
    | undefined;
}

beforeEach(() => {
  testDb.current = new Database(":memory:");
  testDb.current.exec(SCHEMA_SQL);
  client.forkSessionFromCheckpoint.mockClear();
  client.rewindSessionFromCheckpoint.mockReset();
  client.rewindSessionFromCheckpoint.mockImplementation(async input => ({
    status: "rewound", request_id: input.request_id, session_id: input.session_id,
  }));
});

afterEach(() => {
  testDb.current?.close();
});

describe("POST /api/sessions/rollback → rewindSessionFromCheckpoint", () => {
  const input = { session_id: "s1", checkpoint_id: "published-first-checkpoint", request_id: "rewind-1" };

  it("passes the declared checkpoint and the original request ID", async () => {
    insertSession("s1");
    const result = await request(makeApp()).post("/api/sessions/rollback").send(input);
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ status: "rewound", session_id: "s1", request_id: "rewind-1" });
    expect(client.rewindSessionFromCheckpoint).toHaveBeenCalledWith(input);
  });

  it("rejects obsolete fields and invalid checkpoints before dispatch", async () => {
    insertSession("s1");
    for (const body of [
      ...[undefined, "", " ", 0].map(checkpoint_id => ({ ...input, checkpoint_id })),
      ...[{ to_seq: 0 }, { keep_reply_id: "r1" }, { cut_before_reply_id: "r1" }].map(extra => ({ ...input, ...extra })),
    ]) {
      const result = await request(makeApp()).post("/api/sessions/rollback").send(body);
      expect(result.status).toBe(400);
      expect(result.body.code).toBe("INVALID_ARGUMENT");
    }
    expect(client.rewindSessionFromCheckpoint).not.toHaveBeenCalled();
  });

  it("propagates the engine's refusal", async () => {
    insertSession("s1");
    client.rewindSessionFromCheckpoint.mockRejectedValueOnce(Object.assign(
      new Error("not on a run boundary"),
      { status: 409, code: "NOT_A_BOUNDARY", retryable: false },
    ));
    const result = await request(makeApp()).post("/api/sessions/rollback").send(input);
    expect(result.status).toBe(409);
    expect(result.body).toEqual({ error: "not on a run boundary", code: "NOT_A_BOUNDARY", retryable: false });
  });

  it("rejects a missing session before dispatch", async () => {
    const result = await request(makeApp()).post("/api/sessions/rollback").send(input);
    expect(result.status).toBe(404);
    expect(client.rewindSessionFromCheckpoint).not.toHaveBeenCalled();
  });
});

describe("POST /api/sessions/fork → forkSessionFromCheckpoint", () => {
  it("rejects missing or non-string checkpoints before dispatch", async () => {
    insertSession("s1");
    for (const checkpoint_id of [0, 9, "", "  ", undefined]) {
      const result = await request(makeApp()).post("/api/sessions/fork").send({
        session_id: "s1", checkpoint_id, request_id: "invalid-fork",
      });
      expect(result.status).toBe(400);
      expect(result.body.code).toBe("INVALID_ARGUMENT");
    }
    expect(client.forkSessionFromCheckpoint).not.toHaveBeenCalled();
    expect(forkRow("sess_fork")).toBeUndefined();
  });

  it("forwards the checkpoint on the original binding and copies project metadata", async ({ onTestFinished }) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-fork-project-"));
    onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
    insertSession("s1", "original title");
    const res = await request(makeApp(projectForkContext(root, "s1")))
      .post("/api/sessions/fork")
      .send({ session_id: "s1", checkpoint_id: "cp-5", request_id: "fixture-fork" });

    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(client.forkSessionFromCheckpoint).toHaveBeenCalledWith({
      session_id: "engine-s1", checkpoint_id: "cp-5", request_id: "fixture-fork",
    });
    expect(res.body).toMatchObject({
      id: expect.any(String),
      engine_session_id: "sess_fork",
      agent_id: "agent_default",
      request_id: "fixture-fork",
      status: "created",
      title: "[Fork] original title",
      project_path: "/proj",
      project_id: "proj_1",
      forked_from_session_id: "s1",
      forked_from_reply_id: null,
    });
    expect(forkRow(res.body.id)).toMatchObject({
      agent_id: "agent_default",
      title: "[Fork] original title",
      group_name: "g1",
      project_path: "/proj",
      project_id: "proj_1",
      forked_from_session_id: "s1",
      forked_from_reply_id: null,
    });
  });

  it("rejects legacy boundaries and invalid request identities before dispatch", async () => {
    insertSession("s1");
    const app = makeApp();
    for (const body of [{ reply_id: "r1" }, { to_seq: 9 }, { checkpoint_id: "cp-9", to_seq: 9 }]) {
      const result = await request(app).post("/api/sessions/fork")
        .send({ session_id: "s1", request_id: "legacy-fork", ...body });
      expect(result.status).toBe(400);
      expect(result.body.code).toBe("INVALID_ARGUMENT");
    }
    for (const request_id of [undefined, "", "  ", 5]) {
      const result = await request(app).post("/api/sessions/fork")
        .send({ session_id: "s1", checkpoint_id: "cp-9", request_id });
      expect(result.status).toBe(400);
      expect(result.body.code).toBe("INVALID_REQUEST_ID");
    }
    expect(client.forkSessionFromCheckpoint).not.toHaveBeenCalled();
  });

  it("a repeated request keeps the same fork identity and creates only one product record", async () => {
    insertSession("s1");
    const app = makeApp();
    const body = { session_id: "s1", checkpoint_id: "cp-9", request_id: "stable-fork" };
    const first = await request(app).post("/api/sessions/fork").send(body).expect(200);
    const second = await request(app).post("/api/sessions/fork").send(body).expect(200);
    expect(second.body).toEqual(first.body);
    expect(second.body).toMatchObject({ request_id: body.request_id, status: "created" });
    expect(client.forkSessionFromCheckpoint).toHaveBeenNthCalledWith(2, body);
    expect(testDb.current.prepare("SELECT COUNT(*) AS n FROM sessions WHERE id='sess_fork'").get()).toEqual({ n: 1 });
  });

  it("knowing another user's session id still cannot fork it, without touching the engine", async () => {
    insertSession("private");
    testDb.current.prepare("UPDATE sessions SET owner_user_id='another-user' WHERE id='private'").run();
    await request(makeApp()).post("/api/sessions/fork")
      .send({ session_id: "private", checkpoint_id: "cp-9", request_id: "private-fork" }).expect(404);
    expect(client.forkSessionFromCheckpoint).not.toHaveBeenCalled();
    expect(forkRow("sess_fork")).toBeUndefined();
  });

  it.each([[400, "INVALID_ARGUMENT"], [409, "REQUEST_CONFLICT"]] as const)(
    "passes through an engine refusal (%s %s)", async (status, code) => {
      insertSession("s1");
      client.forkSessionFromCheckpoint.mockRejectedValueOnce(Object.assign(
        new Error("Fork request refused"),
        { status, code, retryable: false },
      ));

      const res = await request(makeApp()).post("/api/sessions/fork")
        .send({ session_id: "s1", checkpoint_id: "unknown-checkpoint", request_id: "rejected-fork" }).expect(status);
      expect(res.body.code).toBe(code);
      expect(forkRow("sess_fork")).toBeUndefined();
    },
  );

  it("a nonexistent session → 404 with no engine call", async () => {
    await request(makeApp()).post("/api/sessions/fork")
      .send({ session_id: "ghost", checkpoint_id: "cp-1", request_id: "ghost-fork" }).expect(404);
    expect(client.forkSessionFromCheckpoint).not.toHaveBeenCalled();
  });
});
