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
import { ENGINE_PROBE_BATCH_LIMIT } from "../services/device-probe";
import { engineBackendServices, installEngineBackendServicesForTests } from "../services/engine/backend-context";
import { EngineContextResolver } from "../services/engine/context";
import { EngineCredentialVault } from "../services/engine/credential-vault";
import { unsupportedEngineIdentitySDK } from "../services/engine/identity";
import { ScopedEngineClients } from "../services/engine/scoped-clients";
import { ScopedTransportKeyCache } from "../services/engine/scoped-seal";
import { createDeviceRoutes } from "./devices";
import { createEngineSessionContextMiddleware } from "./engine-session-context";

const fixture = vi.hoisted(() => ({ db: null as unknown as Database.Database }));
vi.mock("../db", () => ({ getDb: () => fixture.db }));

const target = { engine_url: "https://source-engine.invalid/tenant", product_id: "source-product", endpoint: `dep_${"A".repeat(43)}` };
const token = "fixture-ws-token";
const draft = { type: "ws", name: "Source device", ws: target, device_token: token, config: { root_path: "/srv/device" } };
const transportKey = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  publicKeyEncoding: { type: "spki", format: "pem" },
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
});
let root: string;
let previousRoot: string;
let previousAuth: boolean;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "devices-ws-test-"));
  previousRoot = productConfig.dataRoot;
  previousAuth = productConfig.auth.authEnabled;
  productConfig.dataRoot = root;
  productConfig.auth.authEnabled = true;
  fixture.db = new Database(":memory:");
  fixture.db.pragma("foreign_keys=ON");
  fixture.db.exec(SCHEMA_SQL);
  vi.spyOn(authService, "requireUser").mockImplementation(async headers => {
    const userId = /^Bearer fixture-(alice|bob)$/.exec(headers.authorization ?? "")?.[1];
    if (!userId) throw new AuthUnauthorizedError("Fixture authentication is required");
    return { userId, username: userId, displayName: userId, createTime: 0 };
  });
});
afterEach(() => {
  installEngineBackendServicesForTests(undefined);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  fixture.db.close();
  productConfig.dataRoot = previousRoot;
  productConfig.auth.authEnabled = previousAuth;
  fs.rmSync(root, { recursive: true, force: true });
});

function setup() {
  const vault = new EngineCredentialVault(fixture.db, root);
  const store = new EngineConnectionStore(fixture.db, vault);
  const resolver = new EngineContextResolver(store);
  const sdk = {
    ...unsupportedEngineIdentitySDK,
    discover: vi.fn(async () => ({ engine_api_version: "1", transport_key_revision: "fixture-key-revision",
      public_key_pem: transportKey.publicKey, algorithm: "rsa-oaep-sha256+aes-256-gcm" })),
    signProductJwt: vi.fn(({ productId }: { productId: string }) => `fixture-engine-jwt-${productId}`),
  };
  const probe = vi.fn(async (_url: string, _init: RequestInit) => Response.json({
    reachable: true, protocol_version: 11, capabilities: { os: "linux" },
    system_info: { os: "windows", arch: "x86_64", shell: "powershell.exe" },
  }));
  const fetchStub = vi.fn<typeof fetch>(async (input, init) => {
    const url = String(input);
    if (url.endsWith("/v1/product-identity")) return new Response(null, { status: 401 });
    if (url === `${target.engine_url}/v1/devices/probe`) return probe(url, init ?? {});
    throw new Error("Unexpected outbound request in WS device fixture");
  });
  vi.stubGlobal("fetch", fetchStub);
  const clients = new ScopedEngineClients(sdk, vault, capture => resolver.assertCurrent(capture));
  const keys = new ScopedTransportKeyCache(sdk, capture => resolver.assertCurrent(capture));
  const services = { store, resolver, clients, keys, vault } as ReturnType<typeof engineBackendServices>;
  installEngineBackendServicesForTests(services);
  const engineServices = vi.fn(() => services);
  const app = express().use(express.json(), authMiddleware()).use("/api/devices",
    createDeviceRoutes(createEngineSessionContextMiddleware(engineServices)));
  const post = (route: string, body: object, owner = "alice") => request(app).post(`/api/devices${route}`)
    .set("Authorization", `Bearer fixture-${owner}`).send(body);
  const connection = (id: string, { owner = "alice", endpoint = target.engine_url, product = target.product_id, sharing = true } = {}) => {
    store.create({ owner_user_id: owner, name: id, kind: "manual_remote", endpoint, product_id: product,
      product_auth_version: "1", product_key_version: "1", engine_api_version: "1", client_sdk_version: "0.4.0", endpoint_policy: "verified_https",
      principal_scope: "backend_service", engine_subject: owner, transport_key_revision: "fixture-key-revision", private_key_pem: transportKey.privateKey }, id, sharing);
    return id;
  };
  const row = (id: string) => fixture.db.prepare<[string], { config: string; headers: string; base_url: string | null; device_id: string }>(
    "SELECT config,headers,base_url,device_id FROM devices WHERE id = ?",
  ).get(id)!;
  const create = async (changes: object = {}) => (await post("/create", { ...draft, ...changes }).expect(200)).body as { id: string; device_id: string };
  /** The embedded Engine's own connection: what every non-WS device is read through. */
  const builtin = (endpoint = "http://127.0.0.1:9010") => {
    store.create({ owner_user_id: "alice", name: "Embedded", kind: "builtin_local", endpoint, product_id: "builtin-product",
      product_auth_version: "1", product_key_version: "1", engine_api_version: "1", client_sdk_version: "0.4.0", endpoint_policy: "trusted_host_loopback",
      principal_scope: "backend_service", engine_subject: "alice", transport_key_revision: "fixture-key-revision", private_key_pem: transportKey.privateKey }, "builtin", false);
    return "builtin";
  };
  return { app, post, create, row, connection, builtin, engineServices, sdk, vault, store, probe, fetchStub };
}

describe("WS device catalogue routes", () => {
  it("creates offline with a short UID and exposes only the public target and token presence to its owner", async () => {
    const { app, post, create, row, engineServices, fetchStub, vault } = setup();
    const { id, device_id } = await create({ ws: { ...target, engine_url: `${target.engine_url}/` } });
    expect(device_id).toMatch(/^[A-Za-z0-9_-]{12}$/);
    expect(id).not.toBe(device_id);
    const stored = row(id);
    expect(stored).toMatchObject({ base_url: null, device_id });
    expect(JSON.parse(stored.config)).toEqual({ root_path: draft.config.root_path, ws: target });
    expect(stored.headers).not.toContain(token);
    expect(vault.openWsDeviceToken({ ownerUserId: "alice", rowId: id, target }, stored.headers)).toBe(token);

    const listing = await request(app).get("/api/devices").set("Authorization", "Bearer fixture-alice").expect(200);
    expect(listing.body.items).toContainEqual(expect.objectContaining({ id, device_id, type: "ws", ws: target,
      config: draft.config, device_token_configured: true }));
    expect(listing.text).not.toContain(token);
    const entry = (await post("/list", {}).expect(200)).body.devices.find((item: { id: string }) => item.id === id);
    expect(entry).not.toHaveProperty("headers");
    expect(entry).not.toHaveProperty("device_token");
    expect((await post("/list", {}, "bob").expect(200)).body.devices).not.toContainEqual(expect.objectContaining({ id }));
    expect((await post("/create", { ...draft, device_id }, "bob").expect(409)).body.code).toBe("DEVICE_ID_EXISTS");
    expect((await post("/update", { id, device_id: "replacement" }).expect(400)).body.code).toBe("DEVICE_ID_IMMUTABLE");
    expect(engineServices).not.toHaveBeenCalled();
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it("rejects missing or invalid token material and WS headers without inserting a row", async () => {
    const { post, engineServices } = setup();
    const { device_token: _token, ...withoutToken } = draft;
    expect((await post("/create", withoutToken).expect(400)).body.code).toBe("WS_DEVICE_TOKEN_REQUIRED");
    expect((await post("/create", { ...draft, device_token: null }).expect(400)).body.code).toBe("WS_DEVICE_TOKEN_INVALID");
    await post("/create", { ...withoutToken, headers: { Authorization: `Bearer ${token}` } }).expect(400);
    await post("/create", { ...draft, config: { ...draft.config, headers: {} } }).expect(400);
    await post("/create", { ...draft, ws: { ...target, endpoint: "https://arbitrary.invalid/" } }).expect(400);
    expect(fixture.db.prepare("SELECT COUNT(*) AS count FROM devices").get()).toEqual({ count: 0 });
    expect(engineServices).not.toHaveBeenCalled();
  });

  it("only retains a token for an unchanged normalized target, and never copies it into HTTP headers", async () => {
    const { post, create, row, vault, engineServices } = setup();
    const { id, device_id } = await create();
    const initial = row(id);
    await post("/update", { id, device_id, ws: { ...target, engine_url: `${target.engine_url}/` }, config: { root_path: "/new/root" } }).expect(200);
    expect(row(id).headers).toBe(initial.headers);
    const preserved = row(id);
    await post("/update", { id, headers: {} }).expect(400);
    await post("/update", { id, name: "Forbidden change" }, "bob").expect(404);
    for (const changed of [{ engine_url: "https://another-engine.invalid" }, { product_id: "other-product" }, { endpoint: `dep_${"B".repeat(43)}` }]) {
      const response = await post("/update", { id, ws: { ...target, ...changed } }).expect(400);
      expect(response.body.code).toBe("WS_DEVICE_TOKEN_REQUIRED");
      expect(row(id)).toEqual(preserved);
    }
    const next = { ...target, product_id: "other-product" };
    await post("/update", { id, ws: next, device_token: "fixture-rotated-token" }).expect(200);
    expect(vault.openWsDeviceToken({ ownerUserId: "alice", rowId: id, target: next }, row(id).headers)).toBe("fixture-rotated-token");
    await post("/update", { id, type: "http", base_url: "https://http-device.invalid", config: draft.config }).expect(200);
    expect(row(id).headers).toBe("{}");
    expect((await post("/update", { id, type: "ws", ws: next, config: draft.config }).expect(400)).body.code).toBe("WS_DEVICE_TOKEN_REQUIRED");
    expect(engineServices).not.toHaveBeenCalled();
  });

  it("saves owner-scoped directory presets offline and requires direct access to validate a new fixed directory", async () => {
    const { post, create, engineServices } = setup();
    const { id, device_id } = await create();
    const selection = { device_id, write: ["downloads"], deny: ["documents"] };
    await post("/directory-permissions", selection, "bob").expect(404);
    await post("/directory-permissions", selection).expect(200);
    expect((await post("/directory-permissions", { ...selection, write: ["/unverified/path"] }).expect(400)).body.code).toBe("DEVICE_UNSUPPORTED");
    expect((await post("/list", {}).expect(200)).body.devices).toContainEqual(expect.objectContaining({ id,
      directory_permissions: { write: selection.write, deny: selection.deny } }));
    expect(engineServices).not.toHaveBeenCalled();
  });
});

describe("WS status and test through captured Engine context", () => {
  it("requires both source address and product, explicit sharing and the connection owner before sealing or probing", async () => {
    const { post, create, connection, sdk, probe, fetchStub } = setup();
    const { id, device_id } = await create();
    const wrongUrl = connection("wrong-url", { endpoint: "https://another-engine.invalid/tenant" });
    const wrongProduct = connection("wrong-product", { product: "other-product" });
    const noConsent = connection("no-sharing", { sharing: false });
    const foreign = connection("foreign", { owner: "bob" });
    const source = connection("source");
    expect((await post("/test", { id }).expect(409)).body.code).toBe("ENGINE_CONTEXT_REQUIRED");
    expect((await post("/test", { id, connection_id: foreign }).expect(404)).body.code).toBe("ENGINE_CONNECTION_NOT_FOUND");
    await post("/test", { id, connection_id: source }, "bob").expect(404);
    expect((await post("/test", { id, connection_id: source, engine_url: "https://arbitrary.invalid" }).expect(400)).body.code)
      .toBe("ENGINE_CONTEXT_OVERRIDE_FORBIDDEN");
    expect((await post("/test", { id, connection_id: source, session_id: "forged-session" }).expect(400)).body.code)
      .toBe("ENGINE_CONTEXT_OVERRIDE_FORBIDDEN");
    for (const [connection_id, status, code] of [
      [wrongUrl, 409, "WS_DEVICE_ENGINE_MISMATCH"], [wrongProduct, 409, "WS_DEVICE_ENGINE_MISMATCH"],
      [noConsent, 403, "ENGINE_RESOURCE_SHARING_REQUIRED"],
    ] as const) {
      expect((await post("/test", { id, connection_id }).expect(status)).body.code).toBe(code);
    }
    // An explicit test names the device, so the Engine that was chosen answers for it: it says the device is not
    // its own, and that is a refusal, not a verdict about the device. The periodic status read is different —
    // see the next test: a view never judges a device that is not its own. For the one connection that does
    // issue this device but is not authorized to deliver configuration, the status read still says why.
    const withheld = await post("/status", { connection_id: noConsent }).expect(200);
    expect(withheld.body.devices).toContainEqual(expect.objectContaining({ device_id, type: "ws", online: false, direct: false, error_code: "ENGINE_RESOURCE_SHARING_REQUIRED" }));
    expect(sdk.discover).not.toHaveBeenCalled();
    expect(probe).not.toHaveBeenCalled();
    expect(fetchStub.mock.calls.every(([url]) => String(url).endsWith("/v1/product-identity"))).toBe(true);
  });

  it("reads each device from its own Engine's view and never judges a WS device from an Engine that did not issue it", async () => {
    const { post, create, connection, builtin, probe } = setup();
    const { device_id } = await create();
    connection("another", { endpoint: "https://another-engine.invalid/tenant" });
    const source = connection("source");

    // Another remote Engine's view: this device is simply not its business. It is left out, not called offline.
    const foreign = await post("/status", { connection_id: "another" }).expect(200);
    expect(foreign.body.devices).not.toContainEqual(expect.objectContaining({ device_id }));
    // The embedded Engine's view reads every other kind of device, and says nothing about this one.
    const embedded = await post("/status", { connection_id: builtin() }).expect(200);
    expect(embedded.body.devices).not.toContainEqual(expect.objectContaining({ device_id }));
    expect(embedded.body.devices).toContainEqual(expect.objectContaining({ device_id: "local", type: "local" }));
    expect(probe).not.toHaveBeenCalled();

    // The issuing Engine's view is the one that reaches the device.
    const own = await post("/status", { connection_id: source }).expect(200);
    expect(own.body.devices).toContainEqual(expect.objectContaining({ device_id, type: "ws", online: true, capabilities: { os: "linux" } }));
    expect(probe).toHaveBeenCalledOnce();
    expect(vi.mocked(probe).mock.calls[0][0]).toBe(`${target.engine_url}/v1/devices/probe`);
  });

  it("narrows a single-device read to the device's own view without judging it from elsewhere", async () => {
    const { post, create, connection, builtin, probe } = setup();
    const { device_id } = await create();
    const source = connection("source");
    builtin();
    const elsewhere = await post("/status", { connection_id: "builtin", device_id }).expect(200);
    expect(elsewhere.body.devices).toEqual([]);
    expect(probe).not.toHaveBeenCalled();
    const own = await post("/status", { connection_id: source, device_id }).expect(200);
    expect(own.body.devices).toEqual([expect.objectContaining({ device_id, type: "ws", online: true })]);
  });

  describe("one request naming a view per device", () => {
    it("reads several Engines' devices in one request, each answered by the Engine its entry names", async () => {
      const { post, create, connection, builtin, probe } = setup();
      const { device_id } = await create();
      connection("another", { endpoint: "https://another-engine.invalid/tenant" });
      const source = connection("source");
      const embedded = builtin();

      const response = await post("/status", { devices: [
        { device_id: "local", connection_id: embedded }, { device_id, connection_id: source },
      ] }).expect(200);
      expect(response.body.devices).toHaveLength(2);
      // The embedded Engine's view answers for the local machine. (This fixture only serves the remote Engine's
      // identity, so the Local declaration itself is read as an authentication failure; its shape is covered by
      // the plain status suite.) The remote Engine's view answers for its own WS device.
      expect(response.body.devices).toContainEqual(expect.objectContaining({ device_id: "local", type: "local", online: null,
        local_capability: expect.objectContaining({ state: expect.any(String) }) }));
      expect(response.body.devices).toContainEqual(expect.objectContaining({ device_id, type: "ws", online: true, capabilities: { os: "linux" } }));
      expect(probe).toHaveBeenCalledOnce();
      // The device was reached through its own Engine and no other.
      expect(vi.mocked(probe).mock.calls[0][0]).toBe(`${target.engine_url}/v1/devices/probe`);
      expect(new Headers(vi.mocked(probe).mock.calls[0][1].headers).get("authorization")).toBe(`Bearer fixture-engine-jwt-${target.product_id}`);
    });

    it("refuses a WebSocket device from any Engine but its own, entry by entry, and still answers the rest", async () => {
      const { post, create, connection, builtin, probe } = setup();
      const { device_id } = await create();
      connection("another", { endpoint: "https://another-engine.invalid/tenant" });
      const embedded = builtin();

      const response = await post("/status", { devices: [
        { device_id, connection_id: "another" }, { device_id: "local", connection_id: embedded },
      ] }).expect(200);
      expect(response.body.devices).toContainEqual(expect.objectContaining({ device_id, type: "ws", online: false, direct: false,
        error_code: "WS_DEVICE_ENGINE_MISMATCH" }));
      expect(response.body.devices).toContainEqual(expect.objectContaining({ device_id: "local", type: "local" }));
      // Nothing was asked of any Engine: the mismatch is a fact about the request, not about the device.
      expect(probe).not.toHaveBeenCalled();
    });

    it("answers a device once, from the first entry that may answer for it, and ignores a wrong later entry", async () => {
      const { post, create, connection, probe } = setup();
      const { device_id } = await create();
      const source = connection("source");
      connection("another", { endpoint: "https://another-engine.invalid/tenant" });
      const response = await post("/status", { devices: [
        { device_id, connection_id: source }, { device_id, connection_id: "another" },
      ] }).expect(200);
      expect(response.body.devices).toEqual([expect.objectContaining({ device_id, type: "ws", online: true })]);
      expect(probe).toHaveBeenCalledOnce();
    });

    it("refuses only the entries that named an Engine this account may not use, or a device it does not hold", async () => {
      const { post, create, connection, builtin, probe } = setup();
      const { device_id } = await create();
      const source = connection("source");
      const embedded = builtin();
      connection("bobs", { owner: "bob" });
      const response = await post("/status", { devices: [
        { device_id: "local", connection_id: "bobs" },
        { device_id: "missing-device", connection_id: embedded },
        { device_id, connection_id: source },
      ] }).expect(200);
      const code = (item: { device_id: string }) => (response.body.devices as Array<{ device_id: string; error_code?: string }>)
        .find(entry => entry.device_id === item.device_id)?.error_code ?? "ok";
      expect(code({ device_id: "local" })).toBe("ENGINE_CONNECTION_NOT_FOUND");
      expect(code({ device_id: "missing-device" })).toBe("DEVICE_NOT_FOUND");
      expect(code({ device_id })).toBe("ok");
      expect(response.body.devices).toHaveLength(3);
      expect(probe).toHaveBeenCalledOnce();
      // Another account's Engine is not described beyond the refusal itself.
      expect(response.text).not.toContain("bobs");
    });

    it("rejects a malformed view list as a whole, before asking any Engine", async () => {
      const { post, connection, probe } = setup();
      connection("source");
      // A body that is not a list of views, or carries anything else, is refused as a whole.
      for (const devices of [[], "local", {}]) {
        expect((await post("/status", { devices }).expect(400)).body.code).toBe("ENGINE_CONTEXT_OVERRIDE_FORBIDDEN");
      }
      expect((await post("/status", { devices: [{ device_id: "local", connection_id: "source" }], engine_url: "https://x.invalid" }).expect(400)).body.code)
        .toBe("ENGINE_CONTEXT_OVERRIDE_FORBIDDEN");
      // A list whose entries do not each name exactly a device and an Engine is refused entry by name.
      for (const devices of [[{ device_id: "local" }], [{ device_id: "local", connection_id: "" }],
        [{ device_id: "local", connection_id: "source", engine_url: "https://arbitrary.invalid" }], [null]]) {
        expect((await post("/status", { devices }).expect(400)).body.code).toBe("ENGINE_SELECTION_REQUIRED");
      }
      expect((await post("/status", { devices: [{ device_id: "local", connection_id: "source" }], session_id: "forged" }).expect(400)).body.code)
        .toBe("ENGINE_CONTEXT_OVERRIDE_FORBIDDEN");
      expect(probe).not.toHaveBeenCalled();
    });
  });

  it("tests and reports the saved WS device through the SDK with only a sealed token sent to its trusted source", async () => {
    const { post, create, connection, sdk, probe } = setup();
    const { id, device_id } = await create();
    const connection_id = connection("source");
    const status = await post("/status", { connection_id }).expect(200);
    const verdict = status.body.devices.find((item: { device_id: string }) => item.device_id === device_id);
    expect(verdict).toMatchObject({ device_id, type: "ws", online: true, direct: false,
      root_path: draft.config.root_path, capabilities: { os: "linux" } });
    expect(verdict).not.toHaveProperty("system_info");
    expect((await post("/test", { id, connection_id }).expect(200)).body).toEqual({ ok: true, capabilities: { os: "linux" } });
    expect(probe).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(probe.mock.calls[0][1].body))).toMatchObject({ capabilities_only: true });
    expect(JSON.parse(String(probe.mock.calls[1][1].body))).not.toHaveProperty("capabilities_only");
    const authorizationContexts = new Set<string>();
    for (const [url, init] of probe.mock.calls) {
      expect(url).toBe(`${target.engine_url}/v1/devices/probe`);
      expect(init.redirect).toBe("error");
      expect(new Headers(init.headers).get("authorization")).toBe(`Bearer fixture-engine-jwt-${target.product_id}`);
      const body = JSON.parse(String(init.body));
      expect(body).toMatchObject({ authorization_context_id: expect.stringMatching(/\S/), workspace: { path: draft.config.root_path,
        device: { id: device_id, type: "ws", endpoint: target.endpoint, token: { $enc: expect.any(String) } } } });
      authorizationContexts.add(body.authorization_context_id);
      expect(String(init.body)).not.toContain(token);
    }
    expect(authorizationContexts.size).toBe(2);
    expect(sdk.discover.mock.calls.length).toBeGreaterThan(0);
    probe.mockResolvedValueOnce(Response.json({ reachable: false, error: token }));
    const failure = await post("/test", { id, connection_id }).expect(502);
    expect(failure.body).toMatchObject({ code: "WS_DEVICE_UNREACHABLE", retryable: true });
    expect(failure.text).not.toContain(token);
  });

  it("drops all prior-slice WS facts if sharing is revoked during the next slice", async () => {
    const { post, create, connection, store, probe } = setup();
    const devices = [];
    for (let i = 0; i <= ENGINE_PROBE_BATCH_LIMIT; i++) devices.push(await create());
    const connection_id = connection("source");
    const original = probe.getMockImplementation()!;
    probe.mockImplementation(async (url, init) => {
      if (probe.mock.calls.length === devices.length) {
        store.setConfigurationSharing("alice", connection_id, "1", false);
      }
      return original(url, init);
    });

    const response = await post("/status", { connection_id }).expect(200);
    expect(probe).toHaveBeenCalledTimes(devices.length);
    const wsVerdicts = response.body.devices.filter((device: { type: string }) => device.type === "ws");
    expect(wsVerdicts).toHaveLength(devices.length);
    for (const device of wsVerdicts) {
      expect(device).toMatchObject({ type: "ws", online: false, direct: false, error_code: "ENGINE_CONTEXT_STALE" });
      expect(device).not.toHaveProperty("root_path");
      expect(device).not.toHaveProperty("capabilities");
    }
  });

  it("checks source ownership and fences late sharing revocation for a single WS status read", async () => {
    const { post, create, connection, store, probe } = setup();
    const { device_id } = await create();
    const connection_id = connection("source");
    const wrongSource = connection("another", { endpoint: "https://another-engine.invalid/tenant" });
    await post("/status", { connection_id, device_id }, "bob").expect(404);
    const elsewhere = await post("/status", { connection_id: wrongSource, device_id }).expect(200);
    expect(elsewhere.body.devices).toEqual([]);
    expect(probe).not.toHaveBeenCalled();

    const selected = await post("/status", { connection_id, device_id }).expect(200);
    expect(selected.body.devices).toEqual([expect.objectContaining({ device_id, online: true, capabilities: { os: "linux" } })]);
    const original = probe.getMockImplementation()!;
    probe.mockImplementationOnce(async (url, init) => {
      const response = await original(url, init);
      store.setConfigurationSharing("alice", connection_id, "1", false);
      return response;
    });
    const revoked = await post("/status", { connection_id, device_id }).expect(200);
    expect(revoked.body.devices).toEqual([expect.objectContaining({ device_id, online: false, error_code: "ENGINE_CONTEXT_STALE" })]);
    expect(revoked.body.devices[0]).not.toHaveProperty("capabilities");
  });

  it("rechecks a collected WS verdict after the status route's other reads finish", async () => {
    const { post, create, connection, store, probe, fetchStub } = setup();
    const { device_id } = await create();
    const connection_id = connection("source");
    const anonymousLiveness = Promise.withResolvers<Response>();
    const originalFetch = fetchStub.getMockImplementation()!;
    fetchStub.mockImplementation((input, init) => {
      if (String(input).endsWith("/v1/product-identity") && !new Headers(init?.headers).has("authorization")) {
        return anonymousLiveness.promise;
      }
      return originalFetch(input, init);
    });
    const originalProbe = probe.getMockImplementation()!;
    probe.mockImplementationOnce(async (url, init) => {
      const response = await originalProbe(url, init);
      setImmediate(() => {
        try {
          store.setConfigurationSharing("alice", connection_id, "1", false);
          anonymousLiveness.resolve(new Response(null, { status: 401 }));
        } catch (error) {
          anonymousLiveness.reject(error);
        }
      });
      return response;
    });

    const response = await post("/status", { connection_id }).expect(200);
    expect(probe).toHaveBeenCalledOnce();
    const verdict = response.body.devices.find((device: { device_id: string }) => device.device_id === device_id);
    expect(verdict).toMatchObject({ online: false, error_code: "ENGINE_CONTEXT_STALE" });
    expect(verdict).not.toHaveProperty("capabilities");
  });

  it("discards a probe result if the device changed while the source Engine was responding", async () => {
    const { post, create, connection, probe } = setup();
    const { id } = await create();
    const connection_id = connection("source");
    probe.mockImplementationOnce(async () => {
      await post("/update", { id, config: { root_path: "/changed/root" } }).expect(200);
      return Response.json({ reachable: true });
    });
    const response = await post("/test", { id, connection_id }).expect(409);
    expect(response.body.code).toBe("WS_DEVICE_CHANGED");
    expect(probe).toHaveBeenCalledOnce();
  });
});

describe("checking a WebSocket device against its Engine before saving", () => {
  /** The request a user's form sends: the Engine is chosen, not typed, so no address or product appears. */
  const checkBody = (connection_id: string, changes: object = {}) => ({ connection_id, device_endpoint: target.endpoint, device_token: token, root_path: "/srv/device", ...changes });
  const rows = () => fixture.db.prepare("SELECT COUNT(*) AS n FROM devices").get() as { n: number };

  it("asks the chosen Engine, reports the device's own facts, and saves nothing", async () => {
    const { post, connection, probe } = setup();
    const connection_id = connection("source");
    const response = await post("/ws-check", checkBody(connection_id));
    expect(response.status, JSON.stringify(response.body)).toBe(200);
    expect(response.body).toEqual({ ok: true, system_info: { os: "windows", arch: "x86_64", shell: "powershell.exe" } });
    expect(probe).toHaveBeenCalledOnce();
    // The Engine that was asked is the one the user chose.
    expect(vi.mocked(probe).mock.calls[0][0]).toBe(`${target.engine_url}/v1/devices/probe`);
    expect(rows().n).toBe(0);
    // The token reached the Engine only inside the sealed envelope, and never came back in the reply.
    expect(response.text).not.toContain(token);
  });

  it("sends the token sealed, so the request body carries no readable token", async () => {
    const { post, connection, fetchStub } = setup();
    const connection_id = connection("source");
    await post("/ws-check", checkBody(connection_id)).expect(200);
    const [, init] = fetchStub.mock.calls.find(([url]) => String(url).endsWith("/v1/devices/probe"))!;
    const sent = String(init?.body ?? "");
    expect(sent).not.toContain(token);
    expect(sent).toContain("token");
  });

  it("reports a device the Engine cannot reach, without saving it", async () => {
    const { post, connection, probe } = setup();
    const connection_id = connection("source");
    probe.mockImplementationOnce(async () => Response.json({ reachable: false, error: "DEVICE_UNREACHABLE" }));
    const response = await post("/ws-check", checkBody(connection_id)).expect(502);
    expect(response.body).toMatchObject({ ok: false, code: "WS_DEVICE_UNREACHABLE" });
    expect(rows().n).toBe(0);
  });

  it("reports an unreachable Engine by its own code", async () => {
    const { post, connection, fetchStub } = setup();
    const connection_id = connection("source");
    const fallback = fetchStub.getMockImplementation()!;
    fetchStub.mockImplementation(async (input, init) => {
      if (String(input).endsWith("/v1/devices/probe")) throw new TypeError("fetch failed");
      return fallback(input, init);
    });
    const response = await post("/ws-check", checkBody(connection_id)).expect(502);
    expect(response.body.code).toBe("WS_DEVICE_PROBE_FAILED");
  });

  it("refuses an Engine the account does not hold before it asks anything, exactly as testing a saved device does", async () => {
    const { post, connection, probe } = setup();
    connection("source");
    connection("bobs-engine", { owner: "bob" });
    // Both are refused by the shared Engine binding, before this route runs: an unknown Engine is not found,
    // and another account's Engine is not this account's to address.
    for (const [wrong, status, code] of [["some-other-engine", 404, "ENGINE_CONNECTION_NOT_FOUND"],
      ["bobs-engine", 404, "ENGINE_CONNECTION_NOT_FOUND"]] as const) {
      const response = await post("/ws-check", checkBody(wrong)).expect(status);
      expect(response.body.code).toBe(code);
    }
    expect(probe).not.toHaveBeenCalled();
    expect(rows().n).toBe(0);
  });

  it("refuses a malformed endpoint or a missing token before it asks the Engine anything", async () => {
    const { post, connection, probe } = setup();
    const connection_id = connection("source");
    for (const changes of [{ device_endpoint: "not-an-endpoint" }, { device_endpoint: "" }, { device_token: "" }, { device_token: "x".repeat(8193) },
      { device_token: "line\nbreak" }, { root_path: "relative/path" }]) {
      const response = await post("/ws-check", checkBody(connection_id, changes)).expect(400);
      expect(response.body.ok).toBe(false);
      expect(response.body.code).toMatch(/^(WS_DEVICE_TARGET_INVALID|INVALID_ARGUMENT|DEVICE_ROOT_PATH_INVALID)$/);
    }
    expect(probe).not.toHaveBeenCalled();
  });

  it("ignores an address or product typed into the request: the chosen Engine decides both", async () => {
    const { post, connection, probe } = setup();
    const connection_id = connection("source");
    for (const override of [{ engine_url: "https://attacker.invalid" }, { product_id: "other-product" }, { endpoint: "https://attacker.invalid" }]) {
      const response = await post("/ws-check", { ...checkBody(connection_id), ...override }).expect(400);
      expect(response.body.code).toMatch(/^(INVALID_ARGUMENT|ENGINE_CONTEXT_OVERRIDE_FORBIDDEN)$/);
    }
    expect(probe).not.toHaveBeenCalled();
  });
});
