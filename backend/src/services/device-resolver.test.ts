/** Trusted device definitions remain private and scoped to the product's owner. */
import Database from "better-sqlite3";
import path from "node:path";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "../db/schema";

const holder = vi.hoisted(() => ({ db: null as unknown as Database.Database }));
vi.mock("../db", () => ({ getDb: () => holder.db }));
import router from "../routes/devices";
import { catalogueDevices, requireDeviceForEngine, resolveDeviceForEngine } from "./device-resolver";
import { httpCredentialForDevice } from "./http-device-config";
import { productConfig } from "../config";

function credential(deviceId: string, owner: string) {
  return httpCredentialForDevice(requireDeviceForEngine(deviceId, owner));
}

function app() { const value = express(); value.use(express.json(), router); return value; }
beforeEach(() => { holder.db = new Database(":memory:"); holder.db.exec(SCHEMA_SQL); });
afterEach(() => holder.db.close());

it("always provides the built-in local device without database or device configuration", async () => {
  const configured = productConfig.deviceInstances;
  const previousDefault = productConfig.defaultDeviceId;
  const previousSource = productConfig.resourceSourceDeviceId;
  productConfig.deviceInstances = [];
  productConfig.defaultDeviceId = "local";
  productConfig.resourceSourceDeviceId = "local";
  try {
    for (const owner of ["alice", "bob"]) {
      const listing = await request(app()).get("/").set("X-User-Id", owner);
      expect(listing.status).toBe(200);
      expect(listing.body.default_device_id).toBe("local");
      expect(listing.body.items).toEqual([expect.objectContaining({
        id: "builtin:local", device_id: "local", name: "Local device", type: "local",
        managed_by: "builtin", enabled: true, config: { root_path: productConfig.localDeviceDataRoot },
      })]);
      expect(requireDeviceForEngine("local", owner).config).toEqual({ root_path: productConfig.localDeviceDataRoot });
    }
    expect(holder.db.prepare("SELECT COUNT(*) AS n FROM devices").get()).toEqual({ n: 0 });
    const before = catalogueDevices("alice");
    expect((await request(app()).post("/create").set("X-User-Id", "alice").send({ device_id: "local", name: "Shadow", type: "local", config: { root_path: "/other" } })).status).toBe(409);
    expect((await request(app()).post("/update").set("X-User-Id", "alice").send({ id: "builtin:local", name: "Change" })).status).toBe(403);
    expect((await request(app()).post("/delete").set("X-User-Id", "alice").send({ id: "builtin:local" })).status).toBe(403);
    expect((await request(app()).post("/sandbox").set("X-User-Id", "alice").send({ device_id: "local", sandbox_enabled: true })).status).toBe(403);
    expect(catalogueDevices("alice")).toEqual(before);
    expect(holder.db.prepare("SELECT COUNT(*) AS n FROM devices").get()).toEqual({ n: 0 });
  } finally {
    productConfig.deviceInstances = configured;
    productConfig.defaultDeviceId = previousDefault;
    productConfig.resourceSourceDeviceId = previousSource;
  }
});

it("derives the local data root from configuration rather than a device row", () => {
  const previous = productConfig.localDeviceDataRoot;
  try {
    productConfig.localDeviceDataRoot = "/fixture/configured-dev-data";
    expect(requireDeviceForEngine("local", "alice").config?.root_path).toBe("/fixture/configured-dev-data");
    productConfig.localDeviceDataRoot = "/fixture/another-profile";
    expect(requireDeviceForEngine("local", "alice").config?.root_path).toBe("/fixture/another-profile");
  } finally { productConfig.localDeviceDataRoot = previous; }
});

it("database rows cannot replace or disable the intrinsic local device", () => {
  holder.db.prepare("INSERT INTO devices(id,device_id,owner_user_id,name,type,base_url,config,enabled,created_at,updated_at) VALUES('shadow','local','alice','Not local','http','https://other.example','{}',0,'now','now')").run();
  expect(requireDeviceForEngine("local", "alice")).toMatchObject({ name: "Local device", type: "local", config: { root_path: productConfig.localDeviceDataRoot } });
  expect(catalogueDevices("alice").filter((item) => item.device_id === "local")).toEqual([expect.objectContaining({ id: "builtin:local", enabled: true })]);
  expect(holder.db.prepare("SELECT name,enabled FROM devices WHERE id='shadow'").get()).toEqual({name:"Not local",enabled:0});
});

it("creates a Local instance and resolves its full typed configuration", async () => {
  const response = await request(app()).post("/create").set("X-User-Id", "alice").send({
    device_id: "alice-space", name: "Space", type: "local",
    config: { root_path: "/test-product-space" },
  });
  expect(response.status).toBe(200);
  expect(requireDeviceForEngine("alice-space", "alice")).toEqual({ device_id: "alice-space", name: "Space",
    description: "", type: "local", config: { root_path: path.resolve("/test-product-space") } });
  expect(resolveDeviceForEngine("alice-space", "bob")).toBeNull();
  const bob = await request(app()).get("/").set("X-User-Id", "bob");
  expect(bob.body.items).not.toContainEqual(expect.objectContaining({ device_id: "alice-space" }));
});

it("keeps HTTP credentials private while preserving a configured marker", async () => {
  const created = await request(app()).post("/create").set("X-User-Id", "alice").send({
    device_id: "alice-remote", name: "Remote", type: "http", base_url: "https://device.example.test",
    config: { root_path: "/remote/data" }, headers: { Authorization: "private-fixture" },
  });
  expect(created.status).toBe(200);
  const listing = await request(app()).get("/").set("X-User-Id", "alice");
  expect(JSON.stringify(listing.body)).not.toContain("private-fixture");
  expect(listing.body.items).toContainEqual(expect.objectContaining({ device_id: "alice-remote", headers_configured: true }));
  expect(requireDeviceForEngine("alice-remote", "alice").endpoints?.headers).toBeUndefined();
  expect(credential("alice-remote", "alice")).toBe("private-fixture");
  const unavailable = (() => { try { requireDeviceForEngine("alice-remote", "bob"); } catch (err) { return err as { code?: string; status?: number; retryable?: boolean }; } })();
  expect(unavailable).toMatchObject({ code: "DEVICE_NOT_AVAILABLE", status: 400, retryable: false });
});

it("preserves a product HTTP data root through trusted resolution and edits", async () => {
  const created = await request(app()).post("/create").set("X-User-Id", "alice").send({
    device_id: "rooted-remote", name: "Rooted", type: "http", base_url: "https://device.example.test",
    config: { root_path: "/data/docs" }, headers: { Authorization: "private-root-fixture" },
  });
  expect(created.status).toBe(200);
  expect(requireDeviceForEngine("rooted-remote", "alice").endpoints?.root_path).toBe("/data/docs");
  const edited = await request(app()).post("/update").set("X-User-Id", "alice").send({ id: created.body.id, name: "Renamed" });
  expect(edited.status).toBe(200);
  const listing = await request(app()).get("/").set("X-User-Id", "alice");
  expect(listing.body.items).toContainEqual(expect.objectContaining({ device_id: "rooted-remote", config: expect.objectContaining({ root_path: "/data/docs" }) }));
  expect(JSON.stringify(listing.body)).not.toContain("private-root-fixture");
  for (const root_path of ["relative", "", null, undefined]) {
    const invalid = await request(app()).post("/update").set("X-User-Id", "alice").send({ id: created.body.id, config: { root_path } });
    expect(invalid.status).toBe(400);
    expect(requireDeviceForEngine("rooted-remote", "alice").endpoints?.root_path).toBe("/data/docs");
  }
  const windows = await request(app()).post("/update").set("X-User-Id", "alice").send({ id: created.body.id, config: { root_path: "D:\\Team\\Agent" } });
  expect(windows.status).toBe(200);
  expect(requireDeviceForEngine("rooted-remote", "alice").endpoints?.root_path).toBe("D:\\Team\\Agent");
});

it("rejects incomplete Local definitions before writing any product instance", async () => {
  const response = await request(app()).post("/create").send({ device_id: "bad", name: "Bad", type: "local" });
  expect(response.status).toBe(400);
  expect(holder.db.prepare("SELECT COUNT(*) AS n FROM devices").get()).toEqual({ n: 0 });
});

it("retains unedited HTTP credentials and replaces only an explicitly supplied current header map", async () => {
  const created = await request(app()).post("/create").set("X-User-Id", "alice").send({ device_id: "two-credentials", name: "Remote", type: "http", config: { root_path: "/remote/data" }, base_url: "https://device.example.test", headers: { authorization: "original-token" } });
  expect(created.status).toBe(200);
  const unchanged = await request(app()).post("/update").set("X-User-Id", "alice").send({ id: created.body.id, name: "Renamed" });
  expect(unchanged.status).toBe(200);
  expect(credential("two-credentials", "alice")).toBe("original-token");
  const edited = await request(app()).post("/update").set("X-User-Id", "alice").send({ id: created.body.id, headers: { Authorization: "updated-token" } });
  expect(edited.status).toBe(200);
  expect(credential("two-credentials", "alice")).toBe("updated-token");
  const listing = await request(app()).get("/").set("X-User-Id", "alice"); expect(JSON.stringify(listing.body)).not.toContain("updated-token");
});

it("keeps a created device ID fixed while allowing its name and notes to change", async () => {
  const created = await request(app()).post("/create").set("X-User-Id", "alice").send({
    device_id: "fixed-id", name: "Remote", description: "Original notes", type: "http", config: { root_path: "/remote/data" },
    base_url: "https://device.example.test",
  });
  expect(created.status).toBe(200);
  const before = holder.db.prepare("SELECT * FROM devices WHERE id=?").get(created.body.id);
  for (const device_id of ["different-id", "", null, 42]) {
    const invalid = await request(app()).post("/update").set("X-User-Id", "alice")
      .send({ id: created.body.id, device_id, name: "Unwanted change", agent_access: true });
    expect(invalid.status).toBe(400);
    expect(holder.db.prepare("SELECT * FROM devices WHERE id=?").get(created.body.id)).toEqual(before);
    expect(requireDeviceForEngine("fixed-id", "alice")).not.toHaveProperty("agent_access");
  }
  const edited = await request(app()).post("/update").set("X-User-Id", "alice")
    .send({ id: created.body.id, device_id: "fixed-id", name: "New name", description: "New notes" });
  expect(edited.status).toBe(200);
  expect(requireDeviceForEngine("fixed-id", "alice")).toMatchObject({ device_id: "fixed-id", name: "New name", description: "New notes" });
});

it("rejects unsupported devices and preserves unknown stored devices for listing and deletion", async () => {
  const denied = await request(app()).post("/create").set("X-User-Id", "alice").send({ device_id: "cloud", name: "Cloud", type: "virtualfs", config: {} });
  expect(denied.status).toBe(400);
  holder.db.prepare("INSERT INTO devices (id,device_id,owner_user_id,name,type,config,created_at,updated_at) VALUES ('old','cloud','alice','Cloud','unknown-kind','{}','now','now')").run();
  const listing = await request(app()).get("/").set("X-User-Id", "alice");
  expect(listing.body.items).toContainEqual(expect.objectContaining({ id: "old", type: "unknown-kind" }));
  expect((await request(app()).post("/update").set("X-User-Id", "alice").send({ id: "old", name: "Changed" })).status).toBe(400);
  expect((await request(app()).post("/delete").set("X-User-Id", "bob").send({ id: "old" })).status).toBe(404);
  expect((await request(app()).post("/delete").set("X-User-Id", "alice").send({ id: "old" })).status).toBe(200);
});

it("does not expose a resource-only device mode in product creation or editing", async () => {
  const definition = { device_id: "product-drive", name: "Resources", type: "local", config: { root_path: "/resources" } };
  const denied = await request(app()).post("/create").set("X-User-Id", "alice").send({ ...definition, agent_access: false });
  expect(denied.status).toBe(400);
  expect(resolveDeviceForEngine(definition.device_id, "alice")).toBeNull();
  const created = await request(app()).post("/create").set("X-User-Id", "alice").send(definition);
  expect(created.status).toBe(200);
  const before = holder.db.prepare("SELECT * FROM devices WHERE id=?").get(created.body.id);
  for (const agent_access of [false, "false", 0, null]) {
    const invalid = await request(app()).post("/update").set("X-User-Id", "alice").send({ id: created.body.id, agent_access, name: "Unwanted change" });
    expect(invalid.status).toBe(400);
    expect(holder.db.prepare("SELECT * FROM devices WHERE id=?").get(created.body.id)).toEqual(before);
  }
  expect(requireDeviceForEngine(definition.device_id, "alice")).not.toHaveProperty("agent_access");
  expect(resolveDeviceForEngine(definition.device_id, "bob")).toBeNull();
  expect((await request(app()).post("/delete").set("X-User-Id", "alice").send({ id: created.body.id })).status).toBe(200);
});

it("makes old product resource declarations available without changing owner isolation", async () => {
  const created = await request(app()).post("/create").set("X-User-Id", "alice").send({ device_id: "old-drive", name: "Drive", type: "http", config: { root_path: "/remote/data" }, base_url: "https://device.example.test" });
  expect(created.status).toBe(200);
  holder.db.prepare("INSERT INTO settings(owner_user_id,key,value,updated_at) VALUES(?,?,?,?) ON CONFLICT(owner_user_id,key) DO UPDATE SET value=excluded.value")
    .run("alice", "device_agent_access", JSON.stringify({ "old-drive": false, "configured-resource": false }), "now");
  productConfig.deviceInstances.push({ device_id: "configured-resource", name: "Resources", type: "local", config: { root_path: "/resources" } });
  try {
    for (const id of ["old-drive", "configured-resource"]) expect(requireDeviceForEngine(id, "alice")).not.toHaveProperty("agent_access");
    const listing = await request(app()).get("/").set("X-User-Id", "alice");
    for (const id of ["old-drive", "configured-resource"]) {
      const item: unknown = listing.body.items.find((item: unknown) => typeof item === "object" && item !== null && "device_id" in item && item.device_id === id);
      expect(item).toBeDefined();
      expect(item).not.toHaveProperty("agent_access");
    }
    expect(resolveDeviceForEngine("old-drive", "bob")).toBeNull();
  } finally { productConfig.deviceInstances.pop(); }
});


it("rejects retired resource readonly writes while preserving stored history during current edits",async()=>{
 const definition={device_id:"retired-readonly",name:"Local",type:"local",config:{root_path:"/resources"}};
 const invalid=await request(app()).post("/create").set("X-User-Id","alice").send({...definition,config:{...definition.config,resources_read_only:true}});
 expect(invalid.status).toBe(400);
 const created=await request(app()).post("/create").set("X-User-Id","alice").send(definition);expect(created.status).toBe(200);
 holder.db.prepare("UPDATE devices SET config=? WHERE id=?").run(JSON.stringify({root_path:"/resources",resources_read_only:true}),created.body.id);
 const edited=await request(app()).post("/update").set("X-User-Id","alice").send({id:created.body.id,name:"Renamed",config:{root_path:"/changed"}});expect(edited.status).toBe(200);
 expect(holder.db.prepare("SELECT config FROM devices WHERE id=?").get(created.body.id)).toEqual({config:JSON.stringify({root_path:path.resolve("/changed"),resources_read_only:true})});
 const before=holder.db.prepare("SELECT * FROM devices WHERE id=?").get(created.body.id);
 const rejected=await request(app()).post("/update").set("X-User-Id","alice").send({id:created.body.id,config:{root_path:"/other",resources_read_only:false}});expect(rejected.status).toBe(400);
 expect(holder.db.prepare("SELECT * FROM devices WHERE id=?").get(created.body.id)).toEqual(before);
 const list=await request(app()).get("/").set("X-User-Id","alice");expect(list.body.items.find((item:{id:string})=>item.id===created.body.id).config).toEqual({root_path:path.resolve("/changed")});
});

it("device timeout options are retired while historical values survive normal edits",async()=>{
 const definition={device_id:"timeout-device",name:"Remote",type:"http",config:{root_path:"/remote/data"},base_url:"https://device.example.test"};
 expect((await request(app()).post("/create").set("X-User-Id","alice").send({...definition,timeouts:{read:42}})).status).toBe(400);
 const created=await request(app()).post("/create").set("X-User-Id","alice").send(definition);expect(created.status).toBe(200);
 holder.db.prepare("UPDATE devices SET timeouts=? WHERE id=?").run('{"read":42}',created.body.id);
 const updated=await request(app()).post("/update").set("X-User-Id","alice").send({id:created.body.id,name:"Renamed"});expect(updated.status).toBe(200);
 expect(holder.db.prepare("SELECT timeouts FROM devices WHERE id=?").get(created.body.id)).toEqual({timeouts:'{"read":42}'});
 const before=holder.db.prepare("SELECT * FROM devices WHERE id=?").get(created.body.id);
 expect((await request(app()).post("/update").set("X-User-Id","alice").send({id:created.body.id,timeouts:{read:1}})).status).toBe(400);
 expect(holder.db.prepare("SELECT * FROM devices WHERE id=?").get(created.body.id)).toEqual(before);
 const list=await request(app()).get("/").set("X-User-Id","alice");expect(list.body.items.find((item:{id:string})=>item.id===created.body.id)).not.toHaveProperty("timeouts");
 expect(requireDeviceForEngine("timeout-device","alice").endpoints).not.toHaveProperty("timeouts");
});

it("current device writes reject unmappable headers and can explicitly repair a legacy stored map",async()=>{
 const base={device_id:"headers",name:"HTTP",type:"http",config:{root_path:"/remote/data"},base_url:"https://device.example.test"};
 const rejected=await request(app()).post("/create").set("X-User-Id","alice").send({...base,headers:{Authorization:"Bearer auth-fixture","X-Required-Tenant":"secret-tenant-fixture"}});
 expect(rejected.status).toBe(400);expect(rejected.body.code).toBe("DEVICE_UNSUPPORTED");expect(JSON.stringify(rejected.body)).not.toContain("secret-tenant-fixture");
 const created=await request(app()).post("/create").set("X-User-Id","alice").send({...base,headers:{authorization:"raw-fixture","Content-Type":"application/json"}});expect(created.status).toBe(200);
 holder.db.prepare("UPDATE devices SET headers=? WHERE id=?").run(JSON.stringify({Authorization:"Bearer preserved-auth","X-Required-Tenant":"secret-old-tenant"}),created.body.id);
 const before=holder.db.prepare("SELECT * FROM devices WHERE id=?").get(created.body.id);
 const wrongType=await request(app()).post("/update").set("X-User-Id","alice").send({id:created.body.id,headers:{Authorization:"Bearer replacement","Content-Type":"text/plain"}});expect(wrongType.status).toBe(400);expect(wrongType.body.code).toBe("DEVICE_UNSUPPORTED");expect(JSON.stringify(wrongType.body)).not.toContain("replacement");
 const edited=await request(app()).post("/update").set("X-User-Id","alice").send({id:created.body.id,name:"Rename"});expect(edited.status).toBe(400);expect(edited.body.code).toBe("DEVICE_UNSUPPORTED");expect(holder.db.prepare("SELECT * FROM devices WHERE id=?").get(created.body.id)).toEqual(before);
 const repaired=await request(app()).post("/update").set("X-User-Id","alice").send({id:created.body.id,headers:{Authorization:"Bearer replacement"}});
 expect(repaired.status).toBe(200);
 expect(credential("headers", "alice")).toBe("replacement");
});


it.each([undefined, {}, { root_path: "" }, { root_path: "relative" }, { root_path: "~/data" }])("rejects missing or invalid HTTP roots %j before persistence", async (config) => {
  const response = await request(app()).post("/create").set("X-User-Id", "alice").send({
    device_id: "missing-http-root", name: "Remote", type: "http", base_url: "https://device.example", config,
  });
  expect(response.status).toBe(400);
  expect(response.body.error).toMatch(/root_path/);
  expect(holder.db.prepare("SELECT COUNT(*) AS n FROM devices").get()).toEqual({ n: 0 });
});
