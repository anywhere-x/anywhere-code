import Database from "better-sqlite3";
import express from "express";
import request from "supertest";
import { EngineError, TransportError } from "@anywhere-x/engine-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "../db/schema";

const state = vi.hoisted(() => ({
  db: null as unknown as Database.Database,
  withdrawSessionInput: vi.fn(),
  getClient: vi.fn(),
}));
vi.mock("../db", () => ({ getDb: () => state.db }));
vi.mock("../services/engine/connection", () => ({
  getClient: state.getClient,
  EngineNotRegisteredError: class extends Error {},
}));
import sessionsRouter from "./sessions";

function app(userId = "alice") {
  const result = express();
  result.use(express.json());
  result.use((req, _res, next) => { Object.assign(req, { authUserId: userId }); next(); });
  result.use("/api/sessions", sessionsRouter);
  return result;
}
function withdraw(body: Record<string, unknown> = {}, userId = "alice") {
  return request(app(userId)).post("/api/sessions/withdraw").set("X-User-Id", userId).send({
    session_id: "owned", request_id: "rq-1", ...body,
  });
}

beforeEach(() => {
  state.db = new Database(":memory:");
  state.db.exec(SCHEMA_SQL);
  state.db.prepare(
    "INSERT INTO sessions (id, agent_id, owner_user_id, created_at, updated_at) VALUES (?, ?, ?, 'now', 'now')",
  ).run("owned", "session-main", "alice");
  vi.resetAllMocks();
  state.withdrawSessionInput.mockResolvedValue({ input_request_id: "rq-1", status: "withdrawn" });
  state.getClient.mockReturnValue({ withdrawSessionInput: state.withdrawSessionInput });
});
afterEach(() => state.db.close());

describe("POST /api/sessions/withdraw", () => {
  it("withdraws by original request identity and ignores runtime-state claims", async () => {
    const response = await withdraw({ status: "running", unread: true, kind: "user_message" });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: "withdrawn" });
    expect(state.getClient).toHaveBeenCalledWith("alice");
    expect(state.withdrawSessionInput).toHaveBeenCalledExactlyOnceWith({
      session_id: "owned", input_request_id: "rq-1",
    });
  });

  it("forwards the observed arrival to the engine", async () => {
    const response = await withdraw({ expected_arrival: 42 });
    expect(response.status).toBe(200);
    expect(state.withdrawSessionInput).toHaveBeenCalledExactlyOnceWith({
      session_id: "owned", input_request_id: "rq-1", expected_arrival: 42,
    });
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, "1", null])("rejects invalid arrival %j", async (expected_arrival) => {
    const response = await withdraw({ expected_arrival });
    expect(response.status).toBe(400);
    expect(state.getClient).not.toHaveBeenCalled();
  });

  it("accepts explicit matching agent_id and targetAgentId", async () => {
    const response = await withdraw({ agent_id: "session-main", targetAgentId: "session-main" });
    expect(response.status).toBe(200);
    expect(state.withdrawSessionInput).toHaveBeenCalledExactlyOnceWith({
      session_id: "owned", input_request_id: "rq-1",
    });
  });

  it.each([
    { agent_id: "child" },
    { targetAgentId: "child" },
    { agent_id: "session-main", targetAgentId: "child" },
    { agent_id: "child", targetAgentId: "session-main" },
    { agent_id: "agent_default@alice" },
  ])("rejects every non-main target before SDK access: %j", async (target) => {
    const response = await withdraw(target);
    expect(response.status).toBe(403);
    expect(response.body.code).toBe("WITHDRAW_MAIN_AGENT_ONLY");
    expect(state.getClient).not.toHaveBeenCalled();
    expect(state.withdrawSessionInput).not.toHaveBeenCalled();
  });

  it.each([
    { request_id: "" }, { request_id: "   " }, { request_id: 42 }, { request_id: null },
    { agent_id: "" }, { agent_id: 42 }, { targetAgentId: null }, { targetAgentId: "   " },
  ])("rejects malformed fields: %j", async (fields) => {
    const response = await withdraw(fields);
    expect(response.status).toBe(400);
    expect(response.body.code).toBe("INVALID_ARGUMENT");
    expect(state.getClient).not.toHaveBeenCalled();
  });

  it("guards missing and foreign sessions before validation or SDK access", async () => {
    for (const response of [
      await withdraw({ session_id: "missing" }),
      await withdraw({ targetAgentId: "child" }, "bob"),
    ]) {
      expect(response.status).toBe(404);
      expect(response.body.code).toBe("SESSION_NOT_FOUND");
    }
    expect((await withdraw({ session_id: "" })).status).toBe(400);
    expect(state.getClient).not.toHaveBeenCalled();
  });

  it.each(["unknown", "already withdrawn", "already consumed"])("reports a %s input as missing", async (detail) => {
    state.withdrawSessionInput.mockRejectedValueOnce(new EngineError("INPUT_NOT_FOUND", detail, 400));
    const response = await withdraw();
    expect(response.status).toBe(200);
    expect(response.body).toEqual({ status: "not_found" });
  });

  it("preserves engine rejection without reporting a successful withdrawal", async () => {
    state.withdrawSessionInput.mockRejectedValueOnce(new EngineError("INVALID_ARGUMENT", "invalid withdrawal", 400));
    const response = await withdraw({ kind: "user_message", unread: true });
    expect(response.status).toBe(400);
    expect(response.body).toEqual({ error: "invalid withdrawal", code: "INVALID_ARGUMENT", retryable: false });
  });

  it("reports transport failure as retryable instead of fabricating success", async () => {
    state.withdrawSessionInput.mockRejectedValueOnce(new TransportError("connection lost"));
    const response = await withdraw();
    expect(response.status).toBe(502);
    expect(response.body).toMatchObject({ code: "ENGINE_UNAVAILABLE", retryable: true });
  });
});
