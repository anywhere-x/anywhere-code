import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID, X509Certificate } from "node:crypto";
import * as dns from "node:dns/promises";
import fs from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import { get as httpsGet } from "node:https";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { DEVICE_PROTOCOL_VERSION } from "@anywhere-x/device-protocol";
import { AnywhereClient, registerProduct } from "@anywhere-x/engine-sdk";
import type { HttpsDeviceRuntimeAction } from "../../../contracts/device-catalog";
import Database from "better-sqlite3";
import express from "express";
import { Server as SshServer, utils, type Connection } from "ssh2";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { startRustFixtureEngine, startRustHttpsDevice } from "../../test-fixtures/rust-backend";
import { productConfig } from "../config";
import { SCHEMA_SQL } from "../db/schema";
import { authMiddleware } from "../middleware/auth";
import { authService } from "../services/auth-service";
import { engineBackendServices, installEngineBackendServicesForTests } from "../services/engine/backend-context";
import type { TrustedEnginePrincipal } from "../services/engine/context";
import { connectProductDevice } from "../services/device-runtime-client";
import { requireDeviceForEngine } from "../services/device-resolver";
import { httpCredentialForDevice, prepareHttpDeviceToken } from "../services/http-device-config";
import type { SshDeviceAddress } from "../services/ssh-device-config";
import { closeSshDeviceHost, configureSshDeviceHost } from "../services/ssh-device-host";
import { createDeviceRoutes } from "./devices";
import { createEngineSessionContextMiddleware } from "./engine-session-context";

const state = vi.hoisted(() => ({ db: null as unknown as Database.Database,
  rustStart: vi.fn<typeof import("../services/ssh-device-transport").startRustManualHttpsRuntime>(),
  rustStop: vi.fn<typeof import("../services/ssh-device-transport").stopRustManualHttpsRuntime>(),
  rustUpgrade: vi.fn<typeof import("../services/ssh-device-transport").upgradeRustManualHttpsRuntime>(),
  rustUpload: vi.fn<typeof import("../services/ssh-device-transport").uploadRustRuntime>(),
  rustUninstall: vi.fn<typeof import("../services/ssh-device-transport").uninstallRustManualHttpsRuntime>(),
}));
vi.mock("../db", () => ({ getDb: () => state.db }));
vi.mock("node:dns/promises", { spy: true });
vi.mock("../services/ssh-device-transport", async original => ({
  ...await original<typeof import("../services/ssh-device-transport")>(),
  startRustManualHttpsRuntime: state.rustStart, stopRustManualHttpsRuntime: state.rustStop,
  upgradeRustManualHttpsRuntime: state.rustUpgrade, uploadRustRuntime: state.rustUpload,
  uninstallRustManualHttpsRuntime: state.rustUninstall,
}));

const alice = "ALICE", bob = "BOB";
const password = "fixture one-time start password";
const runtimeToken = `dc1_${randomBytes(32).toString("base64url")}`;
const aliceToken = `fixture-${randomUUID()}`, bobToken = `fixture-${randomUUID()}`;
const authTokenOwners = new Map([[aliceToken, alice], [bobToken, bob]]);
const sshSockets = new Set<Connection>();
const authentications: string[] = [], commands: string[] = [];
let sshConnections = 0;
let engine: Awaited<ReturnType<typeof startRustFixtureEngine>> | undefined;
let auth: HttpServer | undefined;
let ssh: SshServer | undefined;
let runtime: Awaited<ReturnType<typeof startRustHttpsDevice>> | undefined;
let fingerprint: string;
let app: express.Express;
let engineUrl: string;
let registered: Awaited<ReturnType<typeof registerProduct>>;
let connectionId: string, secondConnectionId: string, bobConnectionId: string;
const connectionRevisions = new Map<string, string>();
let temp: string, deviceRoot: string, rustDirectory: string;
let tls: { key: string; cert: string }, caPem: string, wrongCaPem: string;
const archiveName = "linux-x64-glibc.tar.gz", manifestName = "linux-x64-glibc.json";
const rustPayload = Buffer.from("Rust device runtime fixture");
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const rustDigest = sha256(rustPayload);
const rustDeviceSha256 = sha256("fixture executor");

function listen(server: HttpServer | SshServer): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
}
function portOf(server: HttpServer | SshServer): number { return (server.address() as AddressInfo).port; }
function makeTls() {
  const config = "fixture.cnf";
  fs.writeFileSync(path.join(temp, config), `[req]
distinguished_name=dn
[dn]
[ca]
basicConstraints=critical,CA:TRUE
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash
[leaf]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth
subjectAltName=IP:127.0.0.1
`);
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: temp, timeout: 5_000, stdio: "pipe" });
  const keyArgs = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-pkeyopt", "ec_param_enc:named_curve", "-nodes"];
  for (const name of ["ca", "wrong-ca"]) {
    openssl("req", "-x509", ...keyArgs, "-days", "1", "-sha256", "-config", config, "-extensions", "ca",
      "-subj", `/CN=${name} Fixture CA`, "-keyout", `${name}.key`, "-out", `${name}.pem`);
  }
  openssl("req", "-new", ...keyArgs, "-config", config, "-subj", "/CN=Runtime fixture", "-keyout", "leaf.key", "-out", "leaf.csr");
  openssl("x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-days", "1", "-sha256",
    "-extfile", config, "-extensions", "leaf", "-out", "leaf.pem");
  const read = (name: string) => fs.readFileSync(path.join(temp, name), "utf8");
  tls = { key: read("leaf.key"), cert: read("leaf.pem") };
  caPem = read("ca.pem"); wrongCaPem = read("wrong-ca.pem");
}

function configureHost(rustArtifactDirectory: string | undefined = rustDirectory) {
  configureSshDeviceHost({ rustArtifactDirectory });
}

beforeAll(async () => {
  temp = fs.realpathSync(fs.mkdtempSync(path.join(path.dirname(productConfig.dataRoot), "https-start-")));
  deviceRoot = path.join(temp, "workspace"); fs.mkdirSync(deviceRoot);
  makeTls();
  // Only the manifest and archive digest are read here. The Rust management CLI is the mock boundary.
  rustDirectory = path.join(temp, "rust-device-runtime");
  fs.mkdirSync(rustDirectory);
  fs.writeFileSync(path.join(rustDirectory, archiveName), rustPayload);
  fs.writeFileSync(path.join(rustDirectory, manifestName), JSON.stringify({ schemaVersion: 1, profile: "rust-device",
    target: "linux-x64-glibc", platform: "linux", arch: "x64", archive: archiveName, protocolVersion: DEVICE_PROTOCOL_VERSION,
    sha256: rustDigest, minimumGlibc: "2.28", devicePath: "bin/anywhere-device", deviceVersion: "0.1.0-fixture", deviceSha256: rustDeviceSha256 }));
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs1", format: "pem" }, publicKeyEncoding: { type: "pkcs1", format: "pem" } });
  const parsed = utils.parseKey(privateKey);
  if (parsed instanceof Error || Array.isArray(parsed)) throw new Error("Invalid test SSH key");
  fingerprint = "SHA256:" + createHash("sha256").update(parsed.getPublicSSH()).digest("base64").replace(/=+$/, "");
  ssh = new SshServer({ hostKeys: [privateKey] }, client => {
    sshConnections++;
    sshSockets.add(client);
    client.on("error", () => undefined);
    client.once("close", () => sshSockets.delete(client));
    client.on("authentication", ctx => {
      authentications.push(ctx.method);
      if (ctx.method === "password" && (ctx.username === "fixture" || ctx.username === "root") && ctx.password === password) ctx.accept();
      else ctx.reject(["password"]);
    });
    client.on("ready", () => client.on("session", accept => {
      accept().on("exec", (_allow, reject, info) => {
        commands.push(info.command);
        reject(); // Rust management is mocked. No shell command should reach this server.
      });
    }));
  });
  auth = createServer((req, res) => {
    const owner = authTokenOwners.get(req.headers.cookie?.split("=")[1] ?? "");
    res.writeHead(owner ? 200 : 401, { "content-type": "application/json" }).end(JSON.stringify({ userId: owner }));
  });
  await Promise.all([listen(ssh), listen(auth)]);
  productConfig.auth.authEnabled = true;
  productConfig.auth.userInfoUrl = `http://127.0.0.1:${portOf(auth)}`;
  engine = await startRustFixtureEngine(temp);
  engineUrl = engine.baseUrl;
  registered = await registerProduct({ baseUrl: engineUrl, name: "https-start-fixture" });
  configureHost();
}, 15_000);

beforeEach(async () => {
  state.db = new Database(":memory:"); state.db.exec(SCHEMA_SQL);
  state.rustStart.mockReset(); state.rustStop.mockReset(); state.rustUpgrade.mockReset(); state.rustUpload.mockReset();
  state.rustUninstall.mockReset();
  sshConnections = 0; authentications.length = 0; commands.length = 0;
  connectionRevisions.clear();
  const directory = engineBackendServices().directory;
  async function connect(owner: string) {
    const principal: TrustedEnginePrincipal = { owner_user_id: owner, authentication_mode: "authenticated_user", principal_epoch: "1" };
    const connection = await directory.create(principal, { name: "Fixture Engine", endpoint: engineUrl, product_id: registered.product_id,
      private_key_pem: registered.private_key_pem, allow_configuration_snapshot: true });
    connectionRevisions.set(connection.connection_id, connection.connection_revision);
    return connection.connection_id;
  }
  connectionId = await connect(alice); secondConnectionId = await connect(alice); bobConnectionId = await connect(bob);
  app = express().use(authMiddleware(), express.json())
    .use("/api/devices", createDeviceRoutes(createEngineSessionContextMiddleware(engineBackendServices)));
});

afterEach(async () => {
  await stopRuntime();
  state.db.close();
  installEngineBackendServicesForTests(undefined);
});
afterAll(async () => {
  try { await closeSshDeviceHost(); }
  finally {
    try {
      for (const socket of sshSockets) socket.end();
      await Promise.all([ssh && new Promise<void>((resolve, reject) => ssh!.close(error => error ? reject(error) : resolve())),
        auth && new Promise<void>(resolve => auth!.close(() => resolve()))]);
    } finally {
      try { if (engine) expect(await engine.stop()).toEqual({ how: "terminated", code: 0 }); }
      finally { if (temp) fs.rmSync(temp, { recursive: true, force: true }); }
    }
  }
});

const sshAddress = (): SshDeviceAddress => ({ host: "127.0.0.1", port: portOf(ssh!), username: "fixture" });
const pinnedSsh = () => ({ ...sshAddress(), host_key_fingerprint: fingerprint });
const systemd = () => ({ https_installed: true, https_install_ssh: pinnedSsh() });
// The SSH fixture represents a Linux installation. The live HTTPS peer uses deviceRoot on this host.
const installationRoot = "/home/fixture/.anywhere";
const manual = (autostart = false) => ({ ...systemd(), https_runtime_mode: "manual", https_install_root: installationRoot, https_autostart: autostart });
const rust = (autostart = false) => ({ ...manual(autostart), https_runtime_implementation: "rust", https_runtime_artifact_digest: rustDigest });
const bundled = () => ({ https_runtime_artifact_digest: rustDigest, https_runtime_device_sha256: rustDeviceSha256,
  https_runtime_protocol_version: DEVICE_PROTOCOL_VERSION });
const olderIdentity = { artifactDigest: sha256("earlier Rust package"), deviceSha256: sha256("earlier executor"), protocolVersion: DEVICE_PROTOCOL_VERSION };
const rustWithIdentity = (autostart = false, identity = { artifactDigest: rustDigest, deviceSha256: rustDeviceSha256, protocolVersion: DEVICE_PROTOCOL_VERSION }) => ({
  ...rust(autostart), https_runtime_artifact_digest: identity.artifactDigest,
  https_runtime_device_sha256: identity.deviceSha256, https_runtime_protocol_version: identity.protocolVersion,
});
/**
 * An installation record written before Runtimes were paired by protocol version. It carries both package digests
 * — everything the host's own upgrade needs to switch and roll back — and the contract digest that pairing
 * replaced, but no protocol version. That absence is exactly why the Runtime is incompatible, not a reason to
 * refuse it the upgrade that supplies one.
 */
const legacyRust = (autostart = false, identity = olderIdentity) => {
  const { protocolVersion: _notYetRecorded, ...packageIdentity } = identity;
  return { ...rust(autostart), https_runtime_artifact_digest: packageIdentity.artifactDigest,
    https_runtime_device_sha256: packageIdentity.deviceSha256, https_runtime_contract_digest: sha256("retired contract digest") };
};
/** The package an upgrade leaves, as the transport is given it: the two digests the host names it by, and no
 * protocol version. The host never reads one, so a record that lacks it is no less an upgrade's starting point. */
const leftPackage = { artifactDigest: olderIdentity.artifactDigest, deviceSha256: olderIdentity.deviceSha256 };

function seed({ deviceId = randomBytes(9).toString("base64url"), port = 8443, ca = caPem, config = rust(),
  type = "http", enabled = 1, host = "127.0.0.1", scheme = "https" }: {
  deviceId?: string; port?: number; ca?: string; config?: Record<string, unknown>; type?: string; enabled?: number; host?: string; scheme?: string;
} = {}) {
  const id = `dev_${randomUUID()}`;
  const endpoint = `https://${host}:${port}`;
  const headers = prepareHttpDeviceToken({ ownerUserId: alice, rowId: id, endpoint, tlsCaPem: ca, token: runtimeToken });
  const data = JSON.stringify({ root_path: deviceRoot, tls_ca_pem: ca, ...config });
  state.db.prepare(`INSERT INTO devices (id,owner_user_id,device_id,name,type,base_url,headers,config,enabled,created_at,updated_at)
    VALUES (?, ?, ?, 'Fixture', ?, ?, ?, ?, ?, 'created', 'updated')`)
    .run(id, alice, deviceId, type, `${scheme}://${host}:${port}`, headers, data, enabled);
  return { id, device_id: deviceId };
}
function read(id: string) {
  return state.db.prepare<[string], { config: string; headers: string; enabled: number; updated_at: string; base_url: string }>(
    "SELECT config,headers,enabled,updated_at,base_url FROM devices WHERE id=?").get(id)!;
}
const savedConfig = (id: string) => JSON.parse(read(id).config);
function check(id: string, extra: object = {}, engineId = connectionId, login = aliceToken) {
  return request(app).post("/api/devices/https-start/check-host").set("Authorization", `Bearer ${login}`)
    .send({ id, connection_id: engineId, expected_updated_at: read(id).updated_at,
      expected_connection_revision: connectionRevisions.get(engineId), ...extra });
}
function start(id: string, confirmationId: string, engineId = connectionId, login = aliceToken, secret = password,
  action?: HttpsDeviceRuntimeAction) {
  return request(app).post("/api/devices/https-start").set("Authorization", `Bearer ${login}`)
    .send({ id, connection_id: engineId, confirmation_id: confirmationId, password: secret, ...(action ? { action } : {}) });
}
function updateEndpoint(id: string, endpoint: string) {
  return request(app).post("/api/devices/update").set("Authorization", `Bearer ${aliceToken}`)
    .send({ id, base_url: endpoint, device_token: runtimeToken });
}
async function runRuntime(deviceId: string, port = 0) {
  runtime = await startRustHttpsDevice(temp, deviceId, runtimeToken, tls, port, deviceRoot);
  return Number(runtime.address.port);
}
async function stopRuntime() { await runtime?.stop(); runtime = undefined; }
async function stoppedRuntime(deviceId = randomBytes(9).toString("base64url")) {
  const port = await runRuntime(deviceId);
  await stopRuntime();
  return { deviceId, port };
}
const rustCaSha256 = () => new X509Certificate(caPem).fingerprint256.replaceAll(":", "").toLowerCase();
const tokenSha256 = () => sha256(runtimeToken);
/** What the transport returns for a confirmed start or upgrade: the Runtime's own public facts (contract §3). */
const rustProof = (deviceId: string, runtimeInstanceId: string) => ({ leafSha256: "a".repeat(64), deviceId, runtimeInstanceId,
  protocolVersion: DEVICE_PROTOCOL_VERSION });
/** The credential the route hands the transport for that confirmation: the saved token, the saved CA. */
const credential = () => ({ token: runtimeToken, caPem });
async function runtimeInstanceId(port: number): Promise<string> {
  const body = await new Promise<unknown>((resolve, reject) => {
    const req = httpsGet(`https://127.0.0.1:${port}/v1/device/identity`, { ca: caPem, agent: false, signal: AbortSignal.timeout(5_000) }, res => {
      const chunks: Buffer[] = [];
      res.on("data", chunk => chunks.push(chunk));
      res.once("end", () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString("utf8"))); } catch (error) { reject(error); } });
    });
    req.once("error", reject);
  });
  const instance = (body as { runtime_instance_id?: unknown } | null)?.runtime_instance_id;
  if (typeof instance !== "string") throw new Error("Fixture Runtime did not announce its instance");
  return instance;
}
function gatedStart() {
  const entered = Promise.withResolvers<void>(), released = Promise.withResolvers<void>();
  state.rustStart.mockImplementation(async (_client, _artifact, target) => {
    entered.resolve(); await released.promise;
    return rustProof(target.deviceId, randomUUID());
  });
  return { entered: entered.promise, release: released.resolve };
}
function assertNoSsh() {
  expect(sshConnections).toBe(0);
  expect(authentications).toEqual([]);
  expect(commands).toEqual([]);
  expect(state.rustStart).not.toHaveBeenCalled();
  expect(state.rustStop).not.toHaveBeenCalled();
  expect(state.rustUpgrade).not.toHaveBeenCalled();
  expect(state.rustUpload).not.toHaveBeenCalled();
}

describe("HTTPS startup across the captured Engine and pinned SSH transport", () => {
  it.each(["manual", "systemd"] as const)("refuses legacy %s management before SSH and preserves the installed HTTPS connection", async mode => {
    const deviceId = randomUUID();
    const port = await runRuntime(deviceId);
    const device = seed({ deviceId, port, config: mode === "manual" ? manual(true) : systemd() });
    const original = read(device.id);
    expect(original.headers).not.toContain(runtimeToken);
    // Every operation, the removal included: these rows never were Rust installations, so they are not managed
    // at all. That is a different answer from a Rust installation whose record is damaged, which can be removed.
    for (const action of [undefined, "stop", "upgrade", "uninstall"] as const) {
      const responses = [await check(device.id, action ? { action } : {}).expect(409),
        await start(device.id, randomUUID(), connectionId, aliceToken, password, action).expect(409)];
      for (const { body, text } of responses) {
        expect(body).toMatchObject({ code: "HTTPS_START_UNSUPPORTED", retryable: false });
        expect(body.error).toMatch(/requires a Rust HTTPS Device/i);
        expect(body).not.toHaveProperty("confirmation_id");
        expect(body).not.toHaveProperty("reinstall_id");
        for (const secret of [password, runtimeToken, fingerprint, original.headers]) expect(text).not.toContain(secret);
      }
    }
    assertNoSsh();
    expect(read(device.id)).toEqual(original);
    expect(httpCredentialForDevice(requireDeviceForEngine(deviceId, alice))).toBe(runtimeToken);
    const direct = await connectProductDevice(deviceId, alice, deviceRoot, { authorizationContextId: "legacy-direct" });
    await expect(direct.files.list(deviceRoot)).resolves.toBeDefined();
  });

  it("rejects ordinary HTTP, manually configured HTTPS, WSS and disabled rows from either route before SSH", async () => {
    for (const { id } of [seed({ scheme: "http" }), seed({ config: {} }), seed({ type: "ws" }), seed({ enabled: 0 })]) {
      await check(id).expect(409).expect(({ body }) => expect(body.code).toBe("HTTPS_START_UNSUPPORTED"));
      await start(id, randomUUID()).expect(409).expect(({ body }) => expect(body.code).toBe("HTTPS_START_UNSUPPORTED"));
    }
    assertNoSsh();
  });

  it.each([
    ["a different hostname", (url: URL) => { url.hostname = "localhost"; }],
    ["a route prefix", (url: URL) => { url.pathname = "/runtime"; }],
  ] as const)("rejects a saved HTTPS address with %s before SSH", async (_change, editEndpoint) => {
    const { id } = seed();
    const confirmed = await check(id).expect(200);
    const endpoint = new URL(read(id).base_url);
    editEndpoint(endpoint);
    await updateEndpoint(id, endpoint.href).expect(200);
    expect(savedConfig(id).https_install_ssh).toEqual(pinnedSsh());
    await check(id).expect(409).expect(({ body }) => expect(body.code).toBe("HTTPS_START_ENDPOINT_CHANGED"));
    await start(id, confirmed.body.confirmation_id).expect(409).expect(({ body, text }) => {
      expect(body.code).toBe("HTTPS_START_ENDPOINT_CHANGED");
      expect(text).not.toContain(password);
    });
    assertNoSsh();
  });

  it("rejects a raw HTTPS route prefix that the URL parser normalizes away", async () => {
    const { id } = seed();
    await updateEndpoint(id, `${read(id).base_url}/runtime/../`).expect(200);
    await check(id).expect(409).expect(({ body }) => expect(body.code).toBe("HTTPS_START_ENDPOINT_CHANGED"));
    assertNoSsh();
  });

  it("rejects a stale catalogue timestamp before host confirmation", async () => {
    const { id } = seed();
    const directory = await request(app).get("/api/devices").set("Authorization", `Bearer ${aliceToken}`).expect(200);
    const listed = directory.body.items.find((item: { id: string }) => item.id === id);
    expect(listed.updated_at).toBe(read(id).updated_at);
    await request(app).post("/api/devices/update").set("Authorization", `Bearer ${aliceToken}`)
      .send({ id, name: "Renamed Rust fixture" }).expect(200);
    expect(read(id).updated_at).not.toBe(listed.updated_at);
    await check(id, { expected_updated_at: listed.updated_at }).expect(409).expect(({ body }) => {
      expect(body).toMatchObject({ code: "DEVICE_SETTINGS_CHANGED", retryable: true });
      expect(body).not.toHaveProperty("confirmation_id");
    });
    assertNoSsh();
  });

  it("rejects a captured revision when the same Engine connection changed before checking the SSH host", async () => {
    const { id } = seed();
    const expectedRevision = connectionRevisions.get(connectionId)!;
    const store = engineBackendServices().store;
    store.setConfigurationSharing(alice, connectionId, expectedRevision, false);
    store.setConfigurationSharing(alice, connectionId, store.connection(alice, connectionId)!.connection_revision, true);
    expect(store.connection(alice, connectionId)!.connection_revision).not.toBe(expectedRevision);
    await check(id).expect(409).expect(({ body }) => {
      expect(body.code).toBe("ENGINE_CONTEXT_STALE");
      expect(body).not.toHaveProperty("confirmation_id");
    });
    assertNoSsh();
  });

  it("checks row ownership, explicit Engine selection, current sharing and connection revision", async () => {
    const { id } = seed();
    await check(id, {}, bobConnectionId, bobToken).expect(404);
    await check(id, {}, connectionId, bobToken).expect(404);
    await request(app).post("/api/devices/https-start/check-host").set("Authorization", `Bearer ${aliceToken}`)
      .send({ id, expected_updated_at: read(id).updated_at, expected_connection_revision: connectionRevisions.get(connectionId) }).expect(400);
    await check(id, { expected_updated_at: undefined }).expect(400).expect(({ body }) => expect(body.code).toBe("HTTPS_START_INVALID_INPUT"));
    await check(id, { expected_connection_revision: undefined }).expect(400).expect(({ body }) => expect(body.code).toBe("HTTPS_START_INVALID_INPUT"));
    await check(id, { request_id: randomUUID() }).expect(400);
    const approved = (await check(id).expect(200)).body.confirmation_id;
    await start(id, approved, bobConnectionId, bobToken).expect(404);
    await start(id, approved, secondConnectionId).expect(409);
    await start(seed().id, approved).expect(409);
    const store = engineBackendServices().store;
    store.setConfigurationSharing(alice, connectionId, store.connection(alice, connectionId)!.connection_revision, false);
    await start(id, approved).expect(403).expect(({ body }) => expect(body.code).toBe("ENGINE_RESOURCE_SHARING_REQUIRED"));
    store.setConfigurationSharing(alice, connectionId, store.connection(alice, connectionId)!.connection_revision, true);
    await start(id, approved).expect(409).expect(({ body }) => expect(body.code).toBe("HTTPS_START_CONFIRMATION_EXPIRED"));
    assertNoSsh();
  });

  it.each([
    ["missing SSH settings", (): undefined => undefined],
    ["missing host pin", (): SshDeviceAddress => sshAddress()],
    ["malformed host pin", () => ({ ...sshAddress(), host_key_fingerprint: "invalid" })],
    ["malformed SSH address", () => ({ ...pinnedSsh(), port: 0 })],
    ["noncanonical numeric SSH host", () => ({ ...pinnedSsh(), host: "127.1" })],
  ] as const)("rejects %s on both routes before SSH", async (_description, savedSsh) => {
    const { id } = seed({ config: { ...rustWithIdentity(), https_install_ssh: savedSsh() } });
    const original = read(id);
    for (const action of [undefined, "stop", "upgrade"] as const) {
      const checked = await check(id, action ? { action } : {}).expect(409);
      const managed = await start(id, randomUUID(), connectionId, aliceToken, password, action).expect(409);
      for (const { body } of [checked, managed]) {
        expect(body).toMatchObject({ code: "HTTPS_START_SSH_INVALID", retryable: false });
        expect(body).not.toHaveProperty("confirmation_id");
      }
    }
    assertNoSsh();
    expect(read(id)).toEqual(original);
  });

  it("rejects client-supplied SSH settings and preflight passwords", async () => {
    for (const { id } of [seed(), seed({ config: { ...rust(), https_install_ssh: undefined } })]) {
      const original = read(id);
      for (const extra of [{ ssh: pinnedSsh() }, { password }]) {
        await check(id, extra).expect(400).expect(({ body }) => expect(body.code).toBe("HTTPS_START_INVALID_INPUT"));
      }
      expect(read(id)).toEqual(original);
    }
    assertNoSsh();
  });

  it("rejects a changed saved host key before SSH authentication and preserves the saved pin", async () => {
    const pin = `SHA256:${randomBytes(32).toString("base64").replace(/=+$/, "")}`;
    const { id } = seed({ config: { ...rust(), https_install_ssh: { ...sshAddress(), host_key_fingerprint: pin } } });
    const original = read(id);
    const checked = await check(id).expect(200);
    expect(checked.body).toMatchObject({ fingerprint: pin, trusted: true });
    assertNoSsh();
    await start(id, checked.body.confirmation_id).expect(403).expect(({ body, text }) => {
      expect(body.code).toBe("SSH_DEVICE_HOST_KEY_MISMATCH");
      expect(text).not.toContain(password);
    });
    expect(authentications).toEqual([]);
    expect(state.rustStart).not.toHaveBeenCalled();
    expect(read(id)).toEqual(original);
  });

  it("accepts a saved LAN address and pin without contacting the target during the check", async () => {
    const peer = { ...pinnedSsh(), host: "192.0.2.30" };
    const { id } = seed({ host: peer.host, config: { ...rust(), https_install_ssh: peer } });
    const checked = await check(id).expect(200);
    expect(checked.body).toEqual({ confirmation_id: expect.any(String), host: peer.host, port: peer.port, fingerprint, trusted: true });
    assertNoSsh();
  });

  it("rejects link-local SSH management before contacting the target even with a saved pin", async () => {
    const denied = seed({ host: "169.254.169.254", config: { ...rust(), https_install_ssh: { ...pinnedSsh(), host: "169.254.169.254" } } });
    await check(denied.id).expect(400).expect(({ body }) => expect(body.code).toBe("HTTPS_START_HOST_DENIED"));
    await start(denied.id, randomUUID()).expect(400).expect(({ body }) => expect(body.code).toBe("HTTPS_START_HOST_DENIED"));
    assertNoSsh();
  });

  it("checks the resolved SSH address after confirmation and refuses a link-local result before dialing", async () => {
    const host = "fixture-runtime.example";
    const { id } = seed({ host, config: { ...rust(), https_install_ssh: { ...pinnedSsh(), host } } });
    const resolve = vi.mocked(dns.lookup);
    resolve.mockClear();
    const { body: checked } = await check(id).expect(200);
    expect(checked).toMatchObject({ host, fingerprint, trusted: true });
    expect(resolve).not.toHaveBeenCalledWith(host);
    resolve.mockResolvedValueOnce({ address: "169.254.169.254", family: 4 });
    await start(id, checked.confirmation_id).expect(400).expect(({ body }) => expect(body.code).toBe("HTTPS_START_HOST_DENIED"));
    expect(resolve).toHaveBeenCalledWith(host);
    assertNoSsh();
  });

  it("expires a confirmation and rejects snapshots edited before login", async () => {
    const { id } = seed();
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const checked = await check(id).expect(200);
      now += 120_001;
      await start(id, checked.body.confirmation_id).expect(409).expect(({ body }) => expect(body.code).toBe("HTTPS_START_CONFIRMATION_EXPIRED"));
      const renewed = await check(id).expect(200);
      state.db.prepare("UPDATE devices SET updated_at='edited' WHERE id=?").run(id);
      await start(id, renewed.body.confirmation_id).expect(409).expect(({ body }) => expect(body.code).toBe("HTTPS_START_CONFIRMATION_EXPIRED"));
      assertNoSsh();
    } finally { clock.mockRestore(); }
  });

  it("blocks simultaneous starts and edits, then refuses to commit after the device changes", async () => {
    const { id } = seed();
    const checked = await check(id).expect(200);
    const gate = gatedStart();
    const submitted = start(id, checked.body.confirmation_id).expect(409).then(result => result);
    try {
      await Promise.race([gate.entered, submitted.then(() => { throw new Error("Rust start was not dispatched"); })]);
      await start(id, checked.body.confirmation_id).expect(409).expect(({ body }) => expect(body.code).toBe("HTTPS_START_BUSY"));
      await request(app).post("/api/devices/update").set("Authorization", `Bearer ${aliceToken}`).send({ id, name: "Held" }).expect(409);
      await request(app).post("/api/devices/delete").set("Authorization", `Bearer ${aliceToken}`).send({ id }).expect(409);
      state.db.prepare("UPDATE devices SET enabled=0, updated_at='disabled' WHERE id=?").run(id);
    } finally { gate.release(); }
    expect((await submitted).body.code).toBe("DEVICE_SETTINGS_CHANGED");
    expect(authentications).toEqual(["password"]);
    expect(state.rustStart).toHaveBeenCalledOnce();
    expect(read(id).enabled).toBe(0);
  });

  it("rechecks the product login after the start command before returning a receipt", async () => {
    const login = `fixture-revoked-${randomUUID()}`;
    authTokenOwners.set(login, alice);
    const { id } = seed();
    const gate = gatedStart();
    try {
      const checked = await check(id, {}, connectionId, login).expect(200);
      const submitted = start(id, checked.body.confirmation_id, connectionId, login).expect(401).then(result => result);
      try {
        await Promise.race([gate.entered, submitted.then(() => { throw new Error("Rust start was not dispatched"); })]);
        authService.revokeCredentials({ authorization: `Bearer ${login}` });
      } finally { gate.release(); }
      expect((await submitted).body.code).toBe("UNAUTHORIZED");
    } finally { authTokenOwners.delete(login); }
  });

  it("masks SSH authentication and CLI diagnostics and consumes the confirmation", async () => {
    const { id } = seed();
    const first = await check(id).expect(200);
    const rejectedPassword = `${password} rejected`;
    const refused = await start(id, first.body.confirmation_id, connectionId, aliceToken, rejectedPassword).expect(403);
    expect(refused.body.code).toBe("SSH_DEVICE_AUTH_REQUIRED");
    expect(refused.text).not.toContain(rejectedPassword);
    expect(state.rustStart).not.toHaveBeenCalled();
    await start(id, first.body.confirmation_id).expect(409).expect(({ body }) => expect(body.code).toBe("HTTPS_START_CONFIRMATION_EXPIRED"));
    const fresh = await check(id).expect(200);
    const original = read(id);
    state.rustStart.mockRejectedValueOnce(new Error(`fixture remote output: ${password} ${runtimeToken}`));
    const failed = await start(id, fresh.body.confirmation_id).expect(502);
    expect(failed.body.code).toBe("SSH_DEVICE_RUNTIME_START_FAILED");
    for (const secret of [password, runtimeToken, "fixture remote output"]) expect(failed.text).not.toContain(secret);
    expect(read(id)).toEqual(original);
    expect(authentications).toEqual(["password", "password"]);
  });
});

describe("Rust HTTPS management through the Rust CLI", () => {
  it("starts through the Rust CLI, requires the Engine and this host to reach its proven instance, and leaves the row alone", async () => {
    const { deviceId, port } = await stoppedRuntime();
    const device = seed({ deviceId, port, config: rust(true) });
    const original = read(device.id);
    let startedInstance: string | undefined;
    state.rustStart.mockImplementation(async () => {
      await runRuntime(deviceId, port);
      startedInstance = await runtimeInstanceId(port);
      return rustProof(deviceId, startedInstance);
    });
    const probe = vi.spyOn(AnywhereClient.prototype, "probeDevice");
    try {
      const status = () => request(app).post("/api/devices/status").set("Authorization", `Bearer ${aliceToken}`)
        .send({ connection_id: connectionId }).expect(200);
      expect((await status()).body.devices).toContainEqual(expect.objectContaining({ device_id: deviceId, online: false }));
      const checked = await check(device.id).expect(200);
      expect(checked.body).toEqual({ confirmation_id: expect.any(String), host: sshAddress().host, port: sshAddress().port, fingerprint, trusted: true });
      const reply = await start(device.id, checked.body.confirmation_id).expect(200);
      expect(reply.body).toEqual({ ...device, started: true });
      expect(reply.headers["cache-control"]).toBe("no-store");
      await vi.waitFor(() => expect(sshSockets.size).toBe(0));
      expect(state.rustStart).toHaveBeenCalledExactlyOnceWith(expect.any(Object), expect.objectContaining({
        digest: rustDigest, deviceSha256: rustDeviceSha256, minimumGlibc: "2.28" }), {
        deviceId, root: installationRoot, endpointHost: "127.0.0.1", port, caSha256: rustCaSha256(), tokenSha256: tokenSha256(),
      }, credential());
      expect(startedInstance).toEqual(expect.any(String));
      expect(probe).toHaveBeenCalled();
      expect((await status()).body.devices).toContainEqual(expect.objectContaining({ device_id: deviceId, online: true }));
      await start(device.id, checked.body.confirmation_id).expect(409)
        .expect(({ body }) => expect(body.code).toBe("HTTPS_START_CONFIRMATION_EXPIRED"));
      expect(state.rustStop).not.toHaveBeenCalled();
      expect(state.rustUpgrade).not.toHaveBeenCalled();
      expect(state.rustUpload).not.toHaveBeenCalled();
      expect(read(device.id)).toEqual(original);
      expect(authentications).toEqual(["password"]);
      expect(commands).toEqual([]);
    } finally { probe.mockRestore(); }
  });

  it("refuses a start whose Engine probe answers with another Runtime instance", async () => {
    const { deviceId, port } = await stoppedRuntime();
    const device = seed({ deviceId, port });
    const original = read(device.id);
    state.rustStart.mockImplementation(async () => {
      await runRuntime(deviceId, port);
      return rustProof(deviceId, randomUUID());
    });
    const reply = await start(device.id, (await check(device.id).expect(200)).body.confirmation_id).expect(502);
    expect(reply.body).toMatchObject({ code: "HTTPS_START_UNREACHABLE", retryable: true });
    expect(reply.text).not.toContain(runtimeToken);
    expect(reply.text).not.toContain(deviceRoot);
    expect(state.rustStart).toHaveBeenCalledOnce();
    expect(commands).toEqual([]);
    expect(read(device.id)).toEqual(original);
  });

  it("stops through the Rust CLI without probing HTTPS", async () => {
    const device = seed({ config: rust(true) });
    const original = read(device.id);
    state.rustStop.mockResolvedValue(undefined);
    const probe = vi.spyOn(AnywhereClient.prototype, "probeDevice");
    try {
      const checked = await check(device.id, { action: "stop" }).expect(200);
      await start(device.id, checked.body.confirmation_id).expect(409)
        .expect(({ body }) => expect(body.code).toBe("HTTPS_START_CONFIRMATION_EXPIRED"));
      await start(device.id, checked.body.confirmation_id, connectionId, aliceToken, password, "stop")
        .expect(200).expect({ ...device, stopped: true }).expect("Cache-Control", "no-store");
      expect(state.rustStop).toHaveBeenCalledExactlyOnceWith(expect.any(Object), expect.objectContaining({ digest: rustDigest }), {
        deviceId: device.device_id, root: installationRoot, endpointHost: "127.0.0.1", port: 8443,
        caSha256: rustCaSha256(), tokenSha256: tokenSha256(),
      });
      expect(state.rustStart).not.toHaveBeenCalled();
      expect(probe).not.toHaveBeenCalled();
      expect(read(device.id)).toEqual(original);
      expect(authentications).toEqual(["password"]);
    } finally { probe.mockRestore(); }
  });

  it("a Runtime installed as root passes its accepted risk to every management operation", async () => {
    // Root could only get installed because the user accepted the risk; the persisted account name is the
    // fact that carries that acceptance into start, stop, upgrade and uninstall, or root would strand itself.
    const device = seed({ config: { ...rust(true), https_install_ssh: { ...pinnedSsh(), username: "root" } } });
    state.rustStop.mockResolvedValue(undefined);
    const checked = await check(device.id, { action: "stop" }).expect(200);
    await start(device.id, checked.body.confirmation_id, connectionId, aliceToken, password, "stop").expect(200);
    expect(state.rustStop).toHaveBeenCalledExactlyOnceWith(expect.any(Object), expect.any(Object),
      expect.objectContaining({ acceptRootRisk: true }));
    // A non-root record never invents the acknowledgement.
    state.rustStop.mockClear();
    const ordinary = seed({ config: rust(true) });
    const ordinaryChecked = await check(ordinary.id, { action: "stop" }).expect(200);
    await start(ordinary.id, ordinaryChecked.body.confirmation_id, connectionId, aliceToken, password, "stop").expect(200);
    expect(state.rustStop).toHaveBeenCalledExactlyOnceWith(expect.any(Object), expect.any(Object),
      expect.not.objectContaining({ acceptRootRisk: expect.anything() }));
  });

  it("uninstalls through the device's own binary and strips the installation facts, keeping the SSH address", async () => {
    const device = seed({ config: rust(true) });
    state.rustUninstall.mockResolvedValue({ packages: 1, privateDirectory: true });
    const probe = vi.spyOn(AnywhereClient.prototype, "probeDevice");
    try {
      const checked = await check(device.id, { action: "uninstall" }).expect(200);
      // The whole reply is matched for equality, which is what shows that `removed` names a package count
      // and the private directory and nothing else: no service and no unit (contract §4), because the
      // Runtime is manually managed and never had either.
      await start(device.id, checked.body.confirmation_id, connectionId, aliceToken, password, "uninstall")
        .expect(200).expect({ ...device, uninstalled: true,
          removed: { packages: 1, privateDirectory: true } });
      // The device's own binary did the work, addressed by the same verified target a stop would use.
      expect(state.rustUninstall).toHaveBeenCalledExactlyOnceWith(expect.any(Object), expect.objectContaining({ digest: rustDigest }), {
        deviceId: device.device_id, root: installationRoot, endpointHost: "127.0.0.1", port: 8443,
        caSha256: rustCaSha256(), tokenSha256: tokenSha256(),
      });
      expect(state.rustStop).not.toHaveBeenCalled();
      expect(state.rustStart).not.toHaveBeenCalled();
      expect(probe).not.toHaveBeenCalled();
      // The record no longer claims a Runtime: the card returns to "install", while the SSH address and the
      // install location stay so a reinstall does not ask for the host again.
      const saved = savedConfig(device.id);
      for (const gone of ["https_installed", "https_runtime_mode", "https_runtime_implementation",
          "https_runtime_artifact_digest", "https_runtime_device_sha256", "https_runtime_contract_digest",
          "https_autostart", "https_install_root", "tls_ca_pem"]) {
        expect(saved).not.toHaveProperty(gone);
      }
      expect(saved).toMatchObject({ https_install_ssh: expect.objectContaining({ username: expect.any(String) }), root_path: deviceRoot });
      expect(authentications).toEqual(["password"]);
    } finally { probe.mockRestore(); }
  });

  it("uses the verified installation root for start and upgrade after editing the data directory", async () => {
    const { deviceId, port } = await stoppedRuntime();
    const { id } = seed({ deviceId, port, config: rustWithIdentity(true) });
    const editedRoot = fs.mkdtempSync(path.join(deviceRoot, "edited-directory-"));
    await request(app).post("/api/devices/update").set("Authorization", `Bearer ${aliceToken}`)
      .send({ id, config: { root_path: editedRoot } }).expect(200);
    const before = read(id);
    expect(savedConfig(id)).toMatchObject({ root_path: editedRoot, https_install_root: installationRoot });
    const target = { deviceId, root: installationRoot, endpointHost: "127.0.0.1", port, caSha256: rustCaSha256(), tokenSha256: tokenSha256() };
    state.rustStart.mockImplementation(async () => {
      await runRuntime(deviceId, port);
      return rustProof(deviceId, await runtimeInstanceId(port));
    });
    await start(id, (await check(id).expect(200)).body.confirmation_id).expect(200);
    expect(state.rustStart).toHaveBeenCalledExactlyOnceWith(expect.any(Object), expect.objectContaining({ digest: rustDigest }), target,
      credential());
    await stopRuntime();
    state.rustUpgrade.mockResolvedValue({ running: false });
    const confirmed = await check(id, { action: "upgrade" }).expect(200);
    await start(id, confirmed.body.confirmation_id, connectionId, aliceToken, password, "upgrade").expect(200);
    expect(state.rustUpgrade).toHaveBeenCalledExactlyOnceWith(expect.any(Object), expect.objectContaining({ digest: rustDigest }), target,
      { artifactDigest: rustDigest, deviceSha256: rustDeviceSha256 }, credential());
    expect(read(id)).toEqual({ ...before, updated_at: expect.any(String) });
  });

  it("uses an expired saved CA identity for Rust SSH management", async () => {
    const { id } = seed();
    const probe = vi.spyOn(AnywhereClient.prototype, "probeDevice");
    const clock = vi.spyOn(Date, "now").mockReturnValue(Date.parse(new X509Certificate(caPem).validTo) + 1_000);
    try {
      const confirmed = await check(id, { action: "stop" }).expect(200);
      await start(id, confirmed.body.confirmation_id, connectionId, aliceToken, password, "stop").expect(200);
      expect(state.rustStop).toHaveBeenCalledExactlyOnceWith(expect.any(Object), expect.any(Object), expect.objectContaining({ caSha256: rustCaSha256() }));
      expect(probe).not.toHaveBeenCalled();
    } finally { clock.mockRestore(); probe.mockRestore(); }
  });

  it("passes the current HTTPS host and default port for a root URL", async () => {
    const { id, device_id } = seed();
    await updateEndpoint(id, "https://127.0.0.1/").expect(200);
    state.rustStart.mockRejectedValueOnce(new Error("Fixture CLI failure"));
    await start(id, (await check(id).expect(200)).body.confirmation_id).expect(502);
    expect(state.rustStart).toHaveBeenCalledExactlyOnceWith(expect.any(Object), expect.any(Object), expect.objectContaining({
      deviceId: device_id, caSha256: rustCaSha256(), endpointHost: "127.0.0.1", port: 443,
    }), credential());
  });

  it("distinguishes an SSH connection failure from HTTPS TLS and device identity failures", async () => {
    const stopped = await stoppedRuntime();
    const refused = seed({ config: { ...rust(), https_install_ssh: { ...pinnedSsh(), port: stopped.port } } });
    await start(refused.id, (await check(refused.id).expect(200)).body.confirmation_id).expect(502)
      .expect(({ body }) => expect(body.code).toBe("SSH_DEVICE_CONNECT_FAILED"));
    expect(state.rustStart).not.toHaveBeenCalled();
    const port = await runRuntime(stopped.deviceId);
    for (const [ca, deviceId, code] of [[wrongCaPem, stopped.deviceId, "DEVICE_TLS_VERIFICATION_FAILED"],
      [caPem, "different-runtime", "HTTPS_START_UNREACHABLE"]]) {
      const { id } = seed({ ca, deviceId, port });
      const original = read(id);
      state.rustStart.mockResolvedValueOnce(rustProof(deviceId, await runtimeInstanceId(port)));
      const failed = await start(id, (await check(id).expect(200)).body.confirmation_id).expect(502);
      expect(failed.body.code).toBe(code);
      for (const secret of [password, runtimeToken, "BEGIN CERTIFICATE", fingerprint]) expect(failed.text).not.toContain(secret);
      expect(read(id)).toEqual(original);
    }
    expect(state.rustStart).toHaveBeenCalledTimes(2);
  });

  it("maps an unconfirmed Rust start without retry or another dispatch", async () => {
    const { id } = seed();
    const original = read(id);
    state.rustStart.mockRejectedValueOnce(Object.assign(new Error("Fixture start reply lost"), { code: "SSH_DEVICE_RUNTIME_START_UNCONFIRMED" }));
    const confirmed = await check(id).expect(200);
    await start(id, confirmed.body.confirmation_id).expect(409)
      .expect(({ body }) => expect(body).toMatchObject({ code: "SSH_DEVICE_RUNTIME_START_UNCONFIRMED", retryable: false }));
    await start(id, confirmed.body.confirmation_id).expect(409)
      .expect(({ body }) => expect(body.code).toBe("HTTPS_START_CONFIRMATION_EXPIRED"));
    expect(state.rustStart).toHaveBeenCalledOnce();
    expect(read(id)).toEqual(original);
    expect(commands).toEqual([]);
  });

  it.each(["enable_autostart", "disable_autostart"])("rejects the unsupported action %s before SSH", async action => {
    const device = seed();
    const original = read(device.id);
    await check(device.id, { action }).expect(400)
      .expect(({ body }) => expect(body.code).toBe("HTTPS_START_INVALID_INPUT"));
    await request(app).post("/api/devices/https-start").set("Authorization", `Bearer ${aliceToken}`)
      .send({ id: device.id, connection_id: connectionId, confirmation_id: randomUUID(), password, action }).expect(400)
      .expect(({ body }) => expect(body.code).toBe("HTTPS_START_INVALID_INPUT"));
    assertNoSsh();
    expect(read(device.id)).toEqual(original);
  });

  it("passes a missing Rust installation through as a refusal and releases the SSH session", async () => {
    const device = seed();
    const original = read(device.id);
    state.rustStart.mockRejectedValueOnce(Object.assign(new Error("Fixture missing"), { code: "SSH_DEVICE_NOT_INSTALLED" }));
    const checked = await check(device.id).expect(200);
    const reply = await start(device.id, checked.body.confirmation_id).expect(409);
    expect(reply.body).toMatchObject({ code: "SSH_DEVICE_NOT_INSTALLED", retryable: false });
    expect(reply.body).not.toHaveProperty("reinstall_id");
    expect(reply.body).not.toHaveProperty("installation_missing");
    expect(state.rustStart).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(sshSockets.size).toBe(0));
    expect(commands).toEqual([]);
    expect(read(device.id)).toEqual(original);
  });

  it("a start refuses a package other than the installed one before opening SSH", async () => {
    const other = seed({ config: { ...rust(), https_runtime_artifact_digest: sha256("another Rust package") } });
    const original = read(other.id);
    await check(other.id).expect(409).expect(({ body, text }) => {
      expect(body).toMatchObject({ code: "SSH_DEVICE_RUNTIME_ARTIFACT_MISMATCH", retryable: false });
      expect(body).not.toHaveProperty("confirmation_id");
      expect(text).not.toContain("another Rust package");
    });
    await start(other.id, randomUUID(), connectionId, aliceToken, password).expect(409)
      .expect(({ body }) => expect(body.code).toBe("HTTPS_START_CONFIRMATION_EXPIRED"));
    assertNoSsh();
    expect(read(other.id)).toEqual(original);
  });

  it("a stop or uninstall is not blocked by a newer bundled package: the device's own binary does the work", async () => {
    // The installed record names an older package than this build carries. Stopping and removing must still
    // be possible — they are carried out by the binary already on the device, not the bundled one.
    const other = seed({ config: { ...rust(), https_runtime_artifact_digest: sha256("another Rust package") } });
    for (const action of ["stop", "uninstall"] as const) {
      const checked = await check(other.id, { action }).expect(200);
      expect(checked.body.confirmation_id).toBeTruthy();
      expect(checked.body.trusted).toBe(true);
    }
    assertNoSsh();
  });

  it("refuses a build without the Rust Device package by name, before SSH", async () => {
    const { id } = seed();
    await closeSshDeviceHost();
    configureSshDeviceHost({});
    try {
      await check(id).expect(503).expect(({ body }) => {
        expect(body).toMatchObject({ code: "SSH_DEVICE_ARTIFACT_UNAVAILABLE", retryable: false });
        expect(body).not.toHaveProperty("confirmation_id");
      });
      assertNoSsh();
    } finally { await closeSshDeviceHost(); configureHost(); }
  });

  it("rejects invalid Rust declarations and damaged manual installation settings", async () => {
    // Each of these names an installation no management script could find: a package digest that is not a
    // digest, an implementation that is not the Rust one, or an install location the installer would refuse.
    // None of it can be mended on the host, so each is refused before SSH, by the one code that says the
    // record is damaged and the Runtime has to be installed again.
    for (const override of [
      { https_runtime_artifact_digest: undefined }, { https_runtime_implementation: undefined },
      { https_runtime_implementation: "node" }, { https_runtime_artifact_digest: rustDigest.toUpperCase() },
      { https_runtime_artifact_digest: "abc" }, { https_runtime_artifact_digest: `${rustDigest}:` },
      { https_install_root: "~/not-resolved" }, { https_install_root: `${installationRoot}/../other` }, { https_autostart: "false" },
    ]) {
      const config = { ...rust(), ...override };
      const { id } = seed({ config });
      await check(id).expect(409).expect(({ body }) => expect(body.code).toBe("HTTPS_UPGRADE_RECORD_DAMAGED"));
      await start(id, randomUUID()).expect(409).expect(({ body }) => expect(body.code).toBe("HTTPS_UPGRADE_RECORD_DAMAGED"));
    }
    const { id } = seed({ config: { ...systemd(), https_runtime_implementation: "rust", https_runtime_artifact_digest: rustDigest } });
    await check(id).expect(409).expect(({ body }) => expect(body.code).toBe("HTTPS_UPGRADE_RECORD_DAMAGED"));
    assertNoSsh();
  });

  it("keeps the Rust fields out of the ordinary create and update routes", async () => {
    const device = seed();
    const original = read(device.id);
    for (const field of [{ https_runtime_implementation: "rust" }, { https_runtime_artifact_digest: rustDigest }]) {
      await request(app).post("/api/devices/update").set("Authorization", `Bearer ${aliceToken}`)
        .send({ id: device.id, config: field }).expect(400);
    }
    await request(app).post("/api/devices/update").set("Authorization", `Bearer ${aliceToken}`)
      .send({ id: device.id, name: "Renamed Rust fixture" }).expect(200);
    expect(savedConfig(device.id)).toMatchObject({ https_runtime_implementation: "rust", https_runtime_artifact_digest: rustDigest });
    expect(read(device.id).headers).toBe(original.headers);
  });

  it("maps proof naming another device to UNCONFIRMED and issues no second start", async () => {
    const device = seed();
    const original = read(device.id);
    state.rustStart.mockResolvedValueOnce(rustProof("different-runtime", randomUUID()));
    const first = await start(device.id, (await check(device.id).expect(200)).body.confirmation_id).expect(409);
    expect(first.body).toMatchObject({ code: "SSH_DEVICE_RUNTIME_START_UNCONFIRMED", retryable: false });
    expect(state.rustStart).toHaveBeenCalledOnce();
    expect(read(device.id)).toEqual(original);
  });

  describe("the route hands the transport the credential it must confirm with, and reports a start it could not confirm", () => {
    it("gives the start the saved token and the saved CA, in memory, and leaves neither in the reply or the log", async () => {
      const device = seed();
      const original = read(device.id);
      // A start the transport does not confirm: the route's own handling of that is covered below. What is
      // under test here is only what the route handed over, so the reply needs no live Runtime behind it.
      state.rustStart.mockRejectedValueOnce(Object.assign(new Error(`fixture: not confirmed ${runtimeToken}`), {
        code: "SSH_DEVICE_RUNTIME_START_UNCONFIRMED" }));
      const logged: string[] = [];
      const warning = vi.spyOn(console, "warn").mockImplementation((...parts: unknown[]) => { logged.push(parts.map(String).join(" ")); });
      try {
        const reply = await start(device.id, (await check(device.id).expect(200)).body.confirmation_id).expect(409);
        // The confirmation is made with exactly what this product saved: the token it issued at install,
        // opened from the sealed store for this call, and the CA it recorded.
        expect(state.rustStart).toHaveBeenCalledExactlyOnceWith(expect.any(Object), expect.any(Object), expect.any(Object),
          { token: runtimeToken, caPem });
        // The credential is the product's to use, not to publish: not in the reply, not in the log — even
        // when the transport's own error text happens to carry it.
        expect(reply.text).not.toContain(runtimeToken);
        expect(reply.text).not.toContain("BEGIN CERTIFICATE");
        expect(logged.length).toBeGreaterThan(0);
        for (const line of logged) { expect(line).not.toContain(runtimeToken); expect(line).not.toContain("BEGIN CERTIFICATE"); }
        expect(read(device.id)).toEqual(original);
      } finally { warning.mockRestore(); }
    }, 30_000);

    it("gives an upgrade the same credential, and keeps the saved identity when the confirmation does not hold", async () => {
      const device = seed({ config: rustWithIdentity(false, olderIdentity) });
      const original = read(device.id);
      state.rustUpgrade.mockRejectedValueOnce(Object.assign(new Error("fixture: the upgraded Runtime did not confirm"), {
        code: "SSH_DEVICE_RUNTIME_UPGRADE_AUTH_FAILED" }));
      const reply = await start(device.id, (await check(device.id, { action: "upgrade" }).expect(200)).body.confirmation_id,
        connectionId, aliceToken, password, "upgrade").expect(409);
      expect(reply.body).toMatchObject({ code: "SSH_DEVICE_RUNTIME_UPGRADE_AUTH_FAILED", retryable: false });
      const [client, artifact, target, previous, secret] = state.rustUpgrade.mock.calls[0]!;
      expect(state.rustUpload.mock.calls[0]![0]).toBe(client);
      expect(artifact).toMatchObject({ digest: rustDigest, deviceSha256: rustDeviceSha256 });
      expect(previous).toEqual(leftPackage);
      expect(secret).toEqual({ token: runtimeToken, caPem });
      expect(JSON.stringify(secret)).not.toContain(password);
      // The record still names the old package: nothing was saved for an upgrade that did not confirm.
      expect(read(device.id)).toEqual(original);
      expect(reply.text).not.toContain(runtimeToken);
      expect(reply.text).not.toContain("BEGIN CERTIFICATE");
    }, 30_000);

    /*
     * The three ways a confirmation does not hold — the Runtime names another Device, refuses the saved
     * token, or presents another certificate — are each proved for real, against the product's own probe,
     * in `remote-runtime-probe.test.ts` and `ssh-device-transport.rust-manual.test.ts`. What is the route's
     * to prove is what becomes of them: every one reaches the caller as the same refusal, a start nobody
     * confirmed, and the route neither tries again nor saves anything.
     */
    it.each([
      ["the Runtime names another Device", "SSH_DEVICE_RUNTIME_START_UNCONFIRMED"],
      ["the Runtime refuses the saved token", "SSH_DEVICE_RUNTIME_START_UNCONFIRMED"],
      ["the Runtime presents another certificate than the one installed", "SSH_DEVICE_RUNTIME_START_UNCONFIRMED"],
    ])("reports a start %s as UNCONFIRMED, once, and saves nothing", async (_what, code) => {
      const device = seed();
      const original = read(device.id);
      state.rustStart.mockRejectedValueOnce(Object.assign(new Error("fixture: not confirmed"), { code }));
      const confirmed = (await check(device.id).expect(200)).body.confirmation_id;
      const reply = await start(device.id, confirmed).expect(409);
      expect(reply.body).toMatchObject({ code, retryable: false });
      expect(reply.text).not.toContain(runtimeToken);
      expect(reply.text).not.toContain("BEGIN CERTIFICATE");
      // The confirmation was consumed: a retry with it is expired, and no second start is dispatched.
      await start(device.id, confirmed).expect(409).expect(({ body }) => expect(body.code).toBe("HTTPS_START_CONFIRMATION_EXPIRED"));
      expect(state.rustStart).toHaveBeenCalledOnce();
      expect(read(device.id)).toEqual(original);
    }, 30_000);

    it("a token that cannot be opened is refused by name, and no start is ever asked to confirm without one", async () => {
      // The route opens the token when it addresses the target, which is after it has logged in: the saved
      // digests it sends the host are of no use for the confirmation itself. A token that cannot be opened
      // therefore ends the request there — before any script is sent, so there is no credential-less start
      // to confirm or misreport — and the session is released.
      const device = seed();
      const original = read(device.id);
      const http = await import("../services/http-device-config");
      const unopened = vi.spyOn(http, "httpCredentialForDevice").mockReturnValue(null);
      try {
        const confirmed = await check(device.id).expect(200);
        const reply = await start(device.id, confirmed.body.confirmation_id).expect(503);
        expect(reply.body.code).toBe("DEVICE_TOKEN_UNAVAILABLE");
        expect(state.rustStart).not.toHaveBeenCalled();
        expect(state.rustStop).not.toHaveBeenCalled();
        expect(state.rustUpgrade).not.toHaveBeenCalled();
        expect(authentications).toEqual(["password"]);
        await vi.waitFor(() => expect(sshSockets.size).toBe(0));
        expect(read(device.id)).toEqual(original);
      } finally { unopened.mockRestore(); }
    }, 30_000);
  });

  describe("Rust HTTPS upgrade preserves the old identity until the outcome is verified", () => {
    const checkUpgrade = (id: string) => check(id, { action: "upgrade" }).expect(200);
    const upgrade = (id: string, confirmation: string) => start(id, confirmation, connectionId, aliceToken, password, "upgrade");

    it("records the new archive, executable and contract identity for a Runtime that stayed stopped, and keeps its boot setting", async () => {
      const { deviceId, port } = await stoppedRuntime();
      const device = seed({ deviceId, port, config: rustWithIdentity(true, olderIdentity) });
      const original = read(device.id);
      const originalConfig = savedConfig(device.id);
      expect(originalConfig).toMatchObject({ https_runtime_artifact_digest: olderIdentity.artifactDigest,
        https_runtime_device_sha256: olderIdentity.deviceSha256, https_runtime_protocol_version: olderIdentity.protocolVersion });
      state.db.exec("CREATE TRIGGER preserve_headers BEFORE UPDATE OF headers ON devices BEGIN SELECT RAISE(ABORT, 'headers are read-only'); END");
      state.rustUpgrade.mockResolvedValue({ running: false });
      const probe = vi.spyOn(AnywhereClient.prototype, "probeDevice");
      try {
        const checked = await checkUpgrade(device.id);
        const reply = await upgrade(device.id, checked.body.confirmation_id).expect(200);
        expect(reply.body).toEqual({ ...device, updated: true, running: false });
        expect(reply.headers["cache-control"]).toBe("no-store");
        expect(state.rustUpload).toHaveBeenCalledExactlyOnceWith(expect.any(Object), expect.objectContaining({ digest: rustDigest, deviceSha256: rustDeviceSha256 }));
        expect(state.rustUpgrade).toHaveBeenCalledOnce();
        const [client, artifact, target, previous] = state.rustUpgrade.mock.calls[0];
        expect(state.rustUpload.mock.calls[0][0]).toBe(client);
        expect(artifact).toMatchObject({ digest: rustDigest, deviceSha256: rustDeviceSha256 });
        expect(target).toMatchObject({ deviceId, root: installationRoot, endpointHost: "127.0.0.1", port, caSha256: rustCaSha256(), tokenSha256: tokenSha256() });
        expect(previous).toEqual(leftPackage);
        expect(JSON.stringify(previous)).not.toContain(runtimeToken);
        expect(savedConfig(device.id)).toEqual({ ...originalConfig, ...bundled() });
        expect(read(device.id)).toMatchObject({ headers: original.headers, base_url: original.base_url, enabled: original.enabled });
        expect(read(device.id).updated_at).not.toBe(original.updated_at);
        expect(authentications).toEqual(["password"]);
        expect(commands).toEqual([]);
        expect(state.rustStart).not.toHaveBeenCalled();
        expect(state.rustStop).not.toHaveBeenCalled();
        expect(probe).not.toHaveBeenCalled();
        for (const secret of [runtimeToken, rustDigest, rustDeviceSha256]) expect(reply.text).not.toContain(secret);
      } finally { probe.mockRestore(); }
    });

    it("brings a running Runtime to the new package and requires the Engine and this host to reach the instance it proved", async () => {
      const { deviceId, port } = await stoppedRuntime();
      const device = seed({ deviceId, port, config: rustWithIdentity(false, olderIdentity) });
      const original = read(device.id);
      let upgradedInstance: string | undefined;
      state.rustUpgrade.mockImplementation(async () => {
        await runRuntime(deviceId, port);
        upgradedInstance = await runtimeInstanceId(port);
        return { running: true, proof: rustProof(deviceId, upgradedInstance) };
      });
      const probe = vi.spyOn(AnywhereClient.prototype, "probeDevice");
      try {
        const checked = await checkUpgrade(device.id);
        const reply = await upgrade(device.id, checked.body.confirmation_id).expect(200);
        expect(reply.body).toEqual({ ...device, updated: true, running: true });
        expect(state.rustUpgrade).toHaveBeenCalledOnce();
        expect(state.rustUpload).toHaveBeenCalledOnce();
        expect(upgradedInstance).toEqual(expect.any(String));
        // A successful response requires the Engine and the product's separate file connection to match the proof.
        expect(probe).toHaveBeenCalled();
        expect(savedConfig(device.id)).toMatchObject({ ...bundled(), https_autostart: false });
        expect(read(device.id)).toMatchObject({ headers: original.headers, base_url: original.base_url });
        expect(authentications).toEqual(["password"]);
        expect(state.rustStart).not.toHaveBeenCalled();
        expect(state.rustStop).not.toHaveBeenCalled();
        for (const secret of [runtimeToken, rustDigest, rustDeviceSha256]) expect(reply.text).not.toContain(secret);
      } finally { probe.mockRestore(); }
    });

    it("refuses to verify an upgraded Runtime the Engine reaches on another instance, and keeps the record as it was", async () => {
      const { deviceId, port } = await stoppedRuntime();
      const device = seed({ deviceId, port, config: rustWithIdentity(false, olderIdentity) });
      const original = read(device.id);
      state.rustUpgrade.mockImplementation(async () => {
        await runRuntime(deviceId, port);
        return { running: true, proof: rustProof(deviceId, randomUUID()) };
      });
      const checked = await checkUpgrade(device.id);
      const reply = await upgrade(device.id, checked.body.confirmation_id).expect(502);
      expect(reply.body.code).toBe("HTTPS_UPGRADE_ENGINE_UNVERIFIED");
      expect(read(device.id)).toEqual(original);
      expect(savedConfig(device.id)).toMatchObject({ https_runtime_artifact_digest: olderIdentity.artifactDigest,
        https_runtime_device_sha256: olderIdentity.deviceSha256 });
      expect(authentications).toEqual(["password"]);
    });

    it("keeps the old identity when the Engine verifies the upgrade but the product cannot list the directory", async () => {
      const { deviceId, port } = await stoppedRuntime();
      const device = seed({ deviceId, port, config: { ...rustWithIdentity(false, olderIdentity),
        root_path: path.join(deviceRoot, "missing-workspace") } });
      const original = read(device.id);
      state.rustUpgrade.mockImplementation(async () => {
        await runRuntime(deviceId, port);
        return { running: true, proof: rustProof(deviceId, await runtimeInstanceId(port)) };
      });
      const checked = await checkUpgrade(device.id);
      const reply = await upgrade(device.id, checked.body.confirmation_id).expect(502);
      expect(reply.body).toMatchObject({ code: "HTTPS_UPGRADE_DIRECTORY_UNAVAILABLE", retryable: true });
      expect(reply.text).not.toContain(deviceRoot);
      expect(reply.text).not.toContain(runtimeToken);
      expect(read(device.id)).toEqual(original);
    });

    it("keeps the record when the CLI refuses the upgrade, and never starts or stops anything", async () => {
      const device = seed({ config: rustWithIdentity(false, olderIdentity) });
      const original = read(device.id);
      state.rustUpgrade.mockRejectedValue(Object.assign(new Error("old Runtime identity unverified"), {
        code: "SSH_DEVICE_RUNTIME_UPGRADE_IDENTITY_UNVERIFIED" }));
      const checked = await checkUpgrade(device.id);
      const reply = await upgrade(device.id, checked.body.confirmation_id).expect(409);
      expect(reply.body).toMatchObject({ code: "SSH_DEVICE_RUNTIME_UPGRADE_IDENTITY_UNVERIFIED", retryable: true });
      expect(reply.text).not.toContain(runtimeToken);
      expect(state.rustUpgrade).toHaveBeenCalledOnce();
      expect(state.rustStart).not.toHaveBeenCalled();
      expect(state.rustStop).not.toHaveBeenCalled();
      expect(read(device.id)).toEqual(original);
      expect(authentications).toEqual(["password"]);
    });

    it("refuses an upgrade whose saved package identity is missing, by name and before any SSH session", async () => {
      const device = seed();
      const original = read(device.id);
      expect(savedConfig(device.id)).not.toHaveProperty("https_runtime_device_sha256");
      // The host's upgrade switches between two named packages and rolls back to the first. Without the digests of
      // the package being left there is nothing to name, so the refusal says what is wrong and what to do — the
      // record is damaged and this Runtime must be installed again — instead of the generic management refusal.
      const rejected = await check(device.id, { action: "upgrade" }).expect(409);
      expect(rejected.body).toMatchObject({ code: "HTTPS_UPGRADE_RECORD_DAMAGED", retryable: false });
      expect(rejected.body.error).toMatch(/install/i);
      expect(rejected.body).not.toHaveProperty("confirmation_id");
      await upgrade(device.id, randomUUID()).expect(409).expect(({ body }) => expect(body.code).toBe("HTTPS_UPGRADE_RECORD_DAMAGED"));
      assertNoSsh();
      expect(read(device.id)).toEqual(original);
    });

    describe("an installation record written before Runtimes were paired by protocol version", () => {
      it("is upgraded in place: the missing protocol version is why it is incompatible, and the upgrade supplies one", async () => {
        const { deviceId, port } = await stoppedRuntime();
        const device = seed({ deviceId, port, config: legacyRust(true) });
        const before = savedConfig(device.id);
        expect(before).not.toHaveProperty("https_runtime_protocol_version");
        expect(before).toHaveProperty("https_runtime_device_sha256", olderIdentity.deviceSha256);
        expect(before).toHaveProperty("https_runtime_contract_digest");
        state.rustUpgrade.mockResolvedValue({ running: false });
        const checked = await checkUpgrade(device.id);
        expect(checked.body).toMatchObject({ confirmation_id: expect.any(String), trusted: true });
        const reply = await upgrade(device.id, checked.body.confirmation_id).expect(200);
        expect(reply.body).toEqual({ ...device, updated: true, running: false });
        expect(state.rustUpgrade).toHaveBeenCalledOnce();
        // The transport is given the two digests the host switches between, and no invented protocol version:
        // the record never had one, and the new package's own version is what gets written.
        const previous = state.rustUpgrade.mock.calls[0][3];
        // Exactly what a record that carries a protocol version hands over: the one the legacy record lacks
        // made no difference to the host, so it makes none here.
        expect(previous).toEqual(leftPackage);
        const after = savedConfig(device.id);
        expect(after).toMatchObject({ ...bundled(), https_autostart: true });
        expect(authentications).toEqual(["password"]);
        expect(state.rustStart).not.toHaveBeenCalled();
        expect(state.rustStop).not.toHaveBeenCalled();
      });

      it("is started in place, without the upgrade having to be guessed at", async () => {
        const { deviceId, port } = await stoppedRuntime();
        // The same shape as the record being upgraded above, with the package this build carries already on the
        // device: a start must run it, not refuse the record. Only the missing protocol version tells the two
        // apart, and a start has no use for one — it asks the device's own binary to run.
        const device = seed({ deviceId, port, config: legacyRust(false, { artifactDigest: rustDigest, deviceSha256: rustDeviceSha256 }) });
        expect(savedConfig(device.id)).not.toHaveProperty("https_runtime_protocol_version");
        expect(savedConfig(device.id)).toHaveProperty("https_runtime_device_sha256", rustDeviceSha256);
        const original = read(device.id);
        state.rustStart.mockImplementation(async () => {
          await runRuntime(deviceId, port);
          return rustProof(deviceId, await runtimeInstanceId(port));
        });
        const checked = await check(device.id).expect(200);
        expect(await start(device.id, checked.body.confirmation_id).expect(200)).toMatchObject({ body: { started: true } });
        expect(state.rustStart).toHaveBeenCalledOnce();
        expect(state.rustUpgrade).not.toHaveBeenCalled();
        // A start changes the running state, never the record.
        expect(read(device.id)).toEqual(original);
      });
    });

    describe("a Rust installation record whose package digests cannot be read", () => {
      const damaged = [
        ["a truncated executable digest", { https_runtime_device_sha256: "abc" }],
        ["an uppercase executable digest", { https_runtime_device_sha256: olderIdentity.deviceSha256.toUpperCase() }],
        ["the executable digest null", { https_runtime_device_sha256: null }],
        ["a non-digest archive digest", { https_runtime_artifact_digest: `${rustDigest}:` }],
        ["the archive digest null", { https_runtime_artifact_digest: null }],
        ["a protocol version of zero", { https_runtime_protocol_version: 0 }],
        ["a fractional protocol version", { https_runtime_protocol_version: 1.5 }],
        ["a protocol version that is not a number", { https_runtime_protocol_version: "3" }],
      ] as const;

      it.each(damaged)("refuses to start or upgrade a Runtime whose record has %s before any SSH session, and says it must be installed again", async (_damage, override) => {
        const device = seed({ config: { ...rustWithIdentity(false, olderIdentity), ...override } as Record<string, unknown> });
        const original = read(device.id);
        for (const action of [undefined, "upgrade"] as const) {
          // A value the installer wrote that is not a digest names a package that does not exist. The answer is
          // the same one for both, and it is given before SSH: the host cannot change what is saved here.
          const refused = await check(device.id, action ? { action } : {}).expect(409);
          expect(refused.body).toMatchObject({ code: "HTTPS_UPGRADE_RECORD_DAMAGED", retryable: false });
          expect(refused.body.error).toMatch(/install/i);
          expect(refused.body).not.toHaveProperty("confirmation_id");
          await start(device.id, randomUUID(), connectionId, aliceToken, password, action).expect(409)
            .expect(({ body }) => expect(body.code).toBe("HTTPS_UPGRADE_RECORD_DAMAGED"));
        }
        assertNoSsh();
        expect(read(device.id)).toEqual(original);
      });

      it("refuses an upgrade whose record has no executable digest before SSH, without inventing a value for it", async () => {
        const device = seed({ config: { ...rustWithIdentity(false, olderIdentity), https_runtime_device_sha256: undefined } as Record<string, unknown> });
        const original = read(device.id);
        expect(savedConfig(device.id)).not.toHaveProperty("https_runtime_device_sha256");
        // Absent is a record from before the installer recorded the executable digest, not a malformed one:
        // the other actions still run this Runtime. The upgrade is the one action that must name the package
        // being left, so it alone is refused, and no digest is made up to let it through.
        const refused = await check(device.id, { action: "upgrade" }).expect(409);
        expect(refused.body).toMatchObject({ code: "HTTPS_UPGRADE_RECORD_DAMAGED", retryable: false });
        expect(refused.body).not.toHaveProperty("confirmation_id");
        await upgrade(device.id, randomUUID()).expect(409).expect(({ body }) => expect(body.code).toBe("HTTPS_UPGRADE_RECORD_DAMAGED"));
        assertNoSsh();
        expect(read(device.id)).toEqual(original);
      });

      it("and lets that same record start, stop and uninstall", async () => {
        // The oldest Rust records carry the archive digest alone. Those actions run the package this build
        // carries or the device's own binary and never name the one being left, so the absent digest costs
        // them nothing; it costs the upgrade everything, as the refusal at the end shows. The archive is the
        // one this build carries, so a start is not refused for the package mismatch that rule exists for.
        const device = seed({ config: rust() });
        expect(savedConfig(device.id)).not.toHaveProperty("https_runtime_device_sha256");
        for (const action of ["stop", "uninstall"] as const) {
          expect((await check(device.id, { action }).expect(200)).body.confirmation_id).toBeTruthy();
        }
        expect((await check(device.id).expect(200)).body.confirmation_id).toBeTruthy();
        expect((await check(device.id, { action: "upgrade" }).expect(409)).body.code).toBe("HTTPS_UPGRADE_RECORD_DAMAGED");
        assertNoSsh();
      });

      it.each([["a damaged executable digest", { https_runtime_device_sha256: "abc" }],
        ["a damaged archive digest", { https_runtime_artifact_digest: `${rustDigest}:` }]] as const)(
        "uninstalls a Runtime whose record has %s, so that installing it again is possible", async (_damage, override) => {
          // The refusal above tells the user to uninstall and install again. That advice is only honest if the
          // uninstall is available for the very record that was refused, so it is carried out here end to end.
          const device = seed({ config: { ...rustWithIdentity(false, olderIdentity), ...override } as Record<string, unknown> });
          expect((await check(device.id, { action: "upgrade" }).expect(409)).body.code).toBe("HTTPS_UPGRADE_RECORD_DAMAGED");
          state.rustUninstall.mockResolvedValue({ packages: 1, privateDirectory: true });
          const confirmed = await check(device.id, { action: "uninstall" }).expect(200);
          const reply = await start(device.id, confirmed.body.confirmation_id, connectionId, aliceToken, password, "uninstall").expect(200);
          expect(reply.body).toEqual({ ...device, uninstalled: true, removed: { packages: 1, privateDirectory: true } });
          expect(state.rustUninstall).toHaveBeenCalledOnce();
          expect(authentications).toEqual(["password"]);
          // The installation facts are gone and the SSH address stays, so the card can offer a reinstall.
          const after = savedConfig(device.id);
          expect(after).not.toHaveProperty("https_installed");
          expect(after).not.toHaveProperty("https_runtime_implementation");
          expect(after.https_install_ssh).toEqual(pinnedSsh());
        });
    });

    it.each(["archive", "executable only"] as const)("refuses a change to the bundled %s after host confirmation, before SSH", async change => {
      const device = seed({ config: rustWithIdentity(false, olderIdentity) });
      const original = read(device.id);
      const checked = await checkUpgrade(device.id);
      const otherDirectory = fs.mkdtempSync(path.join(temp, "changed-package-"));
      fs.cpSync(rustDirectory, otherDirectory, { recursive: true });
      const manifestPath = path.join(otherDirectory, manifestName);
      const archive = path.join(otherDirectory, archiveName);
      const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
      expect(manifest.deviceSha256).toBe(rustDeviceSha256);
      if (change === "archive") {
        const otherPayload = Buffer.from("Rust device runtime fixture, rebuilt");
        fs.writeFileSync(archive, otherPayload);
        manifest.sha256 = sha256(otherPayload);
      }
      manifest.deviceSha256 = olderIdentity.deviceSha256;
      fs.writeFileSync(manifestPath, JSON.stringify(manifest));
      if (change === "executable only") {
        expect(fs.readFileSync(archive)).toEqual(rustPayload);
        expect(manifest.sha256).toBe(rustDigest);
      }
      await closeSshDeviceHost();
      configureHost(otherDirectory);
      try {
        const rejected = await upgrade(device.id, checked.body.confirmation_id).expect(409);
        expect(rejected.body).toMatchObject({ code: "SSH_DEVICE_RUNTIME_ARTIFACT_MISMATCH", retryable: false });
        expect(rejected.text).not.toContain(runtimeToken);
        assertNoSsh();
        expect(read(device.id)).toEqual(original);
      } finally {
        await closeSshDeviceHost();
        configureHost();
        fs.rmSync(otherDirectory, { recursive: true, force: true });
      }
    });
  });
});
