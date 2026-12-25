import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import express, { type RequestHandler } from "express";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceShareExportRequest } from "../../../contracts/device-catalog";
import { productConfig } from "../config";
import { SCHEMA_SQL } from "../db/schema";
import { buildAllowedHostHeaders, hostGuard } from "../middleware/origin-guard";
import router, { createDeviceRoutes } from "./devices";
import { requireDeviceForEngine } from "../services/device-resolver";
import type { engineBackendServices } from "../services/engine/backend-context";
import type { EngineContextResolver } from "../services/engine/context";
import { EngineCredentialVault } from "../services/engine/credential-vault";
import { httpCredentialForDevice, prepareHttpDeviceToken } from "../services/http-device-config";
import { createEngineSessionContextMiddleware } from "./engine-session-context";
import { closeSshDeviceHost, configureSshDeviceHost } from "../services/ssh-device-host";
import { rustPackage } from "../test-utils/ssh-device-remote-fixture";

const state = vi.hoisted(() => ({ db: null as unknown as Database.Database }));
vi.mock("../db", () => ({ getDb: () => state.db }));
vi.mock("../middleware/auth", () => ({ resolveRequestUserId: () => "local-user" }));
vi.mock("./https-device-start", async () => {
  const { Router } = await import("express");
  const { currentEngineRequest } = await import("../services/engine/request-context");
  return { createHttpsDeviceStartRouter: () => Router().post(["/https-start/check-host", "/https-start"], (_req, res) => {
    const context = currentEngineRequest()?.context;
    res.json({ connection_id: context?.connection.connection_id, target: context?.target, request_id: context?.request_id });
  }) };
});

let ca = "";
let otherCa = "";
let certificates: string;
beforeAll(() => {
  certificates = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-https-settings-"));
  const makeCa = (name: string) => {
    const key = path.join(certificates, `${name}.key`), cert = path.join(certificates, `${name}.pem`);
    execFileSync("openssl", ["req", "-new", "-x509", "-nodes", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
      "-days", "2", "-subj", `/CN=${name}`, "-addext", "basicConstraints=critical,CA:TRUE",
      "-keyout", key, "-out", cert], { stdio: "ignore" });
    return fs.readFileSync(cert, "utf8");
  };
  ca = makeCa("device-ca-test");
  otherCa = makeCa("other-device-ca-test");
});
afterAll(() => fs.rmSync(certificates, { recursive: true, force: true }));
beforeEach(() => { closeSshDeviceHost(); state.db = new Database(":memory:"); state.db.exec(SCHEMA_SQL); });
afterEach(() => { closeSshDeviceHost(); state.db.close(); });
const endpoint = "https://device.example.test:9443";
const deviceToken = "fixture-https-device-token";
const sshManagement = { host: "ssh.example.test", port: 2222, username: "fixture" };
const sshTrust = { ...sshManagement, host_key_fingerprint: `SHA256:${"A".repeat(43)}` };
function draft() {
  return { type: "http", name: "Secure test device", enabled: true, config: { root_path: "/device-data" }, base_url: endpoint, tls_ca_pem: ca };
}
function app() { return express().use(express.json(), router); }

interface SavedDevice { id: string; device_id: string }
function rawDevice(id: string) {
  return state.db.prepare("SELECT headers, config, base_url FROM devices WHERE id=?").get(id) as { headers: string; config: string; base_url: string };
}

function boundCredential(deviceId: string) { return httpCredentialForDevice(requireDeviceForEngine(deviceId, "local-user")); }

describe("HTTPS device settings", () => {
  it("creates and updates LAN endpoints with the same CA and token rules as public endpoints", async () => {
    const api = request(app());
    const lanEndpoint = "https://192.0.2.30:9443";
    const updatedEndpoint = "https://[fd12::1]:9443";
    const { body: { id, device_id: deviceId } } = await api.post("/create")
      .send({ ...draft(), base_url: lanEndpoint, device_token: deviceToken }).expect(200);
    expect(rawDevice(id).base_url).toBe(lanEndpoint);
    await api.post("/update").send({ id, base_url: updatedEndpoint }).expect(400)
      .expect(({ body }) => expect(body.code).toBe("DEVICE_TOKEN_REQUIRED"));
    await api.post("/update").send({ id, base_url: updatedEndpoint, device_token: deviceToken }).expect(200);
    expect(rawDevice(id).base_url).toBe(updatedEndpoint);
    expect(rawDevice(id).headers).not.toContain(deviceToken);
    expect(boundCredential(deviceId)).toBe(deviceToken);
  });

  it("persists the public CA and a write-only token, and keeps both on an unrelated edit", async () => {
    const create = await request(app()).post("/create").send({ ...draft(), device_token: deviceToken }).expect(200);
    const { id, device_id: deviceId } = create.body as SavedDevice;
    const stored = rawDevice(id);
    expect(stored.headers).not.toContain(deviceToken);
    expect(boundCredential(deviceId)).toBe(deviceToken);
    const directory = await request(app()).get("/").expect(200);
    const listed = directory.body.items.find((row: SavedDevice) => row.id === id);
    expect(listed).toMatchObject({ base_url: endpoint, tls_ca_pem: ca, device_token_configured: true,
      headers_configured: true, config: { root_path: "/device-data" } });
    expect(listed).not.toHaveProperty("https_installed");
    expect(listed).not.toHaveProperty("ssh_management");
    expect(directory.text).not.toContain(deviceToken);
    expect(directory.text).not.toContain("ciphertext");
    await request(app()).post("/update").send({ id, name: "Renamed" }).expect(200);
    expect(rawDevice(id)).toEqual(stored);
    expect(boundCredential(deviceId)).toBe(deviceToken);
  });

  it("requires the token to be supplied again before switching origin or private CA", async () => {
    const create = await request(app()).post("/create").send({ ...draft(), headers: { Authorization: `Bearer ${deviceToken}` } }).expect(200);
    const { id, device_id: deviceId } = create.body as SavedDevice;
    const stored = rawDevice(id);
    for (const change of [{ base_url: "https://other-device.example.test" }, { tls_ca_pem: otherCa }, { tls_ca_pem: null }]) {
      const failure = await request(app()).post("/update").send({ id, ...change }).expect(400);
      expect(failure.body.code).toBe("DEVICE_TOKEN_REQUIRED");
      expect(rawDevice(id)).toEqual(stored);
    }
    await request(app()).post("/update").send({ id, tls_ca_pem: otherCa, device_token: "replacement-token" }).expect(200);
    expect(rawDevice(id).headers).not.toContain("replacement-token");
    expect(boundCredential(deviceId)).toBe("replacement-token");
    // A database value copied from another trust selection cannot open against this device.
    state.db.prepare("UPDATE devices SET headers=? WHERE id=?").run(stored.headers, id);
    expect(() => boundCredential(deviceId)).toThrowError(expect.objectContaining({ code: "DEVICE_TOKEN_UNAVAILABLE" }));
  });

  it("rejects plaintext for the HTTPS token path and never downgrades saved HTTPS devices", async () => {
    const base_url = "http://device.example.test";
    const plain = await request(app()).post("/create").send({ ...draft(), base_url, device_token: deviceToken }).expect(400);
    expect(plain.body.code).toBe("DEVICE_TLS_HTTPS_REQUIRED");
    const tokenOnly = await request(app()).post("/create").send({ ...draft(), base_url, tls_ca_pem: null, device_token: deviceToken }).expect(400);
    expect(tokenOnly.body.code).toBe("DEVICE_TLS_HTTPS_REQUIRED");
    const secure = await request(app()).post("/create").send({ ...draft(), device_token: deviceToken }).expect(200);
    const wouldDowngrade = await request(app()).post("/update").send({ id: secure.body.id, base_url, tls_ca_pem: null,
      headers: { Authorization: "Bearer replacement-token" } }).expect(400);
    expect(wouldDowngrade.body.code).toBe("DEVICE_TLS_HTTPS_REQUIRED");
    expect(rawDevice(secure.body.id).base_url).toBe(endpoint);
  });

  it("publishes the installed HTTPS identity and preserves trusted SSH management on edits", async () => {
    const installConfig = { https_installed: true, https_install_request_id: "fixture-installation" };
    const api = request(app());
    const create = await api.post("/create").send({ ...draft(), device_token: deviceToken }).expect(200);
    const { id, device_id: deviceId } = create.body as SavedDevice;
    const stored = rawDevice(id);
    state.db.prepare("UPDATE devices SET config=? WHERE id=?").run(JSON.stringify({ ...JSON.parse(stored.config),
      ...installConfig, https_install_ssh: sshTrust, https_install_connection_id: "fixture-connection", https_install_target_hash: "fixture-target" }), id);
    expect(requireDeviceForEngine(deviceId, "local-user")).toMatchObject({ installedHttps: true, device_id: deviceId });
    const directory = await api.get("/").expect(200);
    const listed = directory.body.items.find((row: SavedDevice) => row.id === id);
    expect(listed).toMatchObject({ https_installed: true, base_url: endpoint, tls_ca_pem: ca, device_token_configured: true });
    expect(listed).not.toHaveProperty("https_runtime_mode");
    expect(listed).not.toHaveProperty("https_autostart");
    expect(listed.ssh_management).toEqual(sshManagement);
    expect(listed.config).toEqual({ root_path: "/device-data" });
    expect(listed).not.toHaveProperty("headers");
    for (const privateValue of [deviceToken, sshTrust.host_key_fingerprint]) expect(directory.text).not.toContain(privateValue);
    await api.post("/update").send({ id, device_token: "rotated-token", config: { root_path: "/new-data-root" } }).expect(200);
    const editedConfig = JSON.parse(rawDevice(id).config);
    expect(editedConfig).not.toHaveProperty("https_install_request_id");
    expect(editedConfig.https_install_ssh).toEqual(sshTrust);
    expect(requireDeviceForEngine(deviceId, "local-user")).toMatchObject({ installedHttps: true, device_id: deviceId });
    expect(boundCredential(deviceId)).toBe("rotated-token");
    await api.post("/update").send({ id, enabled: false }).expect(200);
    const directoryAfterEdit = await api.post("/list").expect(200);
    expect(directoryAfterEdit.body.devices.find((row: SavedDevice) => row.id === id)).toMatchObject({
      https_installed: true, enabled: false, ssh_management: sshManagement, config: { root_path: "/new-data-root" },
    });
  });

  it("keeps the verified manual installation root and boot state read-only across data directory edits", async () => {
    const api = request(app());
    const { body: { id } } = await api.post("/create").send({ ...draft(), device_token: deviceToken }).expect(200);
    const manual = { https_runtime_mode: "manual", https_install_root: "/original/runtime", https_autostart: true };
    const stored = rawDevice(id);
    state.db.prepare("UPDATE devices SET config=? WHERE id=?").run(JSON.stringify({ ...JSON.parse(stored.config),
      https_installed: true, https_install_ssh: sshTrust, ...manual }), id);

    await api.post("/update").send({ id, config: { root_path: "/edited-data" }, enabled: false }).expect(200);
    const edited = rawDevice(id);
    expect(JSON.parse(edited.config)).toMatchObject({ ...manual, root_path: "/edited-data", https_install_ssh: sshTrust });
    expect(edited.headers).toBe(stored.headers);
    const listed = (await api.post("/list").expect(200)).body.devices.find((row: SavedDevice) => row.id === id);
    expect(listed).toMatchObject({ enabled: false, https_installed: true, https_runtime_mode: "manual", https_autostart: true });
    expect(listed).not.toHaveProperty("https_install_root");
    expect(listed.config).toEqual({ root_path: "/edited-data" });

    for (const fields of [{ https_runtime_mode: "manual" }, { https_install_root: "/forged-install" }, { https_autostart: false }]) {
      await api.post("/create").send({ ...draft(), device_token: deviceToken, ...fields }).expect(400);
      await api.post("/update").send({ id, ...fields }).expect(400);
      await api.post("/update").send({ id, config: { root_path: "/edited-data", ...fields } }).expect(400);
      expect(rawDevice(id)).toEqual(edited);
    }
  });

  it("omits SSH management when the installed row has no valid SSH trust record", async () => {
    const api = request(app());
    const { body: { id } } = await api.post("/create").send(draft()).expect(200);
    const current = JSON.parse(rawDevice(id).config);
    for (const https_install_ssh of [undefined, sshManagement, { ...sshTrust, host_key_fingerprint: "invalid-pin" }]) {
      state.db.prepare("UPDATE devices SET config=? WHERE id=?").run(JSON.stringify({ ...current, https_installed: true, https_install_ssh }), id);
      const directory = await api.get("/").expect(200);
      const listed = directory.body.items.find((row: SavedDevice) => row.id === id);
      expect(listed.https_installed).toBe(true);
      expect(listed).not.toHaveProperty("ssh_management");
      expect(listed.config).toEqual({ root_path: "/device-data" });
    }
  });

  it("omits installation and SSH management fields for non-HTTP rows and manually declared deployment devices", async () => {
    const api = request(app());
    const config = { root_path: "/device-data", https_installed: true, https_install_request_id: "fixture-installation", https_install_ssh: sshTrust,
      https_runtime_mode: "manual", https_install_root: "/manual-runtime", https_autostart: true };
    const local = await api.post("/create").send({ type: "local", name: "Local fixture", config: { root_path: config.root_path } }).expect(200);
    state.db.prepare("UPDATE devices SET config=? WHERE id=?").run(JSON.stringify(config), local.body.id);
    const deployment = { device_id: "deployment-fixture", type: "http" as const, name: "Deployment fixture",
      config, endpoints: { base_url: endpoint }, https_installed: true };
    productConfig.deviceInstances.push(deployment);
    try {
      const directory = await api.get("/").expect(200);
      for (const id of [local.body.id, `config:${deployment.device_id}`]) {
        const listed = directory.body.items.find((row: SavedDevice) => row.id === id);
        expect(listed.config).toEqual({ root_path: config.root_path });
        expect(listed).not.toHaveProperty("https_installed");
        expect(listed).not.toHaveProperty("ssh_management");
        expect(listed).not.toHaveProperty("https_runtime_mode");
        expect(listed).not.toHaveProperty("https_autostart");
        expect(listed).not.toHaveProperty("https_install_root");
      }
    } finally {
      productConfig.deviceInstances.pop();
    }
  });

  it("refuses PEM bundles that contain a private key", async () => {
    const privateKey = fs.readFileSync(path.join(certificates, "device-ca-test.key"), "utf8");
    const mixed = await request(app()).post("/create").send({ ...draft(), tls_ca_pem: ca + privateKey, device_token: deviceToken }).expect(400);
    expect(mixed.body.code).toBe("DEVICE_TLS_CA_INVALID");
    expect(mixed.text).not.toContain("PRIVATE KEY");
    expect(state.db.prepare("SELECT COUNT(*) FROM devices").pluck().get()).toBe(0);
  });
});

describe("the declared Runtime update state on the device list", () => {
  let bundled: Awaited<ReturnType<typeof rustPackage>>;
  /** Scratch for the bundled package fixture; removed once the whole describe has run. */
  let packageScratch: string | undefined;
  const installedDigest = createHash("sha256").update("a package some earlier build installed").digest("hex");
  afterAll(() => { if (packageScratch) fs.rmSync(packageScratch, { recursive: true, force: true }); });
  /** An installed manual Runtime recording the given package. */
  async function installedRuntime(artifactDigest: string) {
    const { body: { id, device_id: deviceId } } = await request(app()).post("/create")
      .send({ ...draft(), base_url: `https://device-${randomUUID().slice(0, 8)}.test:9443`, device_token: deviceToken }).expect(200);
    const stored = rawDevice(id);
    state.db.prepare("UPDATE devices SET config=? WHERE id=?").run(JSON.stringify({ ...JSON.parse(stored.config),
      https_installed: true, https_install_ssh: sshTrust, https_runtime_mode: "manual", https_install_root: "/original/runtime",
      https_autostart: false, https_runtime_implementation: "rust", https_runtime_artifact_digest: artifactDigest }), id);
    return { id, deviceId };
  }

  it("says unknown while this host carries no bundled package, then current or available once it does", async () => {
    const current = await installedRuntime(installedDigest);
    const behind = await installedRuntime(installedDigest);
    let listed = (await request(app()).get("/").expect(200)).body.items as Array<{ id: string; https_runtime_update?: string }>;
    expect(listed.find(row => row.id === current.id)?.https_runtime_update).toBe("unknown");
    expect(JSON.stringify(listed.find(row => row.id === behind.id))).not.toContain(installedDigest);

    // The fixture wants a scratch directory and a home for its simulated account; both are private and temporary.
    packageScratch = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-bundled-"));
    bundled = await rustPackage(packageScratch, packageScratch, path.join(packageScratch, "device.log"));
    configureSshDeviceHost({ rustArtifactDirectory: bundled.directory });
    // The row that now matches the bundled package is current; the other one is behind it.
    const stored = rawDevice(current.id);
    state.db.prepare("UPDATE devices SET config=? WHERE id=?").run(JSON.stringify({ ...JSON.parse(stored.config),
      https_runtime_artifact_digest: bundled.digest }), current.id);

    const response = await request(app()).get("/").expect(200);
    listed = response.body.items;
    expect(listed.find(row => row.id === current.id)?.https_runtime_update).toBe("current");
    expect(listed.find(row => row.id === behind.id)?.https_runtime_update).toBe("available");
    // A device that is not an installed Runtime gets no answer at all rather than a wrong one.
    const { body: { id: plainId } } = await request(app()).post("/create").send({ ...draft(), device_token: deviceToken }).expect(200);
    listed = (await request(app()).get("/").expect(200)).body.items;
    expect(listed.find(row => row.id === plainId)).not.toHaveProperty("https_runtime_update");
    for (const secret of [installedDigest, bundled.digest, "https_runtime_artifact_digest"]) expect(response.text).not.toContain(secret);
  });
});

describe("explicit HTTPS device share export", () => {
  const exportPath = "/api/devices/share/export";
  const owner = "local-user";
  const id = "dev_installed_fixture";
  const deviceId = "installed-fixture";
  const version = "2026-01-05T12:34:56.000Z";
  const lanAddress = "192.0.2.25";
  const input: DeviceShareExportRequest = { id, expected_updated_at: version };
  const binding = { ownerUserId: owner, rowId: id, endpoint };
  const fixturePassword = "fixture-password-never-read";
  const previousAuth = productConfig.auth.authEnabled;

  beforeEach(() => { productConfig.auth.authEnabled = false; });
  afterEach(() => { productConfig.auth.authEnabled = previousAuth; vi.restoreAllMocks(); });

  function seed(installProof: Record<string, unknown> = { https_installed: true }, enabled = true) {
    const headers = prepareHttpDeviceToken({ ...binding, tlsCaPem: ca, token: deviceToken });
    const config = JSON.stringify({ root_path: "/device-data", tls_ca_pem: ca, ...installProof,
      https_install_ssh: { ...sshTrust, password: fixturePassword } });
    state.db.prepare(`INSERT INTO devices (id,owner_user_id,device_id,name,type,base_url,headers,config,enabled,created_at,updated_at)
      VALUES (?,?,?,'Fixture','http',?,?,?,?,?,?)`).run(id, owner, deviceId, endpoint, headers, config, Number(enabled), version, version);
    return { headers, config };
  }

  function settingsApi(options: { socketAddress?: string; authenticatedOwner?: string } = {}) {
    const engineContext = vi.fn<RequestHandler>((_req, res) => { res.sendStatus(500); });
    const server = express().set("trust proxy", true).use(hostGuard(buildAllowedHostHeaders([lanAddress])), express.json());
    server.use((req, _res, next) => {
      if (options.socketAddress) Object.defineProperty(req.socket, "remoteAddress", { value: options.socketAddress });
      if (options.authenticatedOwner) Object.assign(req, { authUserId: options.authenticatedOwner });
      next();
    });
    return { api: request(server.use("/api/devices", createDeviceRoutes(engineContext))), engineContext };
  }

  function expectRedacted(text: string) {
    expect([deviceToken, fixturePassword, sshTrust.host_key_fingerprint, "PRIVATE KEY", "BEGIN CERTIFICATE", "ciphertext", "https_install_ssh"]
      .some(value => text.includes(value))).toBe(false);
  }

  function expectExportFailure(response: request.Response) {
    expectRedacted(response.text);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers.etag).toBeUndefined();
  }

  it("exports a disabled offline installation without updating the row or resolving an Engine", async () => {
    seed({ https_installed: true }, false);
    const dbChanges = state.db.prepare("SELECT total_changes()").pluck();
    const before = dbChanges.get();
    const { api, engineContext } = settingsApi();
    await api.get(exportPath).expect(404);
    const response = await api.post(exportPath).set("If-None-Match", "*").send(input).expect(200).expect("Cache-Control", "no-store");
    expect(response.headers.etag).toBeUndefined();
    const { device_token, ...portable } = response.body;
    expect(portable).toEqual({ format: "anywhere-device", version: 1, type: "http", name: "Fixture", base_url: endpoint,
      root_path: "/device-data", tls_ca_pem: ca, runtime_device_id: deviceId });
    expect(device_token === deviceToken).toBe(true);
    expect(dbChanges.get()).toBe(before);
    expect(engineContext).not.toHaveBeenCalled();
  });

  it.each(["installed", "imported", "manual"] as const)("copies only the portable settings of a %s HTTPS device", async source => {
    const pin = source === "manual" ? undefined : source === "installed" ? deviceId : "underlying-runtime";
    seed(source === "installed" ? { https_installed: true } : pin ? { https_runtime_device_id: pin } : {});
    const { api, engineContext } = settingsApi();
    const share = await api.post(exportPath).set("If-None-Match", "*").send(input).expect(200);
    expect(share.headers["cache-control"]).toBe("no-store");
    expect(share.headers.etag).toBeUndefined();
    const { device_token, ...rest } = share.body;
    expect(device_token === deviceToken).toBe(true);
    expect(rest).toEqual({ format: "anywhere-device", version: 1, type: "http", name: "Fixture", base_url: endpoint,
      root_path: "/device-data", tls_ca_pem: ca, ...(pin ? { runtime_device_id: pin } : {}) });
    expect(share.text.includes(fixturePassword) || share.text.includes(sshTrust.host_key_fingerprint)).toBe(false);
    expect(engineContext).not.toHaveBeenCalled();
  });

  it("requires both a loopback socket and a local Host in the single-user profile", async () => {
    seed();
    const open = vi.spyOn(EngineCredentialVault.prototype, "openHttpDeviceToken");
    const { api } = settingsApi();
    const forgedHost = await api.post(exportPath).set("Host", lanAddress).set("X-Forwarded-Host", "localhost").send(input).expect(403);
    const { api: nonlocal } = settingsApi({ socketAddress: lanAddress });
    const forgedAddress = await nonlocal.post(exportPath).set("X-Forwarded-For", "127.0.0.1").send(input).expect(403);
    for (const result of [forgedHost, forgedAddress]) expect(result.body.code).toBe("DEVICE_SHARE_LOCAL_ONLY");
    const spoofedProfile = await api.post(exportPath).set("X-User-Id", "another-user").send(input).expect(403);
    expect(spoofedProfile.body.code).toBe("UNAUTHORIZED");
    for (const result of [forgedHost, forgedAddress, spoofedProfile]) expectExportFailure(result);
    expect(open).not.toHaveBeenCalled();
  });

  it("rejects missing authentication, another owner, ID aliases, stale versions and extra input before opening the vault", async () => {
    seed();
    productConfig.auth.authEnabled = true;
    const open = vi.spyOn(EngineCredentialVault.prototype, "openHttpDeviceToken");
    const { api } = settingsApi({ authenticatedOwner: owner });
    const { api: unauthenticated } = settingsApi();
    const noLogin = await unauthenticated.post(exportPath).set("X-User-Id", owner).send(input).expect(401);
    expect(noLogin.body.code).toBe("UNAUTHORIZED");
    const wrongOwner = await settingsApi({ authenticatedOwner: "another-user" }).api.post(exportPath)
      .set("X-User-Id", owner).send(input).expect(404);
    expect(wrongOwner.body.code).toBe("DEVICE_NOT_FOUND");
    const alias = await api.post(exportPath).send({ ...input, id: deviceId }).expect(404);
    expect(alias.body.code).toBe("DEVICE_NOT_FOUND");
    const stale = await api.post(exportPath).send({ ...input, expected_updated_at: "older-version" }).expect(409);
    expect(stale.body).toMatchObject({ code: "DEVICE_SETTINGS_CHANGED", retryable: true });
    const extra = await api.post(exportPath).send({ ...input, connection_id: fixturePassword }).expect(400);
    expect(extra.body.code).toBe("INVALID_ARGUMENT");
    for (const result of [noLogin, wrongOwner, alias, stale, extra]) expectExportFailure(result);
    expect(open).not.toHaveBeenCalled();
  });

  it.each(["local row", "SSH row", "HTTP address", "missing token", "plaintext headers", "private key in CA", "bad configuration JSON"])(
    "rejects %s as outside the HTTPS share contract before opening the vault", async condition => {
      const { config } = seed();
      if (condition === "local row") state.db.prepare("UPDATE devices SET type='local' WHERE id=?").run(id);
      if (condition === "SSH row") state.db.prepare("UPDATE devices SET type='ssh' WHERE id=?").run(id);
      if (condition === "HTTP address") state.db.prepare("UPDATE devices SET base_url='http://example.test' WHERE id=?").run(id);
      if (condition === "missing token") state.db.prepare("UPDATE devices SET headers='{}' WHERE id=?").run(id);
      if (condition === "plaintext headers") state.db.prepare("UPDATE devices SET headers=? WHERE id=?")
        .run(JSON.stringify({ Authorization: `Bearer ${deviceToken}` }), id);
      if (condition === "private key in CA") {
        const key = fs.readFileSync(path.join(certificates, "device-ca-test.key"), "utf8");
        state.db.prepare("UPDATE devices SET config=? WHERE id=?").run(JSON.stringify({ ...JSON.parse(config), tls_ca_pem: ca + key }), id);
      }
      if (condition === "bad configuration JSON") state.db.prepare("UPDATE devices SET config=? WHERE id=?").run(`{${fixturePassword}`, id);
      const open = vi.spyOn(EngineCredentialVault.prototype, "openHttpDeviceToken");
      const { api } = settingsApi();
      const result = await api.post(exportPath).send(input).expect(409);
      expect(result.body.code).toBe("DEVICE_SHARE_UNAVAILABLE");
      expectExportFailure(result);
      expect(open).not.toHaveBeenCalled();
    },
  );

  it.each(["owner", "row", "URL", "CA", "authentication tag"])(
    "fails closed when the sealed token has the wrong %s", async condition => {
      const { headers } = seed();
      const wrongBinding = { ...binding, tlsCaPem: ca };
      if (condition === "owner") wrongBinding.ownerUserId = "another-user";
      if (condition === "row") wrongBinding.rowId = "another-row";
      if (condition === "URL") wrongBinding.endpoint = `${endpoint}/different`;
      if (condition === "CA") wrongBinding.tlsCaPem = otherCa;
      let invalidSeal: string;
      if (condition === "authentication tag") {
        const parsed = JSON.parse(headers);
        const tag = Buffer.from(parsed.tag, "base64");
        tag[0] ^= 0x01;
        invalidSeal = JSON.stringify({ ...parsed, tag: tag.toString("base64") });
      } else invalidSeal = prepareHttpDeviceToken({ ...wrongBinding, token: deviceToken });
      state.db.prepare("UPDATE devices SET headers=? WHERE id=?").run(invalidSeal, id);
      const { api } = settingsApi();
      const result = await api.post(exportPath).send(input).expect(503);
      expect(result.body.code).toBe("DEVICE_TOKEN_UNAVAILABLE");
      expectExportFailure(result);
    },
  );

  it("reports a missing vault key without creating one", async () => {
    seed();
    const originalRoot = productConfig.dataRoot;
    const missingRoot = path.join(certificates, "uninitialized-vault");
    productConfig.dataRoot = missingRoot;
    try {
      const { api } = settingsApi();
      const result = await api.post(exportPath).send(input).expect(503);
      expect(result.body.code).toBe("DEVICE_TOKEN_UNAVAILABLE");
      expectExportFailure(result);
      expect(fs.existsSync(missingRoot)).toBe(false);
    } finally { productConfig.dataRoot = originalRoot; }
  });

  it("exports the current settings after a real edit to system trust", async () => {
    seed();
    const { api } = settingsApi();
    const edited = await api.post("/api/devices/update").send({ id, tls_ca_pem: null, device_token: deviceToken }).expect(200);
    expectRedacted(edited.text);
    const directory = await api.get("/api/devices").expect(200);
    const listed = directory.body.items.find((item: SavedDevice) => item.id === id);
    const stale = await api.post(exportPath).send(input).expect(409);
    expect(stale.body.code).toBe("DEVICE_SETTINGS_CHANGED");
    expectExportFailure(stale);
    const result = await api.post(exportPath).send({ id, expected_updated_at: listed.updated_at }).expect(200).expect("Cache-Control", "no-store");
    expect(result.headers.etag).toBeUndefined();
    const { device_token, ...portable } = result.body;
    expect(portable).toEqual({ format: "anywhere-device", version: 1, type: "http", name: "Fixture", base_url: endpoint,
      root_path: "/device-data", runtime_device_id: deviceId });
    expect(device_token === deviceToken).toBe(true);
  });
});

it.each(["/api/devices/https-start/check-host", "/api/devices/https-start"])("captures an explicit Engine connection for %s", async (route) => {
  type Selection = Parameters<EngineContextResolver["resolveForNewSession"]>[1];
  const resolveForNewSession = vi.fn((_principal, selection: Selection) => ({
    connection: { connection_id: selection.connection_id }, request_id: selection.request_id,
    target: { scope: "new_session", window_id: selection.window_id, selection_revision: selection.selection_revision },
  }));
  const ensureBuiltin = vi.fn();
  const services = { resolver: { resolveForNewSession }, store: {} } as unknown as ReturnType<typeof engineBackendServices>;
  const middleware = createEngineSessionContextMiddleware(() => services, ensureBuiltin);
  const api = request(express().use(express.json()).use("/api/devices", createDeviceRoutes(middleware)));
  const missing = await api.post(route).send({ id: "fixture-device" }).expect(400);
  expect(missing.body.code).toBe("ENGINE_SELECTION_REQUIRED");
  const override = await api.post(route).send({ id: "fixture-device", connection_id: "selected", session_id: "fixture-session" }).expect(400);
  expect(override.body.code).toBe("ENGINE_CONTEXT_OVERRIDE_FORBIDDEN");
  const selection = await api.post(route).send({ id: "fixture-device", connection_id: "selected" }).expect(200);
  expect(selection.body).toMatchObject({
    connection_id: "selected", request_id: expect.stringMatching(/^[0-9a-f-]{36}$/),
    target: { scope: "new_session", window_id: "device-https-start", selection_revision: "1" },
  });
  expect(resolveForNewSession).toHaveBeenCalledOnce();
  expect(ensureBuiltin).not.toHaveBeenCalled();
});
