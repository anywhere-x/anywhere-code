/**Agent tool whitelist three-state semantics tests:
  * - the serialize/update path faithfully distinguishes NULL (unconfigured = inherit all engine tools) from '[]' (explicitly cleared)
  *   — the engine reads them oppositely, so flattening either end wipes out the main agent's tool surface.
  * - the message path (config travels with the message; creating a session carries none): tool_ids NULL → the request config has no tools
  *   field (inherit all engine built-ins); '[]' → also absent (an empty array in the new engine means "all", the opposite of the old
  *   "explicitly cleared" semantics, so an explicit empty counts as not delivered to avoid inverting intent).
  * - creating a session sends only main_agent_id + request_id: the engine's `POST /sessions/create` 400s on message/config.
 */

import Database from "better-sqlite3";
import request from "supertest";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SCHEMA_SQL } from "../db/schema";

const { testDb, client } = vi.hoisted(() => ({
  testDb: { current: null as unknown as Database.Database },
  client: {
    createSessionNext: vi.fn(async (req: Record<string, unknown>) => ({
      session_id: "sess_toolids_1",
      status: "created",
      request_id: req.request_id, main_agent_id: req.main_agent_id,
    })),
    submitSessionInput: vi.fn(async (body: { request_id: string; config: Record<string, unknown> }) => ({ status: "accepted", request_id: body.request_id })),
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
// Resource lists and hooks go through the global pools (DB/disk), which are irrelevant to the three-state assertions, so they are isolated to empty lists.
// create and chat share the injectChatResources assembly (its dependencies — named skills,
// lists, resolver exports — are isolated too, since a missing item makes the create route throw in this test environment).
vi.mock("../services/resource-service", () => ({
  buildGlobalMcps: () => [],
  buildGlobalSkills: () => [],
  buildGlobalNamedSkills: () => [],
  buildGlobalSubagents: () => [],
  buildGlobalRules: () => [],
  createSubagentResourceResolver: () => ({ resolve: () => undefined }),
  listMcp: () => [],
  listSkills: () => [],
  listSubagents: () => [],
}));
vi.mock("../services/project-resources", async () => ({
  scanProjectResources: (await import("../services/project-resource-types")).emptyProjectResources,
}));

import agentsRouter from "./agents";
import sessionsRouter from "./sessions";

const DEFAULT_AGENT_ID = "agent_default";

function makeApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use("/api/agents", agentsRouter);
  app.use("/api/sessions", sessionsRouter);
  return app;
}

function insertDefaultAgent(toolIds: string | null): void {
  const now = new Date().toISOString();
  testDb.current
    .prepare(
      "INSERT INTO agents (id, name, description, tool_ids, skill_ids, " +
        "context_config, limit_config, is_default, created_at, updated_at) " +
                "VALUES (?, 'Main agent', NULL, ?, '[]', '{}', '{}', 1, ?, ?)",
    )
    .run(DEFAULT_AGENT_ID, toolIds, now, now);
}

/** Creating a session needs a full config (model included): give the test one usable model. */
function insertUsableModel(): void {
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

function rawToolIds(): string | null {
  const row = testDb.current
    .prepare("SELECT tool_ids FROM agents WHERE id = ?")
    .get(DEFAULT_AGENT_ID) as { tool_ids: string | null };
  return row.tool_ids;
}

/** chat needs an existing session row (config travels only with messages, and create sends none). */
function insertSession(id: string): void {
  const now = new Date().toISOString();
  testDb.current.prepare(
    "INSERT INTO sessions (id, agent_id, owner_user_id, title, created_at, updated_at) "
      + "VALUES (?, ?, 'local-user', ?, ?, ?)",
  ).run(id, DEFAULT_AGENT_ID, id, now, now);
}

beforeEach(() => {
  testDb.current = new Database(":memory:");
  testDb.current.exec(SCHEMA_SQL);
    // A device is a hard prerequisite for a message: every case in this file needs one resolvable local device.
  {
    const now = new Date().toISOString();
    testDb.current.prepare(
      "INSERT INTO devices (id, device_id, name, type, base_url, headers, config, enabled, owner_user_id, created_at, updated_at) "
        + "VALUES (?,?,?,?,?,?,?,1,'local-user',?,?)",
    ).run(`row_${DEVICE_ID}`, DEVICE_ID, DEVICE_ID, "local", null, "{}",
          JSON.stringify({ root_path: "/tmp/toolids" }), now, now);
  }
  insertUsableModel();
  client.createSessionNext.mockClear();
  client.submitSessionInput.mockClear();
});

afterEach(() => {
  testDb.current?.close();
});

describe("POST /api/agents/update tool_ids three states", () => {
  it("no tool_ids in the body (undefined) → the SQL value stays NULL and the response tool_ids=null", async () => {
    insertDefaultAgent(null);

    const res = await request(makeApp())
      .post("/api/agents/update")
      .send({ limit_config: { max_iters: 100 } });

    expect(res.status).toBe(200);
    expect(rawToolIds()).toBeNull();
    expect(res.body.tool_ids).toBeNull();
  });

  it("no tool_ids in the body → the existing whitelist is unchanged", async () => {
    insertDefaultAgent('["Read"]');

    const res = await request(makeApp())
      .post("/api/agents/update")
      .send({ limit_config: { max_iters: 100 } });

    expect(res.status).toBe(200);
    expect(rawToolIds()).toBe('["Read"]');
    expect(res.body.tool_ids).toEqual(["Read"]);
  });

  it("body tool_ids=null → SQL NULL is stored (explicitly returning to inherit-everything)", async () => {
    insertDefaultAgent('["Read"]');

    const res = await request(makeApp()).post("/api/agents/update").send({ tool_ids: null });

    expect(res.status).toBe(200);
    expect(rawToolIds()).toBeNull();
    expect(res.body.tool_ids).toBeNull();
  });

  it("body tool_ids=[] → '[]' is stored (the explicitly-cleared semantics are preserved)", async () => {
    insertDefaultAgent(null);

    const res = await request(makeApp()).post("/api/agents/update").send({ tool_ids: [] });

    expect(res.status).toBe(200);
    expect(rawToolIds()).toBe("[]");
    expect(res.body.tool_ids).toEqual([]);
  });

  it("body tool_ids whitelist → JSON text is stored", async () => {
    insertDefaultAgent(null);

    const res = await request(makeApp())
      .post("/api/agents/update")
      .send({ tool_ids: ["Read", "Bash"] });

    expect(res.status).toBe(200);
    expect(rawToolIds()).toBe('["Read","Bash"]');
    expect(res.body.tool_ids).toEqual(["Read", "Bash"]);
  });

  it("an illegal tool_ids shape → 400 and nothing is stored", async () => {
    insertDefaultAgent(null);

    for (const bad of ["Read", 42, [1], { a: 1 }]) {
      const res = await request(makeApp()).post("/api/agents/update").send({ tool_ids: bad });
      expect(res.status).toBe(400);
    }
    expect(rawToolIds()).toBeNull();
  });

  it("skill_ids is retired: it can neither change the historical column nor appear in the current API", async () => {
    insertDefaultAgent(null);

    testDb.current.prepare("UPDATE agents SET skill_ids=? WHERE id='agent_default'").run('["historical-skill"]');
    const res = await request(makeApp()).post("/api/agents/update").send({ skill_ids: ["changed"] });

    expect(res.status).toBe(400);
    expect(res.body.error).toContain("skill_ids");
    expect(testDb.current.prepare("SELECT skill_ids FROM agents WHERE id='agent_default'").get()).toEqual({ skill_ids: '["historical-skill"]' });
    const list = await request(makeApp()).post("/api/agents/list").send({});
    expect(list.body.items[0]).not.toHaveProperty("skill_ids");
    const cloned = await request(makeApp()).post("/api/agents/list").set("X-User-Id", "new-owner").send({});
    expect(cloned.status).toBe(200); expect(cloned.body.items[0]).not.toHaveProperty("skill_ids");
    expect(testDb.current.prepare("SELECT skill_ids FROM agents WHERE id='agent_default@new-owner'").get()).toEqual({ skill_ids: '[]' });
    expect(testDb.current.prepare("SELECT skill_ids FROM agents WHERE id='agent_default'").get()).toEqual({ skill_ids: '["historical-skill"]' });
  });
});

/** Every write request in this file uses this device (see the hard-prerequisite note above). */
const DEVICE_ID = "d-local";

describe("POST /api/sessions/create only creates a session", () => {
  it("sends no message/config to the engine: the request body has only main_agent_id + request_id", async () => {
    insertDefaultAgent('["Read","Bash"]');

    const res = await request(makeApp())
      .post("/api/sessions/create")
      .send({
        title: "t",
                content: "the first message must not go out from here",
        devices: [{ device_id: DEVICE_ID }],
        current_device_id: DEVICE_ID,
        request_id: "req-create-1",
      });

    expect(res.status).toBe(200);
    expect(client.createSessionNext).toHaveBeenCalledTimes(1);
    const sent = client.createSessionNext.mock.calls[0][0] as Record<string, unknown>;
        // The engine's POST /sessions/create takes only these two keys: message/config is rejected with 400.
    expect(Object.keys(sent).sort()).toEqual(["main_agent_id", "request_id"]);
    expect(sent.main_agent_id).toBe(DEFAULT_AGENT_ID);
    expect(sent.request_id).toBe("req-create-1");
        // Creating a session runs nothing.
    expect(client.submitSessionInput).not.toHaveBeenCalled();
  });
});

describe("tools declaration semantics of POST /api/sessions/chat (tool_ids → request config)", () => {
    /** Config travels with the message: one chat's request config (calls[0][0]). */
  function configOf(call: unknown): Record<string, unknown> {
    return (call as { config: { agent: Record<string, unknown> } }).config.agent;
  }

  async function chatOnce(): Promise<void> {
    insertSession("s1");
    const res = await request(makeApp())
      .post("/api/sessions/chat")
      .send({
        session_id: "s1",
        model_id: "m1",
        thinking: "high",
        content: "hi",
        devices: [{ device_id: DEVICE_ID }],
        current_device_id: DEVICE_ID,
      });
    expect(res.status).toBe(200);
  }

  it("tool_ids NULL → the request config has no tools field (inherit all engine built-in tools)", async () => {
    insertDefaultAgent(null);

    await chatOnce();

    expect(Object.hasOwn(configOf(client.submitSessionInput.mock.calls[0][0]), "tools")).toBe(false);
  });

  it("tool_ids '[]' → tools is absent too (an empty array means all in the new engine, the opposite of the old semantics, so intent is not inverted)", async () => {
    insertDefaultAgent("[]");

    await chatOnce();

    expect(Object.hasOwn(configOf(client.submitSessionInput.mock.calls[0][0]), "tools")).toBe(false);
  });

  it("tool_ids as a non-empty whitelist → the request config carries tools (verbatim, with unknown names rejected by the engine as INVALID_CONFIG)", async () => {
    insertDefaultAgent('["Read","Bash"]');

    await chatOnce();

    expect(configOf(client.submitSessionInput.mock.calls[0][0]).tools).toEqual(["Read", "Bash"]);
  });
});
