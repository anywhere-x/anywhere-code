import Database from "better-sqlite3";
import express from "express";
import request from "supertest";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "../db/schema";
import type { AuthenticatedRequest } from "../middleware/auth";
const state = vi.hoisted(() => ({ db: null as unknown as Database.Database, root: "", auth: { authEnabled: true, defaultUserId: "alice" } }));
vi.mock("../db", () => ({ getDb: () => state.db }));
vi.mock("../config", () => ({ productConfig: { get dataRoot() { return state.root; }, auth: state.auth } }));
vi.mock("../services/device-resolver", () => ({
  catalogueDevices: (owner: string) => [{ device_id: "local", enabled: true },
    ...(owner === "alice" ? [{ device_id: "remote", type: "ws", enabled: true }] : [])],
  requireDeviceForEngine: (id: string) => { if (id !== "local") throw Object.assign(new Error("device unavailable"), { status: 400, code: "VALIDATION_FAILED" }); return { device_id: id, type: "local", config: {} }; },
}));
vi.mock("../services/engine/seal", () => ({ sealSecret: async () => ({ $enc: "sealed" }) }));
import router from "./agent-device-env";
const app = () => express().use(express.json(), (req, _res, next) => {
  (req as AuthenticatedRequest).authUserId = req.get("X-Fixture-Authenticated-User") ?? "alice";
  next();
}).use("/api/settings/device-env", router);
beforeEach(() => {
  state.auth.authEnabled = true;
  state.db = new Database(":memory:"); state.db.exec(SCHEMA_SQL); state.root = fs.mkdtempSync(path.join(os.tmpdir(), "env-route-"));
});
afterEach(() => { state.db.close(); fs.rmSync(state.root, { recursive: true, force: true }); });
it("edits public/device settings without session_id and never echoes secret values", async () => {
  const publicSave = await request(app()).put("/api/settings/device-env").send({ scope: "public", env: { PUBLIC: "all", KEY: { secret: true, value: "route-secret" } } });
  expect(publicSave.status).toBe(200); expect(publicSave.text).not.toContain("route-secret");
  expect(publicSave.body.public_env.KEY).toEqual({ secret: true, has_value: true });
  expect(publicSave.headers["cache-control"]).toBe("no-store");
  const deviceSave = await request(app()).put("/api/settings/device-env").send({ scope: "device", device_id: "local", env: { LOCAL: "here" } });
  expect(deviceSave.status).toBe(200);
  expect(deviceSave.body.devices).toEqual([{ device_id: "local", env: { LOCAL: { secret: false, value: "here" } } }, { device_id: "remote", env: {} }]);
  const other = await request(app()).get("/api/settings/device-env").set("X-Fixture-Authenticated-User", "bob");
  expect(other.body.public_env).toEqual({}); expect(other.body.devices[0].env).toEqual({});
});
it("scopes the WS Agent dictionary to its owner and masks saved secrets", async () => {
  const input = { scope: "device", device_id: "remote", env: { KEY: { secret: true, value: "ws-env-secret" } } };
  const saved = await request(app()).put("/api/settings/device-env").send(input).expect(200);
  expect(saved.body.devices).toContainEqual({ device_id: "remote", env: { KEY: { secret: true, has_value: true } } });
  expect(saved.text).not.toContain("ws-env-secret");
  const other = await request(app()).get("/api/settings/device-env").set("X-Fixture-Authenticated-User", "bob").set("X-User-Id", "alice").expect(200);
  expect(other.body.devices).toEqual([{ device_id: "local", env: {} }]);
  await request(app()).put("/api/settings/device-env").set("X-Fixture-Authenticated-User", "bob").set("X-User-Id", "alice").send(input).expect(400);
  expect(state.db.prepare("SELECT owner_user_id, device_id FROM device_exec_env").all()).toEqual([{ owner_user_id: "alice", device_id: "remote" }]);

  state.auth.authEnabled = false;
  await request(app()).get("/api/settings/device-env").set("X-User-Id", "bob").expect(403);
  await request(app()).get("/api/settings/device-env").expect(200);
});
it("rejects unrecognized scope, inaccessible devices and inherited keep before writing", async () => {
  for (const body of [{ scope: "session", env: {} }, { scope: "public", device_id: "local", env: {} }, { scope: "device", device_id: "other", env: {} }, { scope: "public", env: { KEY: { keep: true } } }]) {
    expect((await request(app()).put("/api/settings/device-env").send(body)).status).toBe(400);
  }
  expect(state.db.prepare("SELECT COUNT(*) AS n FROM agent_exec_env_settings").get()).toEqual({ n: 0 });
});
