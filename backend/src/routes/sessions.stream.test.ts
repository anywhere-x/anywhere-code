import Database from "better-sqlite3";
import request from "supertest";
import express from "express";
import type { Response } from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SCHEMA_SQL } from "../db/schema";

const { testDb, proxy } = vi.hoisted(() => ({
  testDb: { current: null as unknown as Database.Database },
  proxy: {
    sessionUpdates: vi.fn<(res: Response, sessionId: string, cursor: string, userId: string, agentId?: string) => Promise<void>>(),
  },
}));

vi.mock("../db", () => ({ getDb: () => testDb.current }));
vi.mock("../services/engine/connection", () => ({
  getClient: () => ({}),
  EngineNotRegisteredError: class EngineNotRegisteredError extends Error {},
}));
vi.mock("../services/engine/seal", () => ({
  sealSecret: async (value: string) => ({ $enc: `enc(${value})` }),
}));
vi.mock("../services/engine/stream-proxy", () => ({
  proxySessionUpdates: proxy.sessionUpdates,
}));

import timelineRouter from "./timeline";
import sessionsRouter from "./sessions";

function makeApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use("/api/sessions", sessionsRouter);
  app.use("/api/sessions", timelineRouter);
  return app;
}

function insertSession(id: string): void {
  const now = new Date().toISOString();
  testDb.current
    .prepare(
      "INSERT INTO sessions (id, agent_id, owner_user_id, title, created_at, updated_at) " +
        "VALUES (?, 'agent', 'local-user', ?, ?, ?)",
    )
    .run(id, id, now, now);
}

beforeEach(() => {
  testDb.current = new Database(":memory:");
  testDb.current.exec(SCHEMA_SQL);
  proxy.sessionUpdates.mockReset();
  // The proxy owns the response lifecycle.
  proxy.sessionUpdates.mockImplementation(async (res: Response) => {
    res.status(200).end();
  });
});

afterEach(() => {
  testDb.current?.close();
});

const endpoint = "/api/sessions/updates/subscribe";

describe("session update subscription forwarding", () => {
  it.each([undefined, "agent_child_1"])("forwards the opaque cursor and optional target (%s)", async (agentId) => {
    insertSession("s1");
    await request(makeApp()).post(endpoint).set("Last-Event-ID", "unrelated")
      .send({ session_id: "s1", observation_cursor: "cursor:opaque", agent_id: agentId })
      .expect(200);

    expect(proxy.sessionUpdates).toHaveBeenCalledOnce();
    expect(proxy.sessionUpdates.mock.calls[0]?.slice(1)).toEqual(["s1", "cursor:opaque", "local-user", agentId]);
  });

  it.each([
    {},
    { observation_cursor: "" },
    { observation_cursor: 42 },
    { observation_cursor: "cursor", agent_id: null },
    { observation_cursor: "cursor", agent_id: " " },
    { observation_cursor: "cursor", rev: 42 },
  ])("rejects invalid subscription fields %j", async (fields) => {
    insertSession("s1");
    const res = await request(makeApp()).post(endpoint).send({ session_id: "s1", ...fields });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("INVALID_ARGUMENT");
    expect(proxy.sessionUpdates).not.toHaveBeenCalled();
  });

  it("checks ownership before forwarding", async () => {
    insertSession("s1");
    const res = await request(makeApp()).post(endpoint).set("X-User-Id", "other-user")
      .send({ session_id: "s1", observation_cursor: "cursor:opaque" });

    expect(res.status).toBe(404);
    expect(proxy.sessionUpdates).not.toHaveBeenCalled();
  });

  it("requires a session ID", async () => {
    const res = await request(makeApp()).post(endpoint).send({ observation_cursor: "cursor:opaque" });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("SESSION_ID_REQUIRED");
    expect(proxy.sessionUpdates).not.toHaveBeenCalled();
  });
});
