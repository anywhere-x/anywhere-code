import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import express from "express";
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";
import { productConfig } from "../config";
import { SCHEMA_SQL } from "../db/schema";
import { EngineConnectionStore } from "../db/engine-connections";
import { EngineCredentialVault } from "../services/engine/credential-vault";
import { createLocalDeviceRegistrationHandler } from "./local-device-registration";

vi.mock("../config", () => ({ productConfig: {
  auth: { authEnabled: true, defaultUserId: "alice" }, localDeviceDataRoot: "/fixture/local",
} }));
const cleanups: Array<() => void> = [];
afterEach(() => {
  productConfig.auth.authEnabled = true;
  for (const cleanup of cleanups.splice(0)) cleanup();
});

function setup() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-local-device-view-"));
  const db = new Database(":memory:");
  db.pragma("foreign_keys=ON");
  db.exec(SCHEMA_SQL);
  cleanups.push(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  const vault = new EngineCredentialVault(db, root);
  const store = new EngineConnectionStore(db, vault);
  const app = express();
  app.use(express.json(), (req, _res, next) => {
    Object.assign(req, { authUserId: req.get("x-test-authenticated-owner") });
    next();
  });
  const handler = createLocalDeviceRegistrationHandler(() => ({ store, vault }));
  app.post("/local-registration-credentials", handler);
  function create(owner: string, id: string, kind: "manual_remote" | "builtin_local" = "manual_remote", activate = true) {
    const endpoint = kind === "manual_remote" ? "https://fixture.invalid/base" : "http://127.0.0.1:8999";
    const c = store.create({ owner_user_id: owner, name: id, kind, endpoint, endpoint_policy: kind === "manual_remote" ? "verified_https" : "trusted_host_loopback",
      product_id: "p", product_auth_version: "1", product_key_version: "1", engine_api_version: "1", client_sdk_version: "1",
      principal_scope: "backend_service", engine_subject: owner, transport_key_revision: "1", private_key_pem: "FIXTURE-ENGINE-PRIVATE-KEY" }, id);
    return activate && kind === "manual_remote" ? store.setConfigurationSharing(owner, id, c.connection_revision, true) : c;
  }
  function read(owner: string, input: unknown) {
    return request(app).post("/local-registration-credentials").set("x-test-authenticated-owner", owner).send(input);
  }
  return { app, db, vault, store, create, read };
}

const endpoint = `dep_${"a".repeat(32)}`;
const binding = { ownerUserId: "alice", connectionId: "cloud", productId: "p", engineUrl: "https://fixture.invalid/base", deviceRef: "local" };

describe("explicit local WebSocket credentials view", () => {
  it("reads the configured owner registration only, without issuing or returning an engine credential", async () => {
    const { db, create, vault, read } = setup();
    create("alice", "cloud");
    const missing = await read("alice", { connection_id: "cloud" }).expect(404).expect("Cache-Control", "no-store");
    expect(missing.body.code).toBe("LOCAL_DEVICE_NOT_REGISTERED");
    expect(db.prepare("SELECT * FROM engine_reverse_devices").all()).toEqual([]);
    const staged = vault.reserveReverseDevice(binding);
    await read("alice", { connection_id: "cloud" }).expect(404);
    vault.saveReverseDeviceEndpoint(binding, staged.deviceId, endpoint);
    const found = await read("alice", { connection_id: "cloud" }).expect(200).expect("Cache-Control", "no-store");
    expect(found.body).toEqual({ connection_id: "cloud", engine_url: binding.engineUrl, product_id: "p", endpoint,
      root_path: "/fixture/local", device_token: staged.credential });
    expect(found.text).not.toContain("FIXTURE-ENGINE-PRIVATE-KEY");
    expect(db.prepare("SELECT COUNT(*) FROM engine_reverse_devices").pluck().get()).toBe(1);
  });

  it("blocks non-owner, non-remote, invalid, and revoked reads before opening a registration", async () => {
    const { app, store, create, vault, read } = setup();
    const cloud = create("alice", "cloud");
    create("alice", "builtin", "builtin_local");
    const readVault = vi.spyOn(vault, "readRegisteredReverseDevice");
    await request(app).post("/local-registration-credentials").send({ connection_id: "cloud" }).expect(401);
    await read("bob", { connection_id: "cloud" }).expect(404);
    await read("alice", { connection_id: "builtin" }).expect(404);
    await read("alice", { connection_id: "cloud", device_id: "other" }).expect(400);
    // Reading this computer's registration for an Engine is gated by device access, not by configuration
    // sharing: the two are independent grants. Withholding configuration alone does not withhold this computer.
    store.setConfigurationSharing("alice", "cloud", cloud.connection_revision, false);
    expect((await read("alice", { connection_id: "cloud" })).status).not.toBe(403);
    // That read was legitimate and did consult the registration. Reset the spy so the final assertion
    // states exactly one thing: a request refused for lack of device access never opens the registration.
    readVault.mockClear();
    const current = store.connection("alice", "cloud")!;
    store.setLocalDeviceAllowed("alice", "cloud", current.connection_revision, false);
    const denied = await read("alice", { connection_id: "cloud" }).expect(403);
    expect(denied.body.code).toBe("LOCAL_DEVICE_NOT_SHARED");
    expect(readVault).not.toHaveBeenCalled();
  });

  it("allows trusted local mode only through a loopback host and socket", async () => {
    const { app, create, vault } = setup();
    productConfig.auth.authEnabled = false;
    create("alice", "cloud");
    const { deviceId } = vault.reserveReverseDevice(binding);
    vault.saveReverseDeviceEndpoint(binding, deviceId, endpoint);
    const read = () => request(app).post("/local-registration-credentials").send({ connection_id: "cloud" });
    await read().expect(200);
    const denied = await read().set("Host", "192.0.2.100").expect(403);
    expect(denied.body.code).toBe("LOCAL_DEVICE_REGISTRATION_LOCAL_ONLY");
    await read().set("X-User-Id", "bob").expect(403);
  });
});
