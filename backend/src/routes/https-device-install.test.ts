import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import { createServer, type Server as HttpServer } from "node:http";
import { createServer as createHttpsServer, request as httpsRequest, type Server as HttpsServer } from "node:https";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { DEVICE_PROTOCOL_VERSION } from "@anywhere-x/device-protocol";
import { AnywhereClient, registerProduct } from "@anywhere-x/engine-sdk";
import Database from "better-sqlite3";
import express from "express";
import { Server as SshServer, utils, type Connection } from "ssh2";
import request from "supertest";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceShareConfiguration, DeviceShareExportRequest, DeviceShareImportRequest, HttpsDeviceHostCheckRequest } from "../../../contracts/device-catalog";
import { startRustFixtureEngine, startRustHttpsDevice, freeFixturePort } from "../../test-fixtures/rust-backend";
import { rustPackage } from "../test-utils/ssh-device-remote-fixture";
import { productConfig } from "../config";
import { SCHEMA_SQL } from "../db/schema";
import { authMiddleware } from "../middleware/auth";
import { authService } from "../services/auth-service";
import { engineBackendServices, installEngineBackendServicesForTests } from "../services/engine/backend-context";
import type { TrustedEnginePrincipal } from "../services/engine/context";
import { httpCredentialForDevice, prepareHttpDeviceToken } from "../services/http-device-config";
import { requireDeviceForEngine } from "../services/device-resolver";
import { closeSshDeviceHost, configureSshDeviceHost } from "../services/ssh-device-host";
import * as sshTransport from "../services/ssh-device-transport";
import type { RustManualHttpsInstallation, RustManualHttpsInstallInput } from "../services/ssh-device-transport";
import { createDeviceRoutes } from "./devices";
import { createEngineSessionContextMiddleware } from "./engine-session-context";
import { createFilesRouter } from "./files";
import { rustHttpsTransport } from "./https-device-install";
import { clearSshPasswords, hasSshPassword, recalledSshPassword, rememberSshPassword } from "../services/ssh-password-memory";

/** Mock the Linux installer and use real SSH for host confirmation and password authentication. */
const state = vi.hoisted(() => {
  const rustInstall = vi.fn();
  return { db: null as unknown as Database.Database, rustInstall, installer: rustInstall, rustStart: vi.fn() };
});
vi.mock("../db", () => ({ getDb: () => state.db }));

const alice = "ALICE", bob = "BOB";
const password = "fixture one-time SSH password";
const token = `dc1_${randomBytes(32).toString("base64url")}`;
const authTokens = { [alice]: `fixture-${randomUUID()}`, [bob]: `fixture-${randomUUID()}` };
const authTokenOwners = new Map([[authTokens[alice], alice], [authTokens[bob], bob]]);
const sshSockets = new Set<Connection>();
const authentications: string[] = [];
let sshConnections = 0;
let engine: Awaited<ReturnType<typeof startRustFixtureEngine>> | undefined;
let temp: string;
let auth: HttpServer | undefined;
let ssh: SshServer | undefined;
let runtime: Awaited<ReturnType<typeof startRustHttpsDevice>> | undefined;
/** The Rust package under test. */
let rust: Awaited<ReturnType<typeof rustPackage>>;
/** What the package reader proves about the fixture: the Device executable's digest, as the route will record it. */
let rustDeviceSha256: string;
let fingerprint: string;
let authToken = authTokens[alice];
let connectionId: string;
let secondConnectionId: string;
let bobConnectionId: string;
let deviceRoot: string;
let tls: { key: string; cert: string };
let caPem: string;
let wrongCaPem: string;
let engineUrl: string;
let registered: Awaited<ReturnType<typeof registerProduct>>;
let app: express.Express;

function listen(server: HttpServer | HttpsServer | SshServer): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
  });
}
function portOf(server: HttpServer | HttpsServer | SshServer): number { return (server.address() as AddressInfo).port; }
function tlsFiles(directory: string) {
  const config = "fixture.cnf";
  fs.writeFileSync(path.join(directory, config), `[req]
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
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid:always
subjectAltName=DNS:localhost,IP:127.0.0.1
`);
  const openssl = (...args: string[]) => execFileSync("openssl", args, { cwd: directory, timeout: 5_000, stdio: "pipe" });
  const fixtureKey = ["-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-pkeyopt", "ec_param_enc:named_curve", "-nodes"];
  const ca = (file: string) => openssl("req", "-x509", ...fixtureKey, "-sha256", "-days", "1",
    "-config", config, "-extensions", "ca", "-subj", `/CN=${file} Fixture CA`, "-keyout", `${file}.key`, "-out", `${file}.pem`);
  ca("ca"); ca("wrong-ca");
  openssl("req", "-new", ...fixtureKey, "-config", config, "-subj", "/CN=Runtime fixture", "-keyout", "leaf.key", "-out", "leaf.csr");
  openssl("x509", "-req", "-in", "leaf.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial",
    "-days", "1", "-sha256", "-extfile", config, "-extensions", "leaf", "-out", "leaf.pem");
  const read = (file: string) => fs.readFileSync(path.join(directory, file), "utf8");
  tls = { key: read("leaf.key"), cert: read("leaf.pem") };
  caPem = read("ca.pem"); wrongCaPem = read("wrong-ca.pem");
}
function makeApp(dropSuccessfulReply = false) {
  const server = express();
  server.use(authMiddleware(), express.json());
  if (dropSuccessfulReply) server.use((req, res, next) => {
    if (req.method !== "POST" || req.path !== "/api/devices/https-install") { next(); return; }
    const json = res.json.bind(res);
    res.json = value => {
      if (dropSuccessfulReply && value?.created === true) {
        dropSuccessfulReply = false;
        expect(rows()).toHaveLength(1);
        res.destroy();
        return res;
      }
      return json(value);
    };
    next();
  });
  server.use("/api/devices", createDeviceRoutes(createEngineSessionContextMiddleware(engineBackendServices)));
  server.use("/api/files", createFilesRouter());
  return server;
}

beforeAll(async () => {
  temp = fs.realpathSync(fs.mkdtempSync(path.join(path.dirname(productConfig.dataRoot), "https-install-")));
  deviceRoot = path.join(temp, "workspace"); fs.mkdirSync(deviceRoot);
  tlsFiles(temp);
  const archive = "linux-x64-glibc.tar.gz", bytes = Buffer.from("installation fixture archive");
  fs.writeFileSync(path.join(temp, archive), bytes);
  fs.writeFileSync(path.join(temp, "linux-x64-glibc.json"), JSON.stringify({ schemaVersion: 1, bridgeVersion: 1, profile: "device-runtime", target: "linux-x64-glibc",
    protocolVersion: DEVICE_PROTOCOL_VERSION, archive,
    sha256: createHash("sha256").update(bytes).digest("hex"), minimumGlibc: "2.28", nodePath: "bin/node", entrypoint: "node_modules/@anywhere-x/device-runtime/dist/cli.js" }));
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
  });
  auth = createServer((req, res) => {
    const owner = authTokenOwners.get(req.headers.cookie?.split("=")[1] ?? "");
    res.writeHead(owner ? 200 : 401, { "content-type": "application/json" });
    res.end(JSON.stringify({ userId: owner }));
  });
  await Promise.all([listen(ssh), listen(auth)]);
  productConfig.auth.authEnabled = true;
  productConfig.auth.userInfoUrl = `http://127.0.0.1:${portOf(auth)}`;
  engine = await startRustFixtureEngine(temp);
  engineUrl = engine.baseUrl;
  registered = await registerProduct({ baseUrl: engineUrl, name: "https-install-fixture" });
  // The fixture supplies the Rust Device package used by the installer.
  rust = await rustPackage(temp, temp, path.join(temp, "fixture-device.log"));
  // Read through the same package reader the route uses, so the recorded digest is asserted against the real one.
  ({ deviceSha256: rustDeviceSha256 } = await sshTransport.readRustDeviceArtifact(rust.directory, true));
  configureSshDeviceHost({ rustArtifactDirectory: rust.directory });
}, 15_000);

beforeEach(async () => {
  state.db = new Database(":memory:"); state.db.exec(SCHEMA_SQL);
  state.rustInstall.mockReset();
  state.rustStart.mockReset();
  issuedToken = undefined;
  vi.spyOn(rustHttpsTransport, "install").mockImplementation(state.rustInstall);
  vi.spyOn(sshTransport, "startRustManualHttpsRuntime").mockImplementation(state.rustStart);
  sshConnections = 0; authentications.length = 0; authToken = authTokens[alice]; clearSshPasswords();
  const directory = engineBackendServices().directory;
  async function connection(owner: string) {
    const principal: TrustedEnginePrincipal = { owner_user_id: owner, authentication_mode: "authenticated_user", principal_epoch: "1" };
    return (await directory.create(principal, { name: "Authorized fixture Engine", endpoint: engineUrl, product_id: registered.product_id,
      private_key_pem: registered.private_key_pem, allow_configuration_snapshot: true })).connection_id;
  }
  connectionId = await connection(alice);
  secondConnectionId = await connection(alice);
  bobConnectionId = await connection(bob);
  app = makeApp();
});

async function stopRuntime() {
  const current = runtime;
  runtime = undefined;
  await current?.stop();
}

afterEach(async () => {
  try { await stopRuntime(); }
  finally {
    // vitest restores no spies here by default; without this the boundary would stay replaced across tests.
    vi.restoreAllMocks();
    state.db.close();
    installEngineBackendServicesForTests(undefined);
  }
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

function stableId(requestId: string, owner = alice) {
  return createHash("sha256").update("anywhere/https-install/device\0").update(JSON.stringify([owner, requestId])).digest("base64url").slice(0, 12);
}
/** Give the share test a registered Rust Runtime without running the installer. */
function seedRegisteredRuntime({ deviceId, baseUrl, name }: { deviceId: string; baseUrl: string; name: string }): string {
  const id = `dev_${randomUUID()}`, ts = new Date().toISOString();
  const headers = prepareHttpDeviceToken({ ownerUserId: alice, rowId: id, endpoint: baseUrl, tlsCaPem: caPem, token });
  const config = JSON.stringify({ root_path: deviceRoot, tls_ca_pem: caPem, https_installed: true,
    https_runtime_mode: "manual", https_install_root: deviceRoot, https_autostart: false, ...recordedRustPackage() });
  state.db.prepare(`INSERT INTO devices (id,owner_user_id,device_id,name,description,type,base_url,headers,config,enabled,sandbox_enabled,created_at,updated_at)
    VALUES (?,?,?,?,'','http',?,?,?,1,1,?,?)`).run(id, alice, deviceId, name, baseUrl, headers, config, ts, ts);
  return id;
}
async function realHttpsRuntime(requestId: string, runtimeId = stableId(requestId), port = 0): Promise<number> {
  runtime = await startRustHttpsDevice(temp, runtimeId, token, tls, port, deviceRoot);
  return Number(runtime.address.port);
}

/** Observe the Engine-facing TLS hop while forwarding to the real temporary Runtime. */
async function observeRuntime(port: number) {
  const requests: { method?: string; path?: string; hasAuthorization: boolean; hasBody: boolean }[] = [];
  const server = createHttpsServer(tls, (req, res) => {
    requests.push({ method: req.method, path: req.url, hasAuthorization: req.headers.authorization !== undefined,
      hasBody: req.headers["transfer-encoding"] !== undefined || Number(req.headers["content-length"] ?? 0) > 0 });
    const upstream = httpsRequest({ host: "127.0.0.1", port, path: req.url, method: req.method, headers: req.headers,
      ca: caPem, agent: false, signal: AbortSignal.timeout(5_000) }, response => {
      response.on("error", () => res.destroy());
      res.writeHead(response.statusCode ?? 500, response.headers);
      response.pipe(res);
    });
    upstream.on("error", () => res.destroy());
    res.once("close", () => upstream.destroy());
    req.pipe(upstream);
  });
  await listen(server);
  const close = () => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return { port: portOf(server), requests, close };
}

type InstallBody = HttpsDeviceHostCheckRequest;
function setup(requestId = randomUUID(), httpsPort = 8443): InstallBody {
  return { connection_id: connectionId, request_id: requestId, name: "Linux HTTPS fixture", ssh: { host: "127.0.0.1", port: portOf(ssh!), username: "fixture" },
    https_port: httpsPort, root_path: "~/workspace" };
}
function check(body = setup(), server = app, login = authToken) {
  return request(server).post("/api/devices/https-install/check-host").set("Authorization", `Bearer ${login}`).send(body);
}
function install(body: ReturnType<typeof setup>, id: string, server = app, login = authToken, secret = password) {
  return request(server).post("/api/devices/https-install").set("Authorization", `Bearer ${login}`)
    .send({ connection_id: body.connection_id, request_id: body.request_id, confirmation_id: id, password: secret });
}
/** What a Rust installation must record about its package: the real executable digest and the Device contract. */
const recordedRustPackage = () => ({ https_runtime_implementation: "rust", https_runtime_artifact_digest: rust.digest,
  https_runtime_device_sha256: rustDeviceSha256, https_runtime_protocol_version: DEVICE_PROTOCOL_VERSION });
/** Management-only facts about the package never reach the catalogue, as fields or as values.
 *
 * The protocol version is not one of them. Which archive and which executable are on the device is the
 * product's own bookkeeping, and a client has no use for it; which PROTOCOL the installation was last put on
 * is one the client reads, to offer an upgrade for a device that is not reachable to ask. It is therefore
 * allowed on the catalogue item, and only it. */
function expectPackageFactsRedacted(response: { text: string; body: Record<string, unknown> }, item: Record<string, unknown>) {
  expect(item.config).toEqual({ root_path: deviceRoot });
  for (const field of ["https_runtime_implementation", "https_runtime_artifact_digest", "https_runtime_device_sha256"]) {
    expect(item).not.toHaveProperty(field);
    expect(response.text).not.toContain(field);
  }
  expect(item).not.toHaveProperty("https_runtime_device_sha256");
  expect(response.text).not.toContain(rust.digest);
  expect(response.text).not.toContain(rustDeviceSha256);
  expect(response.text).not.toContain(rustDeviceSha256);
}
function rows() {
  return state.db.prepare("SELECT * FROM devices").all() as { id: string; owner_user_id: string; device_id: string; type: string; name: string; base_url: string; headers: string; config: string }[];
}

/**
 * The credential Anywhere issued for the current confirmation, as handed to the Rust installer over stdin.
 * The real Rust Device for a test must run under exactly this token, so it is read here and never guessed.
 */
let issuedToken: string | undefined;
/**
 * Receipt the Rust installer returns: the public facts only, with no credential. Anywhere generated the token
 * and handed it over stdin, and it is recorded here from what the route passed in, never from the receipt.
 * `root` is the path the host verified, which is what the installer reports for the user's `~/workspace`-style
 * setting — the fixture's own data root.
 */
function rustReceipt({ deviceId, token: issued }: RustManualHttpsInstallInput, overrides: Partial<RustManualHttpsInstallation> = {}): RustManualHttpsInstallation {
  issuedToken = issued;
  return { deviceId, root: deviceRoot, caPem, artifactDigest: rust.digest, autostart: false, ...overrides };
}
/**
 * Names the suite was written against. They now stand for the Rust installer: the Node installer is no longer
 * reachable from this route, so every "install" a test sets up is a Rust install under Anywhere's own token.
 * The `(ssh, artifact, config)` shape is kept so the tests read as before; `config.token` is what the route issued.
 */
const installerReceipt = (_ssh: unknown, _artifact: unknown, config: RustManualHttpsInstallInput) => rustReceipt(config);
const manualInstallerReceipt = (...args: Parameters<typeof installerReceipt>) => ({ ...installerReceipt(...args) });
async function offlineRuntimePort(requestId: string, runtimeId = stableId(requestId)): Promise<number> {
  const port = await realHttpsRuntime(requestId, runtimeId);
  await stopRuntime();
  return port;
}

/** Hold the installer so a test can act before the local commit. */
function gatedInstaller() {
  const started = Promise.withResolvers<void>();
  const released = Promise.withResolvers<void>();
  state.rustInstall.mockImplementation(async (_ssh: unknown, _artifact: unknown, input: RustManualHttpsInstallInput) => {
    issuedToken = input.token;
    started.resolve(); await released.promise;
    return rustReceipt(input);
  });
  return { started: started.promise, release: released.resolve };
}

describe("HTTPS Device installation", () => {
  it.each([
    ["SSH_DEVICE_RUNTIME_STORAGE_UNSAFE", "Choose a data root", "Runtime directory"],
    ["SSH_DEVICE_INSTALL_PATH_UNSAFE", "Ask the device administrator", "actual unit search paths"],
    ["SSH_DEVICE_SYSTEMD_REGISTRY_UNAVAILABLE", "persistent unit directory", "writable by this SSH account"],
  ] as const)("reports %s from the Rust installer without planning permission changes", async (code, guidance, location) => {
    const body = setup();
    const { body: { confirmation_id: confirm } } = await check(body).expect(200);
    // The Rust installer reports the target's shortfalls itself; no Node program is run to look for them.
    state.rustInstall.mockRejectedValueOnce(Object.assign(new Error(`${password}: host output ${issuedToken ?? token}`), { code }));
    const rejected = await install(body, confirm).expect(422);
    expect(rejected.body).toEqual({ code, error: expect.stringContaining(location), retryable: false });
    expect(rejected.body.error).toContain(guidance);
    expect(rejected.text).not.toContain(password);
    if (issuedToken) expect(rejected.text).not.toContain(issuedToken);
    expect(state.rustStart).not.toHaveBeenCalled();
    expect(authentications).toEqual(["password"]);
    await vi.waitFor(() => expect(sshSockets.size).toBe(0));
    expect(rows()).toEqual([]);
  });

  it("no longer exposes the legacy installation decision endpoint", async () => {
    await request(app).post("/api/devices/https-install/decision").set("Authorization", `Bearer ${authToken}`).expect(404);
    expect(sshConnections).toBe(0);
    expect(rows()).toEqual([]);
  });

  it("rejects retired SSH replacement fields before checking the host", async () => {
    const body = setup();
    const retired = { replace_device_id: "retired-ssh-device", expected_updated_at: new Date().toISOString() };
    for (const fields of [retired, { replace_device_id: retired.replace_device_id }, { expected_updated_at: retired.expected_updated_at }]) {
      await check({ ...body, ...fields }).expect(400)
        .expect(({ body: failure }) => expect(failure.code).toBe("HTTPS_INSTALL_INVALID_INPUT"));
    }
    expect(sshConnections).toBe(0);
    expect(rows()).toEqual([]);
  });

  it("requires the confirmed host key before sending an SSH password", async () => {
    const body = setup();
    const wrongPin = `SHA256:${"A".repeat(43)}`;
    const probe = vi.spyOn(sshTransport, "probeSshHostFingerprint").mockResolvedValueOnce(wrongPin);
    const { body: checked } = await check(body).expect(200);
    expect(checked.fingerprint).toBe(wrongPin);
    await install(body, checked.confirmation_id).expect(403)
      .expect(({ body: failure }) => expect(failure.code).toBe("SSH_DEVICE_HOST_KEY_MISMATCH"));
    await install(body, checked.confirmation_id).expect(409)
      .expect(({ body: failure }) => expect(failure.code).toBe("HTTPS_INSTALL_CONFIRMATION_EXPIRED"));
    expect(probe).toHaveBeenCalledOnce();
    expect(authentications).toEqual([]);
    expect(state.rustInstall).not.toHaveBeenCalled();
    expect(rows()).toEqual([]);
  });

  it("reuses the remote installation receipt if saving the catalogue row fails", async () => {
    const body = setup();
    state.rustInstall.mockImplementation(installerReceipt);
    const { body: { confirmation_id: confirmationId } } = await check(body).expect(200);
    state.db.exec("CREATE TRIGGER fail_install_save BEFORE INSERT ON devices BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END");
    try {
      await install(body, confirmationId).expect(502)
        .expect(({ body: failure }) => expect(failure.code).toBe("HTTPS_INSTALL_FAILED"));
      expect(rows()).toEqual([]);
    } finally { state.db.exec("DROP TRIGGER fail_install_save"); }
    const firstToken = issuedToken;
    expect(firstToken).toMatch(/^dc1_[A-Za-z0-9_-]{43}$/);
    const [saved, replay] = await Promise.all([
      install(body, confirmationId).expect(200), install(body, confirmationId).expect(200),
    ]);
    expect(saved.body).toEqual({ id: expect.any(String), device_id: stableId(body.request_id), created: true });
    expect(replay.body).toEqual(saved.body);
    expect(state.rustInstall).toHaveBeenCalledOnce();
    expect(state.rustStart).not.toHaveBeenCalled();
    expect(sshConnections).toBe(2);
    expect(authentications).toEqual(["password"]);
    expect(httpCredentialForDevice(requireDeviceForEngine(saved.body.device_id, alice))).toBe(firstToken);
    expect(rows()).toHaveLength(1);
    expect(JSON.parse(rows()[0].config)).toMatchObject(recordedRustPackage());
  });

  it("commits one SSH installation for concurrent submissions without probing the offline HTTPS Runtime", async () => {
    const requestId = randomUUID();
    const body = setup(requestId, await offlineRuntimePort(requestId));
    await install(body, randomUUID()).expect(409);
    await check({ ...body, password } as typeof body).expect(400);
    expect(sshConnections).toBe(0);
    const [first, second] = await Promise.all([check(body).expect(200), check(body).expect(200)]);
    expect(first.body).toEqual({ confirmation_id: expect.any(String), host: body.ssh.host, port: body.ssh.port, fingerprint });
    expect(second.body).toEqual(first.body);
    expect(authentications).toEqual([]);
    expect(sshConnections).toBe(1);
    expect(rows()).toEqual([]);
    const gate = gatedInstaller();
    const firstInstall = install(body, first.body.confirmation_id).expect(200).then(x => x);
    await gate.started;
    const concurrent = install(body, first.body.confirmation_id).expect(200).then(x => x);
    gate.release();
    const [installed, replay] = await Promise.all([firstInstall, concurrent]);
    expect(replay.body).toEqual(installed.body);
    expect(installed.body).toEqual({ id: expect.any(String), device_id: stableId(requestId), created: true });
    // One Rust install, with the target and the credential Anywhere issued; nothing is inspected over SSH.
    const target = { deviceId: installed.body.device_id, endpointHost: body.ssh.host, port: body.https_port, root: body.root_path };
    expect(state.rustInstall).toHaveBeenCalledExactlyOnceWith(expect.any(Object), expect.objectContaining({ minimumGlibc: "2.28", devicePath: "bin/anywhere-device" }),
      { ...target, token: issuedToken });
    expect(issuedToken).toMatch(/^dc1_[A-Za-z0-9_-]{43}$/);
    expect(state.rustStart).not.toHaveBeenCalled();
    expect(authentications).toEqual(["password"]);
    await vi.waitFor(() => expect(sshSockets.size).toBe(0));
    expect(rows()).toHaveLength(1);
    const [row] = rows();
    expect(row).toMatchObject({ owner_user_id: alice, device_id: installed.body.device_id, type: "http", base_url: `https://127.0.0.1:${body.https_port}` });
    expect(JSON.parse(row.config)).toMatchObject({ root_path: deviceRoot, tls_ca_pem: caPem,
      https_install_request_id: requestId, https_install_ssh: { ...body.ssh, host_key_fingerprint: fingerprint },
      https_runtime_mode: "manual", https_install_root: deviceRoot, https_autostart: false, ...recordedRustPackage() });
    expect(httpCredentialForDevice(requireDeviceForEngine(row.device_id, alice))).toBe(issuedToken);
    for (const secret of [password, issuedToken!, "PRIVATE KEY"]) expect(JSON.stringify(row)).not.toContain(secret);
    const directory = await request(app).get("/api/devices").set("Authorization", `Bearer ${authToken}`).expect(200);
    const listed = directory.body.items.find((item: { id: string }) => item.id === row.id);
    expect(listed).toMatchObject({ type: "http", https_installed: true, device_token_configured: true, ssh_management: body.ssh,
      https_runtime_mode: "manual", https_autostart: false });
    expectPackageFactsRedacted(directory, listed);
    expect(directory.text).not.toContain("https_install_root");
    expect(directory.text).not.toContain(requestId);
    const wire = JSON.stringify({ response: installed.body, directory: directory.body });
    for (const secret of [password, issuedToken!, "PRIVATE KEY", fingerprint]) expect(wire).not.toContain(secret);
    const status = await request(app).post("/api/devices/status").set("Authorization", `Bearer ${authToken}`)
      .send({ connection_id: connectionId }).expect(200);
    expect(status.body.devices).toContainEqual(expect.objectContaining({ device_id: row.device_id, online: false }));
  });

  it("installs a manual Rust Runtime without starting it; its HTTPS proof waits for the explicit start", async () => {
    // Released manual-mode behaviour, kept: installing and starting are separate. The row is saved on the
    // installer's own receipt, nothing is started, and no Engine-facing verification happens here.
    const requestId = randomUUID(), port = await freeFixturePort(), body = setup(requestId, port);
    state.installer.mockImplementation(manualInstallerReceipt);
    const { body: { confirmation_id: confirm } } = await check(body).expect(200);
    const probe = vi.spyOn(AnywhereClient.prototype, "probeDevice");
    const saved = (await install(body, confirm).expect(200)).body;
    expect(probe).not.toHaveBeenCalled();
    expect(saved).toEqual({ id: expect.any(String), device_id: stableId(requestId), created: true });
    expect(state.rustInstall).toHaveBeenCalledOnce();
    expect(state.rustStart).not.toHaveBeenCalled();
    // The installer was asked for a manual install and Anywhere's own credential; it returned autostart:false.
    expect(state.rustInstall.mock.calls[0][2]).toMatchObject({ deviceId: stableId(requestId), token: issuedToken });
    const row = rows()[0];
    expect(JSON.parse(row.config)).toMatchObject({ https_runtime_mode: "manual", https_autostart: false, ...recordedRustPackage() });
    expect(httpCredentialForDevice(requireDeviceForEngine(row.device_id, alice))).toBe(issuedToken);
    // Nothing listens yet, so the Engine reports the saved device offline until the user starts it.
    const status = await request(app).post("/api/devices/status").set("Authorization", `Bearer ${authToken}`)
      .send({ connection_id: connectionId }).expect(200);
    expect(status.body.devices).toContainEqual(expect.objectContaining({ device_id: row.device_id, type: "http", online: false }));
    // The receipt returned no digest or credential; the catalogue publishes none of the package facts either.
    expect(saved).not.toHaveProperty("token");
    expect(JSON.stringify(saved)).not.toContain(rust.digest);
    expect(JSON.stringify(saved)).not.toContain(rustDeviceSha256);
    expect(JSON.stringify(saved)).not.toContain(rustDeviceSha256);
    const catalogue = await request(app).get("/api/devices").set("Authorization", `Bearer ${authToken}`).expect(200);
    expectPackageFactsRedacted(catalogue, catalogue.body.items.find((item: { id: string }) => item.id === row.id));
    expect(catalogue.text).not.toContain(issuedToken!);
    expect(authentications).toEqual(["password"]);
  });

  it("rejects a second manual installation on a registered HTTPS address even with a different data root", async () => {
    const requestId = randomUUID();
    const first = setup(requestId, await offlineRuntimePort(requestId));
    const second = { ...setup(randomUUID(), first.https_port), root_path: "~/another-workspace" };
    state.installer.mockImplementation(manualInstallerReceipt);
    const { body: firstCheck } = await check(first).expect(200);
    const { body: saved } = await install(first, firstCheck.confirmation_id).expect(200);
    const { body: secondCheck } = await check(second).expect(200);
    await install(second, secondCheck.confirmation_id).expect(409)
      .expect(({ body: failure }) => expect(failure.code).toBe("HTTPS_INSTALL_RUNTIME_REGISTERED"));
    expect(state.installer).toHaveBeenCalledTimes(1);
    expect(rows().map(row => row.id)).toEqual([saved.id]);
    await install(first, firstCheck.confirmation_id).expect(200).expect(saved);
  });

  it("exports a Runtime from a disabled entry and reconnects from another owner's imported device", async () => {
    const requestId = randomUUID(), runtimeId = stableId(requestId);
    const observer = await observeRuntime(await realHttpsRuntime(requestId, runtimeId));
    try {
      const installation = setup(requestId, observer.port);
      const registeredId = seedRegisteredRuntime({ deviceId: runtimeId, baseUrl: `https://127.0.0.1:${observer.port}`, name: installation.name });
      const aliceAuthorization = `Bearer ${authTokens[alice]}`;
      const bobAuthorization = `Bearer ${authTokens[bob]}`;
      const disabled = await request(app).post("/api/devices/update").set("Authorization", aliceAuthorization)
        .send({ id: registeredId, enabled: false }).expect(200);
      const directory = await request(app).get("/api/devices").set("Authorization", aliceAuthorization).expect(200);
      const item = directory.body.items.find((entry: { id: string }) => entry.id === registeredId);
      expect(item).toMatchObject({ enabled: false, https_runtime_mode: "manual", https_autostart: false });
      expect(item).not.toHaveProperty("https_install_root");
      expect(item.config).toEqual({ root_path: deviceRoot });
      const input: DeviceShareExportRequest = { id: registeredId, expected_updated_at: item.updated_at };
      const exportShare = () => request(app).post("/api/devices/share/export");
      const probesBeforeExport = observer.requests.length;
      const sshBeforeExport = sshConnections;
      const noLogin = await exportShare().set("X-User-Id", alice).send(input).expect(401);
      expect(noLogin.body.code).toBe("UNAUTHORIZED");
      const nonOwner = await exportShare().set("Authorization", bobAuthorization).set("X-User-Id", alice).send(input).expect(404);
      const missing = await exportShare().set("Authorization", bobAuthorization).send({ ...input, id: `dev_${randomUUID()}` }).expect(404);
      expect(nonOwner.body.code).toBe("DEVICE_NOT_FOUND");
      expect(nonOwner.text === missing.text).toBe(true);
      const exported = await exportShare().set("Authorization", aliceAuthorization).set("X-User-Id", bob)
        .set("If-None-Match", "*").send(input).expect(200).expect("Cache-Control", "no-store");
      expect(exported.headers.etag).toBeUndefined();
      const configuration = exported.body as DeviceShareConfiguration;
      const { device_token, ...portable } = configuration;
      expect(portable).toEqual({ format: "anywhere-device", version: 1, type: "http", name: installation.name,
        base_url: `https://127.0.0.1:${observer.port}`, root_path: deviceRoot, tls_ca_pem: caPem, runtime_device_id: runtimeId });
      expect(device_token === token).toBe(true);
      expect(observer.requests).toHaveLength(probesBeforeExport);
      expect(sshConnections).toBe(sshBeforeExport);

      const importInput: DeviceShareImportRequest = { connection_id: bobConnectionId, expected_connection_revision: "1",
        request_id: randomUUID(), configuration };
      const imported = await request(app).post("/api/devices/share/import").set("Authorization", bobAuthorization).send(importInput).expect(200);
      expect(imported.body.created).toBe(true);
      expect(imported.body.id).not.toBe(registeredId);
      expect(imported.body.device_id).not.toBe(runtimeId);
      const probe = await request(app).post("/api/devices/test").set("Authorization", bobAuthorization)
        .send({ id: imported.body.id, connection_id: bobConnectionId }).expect(200);
      expect(probe.body.ok).toBe(true);
      expect(probe.body.capabilities.device_id).toBe(runtimeId);
      expect(probe.body.capabilities.protocol_version).toBe(DEVICE_PROTOCOL_VERSION);
      expect(observer.requests.slice(probesBeforeExport).some(hit => hit.hasAuthorization)).toBe(true);
      const status = await request(app).post("/api/devices/status").set("Authorization", bobAuthorization)
        .send({ connection_id: bobConnectionId }).expect(200);
      const importedStatus = status.body.devices.find((entry: { device_id: string }) => entry.device_id === imported.body.device_id);
      expect(importedStatus?.online).toBe(true);
      expect(importedStatus.capabilities.device_id).toBe(runtimeId);
      const files = await request(app).post("/api/files/list").set("Authorization", bobAuthorization)
        .send({ deviceId: imported.body.device_id, path: deviceRoot }).expect(200);
      expect(files.body).toEqual({ deviceId: imported.body.device_id, path: deviceRoot, entries: expect.any(Array) });

      const redacted = [disabled, directory, noLogin, nonOwner, missing, imported, probe, status, files];
      expect(redacted.some(response => [token, password, fingerprint, "PRIVATE KEY", "ciphertext"].some(value => response.text.includes(value)))).toBe(false);
      expect([password, fingerprint, "PRIVATE KEY", "ciphertext", "https_install_ssh"].some(value => exported.text.includes(value))).toBe(false);
      expect(sshConnections).toBe(sshBeforeExport);
    } finally { await observer.close(); }
  });

  it.each([{ root: "~/unresolved" }, { autostart: "disabled" }, { autostart: true }])(
    "rejects a malformed or already-enabled initial receipt %s", async change => {
      const body = setup();
      state.installer.mockImplementation((...args: Parameters<typeof installerReceipt>) => ({ ...installerReceipt(...args), ...change }));
      const confirmed = await check(body).expect(200);
      await install(body, confirmed.body.confirmation_id).expect(502)
        .expect(({ body: failure }) => expect(failure.code).toBe("HTTPS_INSTALL_INVALID_RECEIPT"));
      expect(rows()).toEqual([]);
    });

  it.each(["wrong CA", "wrong token"] as const)("saves a manual first install with a %s on the installer's receipt alone, leaving the proof to the explicit start", async (failure) => {
    // A manual install accepts the installer receipt. The explicit start verifies the live endpoint.
    const requestId = randomUUID(), port = await freeFixturePort(), body = setup(requestId, port);
    state.rustInstall.mockImplementation(async (...args: Parameters<typeof installerReceipt>) => ({
      ...installerReceipt(...args),
      ...(failure === "wrong CA" ? { caPem: wrongCaPem } : { token: `dc1_${randomBytes(32).toString("base64url")}` }),
    }));
    const confirmed = await check(body).expect(200);
    const saved = await install(body, confirmed.body.confirmation_id).expect(200);
    expect(saved.body).toEqual({ id: expect.any(String), device_id: stableId(requestId), created: true });
    expect(state.rustStart).not.toHaveBeenCalled();
    expect(rows()).toHaveLength(1);
    // The row keeps the credential Anywhere issued, not one a receipt could have named.
    expect(httpCredentialForDevice(requireDeviceForEngine(saved.body.device_id, alice))).toBe(issuedToken);
    for (const secret of [issuedToken!, password, "BEGIN CERTIFICATE"]) expect(saved.text).not.toContain(secret);
  });

  it("refuses to install on a build without the Rust Device installer, and never falls back to the Node installer", async () => {
    // A configured Desktop host without the Rust package is refused before authenticated SSH begins.
    await closeSshDeviceHost();
    configureSshDeviceHost({});
    try {
      const body = setup();
      const { body: { confirmation_id: confirm } } = await check(body).expect(200);
      const rejected = await install(body, confirm).expect(503);
      expect(rejected.body).toMatchObject({ code: "SSH_DEVICE_ARTIFACT_UNAVAILABLE", retryable: false });
      expect(rejected.headers["cache-control"]).toBe("no-store");
      expect(state.rustInstall).not.toHaveBeenCalled();
      expect(state.rustStart).not.toHaveBeenCalled();
      expect(state.installer).not.toHaveBeenCalled();
      expect(authentications).toEqual([]);
      expect(sshConnections).toBe(1);
      expect(rows()).toEqual([]);
    } finally {
      await closeSshDeviceHost();
      configureSshDeviceHost({ rustArtifactDirectory: rust.directory });
    }
  });

  it("passes a LAN target to SSH host verification without any address setting", async () => {
    const draft = setup();
    const body = { ...draft, ssh: { ...draft.ssh, host: "192.0.2.30" } };
    const probe = vi.spyOn(sshTransport, "probeSshHostFingerprint").mockResolvedValue(fingerprint);
    try {
      const confirmed = await check(body).expect(200);
      expect(probe).toHaveBeenCalledExactlyOnceWith(body.ssh);
      expect(confirmed.body).toEqual({ confirmation_id: expect.any(String), fingerprint, host: body.ssh.host, port: body.ssh.port });
      expect(authentications).toEqual([]);
      expect(rows()).toEqual([]);
    } finally { probe.mockRestore(); }
  });

  it("rejects a link-local address before SSH and rejects an unsupported Runtime target during install", async () => {
    const body = setup();
    await check({ ...body, ssh: { ...body.ssh, host: "169.254.169.254" } }).expect(400)
      .expect(({ body: rejected }) => expect(rejected.code).toBe("HTTPS_INSTALL_HOST_DENIED"));
    expect(sshConnections).toBe(0);
    const confirmed = await check(body).expect(200);
    state.installer.mockRejectedValue(Object.assign(new Error(`${password}: host output ${token}`), { code: "SSH_DEVICE_TARGET_UNSUPPORTED" }));
    const failed = await install(body, confirmed.body.confirmation_id).expect(422);
    expect(failed.body).toMatchObject({ code: "SSH_DEVICE_TARGET_UNSUPPORTED", retryable: false });
    expect(failed.text).not.toContain(password); expect(failed.text).not.toContain(token);
    expect(rows()).toEqual([]);
  });

  it.each([
    [409, "SSH_DEVICE_RUNTIME_PORT_IN_USE", /port is already in use/],
    [409, "SSH_DEVICE_RUNTIME_LEGACY_LAYOUT_IN_USE", /Update the Runtime on those devices first.*different SSH account/],
    [422, "SSH_DEVICE_SYSTEMD_USER_UNAVAILABLE", /active systemd user manager/],
    [422, "SSH_DEVICE_RUNTIME_STORAGE_UNSAFE", /Choose a data root/],
    [422, "SSH_DEVICE_INSTALL_PATH_UNSAFE", /check ownership and permissions/],
  ] as const)("reports installer prerequisite failure %i with %s without logging secrets", async (status, code, guidance) => {
    const body = setup();
    const confirmed = await check(body).expect(200);
    state.installer.mockRejectedValue(Object.assign(new Error(`${password}: host output ${token}`), { code }));
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const failed = await install(body, confirmed.body.confirmation_id).expect(status);
      expect(failed.body).toMatchObject({ code, retryable: false, error: expect.stringMatching(guidance) });
      expect(failed.headers["cache-control"]).toBe("no-store");
      expect(failed.text).not.toContain(password);
      expect(failed.text).not.toContain(token);
      const installLogs = warning.mock.calls.filter(([label]) => label === "[https-device-install-failed]");
      expect(installLogs).toEqual([["[https-device-install-failed]", JSON.stringify({ step: "install", status, code })]]);
      expect(rows()).toEqual([]);
    } finally { warning.mockRestore(); }
  });

  it("binds host confirmation to the captured account, selected Engine and complete target", async () => {
    const body = setup();
    const confirmed = await check(body).expect(200);
    const id = confirmed.body.confirmation_id;
    await install({ ...body, connection_id: bobConnectionId }, id, app, authTokens[bob]).expect(409);
    await install({ ...body, connection_id: secondConnectionId }, id).expect(409);
    await check({ ...body, root_path: "/another-target" }).expect(409);
    expect(sshConnections).toBe(1);
    expect(authentications).toEqual([]);
    expect(rows()).toEqual([]);
  });

  it("expires the confirmation without opening an authenticated SSH connection", async () => {
    let now = Date.now();
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      const body = setup();
      const first = await check(body).expect(200);
      now += 120_001;
      const expired = await install(body, first.body.confirmation_id).expect(409);
      expect(expired.body.code).toBe("HTTPS_INSTALL_CONFIRMATION_EXPIRED");
      expect(sshConnections).toBe(1);
      expect(authentications).toEqual([]);
      const fresh = await check(body).expect(200);
      expect(fresh.body.confirmation_id).not.toBe(first.body.confirmation_id);
      expect(sshConnections).toBe(2);
      expect(rows()).toEqual([]);
    } finally { clock.mockRestore(); }
  });

  it("checks a revoked product login again after SSH installation", async () => {
    authToken = `fixture-revoked-${randomUUID()}`;
    authTokenOwners.set(authToken, alice);
    try {
      const body = setup();
      const confirmed = await check(body).expect(200);
      const gate = gatedInstaller();
      const submitted = install(body, confirmed.body.confirmation_id).expect(401).then(x => x);
      await gate.started;
      authService.revokeCredentials({ authorization: `Bearer ${authToken}` });
      gate.release();
      expect((await submitted).body.code).toBe("UNAUTHORIZED");
      expect(rows()).toEqual([]);
    } finally { authTokenOwners.delete(authToken); }
  });

  it("stops a stale Engine capture and a row collision before commit", async () => {
    const body = setup();
    let confirmed = await check(body).expect(200);
    const store = engineBackendServices().store;
    const current = store.connection(alice, connectionId)!;
    store.setConfigurationSharing(alice, connectionId, current.connection_revision, false);
    await install(body, confirmed.body.confirmation_id).expect(403);
    expect(authentications).toEqual([]);
    store.setConfigurationSharing(alice, connectionId, store.connection(alice, connectionId)!.connection_revision, true);
    confirmed = await check(body).expect(200);
    const gate = gatedInstaller();
    const submitted = install(body, confirmed.body.confirmation_id).expect(409).then(x => x);
    await gate.started;
    state.db.prepare("INSERT INTO devices(id,owner_user_id,device_id,name,type,created_at,updated_at) VALUES ('foreign-row',?,?,'Collision','http','now','now')")
      .run(bob, stableId(body.request_id));
    gate.release();
    expect((await submitted).body.code).toBe("HTTPS_INSTALL_REQUEST_CONFLICT");
    expect(rows()).toEqual([expect.objectContaining({ id: "foreign-row", owner_user_id: bob })]);
  });

  describe("a refused account and a remembered password", () => {
    /** Refuse the way the real remote script does: by exit code 69, which the transport names. */
    function refuseRoot() {
      state.rustInstall.mockImplementation(async () => {
        throw Object.assign(new Error("The Runtime cannot be installed for the root account"), { code: "SSH_DEVICE_ACCOUNT_ROOT", status: 422 });
      });
    }

    it("names a root account by its own code instead of a generic installation failure", async () => {
      const body = setup();
      refuseRoot();
      const { body: checked } = await check(body).expect(200);
      const failure = await install(body, checked.confirmation_id).expect(422);
      expect(failure.body.code).toBe("SSH_DEVICE_ACCOUNT_ROOT");
      expect(failure.body.code).not.toBe("HTTPS_INSTALL_FAILED");
      expect(rows()).toEqual([]);
    });

    it("refuses an installation that sends no password and has none remembered", async () => {
      const body = setup();
      const { body: checked } = await check(body).expect(200);
      expect(checked.password_remembered).toBeUndefined();
      await request(app).post("/api/devices/https-install").set("Authorization", `Bearer ${authToken}`)
        .send({ connection_id: body.connection_id, request_id: body.request_id, confirmation_id: checked.confirmation_id })
        .expect(403).expect(({ body: failure }) => expect(failure.code).toBe("SSH_DEVICE_AUTH_REQUIRED"));
      expect(authentications).toEqual([]);
    });

    it("remembers a password that completed an installation and then supplies it for the next one", async () => {
      const first = setup();
      const { body: checkedFirst } = await check(first).expect(200);
      state.rustInstall.mockImplementation(async (_ssh: unknown, _artifact: unknown, input: RustManualHttpsInstallInput) => rustReceipt(input, { deviceId: input.deviceId }));
      await request(app).post("/api/devices/https-install").set("Authorization", `Bearer ${authToken}`)
        .send({ connection_id: first.connection_id, request_id: first.request_id, confirmation_id: checkedFirst.confirmation_id, password, remember_password: true })
        .expect(200);
      expect(hasSshPassword(alice, first.ssh)).toBe(true);
      // The same account on a second installation: the check says so, and no password is sent.
      const second = setup(randomUUID(), 8444);
      second.ssh = { ...second.ssh };
      const { body: checkedSecond } = await check(second).expect(200);
      expect(checkedSecond.password_remembered).toBe(true);
      const authenticationsBefore = authentications.length;
      await request(app).post("/api/devices/https-install").set("Authorization", `Bearer ${authToken}`)
        .send({ connection_id: second.connection_id, request_id: second.request_id, confirmation_id: checkedSecond.confirmation_id })
        .expect(200);
      expect(authentications.length).toBeGreaterThan(authenticationsBefore);
      expect(rows()).toHaveLength(2);
    });

    it("does not remember a password the installation was not asked to keep", async () => {
      const body = setup();
      const { body: checked } = await check(body).expect(200);
      state.rustInstall.mockImplementation(async (_ssh: unknown, _artifact: unknown, input: RustManualHttpsInstallInput) => rustReceipt(input));
      await request(app).post("/api/devices/https-install").set("Authorization", `Bearer ${authToken}`)
        .send({ connection_id: body.connection_id, request_id: body.request_id, confirmation_id: checked.confirmation_id, password, remember_password: false })
        .expect(200);
      expect(hasSshPassword(alice, body.ssh)).toBe(false);
    });

    it("drops a remembered password once the host refuses it", async () => {
      const body = setup();
      rememberSshPassword(alice, body.ssh, password);
      const { body: checked } = await check(body).expect(200);
      expect(checked.password_remembered).toBe(true);
      // A password the fixture does not accept is what the host refuses.
      await request(app).post("/api/devices/https-install").set("Authorization", `Bearer ${authToken}`)
        .send({ connection_id: body.connection_id, request_id: body.request_id, confirmation_id: checked.confirmation_id, password: "not the fixture password" })
        .expect(403);
      expect(hasSshPassword(alice, body.ssh)).toBe(false);
    });

    it("stops supplying a remembered password when asked to", async () => {
      const body = setup();
      rememberSshPassword(alice, body.ssh, password);
      await request(app).post("/api/devices/ssh-password/forget").set("Authorization", `Bearer ${authToken}`).send(body.ssh).expect(200);
      expect(hasSshPassword(alice, body.ssh)).toBe(false);
      const { body: checked } = await check(setup()).expect(200);
      expect(checked.password_remembered).toBeUndefined();
    });

    it("refuses to create an account with a name the host would not accept, before any SSH login", async () => {
      const body = setup();
      const { body: checked } = await check(body).expect(200);
      for (const username of ["Root", "1abc", "a b", "a".repeat(33), "", "-lead"]) {
        const failure = await request(app).post("/api/devices/https-install/create-account").set("Authorization", `Bearer ${authToken}`)
          .send({ connection_id: body.connection_id, request_id: body.request_id, confirmation_id: checked.confirmation_id, password,
            username, new_password: "new account password" }).expect(400);
        expect(failure.body.code).toBe("HTTPS_INSTALL_INVALID_INPUT");
      }
      expect(sshConnections).toBe(1);
    });

    it("refuses to create an account against a confirmation that does not match", async () => {
      const body = setup();
      await check(body).expect(200);
      const failure = await request(app).post("/api/devices/https-install/create-account").set("Authorization", `Bearer ${authToken}`)
        .send({ connection_id: body.connection_id, request_id: body.request_id, confirmation_id: randomUUID(), password,
          username: "anywhere", new_password: "new account password" }).expect(409);
      expect(failure.body.code).toBe("HTTPS_INSTALL_CONFIRMATION_EXPIRED");
      expect(sshConnections).toBe(1);
    });

    it("never supplies a remembered password for root", async () => {
      const body = setup();
      body.ssh = { ...body.ssh, username: "root" };
      // The host fingerprint is checked without logging in, so root reaches a confirmation like any account.
      const { body: checked } = await check(body).expect(200);
      expect(checked.password_remembered).toBeUndefined();
      expect(() => rememberSshPassword(alice, body.ssh, password)).toThrow(expect.objectContaining({ code: "SSH_PASSWORD_REMEMBER_REFUSED" }));
      expect(recalledSshPassword(alice, body.ssh)).toBeUndefined();
    });

    it("warns about root at check time and carries the user's acceptance into the install", async () => {
      const body = setup();
      body.ssh = { ...body.ssh, username: "root" };
      const { body: checked } = await check(body).expect(200);
      // The warning is how the client knows to collect the explicit confirmation before it may install.
      expect(checked.root_warning).toBe(true);
      state.rustInstall.mockImplementation(installerReceipt);
      // Without the acceptance the install sends no acknowledgement: the device would still refuse root.
      await request(app).post("/api/devices/https-install").set("Authorization", `Bearer ${authToken}`)
        .send({ connection_id: body.connection_id, request_id: body.request_id, confirmation_id: checked.confirmation_id,
          password, accept_root_risk: true }).expect(200);
      expect(state.rustInstall).toHaveBeenCalledExactlyOnceWith(expect.any(Object), expect.any(Object),
        expect.objectContaining({ acceptRootRisk: true }));
    });

    it("a non-root install never carries the root acknowledgement", async () => {
      const body = setup();
      const { body: checked } = await check(body).expect(200);
      expect(checked.root_warning).toBeUndefined();
      state.rustInstall.mockImplementation(installerReceipt);
      await install(body, checked.confirmation_id).expect(200);
      expect(state.rustInstall).toHaveBeenCalledExactlyOnceWith(expect.any(Object), expect.any(Object),
        expect.not.objectContaining({ acceptRootRisk: expect.anything() }));
    });
  });

  it("recovers a committed reply lost on the wire and accepts a fresh confirmation after restart", async () => {
    const server = makeApp(true);
    const requestId = randomUUID();
    const body = setup(requestId, await realHttpsRuntime(requestId));
    state.installer.mockImplementation(installerReceipt);
    const original = await check(body, server).expect(200);
    await expect(install(body, original.body.confirmation_id, server)).rejects.toMatchObject({ code: "ECONNRESET" });
    const [committed] = rows();
    expect(committed.device_id).toBe(stableId(requestId));
    const sameProcess = await install(body, original.body.confirmation_id, server, authTokens[alice], "receipt replay only").expect(200);
    expect(sameProcess.body).toEqual({ id: committed.id, device_id: committed.device_id, created: true });
    // A new Router discards process-local confirmations while retaining the same SQLite catalogue.
    await install(body, original.body.confirmation_id).expect(409);
    await check({ ...body, root_path: "/different" }).expect(409);
    const rechecked = await check(body).expect(200);
    expect(rechecked.body.confirmation_id).not.toBe(original.body.confirmation_id);
    const replay = await install(body, rechecked.body.confirmation_id, app, authTokens[alice], "not-used-in-a-receipt-replay").expect(200);
    expect(replay.body).toEqual({ id: committed.id, device_id: committed.device_id, created: true });
    expect(rows()).toEqual([committed]);
    expect(state.installer).toHaveBeenCalledTimes(1);
    expect(authentications).toEqual(["password"]);
  });
  it("a taken HTTPS port is named at check time, with a port the user can take instead", async () => {
    // The host answers on the port already. The check must say so and offer another, while the form is open.
    const holder = vi.spyOn(sshTransport, "httpsPortHolder").mockResolvedValue("portainer");
    const suggestion = vi.spyOn(sshTransport, "suggestHttpsPort").mockResolvedValue(17443);
    try {
      // A remembered password is what lets the check look at the host without asking for one again.
      // The remembered password must cover the account the check is about, so it is recorded for that one.
      const body = setup(randomUUID(), 9443);
      rememberSshPassword(alice, body.ssh, password);
      const checked = await check(body);
      expect(checked.status).toBe(200);
      expect(checked.body.port_conflict).toEqual({ holder: "portainer", suggested_port: 17443 });
      expect(holder).toHaveBeenCalled();
      expect(suggestion).toHaveBeenCalled();
    } finally { holder.mockRestore(); suggestion.mockRestore(); clearSshPasswords(); }
  }, 30_000);

  it("a free port says nothing about ports at all", async () => {
    const holder = vi.spyOn(sshTransport, "httpsPortHolder").mockResolvedValue(undefined);
    const suggestion = vi.spyOn(sshTransport, "suggestHttpsPort");
    try {
      const body = setup(randomUUID(), 9443);
      rememberSshPassword(alice, body.ssh, password);
      const checked = await check(body);
      expect(checked.status).toBe(200);
      expect(checked.body.port_conflict).toBeUndefined();
      // Nothing to offer when nothing is wrong: the suggestion is only looked for after a conflict.
      expect(suggestion).not.toHaveBeenCalled();
    } finally { holder.mockRestore(); suggestion.mockRestore(); clearSshPasswords(); }
  }, 30_000);

});
