import Database from "better-sqlite3";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "../db/schema";

const fixture = vi.hoisted(() => ({
  db: null as unknown as Database.Database,
  productConnect: vi.fn(), probe: vi.fn(),
  uidBytes: vi.fn<() => Buffer | undefined>(),
}));
vi.mock("node:crypto", async (importOriginal) => {
  const crypto = await importOriginal<typeof import("node:crypto")>();
  return {
    ...crypto,
    randomBytes: (size: number, callback?: Parameters<typeof crypto.randomBytes>[1]) => callback
      ? crypto.randomBytes(size, callback)
      : (size === 9 ? fixture.uidBytes() : undefined) ?? crypto.randomBytes(size),
  };
});
vi.mock("../db", () => ({ getDb: () => fixture.db }));
vi.mock("../services/ssh-device-host", () => ({
  sshDevicesAvailable: () => true,
  assertSshDeviceHost: () => { throw new Error("Legacy catalogue operations must not request SSH management"); },
}));
vi.mock("../services/device-runtime-client", () => ({ connectProductDevice: fixture.productConnect }));
vi.mock("../services/ssh-device-transport", async (importOriginal) => ({
  ...await importOriginal<typeof import("../services/ssh-device-transport")>(),
  probeSshHostFingerprint: fixture.probe,
}));

import { productConfig } from "../config";
import type { AuthenticatedRequest } from "../middleware/auth";
import { requireDeviceForEngine, resolveDeviceForEngine } from "../services/device-resolver";
import { createDeviceRoutes } from "./devices";
import { createEngineSessionContextMiddleware } from "./engine-session-context";

const engineServices = vi.fn((): never => { throw new Error("The engine is unavailable"); });
function deviceApp(deviceContext = createEngineSessionContextMiddleware(engineServices)) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    (req as AuthenticatedRequest).authUserId = req.get("X-Fixture-Authenticated-User");
    next();
  });
  app.use("/api/devices", createDeviceRoutes(deviceContext));
  return app;
}
const app = deviceApp();
const address = { host: "fixture.example", port: 2222, username: "fixture-user" };
const pin = `SHA256:${"A".repeat(43)}`;
const draft = { name: "HTTP device", type: "http", base_url: "https://fixture.example", config: { root_path: "/srv/data" } };
const legacy = { name: "SSH device", type: "ssh", device_id: "remote", config: { root_path: "~/.anywhere" }, ssh: address };
const storedCredential = JSON.stringify({ version: 2, nonce: "fixture-nonce", ciphertext: "fixture-ciphertext", tag: "fixture-tag" });
const post = (route: string, body: object, owner = "alice") =>
  request(app).post(`/api/devices${route}`).set("X-Fixture-Authenticated-User", owner).send(body);
const get = (owner = "alice") => request(app).get("/api/devices").set("X-Fixture-Authenticated-User", owner);

function insertLegacyDevice(enabled = true): string {
  const id = "legacy-ssh-row";
  fixture.db.prepare(`INSERT INTO devices (id, owner_user_id, device_id, name, type, config, headers, enabled, created_at, updated_at)
    VALUES (?, 'alice', ?, ?, 'ssh', ?, ?, ?, '2026-11-29', '2026-11-29')`)
    .run(id, legacy.device_id, legacy.name, JSON.stringify({ ...legacy.config, ssh: { ...address, host_key_fingerprint: pin } }),
      storedCredential, Number(enabled));
  return id;
}

function savedRow(id: string): unknown {
  return fixture.db.prepare("SELECT * FROM devices WHERE id=?").get(id);
}

let previousAuthEnabled: boolean;
beforeEach(() => {
  fixture.db = new Database(":memory:");
  fixture.db.exec(SCHEMA_SQL);
  previousAuthEnabled = productConfig.auth.authEnabled;
  productConfig.auth.authEnabled = true;
  vi.resetAllMocks();
});
afterEach(() => {
  fixture.db.close();
  productConfig.auth.authEnabled = previousAuthEnabled;
});

describe("device catalogue ID allocation", () => {
  it("allocates and persists short IDs only for authenticated owners, without connecting a Runtime", async () => {
    const unverified = await request(app).post("/api/devices/create").set("X-User-Id", "alice").send(draft);
    expect(unverified.status).toBe(401);
    expect(fixture.uidBytes).not.toHaveBeenCalled();

    const first = await post("/create", { ...draft, owner_user_id: "bob" });
    const second = await post("/create", draft, "bob");
    for (const result of [first, second]) {
      expect(result.status).toBe(200);
      expect(result.body).toEqual({ id: expect.any(String), device_id: expect.stringMatching(/^[A-Za-z0-9_-]{12}$/), created: true });
      expect(result.body.id).not.toBe(result.body.device_id);
    }
    expect(first.body.device_id).not.toBe(second.body.device_id);
    expect((await get("alice")).body.items).toContainEqual(expect.objectContaining({ id: first.body.id, device_id: first.body.device_id }));
    expect((await get("bob")).body.items).not.toContainEqual(expect.objectContaining({ device_id: first.body.device_id }));
    expect(resolveDeviceForEngine(first.body.device_id, "bob")).toBeNull();
    expect((await post("/update", { id: first.body.id, device_id: first.body.device_id, name: "Not Bob's device" }, "bob")).status).toBe(404);
    expect(engineServices).not.toHaveBeenCalled();
    expect(fixture.productConnect).not.toHaveBeenCalled();
    expect(fixture.probe).not.toHaveBeenCalled();
  });

  it("retries deployment and cross-owner catalogue collisions without replacing the occupied ID", async () => {
    const reserved = Buffer.alloc(9, 1), occupied = Buffer.alloc(9, 2), available = Buffer.alloc(9, 255);
    const deploymentId = reserved.toString("base64url"), occupiedId = occupied.toString("base64url");
    const previous = productConfig.deviceInstances;
    productConfig.deviceInstances = [{ device_id: deploymentId, name: "Deployed", type: "local", config: { root_path: "/fixture" } }];
    try {
      const original = await post("/create", { ...draft, device_id: occupiedId });
      expect(original.status).toBe(200);
      const duplicate = await post("/create", { ...draft, device_id: occupiedId }, "bob");
      expect(duplicate.status).toBe(409);
      expect(duplicate.body.code).toBe("DEVICE_ID_EXISTS");
      expect(fixture.uidBytes).not.toHaveBeenCalled();

      fixture.uidBytes.mockReturnValueOnce(reserved).mockReturnValueOnce(occupied).mockReturnValueOnce(available);
      const created = await post("/create", draft, "bob");
      expect(created.status).toBe(200);
      expect(created.body.device_id).toBe(available.toString("base64url"));
      expect(fixture.uidBytes).toHaveBeenCalledTimes(3);
      expect((await get()).body.items).toContainEqual(expect.objectContaining({ id: original.body.id, device_id: occupiedId }));
      expect((await get("bob")).body.items).toContainEqual(expect.objectContaining({ device_id: deploymentId, managed_by: "deployment" }));
      expect(resolveDeviceForEngine(occupiedId, "bob")).toBeNull();
      expect(fixture.db.prepare("SELECT count(*) AS count FROM devices").get()).toEqual({ count: 2 });
    } finally {
      productConfig.deviceInstances = previous;
    }
  });

  it("returns a retryable failure without inserting a device if every candidate collides", async () => {
    const occupied = Buffer.alloc(9, 3);
    expect((await post("/create", { ...draft, device_id: occupied.toString("base64url") })).status).toBe(200);
    fixture.uidBytes.mockReturnValue(occupied);
    const failed = await post("/create", draft, "bob");
    expect(failed.status).toBe(503);
    expect(failed.body).toMatchObject({ code: "DEVICE_ID_ALLOCATION_FAILED", retryable: true });
    expect(fixture.uidBytes).toHaveBeenCalledTimes(5);
    expect(fixture.db.prepare("SELECT count(*) AS count FROM devices").get()).toEqual({ count: 1 });
  });

  it("preserves a legacy explicit ID and its saved workspace strings while keeping existing ID validation", async () => {
    const legacyId = "device-12ecb246-10f1-4b56-9324-9f89b2c8e45d";
    const created = await post("/create", { ...draft, device_id: legacyId });
    expect(created.status).toBe(200);
    expect(created.body.device_id).toBe(legacyId);
    const workspaceId = "ws-legacyPath01";
    const workspaces = JSON.stringify([{ id: workspaceId, device_id: legacyId, name: "", path: `/srv/data/workspaces/${workspaceId}` }]);
    fixture.db.prepare(`INSERT INTO sessions (id,agent_id,owner_user_id,created_at,updated_at,workspaces,active_workspace_id)
      VALUES ('legacy-session','fixture-agent','alice','2026-01-01','2026-01-01',?,?)`).run(workspaces, workspaceId);

    for (const device_id of ["", null, 42]) {
      const invalid = await post("/create", { ...draft, device_id });
      expect(invalid.status).toBe(400);
      expect(invalid.body.code).toBe("DEVICE_FIELDS_REQUIRED");
    }
    const builtin = await post("/create", { ...draft, device_id: "local" });
    expect(builtin.status).toBe(409);
    expect(builtin.body.code).toBe("DEVICE_ID_EXISTS");
    expect(fixture.uidBytes).not.toHaveBeenCalled();
    const automatic = await post("/create", draft);
    expect(automatic.status).toBe(200);
    const renamed = await post("/update", { id: created.body.id, device_id: automatic.body.device_id });
    expect(renamed.status).toBe(400);
    expect(renamed.body.code).toBe("DEVICE_ID_IMMUTABLE");
    expect((await get()).body.items).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "builtin:local", device_id: "local" }),
      expect.objectContaining({ id: created.body.id, device_id: legacyId }),
    ]));
    expect(requireDeviceForEngine(legacyId, "alice").device_id).toBe(legacyId);
    expect(fixture.db.prepare("SELECT workspaces, active_workspace_id FROM sessions WHERE id='legacy-session'").get())
      .toEqual({ workspaces, active_workspace_id: workspaceId });
  });
});

describe("retired SSH catalogue records", () => {
  it("shows only the owner's unavailable record and preserves the stored row", async () => {
    const id = insertLegacyDevice();
    const stored = savedRow(id);
    for (const response of [await get().expect(200), await post("/list", {}).expect(200)]) {
      const item = (response.body.items ?? response.body.devices).find((row: { id: string }) => row.id === id);
      expect(item).toMatchObject({ id, device_id: legacy.device_id, type: "ssh", enabled: false });
      expect(item).not.toHaveProperty("ssh");
      expect(item).not.toHaveProperty("ssh_password_saved");
      expect(response.text).not.toContain(pin);
      expect(response.text).not.toContain("fixture-ciphertext");
    }
    expect((await get("bob").expect(200)).body.items).not.toContainEqual(expect.objectContaining({ id }));
    expect((await get().expect(200)).body.ssh_devices_available).toBe(true);
    expect(savedRow(id)).toEqual(stored);
    expect((await post("/status", {})).body.code).toBe("ENGINE_CONTEXT_REQUIRED");
    expect(engineServices).toHaveBeenCalledOnce();
  });

  it("reports an owned legacy row offline without probing it", async () => {
    insertLegacyDevice();
    const scoped = deviceApp((_req, _res, next) => next());
    const status = (owner: string) => request(scoped).post("/api/devices/status")
      .set("X-Fixture-Authenticated-User", owner).send({ device_id: legacy.device_id });
    expect((await status("alice").expect(200)).body.devices).toEqual([
      { device_id: legacy.device_id, type: "ssh", online: false, error_code: "DEVICE_UNSUPPORTED" },
    ]);
    expect((await status("bob").expect(200)).body.devices).toEqual([]);
    expect(fixture.productConnect).not.toHaveBeenCalled();
    expect(fixture.probe).not.toHaveBeenCalled();
  });

  it("has no legacy connection, trust or credential endpoints", async () => {
    const id = insertLegacyDevice();
    const stored = savedRow(id);
    for (const route of ["/connect", "/install", "/disconnect", "/ssh-host/check", "/ssh-host/trust", "/check-host", "/trust-host", "/forget-password"]) {
      await post(route, { id, password: "unused", remember_password: true }).expect(404);
    }
    expect(savedRow(id)).toEqual(stored);
    expect(fixture.productConnect).not.toHaveBeenCalled();
    expect(fixture.probe).not.toHaveBeenCalled();
  });

  it("blocks legacy edits, conversions and tests before touching settings or a Runtime", async () => {
    const id = insertLegacyDevice();
    const stored = savedRow(id);
    const actions = [
      ["/update", { id, name: "renamed", enabled: false }],
      ["/update", { id, ...draft }],
      ["/update", { id, ssh: address, password: "unused" }],
      ["/sandbox", { device_id: legacy.device_id, sandbox_enabled: true }],
      ["/directory-permissions", { device_id: legacy.device_id, write: ["/work"], deny: [] }],
      ["/test", { id }],
    ] as const;
    for (const [route, input] of actions) {
      const result = await post(route, input).expect(409);
      expect(result.body).toMatchObject({ code: "DEVICE_UNSUPPORTED", retryable: false });
    }
    await post("/update", { id, ...draft }, "bob").expect(404);
    await post("/test", { id }, "bob").expect(404);
    expect(savedRow(id)).toEqual(stored);
    expect(engineServices).not.toHaveBeenCalled();
    expect(fixture.productConnect).not.toHaveBeenCalled();
    expect(fixture.probe).not.toHaveBeenCalled();
  });

  it("allows only the owner to delete an existing legacy row through the generic route", async () => {
    const id = insertLegacyDevice(false);
    await request(app).post("/API/DEVICES/delete").set("X-User-Id", "alice").send({ id }).expect(401);
    await request(app).post("/api/devices/delete").set("X-Fixture-Authenticated-User", "bob")
      .set("X-User-Id", "alice").send({ id }).expect(404);
    expect(savedRow(id)).toBeDefined();
    expect((await post("/delete", { id }).expect(200)).body).toEqual({ id, deleted: true });
    expect(savedRow(id)).toBeUndefined();
    productConfig.auth.authEnabled = false;
    await request(app).get("/api/devices").set("X-User-Id", "not-the-profile-fixture").expect(403);
    expect(engineServices).not.toHaveBeenCalled();
    expect(fixture.productConnect).not.toHaveBeenCalled();
    expect(fixture.probe).not.toHaveBeenCalled();
  });

  it("rejects new SSH catalogue records and SSH settings on ordinary devices", async () => {
    expect((await post("/create", legacy).expect(400)).body.code).toBe("DEVICE_TYPE_UNKNOWN");
    await post("/create", { ...draft, password: "unused" }).expect(400);
    await post("/create", { ...draft, ssh: address }).expect(400);
    expect(fixture.db.prepare("SELECT count(*) AS count FROM devices").get()).toEqual({ count: 0 });
    const http = await post("/create", draft).expect(200);
    expect((await post("/update", { id: http.body.id, type: "ssh", ssh: address }).expect(400)).body.code).toBe("DEVICE_TYPE_UNKNOWN");
    expect((await get()).body.items).toContainEqual(expect.objectContaining({ id: http.body.id, type: "http", enabled: true }));
  });
});
