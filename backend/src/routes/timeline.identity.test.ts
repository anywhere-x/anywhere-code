import Database from "better-sqlite3";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "../db/schema";
import { productConfig } from "../config";

const state = vi.hoisted(() => ({ db: null as unknown as Database.Database, client: {
  readSessionTimeline: vi.fn(async (): Promise<Record<string, unknown>> => ({ items: [], before: null })),
    context: vi.fn(async () => ({ session_id: "owned", agent_id: "child", rev: 7, entries: [{ id: "context:tool-1", role: "tool", content: "raw result" }], system_messages: [], wire: { provider: "openai-chat", model: "fixture", request: { messages: [{ role: "tool", content: "text" }, { role: "user", content: "image" }] }, cards: [{ id: "tool-1", kind: "tool", source_ids: ["context:tool-1"], entries: [{ id: "text", path: ["messages", 0], role: "tool", kind: "message", source_ids: ["context:tool-1"] }, { id: "image", path: ["messages", 1], role: "user", kind: "tool_image", source_ids: ["context:tool-1"] }], media: [], status: "emitted", reason: "" }] } })),
}, getClient: vi.fn() }));
vi.mock("../db", () => ({ getDb: () => state.db }));
vi.mock("../services/engine/connection", () => ({ getClient: state.getClient, EngineNotRegisteredError: class extends Error {} }));
import router from "./timeline";
import sessionsRouter from "./sessions";
function app(authUserId?: string) {
  const result = express(); result.use(express.json());
  if (authUserId) result.use((req, _res, next) => { Object.assign(req, { authUserId }); next(); });
  result.use("/api/sessions", router); result.use("/api/sessions", sessionsRouter); return result;
}
beforeEach(() => {
  state.db = new Database(":memory:"); state.db.exec(SCHEMA_SQL);
  state.db.prepare("INSERT INTO sessions(id,agent_id,owner_user_id,created_at,updated_at) VALUES ('owned','m','alice','now','now')").run();
  vi.clearAllMocks(); state.getClient.mockReturnValue(state.client);
});
afterEach(() => state.db.close());
it("timeline read rejects known foreign and missing sessions before SDK access", async () => {
  for (const [owner, sid] of [["bob", "owned"], ["alice", "missing"]]) {
    const response = await request(app()).post("/api/sessions/timeline/read")
      .set("X-User-Id", owner).send({ session_id: sid, agent_id: "child" });
    expect(response.status).toBe(404);
    expect(response.body.code).toBe("SESSION_NOT_FOUND");
  }
  expect(state.getClient).not.toHaveBeenCalled();
  for (const spy of Object.values(state.client)) expect(spy).not.toHaveBeenCalled();
});
it("forwards owned child identity and bounded pagination without rewriting the cursor", async () => {
  const response = await request(app()).post("/api/sessions/timeline/read").set("X-User-Id", "alice").send({ session_id: "owned", agent_id: "child-7", limit: 1, before: "cursor:opaque" });
  expect(response.status).toBe(200); expect(state.getClient).toHaveBeenCalledWith("alice");
  expect(state.client.readSessionTimeline).toHaveBeenCalledWith("owned", { agent_id: "child-7", limit: 1, before: "cursor:opaque" });
  await request(app()).post("/api/sessions/timeline/read").set("X-User-Id", "alice")
    .send({ session_id: "owned", agent_id: "child-7", run_id: "run-1" }).expect(200);
  expect(state.client.readSessionTimeline).toHaveBeenLastCalledWith("owned", { agent_id: "child-7", run_id: "run-1" });
});
it("preserves the selected agent's committed model metrics and terminal usage", async () => {
  const usage = { prompt_tokens: 100, completion_tokens: 8, cached_tokens: 60, cache_hit_rate: 0.6 };
  const opening = {
    snapshot: { agents: [{ agent_id: "child", session_usage: usage, run_usage: null,
      last_call: { first_token_ms: 25, tokens_per_s: 18.5 } }] },
    items: [{ kind: "run", agent_id: "child", outcome: "interrupted", usage }],
    before: null,
  };
  state.client.readSessionTimeline.mockResolvedValueOnce(opening);
  const response = await request(app()).post("/api/sessions/timeline/read")
    .set("X-User-Id", "alice").send({ session_id: "owned", agent_id: "child" });
  expect(response.status).toBe(200);
  expect(response.body).toEqual(opening);
});

it("timeline read requires a session ID", async () => {
  const response = await request(app()).post("/api/sessions/timeline/read").send({});
  expect(response.status).toBe(400); expect(state.getClient).not.toHaveBeenCalled();
});
it("uses authenticated identity even when an untrusted user header claims the owner", async () => {
  const previous = productConfig.auth.authEnabled; productConfig.auth.authEnabled = true;
  try {
    const denied = await request(app("bob")).post("/api/sessions/timeline/read").set("X-User-Id", "alice").send({ session_id: "owned" });
    expect(denied.status).toBe(404); expect(state.getClient).not.toHaveBeenCalled();
    const accepted = await request(app("alice")).post("/api/sessions/timeline/read").set("X-User-Id", "bob").send({ session_id: "owned" });
    expect(accepted.status).toBe(200); expect(state.client.readSessionTimeline).toHaveBeenCalledWith("owned", {});
  } finally { productConfig.auth.authEnabled = previous; }
});


it("all remaining session-scoped SDK entry points enforce local ownership before proxying", async () => {
  const server = app();
  for (const endpoint of ["chat", "confirm", "interrupt", "subagents/stop", "processes/stop", "rollback", "fork"]) {
    const response = await request(server).post(`/api/sessions/${endpoint}`).set("X-User-Id", "bob").send({ session_id: "owned", content: "fixture", model_id: "fixture", kind: "approval", block_id: "b", outcome: "approved", agent_id: "child", process_id: "process", run_id: "run" });
        expect(response.status, endpoint).toBe(404); expect(response.body.code, endpoint).toBe("SESSION_NOT_FOUND");
  }
  const subscription = await request(server).post("/api/sessions/updates/subscribe")
    .set("X-User-Id", "bob").send({ session_id: "owned", agent_id: "child", observation_cursor: "cursor:opaque" });
  expect(subscription.status).toBe(404); expect(subscription.body.code).toBe("SESSION_NOT_FOUND");
  for (const endpoint of ["system_prompt", "context_detail", "context_overview"]) {
    const response = await request(server).get(`/api/sessions/${endpoint}`).set("X-User-Id", "bob").query({ session_id: "owned", agent_id: "child" });
        expect(response.status, endpoint).toBe(404); expect(response.body.code, endpoint).toBe("SESSION_NOT_FOUND");
  }
  expect(state.getClient).not.toHaveBeenCalled();
});

it("context detail passes through the same revision, source identities, tool card and entries of different roles verbatim", async () => {
  const response = await request(app()).get("/api/sessions/context_detail").set("X-User-Id", "alice").query({ session_id: "owned", agent_id: "child" });
  expect(response.status).toBe(200);
  expect(state.client.context).toHaveBeenCalledWith("owned", "child");
  const source = await state.client.context();
  expect(response.body.rev).toBe(source.rev);
  expect(response.body.items).toEqual(source.entries);
  expect(response.body.wire).toEqual(source.wire);
});

it("overview reads only the selected child's effective declarations and omits private settings", async () => {
  const fixture = await state.client.context();
  const mounts = {
    agent_name: "reader", agent_label: "Reader", is_main: false, builtins: [], subagents: [],
    permission: { rules: [{ tools: "Write", decision: "deny" }], reviewer: { model: "private-reviewer" } },
    skills: [{ name: "review", description: "Check code", device: "remote", path: "/skills/review" }],
    mcps: [{ name: "docs", transport: "http", status: "ok", headers: { unsafe: "private-key" },
      tools: [{ name: "find", title: "Search", description: "Lookup", input_schema: { type: "object" }, output_schema: null }] },
      { name: "local", transport: "stdio", status: "failed", reason: "not_reachable", tools: [] }],
  };
  const result = { ...fixture, projection_status: "available", mounts };
  state.client.context.mockResolvedValueOnce(result);
  const response = await request(app()).get("/api/sessions/context_overview").set("X-User-Id", "alice")
    .query({ session_id: "owned", agent_id: "child" }).expect(200);
  expect(state.client.context).toHaveBeenCalledWith("owned", "child");
  expect(response.body).toMatchObject({ session_id: "owned", agent_id: "child", main_agent_id: "m", rev: 7,
    mounts: { agent_label: "Reader", permission: { rules: mounts.permission.rules }, skills: mounts.skills } });
  expect(response.body.mounts.mcps[0].tools).toEqual(mounts.mcps[0].tools);
  expect(response.body.mounts.mcps[1]).toMatchObject({ transport: "stdio", status: "failed", reason: "not_reachable" });
  expect(response.text).not.toMatch(/private-reviewer|private-key|raw result|background_messages|wire|entries/);
});

it("older agents keep identity without an invented empty inventory", async () => {
  const response = await request(app()).get("/api/sessions/context_overview").set("X-User-Id", "alice")
    .query({ session_id: "owned", agent_id: "child" }).expect(200);
  expect(response.body).toMatchObject({ projection_status: "unsupported", mounts: null, main_agent_id: "m" });
});

it("overview includes only authored rule sections from this effective persona", async () => {
  const { composeSystemPrompt } = await import("./_sessionHelpers");
  const { sessionMounts } = await import("../services/session-mounts");
  const persona = composeSystemPrompt("private prompt", ["Use plain text"], ["Check the UI"]);
  const mounts = sessionMounts({ is_main: true, skills: [], builtins: [], mcps: [], subagents: [] },
    [{ source: "engine", content: "engine rules" }, { source: "persona", content: persona }]);
  expect(mounts?.rule_sections).toEqual([
    { scope: "global", content: "- Use plain text" }, { scope: "project", content: "- Check the UI" },
  ]);
  expect(JSON.stringify(mounts)).not.toMatch(/private prompt|engine rules/);
});

it("overview rejects a response belonging to another agent", async () => {
  const response = await request(app()).get("/api/sessions/context_overview").set("X-User-Id", "alice")
    .query({ session_id: "owned", agent_id: "different" });
  expect(response.status).toBe(409);
  expect(response.text).not.toContain("raw result");
});
