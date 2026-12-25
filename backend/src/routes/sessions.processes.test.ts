import Database from "better-sqlite3";
import express from "express";
import request from "supertest";
import { EngineError, ProtocolError, TransportError } from "@anywhere-x/engine-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "../db/schema";
import { EngineNotRegisteredError } from "../services/engine/errors";

const state = vi.hoisted(() => ({
  db: null as unknown as Database.Database,
  readProcessDirectory: vi.fn(),
  streamProcessDirectory: vi.fn(),
  getClient: vi.fn(),
}));
vi.mock("../db", () => ({ getDb: () => state.db }));
vi.mock("../services/engine/connection", () => ({
  getClient: state.getClient,
  EngineNotRegisteredError: class extends Error {},
}));
import sessionsRouter from "./sessions";

function list(body: unknown = { session_id: "owned" }, userId = "alice", path = "/api/sessions/processes") {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { Object.assign(req, { authUserId: userId }); next(); });
  app.use("/api/sessions", sessionsRouter);
  return request(app).post(path).set("X-User-Id", userId).send(body);
}

beforeEach(() => {
  state.db = new Database(":memory:");
  state.db.exec(SCHEMA_SQL);
  state.db.prepare(
    "INSERT INTO sessions (id, agent_id, owner_user_id, created_at, updated_at) VALUES (?, ?, ?, 'now', 'now')",
  ).run("owned", "session-main", "alice");
  vi.resetAllMocks();
  state.getClient.mockReturnValue({
    readProcessDirectory: state.readProcessDirectory,
    streamProcessDirectory: state.streamProcessDirectory,
  });
  state.readProcessDirectory.mockResolvedValue(opening);
});
afterEach(() => state.db.close());

const opening = {
  registered: { entries: [], before: null },
  history: { entries: [], before: null },
  observation_cursor: "directory-position",
};

describe("POST /api/sessions/processes/directory/updates", () => {
  const path = "/api/sessions/processes/directory/updates";
  const input = { session_id: "owned", observation_cursor: "resume-position" };

  it("forwards committed changes and the terminal frame, then closes the engine stream", async () => {
    const close = vi.fn(async () => {});
    state.streamProcessDirectory.mockResolvedValue({
      close,
      acknowledge: vi.fn(),
      events: (async function* () {
        yield { event: "changes", data: { entries: [], observation_cursor: "next-position" } };
        yield { event: "closed", data: { reason: "session_unavailable" } };
      })(),
    });
    const response = await list(input, "alice", path).expect(200);
    expect(response.headers["content-type"]).toMatch(/^text\/event-stream/);
    expect(response.text).toBe('event: changes\ndata: {"entries":[],"observation_cursor":"next-position"}\n\nevent: closed\ndata: {"reason":"session_unavailable"}\n\n');
    expect(state.streamProcessDirectory).toHaveBeenCalledExactlyOnceWith("owned", "resume-position", expect.any(AbortSignal));
    expect(close).toHaveBeenCalledOnce();
  });

  it("checks ownership and validates the cursor before opening the upstream connection", async () => {
    await list(input, "bob", path).expect(404);
    await list({ ...input, observation_cursor: "" }, "alice", path).expect(400);
    await list({ ...input, before: "incorrect-kind" }, "alice", path).expect(400);
    expect(state.getClient).not.toHaveBeenCalled();
  });
});

describe("POST /api/sessions/processes", () => {
  it("passes through directory pages across the main agent and its children", async () => {
    const records = [
      { agent_id: "session-main", process_id: "p1", device: "local", note: "dev server", registered_at: 1_800_000_000, call_id: "start-1", revision: 3 },
      { agent_id: "child-one", process_id: "p2", device: "remote", note: "watch tests", registered_at: 1_800_000_001.25, call_id: "start-2", revision: 4 },
      { agent_id: "child-two", process_id: "p3", device: "local", note: "", registered_at: 1_800_000_002, call_id: "start-3", revision: 2 },
    ];
    const result = {
      registered: { entries: records.slice(0, 2).map(record => ({ ...record, registered: true, active: true, state: "running" })), before: null },
      history: { entries: [{ ...records[2], registered: false, active: false, state: "completed" }], before: "older" },
      observation_cursor: "directory-position",
    };
    state.readProcessDirectory.mockResolvedValueOnce(result);
    const response = await list();
    expect(response.status).toBe(200);
    expect(response.body).toEqual(result);
    expect(state.getClient).toHaveBeenCalledExactlyOnceWith("alice");
    expect(state.readProcessDirectory).toHaveBeenCalledExactlyOnceWith("owned");
  });

  it("preserves an authoritative empty list", async () => {
    const response = await list();
    expect(response.status).toBe(200);
    expect(response.body).toEqual(opening);
    expect(state.readProcessDirectory).toHaveBeenCalledExactlyOnceWith("owned");
  });

  it.each([
    [{ before: "older" }, { page: { entries: [], before: null } }],
    [{ observation_cursor: "read-through" }, { entries: [], observation_cursor: "read-further" }],
    [{ observation_cursor: "prior-generation" }, { reset: { reason: "directory_changed" } }],
  ])("passes through opaque directory cursors and their results: %j", async (cursor, result) => {
    state.readProcessDirectory.mockResolvedValueOnce(result);
    const response = await list({ session_id: "owned", ...cursor }).expect(200);
    expect(response.body).toEqual(result);
    expect(state.readProcessDirectory).toHaveBeenCalledExactlyOnceWith("owned", cursor);
  });

  it.each([
    { before: "", observation_cursor: "watch" },
    { before: "older", observation_cursor: "watch" },
    { before: null },
    { observation_cursor: 4 },
    { agent_id: "child" },
  ])("rejects malformed directory options before SDK access: %j", async (options) => {
    const response = await list({ session_id: "owned", ...options }).expect(400);
    expect(response.body.code).toBe("INVALID_ARGUMENT");
    expect(state.getClient).not.toHaveBeenCalled();
  });

  it.each([
    { session_id: "missing", userId: "alice" },
    { session_id: "owned", userId: "bob" },
  ])("rejects missing or foreign sessions before SDK access: %j", async ({ session_id, userId }) => {
    const response = await list({ session_id }, userId);
    expect(response.status).toBe(404);
    expect(response.body.code).toBe("SESSION_NOT_FOUND");
    expect(state.getClient).not.toHaveBeenCalled();
    expect(state.readProcessDirectory).not.toHaveBeenCalled();
  });

  it.each([{}, { session_id: "" }, { session_id: null }, { session_id: 42 }, { session_id: [] }, { session_id: {} }])(
    "uses the existing session-id validation before SDK access: %j",
    async (body) => {
      const response = await list(body);
      expect(response.status).toBe(400);
      expect(response.body.code).toBe("SESSION_ID_REQUIRED");
      expect(state.getClient).not.toHaveBeenCalled();
    },
  );

  it.each([
    {
      error: new EngineError("SESSION_NOT_FOUND", "Engine session missing", 404),
      status: 404, code: "SESSION_NOT_FOUND", retryable: false,
    },
    {
      error: new EngineError("UNAUTHORIZED", "Engine credential rejected", 401),
      status: 502, code: "UNAUTHORIZED", retryable: false,
    },
    {
      error: new TransportError("connection lost"),
      status: 502, code: "ENGINE_UNAVAILABLE", retryable: true,
    },
    {
      error: new ProtocolError("invalid process response"),
      status: 502, code: "ENGINE_PROTOCOL", retryable: false,
    },
  ])("classifies SDK failure as $code without fabricating a list", async ({ error, status, code, retryable }) => {
    state.readProcessDirectory.mockRejectedValueOnce(error);
    const response = await list();
    expect(response.status).toBe(status);
    expect(response.body).toEqual({
      error: error instanceof EngineError ? error.detail
        : error instanceof TransportError ? `Engine unreachable: ${error.message}` : error.message,
      code,
      retryable,
    });
    expect(state.readProcessDirectory).toHaveBeenCalledExactlyOnceWith("owned");
  });

  it("classifies client acquisition failure without reporting success", async () => {
    state.getClient.mockImplementationOnce(() => { throw new EngineNotRegisteredError(); });
    const response = await list();
    expect(response.status).toBe(503);
    expect(response.body).toMatchObject({ code: "ENGINE_NOT_REGISTERED", retryable: false });
    expect(state.readProcessDirectory).not.toHaveBeenCalled();
  });
});
