/**Agent addressing and compaction semantics of session-level routes (new engine):
  * - `interrupt`: stop the displayed main Run by its explicit run_id;
  * - `processes/stop`: processes are each agent's own resource, so the explicit agent_id wins (a subagent dialog
  *   stopping its own process), falling back to the main agent by default;
  * - `compact` uses the explicit compaction input on the engine session binding.
 */

import Database from "better-sqlite3";
import request from "supertest";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SCHEMA_SQL } from "../db/schema";

const { testDb, client } = vi.hoisted(() => ({
  testDb: { current: null as unknown as Database.Database },
  client: {
    stopAgent: vi.fn(async (_sid: string, _aid?: string) => ({ status: "accepted", agent_id: "agent_default" })),
    stopSessionRun: vi.fn(async (input: { session_id: string; run_id: string }) => ({
      status: "accepted", run_id: input.run_id,
    })),
    stopProcess: vi.fn(async (_sid: string, _aid: string, _pid: string) => ({ status: "stopped" })),
    submitSessionInput: vi.fn(async (input: { request_id: string; input: unknown }) => ({ status: "accepted", request_id: input.request_id })),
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

const DEFAULT_AGENT_ID = "agent_default";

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
      "INSERT INTO sessions (id, agent_id, owner_user_id, title, created_at, updated_at) "
        + "VALUES (?, 'agent_default', 'local-user', ?, ?, ?)",
    )
    .run(id, id, now, now);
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
  ).run(ts, ts, JSON.stringify({ thinking: { supports_off: false, levels: [{ name: "low" }, { name: "high" }] } }));
}

function insertDefaultAgent(): void {
  const now = new Date().toISOString();
  testDb.current.prepare(
    "INSERT INTO agents (id,name,description,is_default,created_at,updated_at) VALUES (?,?,?,1,?,?)",
    ).run(DEFAULT_AGENT_ID, "Main agent", "Test main agent", now, now);
}

beforeEach(() => {
  testDb.current = new Database(":memory:");
  testDb.current.exec(SCHEMA_SQL);
  insertDefaultAgent();
  insertModel();
  client.stopAgent.mockClear();
  client.stopSessionRun.mockClear();
  client.stopProcess.mockClear();
  client.submitSessionInput.mockClear();
});

afterEach(() => {
  testDb.current?.close();
});

describe("POST /api/sessions/interrupt targets the displayed Run", () => {
  it("forwards the original run_id and returns the Engine receipt", async () => {
    insertSession("s1");
    const res = await request(makeApp())
      .post("/api/sessions/interrupt")
      .send({ session_id: "s1", run_id: "shown-run" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "accepted", run_id: "shown-run" });
    expect(client.stopSessionRun).toHaveBeenCalledExactlyOnceWith({ session_id: "s1", run_id: "shown-run" });
    expect(client.stopAgent).not.toHaveBeenCalled();
  });

  it("a delayed stop of an earlier Run preserves its not_active receipt", async () => {
    insertSession("s1");
    client.stopSessionRun.mockResolvedValueOnce({ status: "not_active", run_id: "previous-run" });
    const res = await request(makeApp())
      .post("/api/sessions/interrupt")
      .send({ session_id: "s1", run_id: "previous-run" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "not_active", run_id: "previous-run" });
    expect(client.stopSessionRun).toHaveBeenCalledExactlyOnceWith({ session_id: "s1", run_id: "previous-run" });
    expect(client.stopAgent).not.toHaveBeenCalled();
  });

  it("a nonexistent session → 404 with no engine call", async () => {
    const res = await request(makeApp())
      .post("/api/sessions/interrupt")
      .send({ session_id: "ghost", run_id: "shown-run" });
    expect(res.status).toBe(404);
    expect(client.stopSessionRun).not.toHaveBeenCalled();
    expect(client.stopAgent).not.toHaveBeenCalled();
  });

  it.each([{}, { run_id: " " }, { run_id: "\x7f" }, { run_id: 7 }, { reply_id: "old-reply" }])(
    "rejects an invalid Run target without an engine call: %j",
    async target => {
      insertSession("s1");
      const res = await request(makeApp()).post("/api/sessions/interrupt").send({ session_id: "s1", ...target });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("INVALID_ARGUMENT");
      expect(client.stopSessionRun).not.toHaveBeenCalled();
      expect(client.stopAgent).not.toHaveBeenCalled();
    },
  );
});

describe("POST /api/sessions/processes/stop addresses the real owner", () => {
  it("an explicit agent_id wins (a subagent's process)", async () => {
    insertSession("s1");
    const res = await request(makeApp())
      .post("/api/sessions/processes/stop")
      .send({ session_id: "s1", process_id: "p1", agent_id: "agent_child_1" });

    expect(res.status).toBe(200);
    expect(client.stopProcess).toHaveBeenCalledWith("s1", "agent_child_1", "p1");
  });

  it("the default falls back to the main agent", async () => {
    insertSession("s1");
    await request(makeApp())
      .post("/api/sessions/processes/stop")
      .send({ session_id: "s1", process_id: "p1" });

    expect(client.stopProcess).toHaveBeenCalledWith("s1", DEFAULT_AGENT_ID, "p1");
  });

  it("preserves the exact startup call identifier through the SDK boundary", async () => {
    insertSession("s1");
    const res = await request(makeApp())
      .post("/api/sessions/processes/stop")
      .send({ session_id: "s1", process_id: "p1", agent_id: "agent_child_1", call_id: " call-old " });
    expect(res.status).toBe(200);
    expect(client.stopProcess).toHaveBeenCalledWith("s1", "agent_child_1", "p1", " call-old ");
  });

  it.each([null, "", "  ", 1, [], {}])("rejects invalid call_id %j before calling the SDK", async (call_id) => {
    insertSession("s1");
    const res = await request(makeApp())
      .post("/api/sessions/processes/stop")
      .send({ session_id: "s1", process_id: "p1", call_id });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe("INVALID_ARGUMENT");
    expect(client.stopProcess).not.toHaveBeenCalled();
  });

  it("a missing process_id → 400 with no engine call", async () => {
    insertSession("s1");
    const res = await request(makeApp())
      .post("/api/sessions/processes/stop")
      .send({ session_id: "s1" });

    expect(res.status).toBe(400);
        expect(res.body.code).toBe("PROCESS_ID_REQUIRED");
    expect(client.stopProcess).not.toHaveBeenCalled();
  });
});

describe("the compaction entry on POST /api/sessions/chat", () => {
  it("declares a single compact input with the explicit instruction", async () => {
    insertSession("s1");
    const res = await request(makeApp()).post("/api/sessions/chat").send({
      session_id: "s1",
      model_id: "m1",
      thinking: "high",
      content: "fallback body",
      command: { name: "compact", instruction: "keep the conclusions" },
    });

    expect(res.status).toBe(200);
    const [payload] = client.submitSessionInput.mock.calls[0];
    expect(payload).toMatchObject({ session_id: "s1" });
    expect(payload.input).toEqual({ kind: "compact", instruction: "keep the conclusions" });
    expect(payload).not.toHaveProperty("legacy");
  });

  it.each(["", "Compact the context"])("compaction preserves the supplied body %j", async (content) => {
    insertSession("s1");
    const response = await request(makeApp()).post("/api/sessions/chat").send({
      session_id: "s1",
      model_id: "m1",
      thinking: "high",
      content,
      command: { name: "compact" },
    });

    expect(response.status).toBe(200);
    const [payload] = client.submitSessionInput.mock.calls[0];
    expect(payload.input).toEqual(content ? { kind: "compact", instruction: content } : { kind: "compact" });
  });

  it("content as a block array → 400 INVALID_ARGUMENT (compaction likewise accepts a string body only)", async () => {
    insertSession("s1");
    const res = await request(makeApp()).post("/api/sessions/chat").send({
      session_id: "s1",
      model_id: "m1",
      thinking: "high",
      content: [{ type: "command", command: "compact" }],
            command: { name: "compact", instruction: "keep the conclusions" },
    });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("INVALID_ARGUMENT");
    expect(client.submitSessionInput).not.toHaveBeenCalled();
  });

  it("HITL answers do not go through chat (the legacy input shape gets explicit guidance)", async () => {
    insertSession("s1");
    const res = await request(makeApp()).post("/api/sessions/chat").send({
      session_id: "s1",
      model_id: "m1",
      thinking: "high",
      input: { type: "UserConfirmResultEvent", reply_id: "r1", confirm_results: [] },
    });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("INVALID_ARGUMENT");
        expect(res.body.error).toBe("content is required");
    expect(client.submitSessionInput).not.toHaveBeenCalled();
  });
});
