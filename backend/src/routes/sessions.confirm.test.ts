import Database from "better-sqlite3";
import request from "supertest";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SCHEMA_SQL } from "../db/schema";

const { testDb, client } = vi.hoisted(() => ({
  testDb: { current: null as unknown as Database.Database },
  client: {
    readSessionTimeline: vi.fn(async (): Promise<{ snapshot: { pending_blocks: unknown[] } }> => ({ snapshot: { pending_blocks: [] } })),
    respondToSessionBlock: vi.fn(async (req: { block_id: string }) => ({
      status: "recorded", block_id: req.block_id,
    })),
  },
}));

vi.mock("../db", () => ({ getDb: () => testDb.current }));
vi.mock("../services/engine/connection", () => ({
  getClient: () => client,
  EngineNotRegisteredError: class EngineNotRegisteredError extends Error {},
}));
vi.mock("../services/engine/seal", () => ({
  sealSecret: async (value: string) => ({ $enc: `enc(${value})` }),
}));

import sessionsRouter from "./sessions";

function makeApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use("/api/sessions", sessionsRouter);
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

async function confirm(payload: Record<string, unknown>): Promise<request.Response> {
  return request(makeApp()).post("/api/sessions/confirm").send(payload);
}

beforeEach(() => {
  testDb.current = new Database(":memory:");
  testDb.current.exec(SCHEMA_SQL);
  client.respondToSessionBlock.mockClear();
});

afterEach(() => {
  testDb.current?.close();
});

describe("POST /api/sessions/confirm", () => {
  it.each([
    { kind: "approval", decision: "rejected", reason: "dangerous command" },
    { kind: "approval", decision: "approved" },
    { kind: "tool_result", outcome: "resolved", content: '{"answer":"continue"}' },
    { kind: "tool_result", outcome: "cancelled" },
  ])("records the declared answer once: %j", async response => {
    insertSession("s1");
    const input = { session_id: "s1", block_id: "b1", response };
    const result = await confirm(input);
    expect(result.status).toBe(200);
    expect(result.body).toEqual({ status: "recorded", block_id: "b1" });
    expect(client.respondToSessionBlock).toHaveBeenCalledExactlyOnceWith(input);
  });

  it.each([
    { kind: "approval", outcome: "approved" },
    { response: { kind: "approval", decision: "resolved" } },
    { response: { kind: "tool_result", outcome: "timed_out" } },
    { response: { kind: "tool_result", outcome: "resolved" } },
    { response: { kind: "tool_result", outcome: "cancelled", content: "" } },
    { response: { kind: "approval", decision: "approved" }, targetAgentId: "child" },
    { response: { kind: "approval", decision: "approved" }, block_id: " " },
  ])("rejects invalid answers before calling the engine: %j", async fields => {
    insertSession("s1");
    const result = await confirm({ session_id: "s1", block_id: "b1", ...fields });
    expect(result.status).toBe(400);
    expect(result.body.code).toBe("INVALID_ARGUMENT");
    expect(client.respondToSessionBlock).not.toHaveBeenCalled();
  });

  it("does not accept a secret form as a plain tool answer", async () => {
    insertSession("s1");
    client.readSessionTimeline.mockResolvedValueOnce({ snapshot: { pending_blocks: [{ block_id: "b1", kind: "wait",
      block: { kind: "question", payload: { form: "environment" } } }] } });
    const result = await confirm({ session_id: "s1", block_id: "b1", response: { kind: "tool_result", outcome: "resolved", content: "invalid" } });
    expect(result.status).toBe(400);
    expect(client.respondToSessionBlock).not.toHaveBeenCalled();
  });

  it("checks session ownership before calling the engine", async () => {
    const result = await confirm({
      session_id: "ghost", block_id: "b1", response: { kind: "approval", decision: "approved" },
    });
    expect(result.status).toBe(404);
    expect(result.body.code).toBe("SESSION_NOT_FOUND");
    expect(client.respondToSessionBlock).not.toHaveBeenCalled();
  });

  it.each(["BLOCK_NOT_FOUND", "INVALID_ARGUMENT"])("preserves the engine's %s error", async code => {
    insertSession("s1");
    client.respondToSessionBlock.mockRejectedValueOnce(Object.assign(
      new Error("Engine rejected the answer"), { status: 400, code, retryable: false },
    ));
    const result = await confirm({
      session_id: "s1", block_id: "b1", response: { kind: "approval", decision: "approved" },
    });
    expect(result.status).toBe(400);
    expect(result.body).toEqual({ error: "Engine rejected the answer", code, retryable: false });
  });
});
