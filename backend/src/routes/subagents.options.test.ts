/**GET /api/subagents/options catalogue unit test: the tool and permission catalogue is now a product-side copy.
 *
  * The new engine has no `/v1/subagents/tools` or `/v1/permission/presets`, so this catalogue must
  * work without the engine (subagents stay editable while it is offline). Locked: paths resolve, tool names are part of the protocol's closed list,
  * permissions offer only the current subagent narrowing fragment, there is no `inherit` any more, and there are no outbound dependencies. */

import request from "supertest";
import express from "express";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "../db/schema";

const state = vi.hoisted(() => ({ db: null as Database.Database | null }));
vi.mock("../db", async (importOriginal) => ({
  ...await importOriginal<typeof import("../db")>(),
  getDb: () => state.db,
}));

// The catalogue is local: any change that restores an engine call makes these two mocks blow up immediately.
vi.mock("../services/engine/connection", () => {
  throw new Error("subagents/options needs no engine client (the catalogue is product-side)");
});

import subagentRoutes from "./subagents";
import { availableSubagentModelIds } from "../services/subagent-models";

function makeApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use("/api/subagents", subagentRoutes);
  return app;
}

interface Option {
  name: string;
  label: string;
  description?: string;
}

beforeEach(() => {
    // Skill/MCP scanning lands under the data root; the test only cares about the catalogue, so a missing path scanning to empty is fine.
  process.env.ANYWHERE_PRODUCT_DATA_ROOT = "/tmp/anywhere-subagent-options-test";
});

describe("GET /api/subagents/options", () => {
  it("returns the built-in tool catalogue without the main-only orchestration tools", async () => {
    const res = await request(makeApp()).get("/api/subagents/options");
    expect(res.status).toBe(200);
    const names = (res.body.tools as Option[]).map((item) => item.name);
    expect(names).toContain("Bash");
    expect(names).toContain("Skill");
    expect(names).not.toContain("ShellTaskLog");
    expect(names).not.toContain("DispatchSubagent");
    expect(names).toHaveLength(14);
    expect(names).toContain("Write");
    expect(names).not.toContain("Edit");
    expect(names).not.toContain("ApplyPatch");
    expect(names).not.toContain("apply_patch");
    for (const item of res.body.tools as Option[]) {
      expect(item.label.length).toBeGreaterThan(0);
    }
  });

  it("returns the real subagent path-restriction shortcuts and offers no main-agent approval presets", async () => {
    const res = await request(makeApp()).get("/api/subagents/options");
    const names = (res.body.permissions as Option[]).map((item) => item.name);
    expect(names).toEqual(["readonly_paths"]);
    expect(res.body.permissions[0]).toMatchObject({ description: expect.stringContaining("approval behavior inherits the main agent"), permission: { paths: { write: { allow: ["{tmp}"] } }, description: expect.any(String) } });
    expect(res.body.permissions[0].permission).not.toHaveProperty("preset");
    expect(names).not.toContain("inherit");
  });

  it("no longer has an errors field: the catalogue is a local fact, so \"catalogue unavailable\" is not a state", async () => {
    const res = await request(makeApp()).get("/api/subagents/options");
    expect(res.body).not.toHaveProperty("errors");
    expect(Array.isArray(res.body.skills)).toBe(true);
    // MCP service choices are now part of the catalogue (a subagent declares `mcps`, TL-38) and are a local fact too.
    expect(Array.isArray(res.body.mcps)).toBe(true);
  });

  it("offers MCP services for a subagent's selection, but never the mains-only product service", async () => {
    const res = await request(makeApp()).get("/api/subagents/options");
    expect(res.status).toBe(200);
    const names = (res.body.mcps as Option[]).map((item) => item.name);
    // The product MCP belongs to session mains only (its server refuses non-main callers); it is not a subagent choice.
    expect(names).not.toContain("anywhere-app");
    // The built-in browser service is injected dynamically rather than persisted, and is still selectable.
    expect(names).toContain("anywhere-browser");
    for (const item of res.body.mcps as Option[]) {
      expect(item.name.length).toBeGreaterThan(0);
      expect(item.label).toBe(item.name);
    }
    // A service enters an agent whole or not at all (TL-38): the catalogue offers service names only, never tool names.
    expect(names.some((name) => name.includes("."))).toBe(false);
  });

  it("tool display copy follows the request language while the tool names stay the protocol names", async () => {
    const zh = await request(makeApp()).get("/api/subagents/options").set("Accept-Language", "zh-CN");
    const en = await request(makeApp()).get("/api/subagents/options").set("Accept-Language", "en");
    const pick = (body: { tools: Option[] }, name: string) =>
      (body.tools as Option[]).find((item) => item.name === name)!;
    expect(pick(zh.body, "Bash")).toMatchObject({
      label: "执行命令",
      description: "在工作目录里执行一条 shell 命令",
    });
    expect(pick(en.body, "Bash")).toMatchObject({
      label: "Run Command",
      description: "Run one shell command in the working directory",
    });
    // Same names, same key set — only the values are localized; the `_en` variants stay internal data.
    expect((en.body.tools as Option[]).map((item) => item.name)).toEqual(
      (zh.body.tools as Option[]).map((item) => item.name),
    );
    expect(Object.keys(pick(en.body, "Bash")).sort()).toEqual(Object.keys(pick(zh.body, "Bash")).sort());
    expect(pick(en.body, "Bash")).not.toHaveProperty("label_en");
  });
});

describe("account subagent model scope", () => {
  const endpoint = "/api/subagents/model-scope";

  beforeEach(() => {
    state.db = new Database(":memory:");
    state.db.exec(SCHEMA_SQL);
    const insertProvider = state.db.prepare(
      "INSERT INTO providers (id, owner_user_id, name, provider_type, enabled, created_at, updated_at) VALUES (?, ?, 'Fixture', 'openai', ?, 'now', 'now')",
    );
    const insertModel = state.db.prepare(
      "INSERT INTO models (id, owner_user_id, provider_id, model, created_at, updated_at) VALUES (?, ?, ?, 'fixture', 'now', 'now')",
    );
    for (const [owner, provider, model, enabled] of [
      ["owner-a", "provider-a", "model-a", 1],
      ["owner-a", "provider-disabled", "model-disabled", 0],
      ["owner-b", "provider-b", "model-b", 1],
    ] as const) {
      insertProvider.run(provider, owner, enabled);
      insertModel.run(model, owner, provider);
    }
    insertModel.run("model-unbound", "owner-a", null);
  });

  afterEach(() => {
    state.db?.close();
    state.db = null;
  });

  it("defaults to all and saves one independent selection per account", async () => {
    const app = request(makeApp());
    const selected = { mode: "selected", model_ids: ["model-a"] };
    await app.get(endpoint).set("X-User-Id", "owner-a").expect(200, { mode: "all" });
    expect(availableSubagentModelIds("owner-a")).toEqual(["model-a"]);
    await app.put(endpoint).set("X-User-Id", "owner-a").send(selected).expect(200, selected);
    await app.get(endpoint).set("X-User-Id", "owner-a").expect(200, selected);
    await app.get(endpoint).set("X-User-Id", "owner-b").expect(200, { mode: "all" });
    expect(availableSubagentModelIds("owner-b")).toEqual(["model-b"]);

    const empty = { mode: "selected", model_ids: [] };
    await app.put(endpoint).set("X-User-Id", "owner-b").send(empty).expect(200, empty);
    await app.get(endpoint).set("X-User-Id", "owner-b").expect(200, empty);
    expect(availableSubagentModelIds("owner-b")).toEqual([]);
    await app.put(endpoint).set("X-User-Id", "owner-a").send({ mode: "all" }).expect(200, { mode: "all" });
    await app.get(endpoint).set("X-User-Id", "owner-a").expect(200, { mode: "all" });
  });

  it("rejects invalid and unavailable IDs without replacing the saved selection", async () => {
    const app = request(makeApp());
    const save = (body: object) => app.put(endpoint).set("X-User-Id", "owner-a").send(body);
    const selected = { mode: "selected", model_ids: ["model-a"] };
    await save(selected).expect(200, selected);

    for (const body of [
      { mode: "selected" },
      { mode: "selected", model_ids: ["model-a", "model-a"] },
      { mode: "selected", model_ids: [" "] },
      { mode: "all", owner_user_id: "owner-b" },
    ]) {
      const response = await save(body).expect(400);
      expect(response.body.code).toBe("INVALID_ARGUMENT");
    }
    for (const id of ["model-b", "model-disabled", "model-unbound", "missing"]) {
      const response = await save({ mode: "selected", model_ids: [id] }).expect(400);
      expect(response.body.code).toBe("MODEL_NOT_FOUND");
    }

    state.db!.prepare("UPDATE providers SET enabled = 0 WHERE id = ?").run("provider-a");
    await app.get(endpoint).set("X-User-Id", "owner-a").expect(200, selected);
    expect(availableSubagentModelIds("owner-a")).toEqual([]);
    expect((await save(selected).expect(400)).body.code).toBe("MODEL_NOT_FOUND");
  });
});
