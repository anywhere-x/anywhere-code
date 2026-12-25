import Database from "better-sqlite3";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "../db/schema";

const state = vi.hoisted(() => ({ db: null as unknown as Database.Database, filesStat: vi.fn() }));
vi.mock("../db", () => ({ getDb: () => state.db }));
vi.mock("../services/device-runtime-client", () => ({ connectProductDevice: (deviceId: string) => ({ files: { stat: async (path: string) => {
  const result = await state.filesStat({ device: { id: deviceId } }, [path]);
  return result.results[0].stat;
} } }) }));
vi.mock("../services/engine/connection", () => ({ getClient: () => { throw new Error("device operations must not use engine"); }, EngineNotRegisteredError: class extends Error {} }));
import devicesRouter from "./devices";
import miscRouter from "./misc";
import { productConfig } from "../config";

function app() {
  const value = express();
  value.use(express.json());
  value.use("/devices", devicesRouter);
  value.use(miscRouter);
  return value;
}
function selection(owner: string, device_id: string, write: string[] = [], deny: string[] = []) {
  return request(app()).post("/devices/directory-permissions").set("X-User-Id", owner).send({ device_id, write, deny });
}
beforeEach(() => {
  state.db = new Database(":memory:");
  state.db.exec(SCHEMA_SQL);
  state.filesStat.mockReset();
  state.filesStat.mockImplementation(async (_workspace, paths: string[]) => ({ results: paths.map(path => ({ path, ok: true, stat: { exists: true, type: "dir", resolved_path: path.replace("/alias", "/canonical") } })) }));
  state.db.prepare("INSERT INTO devices(id,device_id,owner_user_id,name,type,config,enabled,created_at,updated_at) VALUES('a','remote-a','alice','Remote','local','{\"root_path\":\"/fixture\"}',1,'now','now')").run();
});
afterEach(() => state.db.close());

describe("device directory selections", () => {
  it("saves independently for builtin and owned devices, and isolates users", async () => {
    expect((await selection("alice", "local", ["downloads"], ["documents"])).status).toBe(200);
    expect((await selection("alice", "remote-a", ["desktop"])).status).toBe(200);
    const alice = await request(app()).get("/devices").set("X-User-Id", "alice");
    expect(alice.body.items).toContainEqual(expect.objectContaining({ device_id: "local", directory_permissions: { write: ["downloads"], deny: ["documents"] } }));
    expect(alice.body.items).toContainEqual(expect.objectContaining({ device_id: "remote-a", directory_permissions: { write: ["desktop"], deny: [] } }));
    const bob = await request(app()).get("/devices").set("X-User-Id", "bob");
    expect(bob.body.items).toContainEqual(expect.objectContaining({ device_id: "local", directory_permissions: { write: [], deny: [] } }));
    expect((await selection("bob", "remote-a", ["downloads"])).status).toBe(404);
    expect((await selection("alice", "missing", ["downloads"])).status).toBe(404);
  });

  it("supports deployment devices without changing their connection definition", async () => {
    const previous = productConfig.deviceInstances;
    productConfig.deviceInstances = [{ device_id: "deployment", name: "Managed", type: "local", config: { root_path: "/fixture" } }];
    try {
      expect((await selection("alice", "deployment", ["downloads"])).status).toBe(200);
      const result = await request(app()).get("/devices").set("X-User-Id", "alice");
      expect(result.body.items).toContainEqual(expect.objectContaining({ device_id: "deployment", directory_permissions: expect.objectContaining({ write: ["downloads"] }) }));
      expect(productConfig.deviceInstances[0].config).toEqual({ root_path: "/fixture" });
    } finally { productConfig.deviceInstances = previous; }
  });

  it("rejects unknown directory kinds, relative paths, patterns and conflicting choices before writing", async () => {
    await selection("alice", "local", ["downloads"]);
    for (const body of [
      { write: ["relative"] }, { write: ["/data/*"] }, { write: ["home"] }, { write: "downloads" },
      { write: ["desktop"], deny: ["desktop"] }, { allow: ["downloads"] },
    ]) {
      const result = await request(app()).post("/devices/directory-permissions").set("X-User-Id", "alice").send({ device_id: "local", deny: [], ...body });
      expect(result.status).toBe(400);
    }
    const read = await request(app()).get("/devices").set("X-User-Id", "alice");
    expect(read.body.items).toContainEqual(expect.objectContaining({ device_id: "local", directory_permissions: expect.objectContaining({ write: ["downloads"] }) }));
  });

  it("validates fixed folders on the selected device and saves its declared canonical path", async () => {
    const response = await selection("alice", "remote-a", ["downloads", "/alias/projects"], ["/private"]);
    expect(response.status).toBe(200);
    expect(response.body.directory_permissions).toEqual({ write: ["downloads", "/canonical/projects"], deny: ["/private"] });
    expect(state.filesStat).toHaveBeenCalledWith(expect.objectContaining({ device: expect.objectContaining({ id: "remote-a" }) }), ["/alias/projects"]);
    expect(state.filesStat).toHaveBeenCalledWith(expect.objectContaining({ device: expect.objectContaining({ id: "remote-a" }) }), ["/private"]);
    expect((await selection("bob", "remote-a", ["/other"])).status).toBe(404);
    expect(state.filesStat).toHaveBeenCalledTimes(2);
  });

  it("does not overwrite saved choices when any fixed folder is missing, a file or invalid", async () => {
    await selection("alice", "local", ["downloads"]);
    for (const stat of [{ exists: false, resolved_path: "/missing" }, { exists: true, type: "file", resolved_path: "/file" }, { exists: true, type: "dir", resolved_path: "relative" }, { exists: true, type: "dir", resolved_path: "downloads" }]) {
      state.filesStat.mockResolvedValueOnce({ results: [{ path: "/chosen", ok: true, stat }] });
      expect((await selection("alice", "local", ["/chosen"])).status).toBe(400);
      const read = await request(app()).get("/devices").set("X-User-Id", "alice");
      expect(read.body.items).toContainEqual(expect.objectContaining({ device_id: "local", directory_permissions: expect.objectContaining({ write: ["downloads"] }) }));
    }
  });

  it("does not create orphan choices if the device is deleted during folder validation", async () => {
    state.filesStat.mockImplementationOnce(async () => {
      state.db.prepare("DELETE FROM devices WHERE device_id='remote-a'").run();
      return { results: [{ path: "/chosen", ok: true, stat: { exists: true, type: "dir", resolved_path: "/chosen" } }] };
    });
    expect((await selection("alice", "remote-a", ["/chosen"])).status).toBe(400);
    expect(state.db.prepare("SELECT value FROM settings WHERE owner_user_id='alice' AND key='device_directory_permissions:remote-a'").get()).toBeUndefined();
  });

  it("rejects allow and deny aliases that resolve to the same fixed folder", async () => {
    expect((await selection("alice", "local", ["/alias/projects"], ["/canonical/projects"])).status).toBe(400);
  });

  it("retains prototype-like device IDs in the serialized permission map", async () => {
    const { resolveEnginePermission } = await import("./_sessionHelpers");
    const permission = resolveEnginePermission("workspace_default", Object.fromEntries([["__proto__", { write: ["downloads"], deny: [] }]]));
    expect(JSON.parse(JSON.stringify(permission)).device_paths["__proto__"].write.allow).toContain("{downloads}");
  });

  it("deduplicates and clears choices, including for a disabled owned device", async () => {
    state.db.prepare("UPDATE devices SET enabled=0 WHERE device_id='remote-a'").run();
    expect((await selection("alice", "remote-a", ["downloads", "downloads"])).body.directory_permissions).toEqual({ write: ["downloads"], deny: [] });
    expect((await selection("alice", "remote-a")).body.directory_permissions).toEqual({ write: [], deny: [] });
  });

  it("retires the global sandbox preference without exposing or converting stored paths", async () => {
    state.db.prepare("INSERT INTO settings(owner_user_id,key,value,updated_at) VALUES('local-user','sandbox_defaults','{\"extra_writable_roots\":[\"/old\"],\"unguarded_ask_patterns\":[\"cargo*\"]}','now')").run();
    expect((await request(app()).get("/settings")).body).not.toHaveProperty("sandbox_defaults");
    expect((await request(app()).post("/settings").send({ sandbox_defaults: {} })).status).toBe(400);
  });
});
