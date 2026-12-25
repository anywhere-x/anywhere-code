/** Device availability at the write boundaries: which Engine a session or project acts for decides whether a device may be used. */
import { generateKeyPairSync } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { productConfig } from "../config";
import { EngineConnectionStore } from "../db/engine-connections";
import { SCHEMA_SQL } from "../db/schema";
import { authMiddleware } from "../middleware/auth";
import { authService, AuthUnauthorizedError } from "../services/auth-service";
import { engineBackendServices, installEngineBackendServicesForTests } from "../services/engine/backend-context";
import { EngineContextResolver } from "../services/engine/context";
import { EngineCredentialVault } from "../services/engine/credential-vault";
import { unsupportedEngineIdentitySDK } from "../services/engine/identity";
import { withEngineRequest } from "../services/engine/request-context";
import { ScopedEngineClients } from "../services/engine/scoped-clients";
import { ScopedTransportKeyCache } from "../services/engine/scoped-seal";
import { createProjectsRouter } from "./projects";

const fixture = vi.hoisted(() => ({ db: null as unknown as Database.Database }));
vi.mock("../db", () => ({ getDb: () => fixture.db }));

const transportKey = generateKeyPairSync("rsa", { modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" }, privateKeyEncoding: { type: "pkcs8", format: "pem" } });
const source = { engine_url: "https://source-engine.invalid", product_id: "source-product", endpoint: `dep_${"A".repeat(43)}` };
let root: string, previousRoot: string, previousAuth: boolean;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "device-availability-routes-"));
  previousRoot = productConfig.dataRoot; previousAuth = productConfig.auth.authEnabled;
  productConfig.dataRoot = root; productConfig.auth.authEnabled = true;
  fixture.db = new Database(":memory:"); fixture.db.pragma("foreign_keys=ON"); fixture.db.exec(SCHEMA_SQL);
  vi.spyOn(authService, "requireUser").mockImplementation(async headers => {
    const userId = /^Bearer fixture-(alice)$/.exec(headers.authorization ?? "")?.[1];
    if (!userId) throw new AuthUnauthorizedError("Fixture authentication is required");
    return { userId, username: userId, displayName: userId, createTime: 0 };
  });
});
afterEach(() => {
  installEngineBackendServicesForTests(undefined); vi.restoreAllMocks(); fixture.db.close();
  productConfig.dataRoot = previousRoot; productConfig.auth.authEnabled = previousAuth;
  fs.rmSync(root, { recursive: true, force: true });
});

function setup() {
  const vault = new EngineCredentialVault(fixture.db, root);
  const store = new EngineConnectionStore(fixture.db, vault);
  const resolver = new EngineContextResolver(store);
  const sdk = { ...unsupportedEngineIdentitySDK,
    discover: vi.fn(async () => ({ engine_api_version: "1", transport_key_revision: "fixture-key-revision",
      public_key_pem: transportKey.publicKey, algorithm: "rsa-oaep-sha256+aes-256-gcm" })) };
  const services = { store, resolver, vault, clients: new ScopedEngineClients(sdk, vault, c => resolver.assertCurrent(c)),
    keys: new ScopedTransportKeyCache(sdk, c => resolver.assertCurrent(c)) } as ReturnType<typeof engineBackendServices>;
  installEngineBackendServicesForTests(services);
  const engineServices = vi.fn(() => services);
  const app = express().use(express.json(), authMiddleware()).use("/api/projects", createProjectsRouter());
  /**
   * `sharing` is configuration sharing; `localDevice` is whether this computer acts as a device for the Engine.
   * They are independent grants. Device access is on by default, so a test that withholds it must say so.
   */
  const connection = (id: string, endpoint: string, product: string,
    { sharing = true, localDevice = true, kind = "manual_remote" as "manual_remote" | "builtin_local" } = {}) => {
    const created = store.create({ owner_user_id: "alice", name: id, kind, endpoint, product_id: product, product_auth_version: "1", product_key_version: "1",
      engine_api_version: "1", client_sdk_version: "0.4.0", endpoint_policy: "verified_https", principal_scope: "backend_service",
      engine_subject: "alice", transport_key_revision: "fixture-key-revision", private_key_pem: transportKey.privateKey }, id, sharing);
    if (!localDevice) store.setLocalDeviceAllowed("alice", created.connection_id, created.connection_revision, false);
    return id;
  };
  const principal = { owner_user_id: "alice", authentication_mode: "authenticated_user" as const, principal_epoch: "1" };
  const context = (connectionId: string) => resolver.resolveForNewSession(principal,
    { connection_id: connectionId, window_id: "test", selection_revision: "1", request_id: "test" });
  /** Run a workspace projection inside a request bound to one connection, as every session write path does. */
  const project = async <T>(connectionId: string, work: () => Promise<T>): Promise<T> =>
    withEngineRequest({ principal, context: context(connectionId), sessions: new Map(), clients: services.clients,
      keys: services.keys, store, pendingBindings: new Map(), unavailableSessions: new Map() }, work);
  return { app, connection, project, engineServices };
}

/** A device the session's Engine never registered is answered exactly like a deleted one. */
const NOT_REGISTERED = { code: "DEVICE_NOT_AVAILABLE", status: 400 };

/**
 * Assert that workspace projection did not stop at the availability check. Later stages seal credentials and
 * open transports, which this suite does not build; they may fail for their own reasons, and that is fine here.
 */
async function expectNotRefusedByAvailability(promise: Promise<unknown>): Promise<void> {
  const outcome = await promise.then(value => ({ ok: true as const, value }), (error: { code?: unknown }) => ({ ok: false as const, code: error?.code }));
  if (outcome.ok) return;
  expect(outcome.code, "projection stopped at the availability check").not.toBe(NOT_REGISTERED.code);
}

/** Write one WebSocket device row into the owner's catalogue; its token is sealed for the issuing Engine's target. */
function addWsDevice(ws = source) {
  const id = `dev_${Math.random().toString(36).slice(2, 10)}`, device_id = `wsd_${Math.random().toString(36).slice(2, 10)}`;
  const sealed = new EngineCredentialVault(fixture.db, root).sealWsDeviceToken({ ownerUserId: "alice", rowId: id, target: ws }, "fixture-token");
  fixture.db.prepare(`INSERT INTO devices (id,owner_user_id,device_id,name,type,base_url,headers,config,enabled,sandbox_enabled,created_at,updated_at)
    VALUES (?, 'alice', ?, 'Remote device', 'ws', NULL, ?, ?, 1, 1, 'now', 'now')`)
    .run(id, device_id, sealed, JSON.stringify({ root_path: "/srv/device", ws }));
  return device_id;
}

describe("working directories projected for one Engine connection", () => {
  it("treats a WebSocket device as existing only for the Engine whose product issued it", async () => {
    const { connection, project } = setup();
    const sourceId = connection("remote-a", source.engine_url, source.product_id);
    connection("remote-b", "https://other-engine.invalid", "other-product");
    const deviceId = addWsDevice();
    const specs = [{ device_id: deviceId, path: "/srv/device/project" }];
    const build = () => import("./_sessionHelpers").then(m => m.buildEngineWorkspaces(specs, "", "alice", { refuseUnavailable: true }));

    // Another Engine never received this device's endpoint: it has no address there, like a deleted device.
    await expect(project("remote-b", build)).rejects.toMatchObject(NOT_REGISTERED);
    await expectNotRefusedByAvailability(project(sourceId, build));
  });

  it("treats the local machine as absent from a remote Engine this computer is not connected to", async () => {
    const { connection, project } = setup();
    const closed = connection("remote-closed", "https://closed.invalid", "closed-product", { localDevice: false });
    // Configuration shared but this computer not connected: sharing data is not sharing the device.
    const sharingOnly = connection("remote-config-only", "https://config-only.invalid", "config-product", { sharing: true, localDevice: false });
    // Configuration withheld but this computer connected: the device is still available.
    const deviceOnly = connection("remote-device-only", "https://device-only.invalid", "device-product", { sharing: false, localDevice: true });
    const open = connection("remote-open", "https://open.invalid", "open-product");
    connection("builtin", "http://127.0.0.1:1", "local-product", { kind: "builtin_local" });
    const specs = [{ device_id: "local", path: "/Users/me/project" }];
    const build = () => import("./_sessionHelpers").then(m => m.buildEngineWorkspaces(specs, "", "alice", { refuseUnavailable: true }));

    // No channel is opened for an Engine this computer is not connected to, so it never registered this device.
    await expect(project(closed, build)).rejects.toMatchObject(NOT_REGISTERED);
    await expect(project(sharingOnly, build)).rejects.toMatchObject(NOT_REGISTERED);
    await expectNotRefusedByAvailability(project(open, build));
    await expectNotRefusedByAvailability(project(deviceOnly, build));
    await expectNotRefusedByAvailability(project("builtin", build));
  });

  it("projects a stored snapshot as recorded so an existing session stays openable after access is turned off", async () => {
    const { connection, project } = setup();
    const closed = connection("remote-closed", "https://closed.invalid", "closed-product", { sharing: false });
    const build = () => import("./_sessionHelpers").then(m => m.buildEngineWorkspaces([{ device_id: "local", path: "/Users/me/project" }], "", "alice"));
    await expectNotRefusedByAvailability(project(closed, build));
  });

  it("serves an HTTPS device from any connection, including one without device access", async () => {
    const { connection, project } = setup();
    const closed = connection("remote-closed", "https://closed.invalid", "closed-product", { sharing: false });
    const id = "dev_https_1";
    fixture.db.prepare(`INSERT INTO devices (id,owner_user_id,device_id,name,type,base_url,headers,config,enabled,sandbox_enabled,created_at,updated_at)
      VALUES (?, 'alice', 'https-device', 'Installed over SSH', 'http', 'https://device.invalid', '{}', '{"root_path":"/srv"}', 1, 1, 'now', 'now')`).run(id);
    const build = () => import("./_sessionHelpers").then(m => m.buildEngineWorkspaces([{ device_id: "https-device", path: "/srv/project" }], "", "alice", { refuseUnavailable: true }));
    await expectNotRefusedByAvailability(project(closed, build));
  });
});

describe("project directories", () => {
  const post = (app: express.Express, connection_id: string, body: object) =>
    request(app).post("/api/projects").query({ connection_id }).set("Authorization", "Bearer fixture-alice").send(body);

  it("records the local machine for a remote connection without device access: access can be turned on later", async () => {
    const { app, connection } = setup();
    const closed = connection("remote-closed", "https://closed.invalid", "closed-product", { sharing: false });
    const created = await post(app, closed, { title: "Later", workspaces: [{ device_id: "local", path: "/Users/me/project" }]}).expect(200);
    expect(created.body.workspaces).toEqual([expect.objectContaining({ device_id: "local", path: "/Users/me/project" })]);
  });

  it("stores references to both Engines' WS devices and the same local device, validating each at session use", async () => {
    const { app, connection, project } = setup();
    const a = connection("remote-a", source.engine_url, source.product_id);
    const other = { ...source, engine_url: "https://other-engine.invalid", product_id: "other-product" };
    const b = connection("remote-b", other.engine_url, other.product_id);
    const specs = [addWsDevice(), addWsDevice(other), "local"].map((device_id, index) => ({ device_id, path: `/srv/project-${index}` }));
    const { body: created } = await post(app, a, { workspaces: specs }).expect(200);
    expect(created.workspaces).toMatchObject(specs);
    const build = (index: number) => () => import("./_sessionHelpers").then(m =>
      m.buildEngineWorkspaces([created.workspaces[index]], "", "alice", { refuseUnavailable: true }));
    await expect(project(a, build(1))).rejects.toMatchObject(NOT_REGISTERED);
    await expect(project(b, build(0))).rejects.toMatchObject(NOT_REGISTERED);
    await expectNotRefusedByAvailability(project(a, build(0)));
    await expectNotRefusedByAvailability(project(b, build(1)));
    await expectNotRefusedByAvailability(project(a, build(2)));
    await expectNotRefusedByAvailability(project(b, build(2)));
  });

  it("accepts a WebSocket device for the Engine that issued it", async () => {
    const { app, connection } = setup();
    const mine = connection("remote-a", source.engine_url, source.product_id);
    const deviceId = addWsDevice();
    const created = await post(app, mine, { workspaces: [{ device_id: deviceId, path: "/srv/device/project" }]}).expect(200);
    expect(created.body.workspaces[0].device_id).toBe(deviceId);
  });
});
