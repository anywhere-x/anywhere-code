import Database from "better-sqlite3";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "../db/schema";

const holder = vi.hoisted(() => ({ db: null as unknown as Database.Database }));
vi.mock("../db", () => ({ getDb: () => holder.db }));
import router from "../routes/devices";
import { productConfig } from "../config";

function app() { const value = express(); value.use(express.json(), router); return value; }
beforeEach(() => { holder.db = new Database(":memory:"); holder.db.exec(SCHEMA_SQL); });
afterEach(() => holder.db.close());

it("rejects attempts to turn off process isolation through every product write route", async () => {
  const definition = { device_id: "remote", name: "Remote", type: "http", config: { root_path: "/remote/data" }, base_url: "https://device.example.test" };
  const denied = await request(app()).post("/create").send({ ...definition, sandbox_enabled: false });
  expect(denied.status).toBe(400);
  expect(holder.db.prepare("SELECT count(*) AS n FROM devices").get()).toEqual({ n: 0 });
  const created = await request(app()).post("/create").send(definition);
  expect(created.status).toBe(200);
  for (const value of [false, "false", 0, null]) {
    const edited = await request(app()).post("/update").send({ id: created.body.id, sandbox_enabled: value, name: "Unwanted change" });
    expect(edited.status).toBe(400);
    const switched = await request(app()).post("/sandbox").send({ device_id: definition.device_id, sandbox_enabled: value });
    expect(switched.status).toBe(400);
  }
  const row = holder.db.prepare("SELECT name,sandbox_enabled FROM devices WHERE id=?").get(created.body.id);
  expect(row).toEqual({ name: "Remote", sandbox_enabled: 1 });
  const enabled = await request(app()).post("/sandbox").send({ device_id: definition.device_id, sandbox_enabled: true });
  expect(enabled.status).toBe(200);
});

it("ignores historical stored opt-outs and consistently projects current execution policy", async () => {
  const created = await request(app()).post("/create").send({ device_id: "remote", name: "Remote", type: "http", config: { root_path: "/remote/data" }, base_url: "https://device.example.test" });
  holder.db.prepare("UPDATE devices SET sandbox_enabled=0 WHERE id=?").run(created.body.id);
  holder.db.prepare("INSERT INTO settings(owner_user_id,key,value,updated_at) VALUES(?,?,?,?)")
    .run("local-user", "device_sandbox", JSON.stringify({ remote: false, "deployment-test": false }), "now");
  productConfig.deviceInstances.push({ device_id: "deployment-test", name: "Deployment", type: "local", config: { root_path: "/test" } });
  try {
    const listing = await request(app()).get("/");
    const catalogue = await request(app()).post("/list").send({});
    expect(catalogue.body.devices).toEqual(listing.body.items);
    expect(holder.db.prepare("SELECT sandbox_enabled FROM devices WHERE id=?").get(created.body.id)).toEqual({ sandbox_enabled: 0 });
    for (const id of ["remote", "deployment-test"]) {
      expect(listing.body.items).toContainEqual(expect.objectContaining({ device_id: id, sandbox_enabled: true }));
    }
  } finally { productConfig.deviceInstances.pop(); }
});
