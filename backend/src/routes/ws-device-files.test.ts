import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { EngineProcess } from "@anywhere-x/engine-runtime";
import Database from "better-sqlite3";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { DEVICE_OPERATION_GRANTS } from "@anywhere-x/device-protocol/v11";
import { createHostedDevice, deviceConnectUrl, startDevice } from "@anywhere-x/device";
import { registerProduct, signProductJwt, type ReverseDeviceBridge } from "@anywhere-x/engine-sdk";
import { startRustFixtureEngine } from "../../test-fixtures/rust-backend";
import { rustExecutables } from "../../test-fixtures/rust-executables";
import { productConfig } from "../config";
import { SCHEMA_SQL } from "../db/schema";
import { engineBackendServices } from "../services/engine/backend-context";
import { prepareWsDeviceHeaders } from "../services/ws-device-config";
import { createEngineSessionContextMiddleware } from "./engine-session-context";
import devicesRouter from "./devices";
import filesRouter from "./files";
import gitRouter from "./git";
import sessionsRouter from "./sessions";
import terminalsRouter from "./terminals";

const fixture = vi.hoisted(() => ({ db: null as unknown as Database.Database }));
vi.mock("../db", () => ({ getDb: () => fixture.db }));

const ownerUserId = "local-user";
const principal = { owner_user_id: ownerUserId, authentication_mode: "trusted_local_single_user" as const, principal_epoch: "1" };
const deviceId = "imported-ws-fixture";
const rowId = "imported-ws-row-fixture";
const gitDeviceId = "imported-ws-git-fixture";
const restrictedDeviceId = "imported-ws-restricted-fixture";
const operationToken = randomBytes(32).toString("base64url");
let engine: EngineProcess | undefined;
let engineRoot: string | undefined;
// Each entry is the SDK's reverse connector for one real Rust Device process (the product's macOS/Linux path).
const runtimes: ReverseDeviceBridge[] = [];
let app: express.Express;
let engineUrl: string;
let deviceRoot: string;
let runtimeHome: string;
let downloadsFixture: string;
let deviceConfig: { root_path: string; ws: { engine_url: string; product_id: string; endpoint: string } };
let connection: Awaited<ReturnType<ReturnType<typeof engineBackendServices>["directory"]["create"]>>;
let verifiedInput: Parameters<ReturnType<typeof engineBackendServices>["store"]["create"]>[0];
// The real Device of the pair the fixture Engine comes from, resolved once for the whole file.
let deviceExecutable: string;

beforeAll(async () => {
  fixture.db = new Database(":memory:");
  fixture.db.exec(SCHEMA_SQL);
  deviceExecutable = (await rustExecutables()).device;
  fs.mkdirSync(productConfig.dataRoot, { recursive: true });
  deviceRoot = fs.realpathSync(fs.mkdtempSync(path.join(productConfig.dataRoot, "ws-runtime-")));
  runtimeHome = fs.realpathSync(fs.mkdtempSync(path.join(productConfig.dataRoot, "ws-user-")));
  // Only Linux reads the XDG shortcut list; other hosts declare the account's fixed sub-directories.
  if (process.platform === "linux") {
    fs.mkdirSync(path.join(runtimeHome, "Downloads"));
    downloadsFixture = fs.realpathSync(path.join(runtimeHome, "Downloads"));
  }
  engineRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-ws-files-engine-")));
  engine = await startRustFixtureEngine(engineRoot);
  engineUrl = engine.baseUrl;
  const registered = await registerProduct({ baseUrl: engineUrl, name: "imported-ws-file-fixture" });
  const services = engineBackendServices();
  const source = await services.directory.create(principal, { name: "Existing verified source", endpoint: engineUrl,
    product_id: registered.product_id, private_key_pem: registered.private_key_pem, allow_configuration_snapshot: true });
  // This fixture registers external WS devices and never opens the product's separate Local channel.
  connection = await services.directory.setLocalDeviceAllowed(principal, source.connection_id, source.connection_revision, false);
  const record = services.store.connection(ownerUserId, connection.connection_id)!;
  const { name, kind, endpoint, product_id, product_auth_version, product_key_version, engine_api_version, client_sdk_version,
    principal_scope, engine_subject, transport_key_revision, endpoint_policy } = record;
  verifiedInput = { owner_user_id: ownerUserId, name, kind, endpoint, product_id, product_auth_version, product_key_version,
    engine_api_version, client_sdk_version, principal_scope, engine_subject, transport_key_revision, endpoint_policy,
    private_key_pem: registered.private_key_pem };
  const nativeRoot = path.parse(deviceRoot).root;
  async function saveRuntime(ref: string, row: string, token: string, allowUnsandboxed: boolean) {
    // All hosts use the same operations. Only the explicit sandbox requirement differs.
    const runtime = createHostedDevice({ deviceId: `physical-${ref}`, credential: token, enablePty: false,
      executablePath: deviceExecutable,
      connectUrl: deviceConnectUrl(engineUrl), onEndpoint() {},
      getProductToken: () => signProductJwt({ privateKeyPem: registered.private_key_pem, productId: product_id,
        productAuthVersion: product_auth_version, productKeyVersion: product_key_version }),
      scope: { operations: [...DEVICE_OPERATION_GRANTS], read_roots: [nativeRoot], write_roots: [nativeRoot],
        deny_roots: [], allow_unsandboxed: allowUnsandboxed },
      commandDirectory: runtimeHome, allowHttpMcp: true,
    });
    runtimes.push(runtime);
    const ready = await runtime.start();
    const config = { root_path: deviceRoot, ws: { engine_url: engineUrl, product_id, endpoint: ready.endpoint } };
    const sealed = prepareWsDeviceHeaders({ ownerUserId, rowId: row, target: config.ws, deviceToken: token });
    fixture.db.prepare(`INSERT INTO devices(id, owner_user_id, device_id, name, type, config, headers, created_at, updated_at)
      VALUES(?,?,?,'Fixture WS','ws',?,?,'now','now')`).run(row, ownerUserId, ref, JSON.stringify(config), sealed);
    return config;
  }
  // The Rust Device discovers its account from the OS account database, never from $HOME, so no HOME
  // override reaches it. Linux is the one host that reads XDG_CONFIG_HOME for the shortcut list; the child
  // inherits this process's environment while it starts, so the stub below is live there and only there.
  if (process.platform === "linux") {
    const configDirectory = path.join(runtimeHome, ".config");
    fs.mkdirSync(configDirectory);
    fs.writeFileSync(path.join(configDirectory, "user-dirs.dirs"), `XDG_DOWNLOAD_DIR="${downloadsFixture}"\n`);
    vi.stubEnv("XDG_CONFIG_HOME", configDirectory);
  }
  try {
    deviceConfig = await saveRuntime(deviceId, rowId, operationToken, true);
    await saveRuntime(gitDeviceId, "imported-ws-git-row-fixture", randomBytes(32).toString("base64url"), true);
    await saveRuntime(restrictedDeviceId, "imported-ws-restricted-row-fixture", randomBytes(32).toString("base64url"), false);
  } finally { vi.unstubAllEnvs(); }
  fixture.db.exec(`INSERT INTO agents(id,name,is_default,created_at,updated_at) VALUES ('agent_default','Main',1,'now','now');
    INSERT INTO providers(id,owner_user_id,name,provider_type,api_key,enabled,created_at,updated_at)
      VALUES ('fixture-provider','local-user','Fixture','openai','unused-fixture',1,'now','now');
    INSERT INTO models(id,owner_user_id,provider_id,model,api_format,context_size,created_at,updated_at)
      VALUES ('fixture-model','local-user','fixture-provider','fixture','chat',32000,'now','now')`);
  app = express(); app.use(express.json());
  app.use("/api/devices", devicesRouter);
  app.use("/api/files", filesRouter);
  app.use("/api/git", gitRouter);
  app.use("/api/sessions", createEngineSessionContextMiddleware(engineBackendServices), sessionsRouter);
  app.use("/api/terminals", terminalsRouter);
}, 15_000);

afterAll(async () => {
  try { await Promise.all(runtimes.map(runtime => runtime.close())); }
  finally {
    try { if (engine) expect(await engine.stop()).toEqual({ how: "terminated", code: 0 }); }
    finally {
      fixture.db?.close();
      if (engineRoot) fs.rmSync(engineRoot, { recursive: true, force: true });
    }
  }
});

function createWorkspace(connectionId: string, requestId: string) {
  return request(app).post("/api/sessions/create").send({ connection_id: connectionId,
    window_id: "fixture-window", selection_revision: "1", request_id: requestId,
    model_id: "fixture-model", standalone_device_id: deviceId });
}
function fileCall(operation: string, filePath: string, extra: Record<string, unknown> = {}) {
  return request(app).post(`/api/files/${operation}`).send({ deviceId, path: filePath, ...extra });
}

function browserRoots(includeLocations: boolean) {
  return request(app).post("/api/files/browser-roots").send({ deviceId, includeLocations });
}

function gitStatus(cwd: string, ref = gitDeviceId) {
  return request(app).get("/api/git/status").query({ device_id: ref, path: cwd });
}

function initRepo(directory: string): string {
  fs.mkdirSync(directory, { recursive: true });
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.toUpperCase().startsWith("GIT_")));
  const git = (...args: string[]) => execFileSync("git", args, { cwd: directory, encoding: "utf8",
    env: { ...env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: path.join(runtimeHome, "fixture-gitconfig") } }).trim();
  git("init", "--initial-branch=ws-fixture", "--template=");
  fs.writeFileSync(path.join(directory, "tracked.txt"), "original\n");
  git("add", "--", "tracked.txt");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.test", "-c", "commit.gpgsign=false", "commit", "-m", "fixture");
  fs.appendFileSync(path.join(directory, "tracked.txt"), "changed\n");
  fs.writeFileSync(path.join(directory, "untracked.txt"), "fixture\n");
  return git("rev-parse", "--short", "HEAD");
}

describe("imported WS device operations through the verified Engine and real Runtime", () => {
  it("reads through the original product record after an independent WS Device restarts", async () => {
    let row: string | undefined;
    const options = { type: "ws" as const, engineUrl, identityDir: path.join(engineRoot!, "independent"),
      executablePath: deviceExecutable };
    const file = path.join(deviceRoot, "independent.txt");
    let host = await startDevice(options);
    try {
      const first = host.status();
      expect(first.endpoint).toMatch(/^dep_/);
      const created = await request(app).post("/api/devices/create").send({ type: "ws", name: "Independent",
        config: { root_path: deviceRoot }, device_token: host.operationToken(),
        ws: { engine_url: engineUrl, product_id: verifiedInput.product_id, endpoint: first.endpoint } }).expect(200);
      row = created.body.id;
      expect(created.body.device_id).toEqual(expect.any(String));
      expect(JSON.stringify(created.body).includes(host.operationToken())).toBe(false);
      const read = () => request(app).get("/api/files/get").query({ deviceId: created.body.device_id, path: file, offset: 0, length: 5 });
      fs.writeFileSync(file, "first");
      expect((await read().expect(200)).body).toEqual(Buffer.from("first"));
      await host.stop();
      host = await startDevice(options);
      expect(host.status().endpoint).toBe(first.endpoint);
      expect(host.status().runtimeInstanceId).not.toBe(first.runtimeInstanceId);
      fs.writeFileSync(file, "again");
      expect((await read().expect(200)).body).toEqual(Buffer.from("again"));
    } finally {
      await host.stop();
      if (row) fixture.db.prepare("DELETE FROM devices WHERE id=?").run(row);
      fs.rmSync(file, { force: true });
    }
  }, 30_000);

  it("lists real Runtime shortcuts separately from its data root and opens one through the same device", async () => {
    // The Rust Device discovers the OS account's own directories, never the Node process's $HOME: the
    // account database supplies home (dscacheutil on macOS, /etc/passwd on Linux, the profile on Windows),
    // macOS and Windows then declare the fixed sub-directories that exist, and Linux reads user-dirs.dirs
    // under XDG_CONFIG_HOME. The expectations below come from Node's own account reader and this host's
    // rule, never from the Device's code path, so a wrong declaration is caught rather than mirrored.
    const accountHome = fs.realpathSync(os.userInfo().homedir);
    const linux = process.platform === "linux";
    const roots = await browserRoots(true).set("Accept-Language", "en");
    expect(roots.status, JSON.stringify({ code: roots.body.code, error: roots.body.error })).toBe(200);
    expect(roots.body).toMatchObject({ deviceId, os: linux ? "linux" : process.platform === "win32" ? "windows" : process.platform,
      home: deviceRoot, user_home: accountHome,
      roots: [{ name: path.basename(deviceRoot), path: deviceRoot }],
      locations: expect.arrayContaining([{ id: "home", name: "Home", path: accountHome }]),
    });
    expect(roots.body).not.toHaveProperty("locations_error");
    const declared: Array<{ id: string; name: string; path: string }> = roots.body.locations;
    // Every declared shortcut is a real directory, declared by the Device itself, never the saved data root.
    expect(declared.length).toBeGreaterThan(1);
    for (const location of declared) {
      expect(fs.statSync(location.path).isDirectory(), `${location.id} is declared only when it is a directory`).toBe(true);
      expect(location.path).not.toBe(deviceRoot);
    }
    // Linux: this fixture's XDG list names its own Downloads directory. Other hosts: the account's own.
    const downloads = declared.find(location => location.id === "downloads");
    expect(downloads, "a Downloads directory exists on this host, so the Device must declare it").toBeDefined();
    expect(downloads!.path).toBe(fs.realpathSync(linux ? downloadsFixture : path.join(accountHome, "Downloads")));
    // Open a declared shortcut through the same device. stat returns metadata only: the test never
    // enumerates the real account's files.
    const opened = await fileCall("stat", downloads!.path).expect(200);
    expect(opened.body).toMatchObject({ path: downloads!.path, type: "directory" });
  });

  it("asks for capabilities only when shortcuts are requested and keeps the device root if the Runtime is offline", async () => {
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const roots = await browserRoots(false).expect(200);
      expect(roots.body).toMatchObject({ deviceId, home: deviceRoot });
      expect(roots.body).not.toHaveProperty("locations");
      expect(fetchSpy.mock.calls.some(([url]) => String(url).endsWith("/v1/devices/probe"))).toBe(false);
      const fileRuntime = runtimes[0]!;
      await fileRuntime.disconnect();
      try {
        const offline = await browserRoots(true).set("Accept-Language", "zh-CN").expect(200);
        expect(offline.body).toMatchObject({ deviceId, home: deviceRoot, user_home: "", locations: [],
          locations_error: "无法读取该设备的常用目录" });
        expect(fetchSpy.mock.calls.filter(([url]) => String(url).endsWith("/v1/devices/probe"))).toHaveLength(1);
      } finally { await fileRuntime.start(); }
    } finally { fetchSpy.mockRestore(); }
  });

  it("reads actual Git facts over the Runtime connection in the selected worktree", async () => {
    const repo = path.join(deviceRoot, "WS git worktree");
    const commit = initRepo(repo);
    const index = path.join(repo, ".git", "index");
    const originalIndex = fs.readFileSync(index);
    const cwd = path.join(repo, "nested");
    fs.mkdirSync(cwd);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const git = await gitStatus(cwd).expect(200);
      expect(git.body).toMatchObject({ device_id: gitDeviceId, path: cwd, state: "repo",
        repo_root: process.platform === "win32" ? repo.replaceAll("\\", "/") : repo,
        branch: "ws-fixture", commit, detached: false, changed: 2 });
      const execs = fetchSpy.mock.calls.filter(([url]) => String(url) === `${engineUrl}/v1/devices/exec`);
      expect(execs).toHaveLength(1);
      const payload = JSON.parse(String(execs[0]![1]?.body));
      expect(payload).toMatchObject({ cwd, timeout_ms: 8000, authorization_context_id: expect.any(String),
        workspace: { device: { id: gitDeviceId, type: "ws", root: deviceRoot, token: { $enc: expect.any(String) } } } });
      expect(payload.command).not.toContain(cwd);
      expect(fs.readFileSync(index)).toEqual(originalIndex);
      expect((await gitStatus(deviceRoot).expect(200)).body.state).toBe("not_repo");
    } finally { fetchSpy.mockRestore(); }
  });

  it("uses one device record for files and Git and never falls back on a host policy refusal", async () => {
    const outside = path.join(path.dirname(deviceRoot), "outside-runtime-scope");
    const outsideCommit = initRepo(outside);
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const file = path.join(outside, "tracked.txt");
      expect((await fileCall("stat", file).expect(200)).body).toMatchObject({ path: file, type: "file" });
      const git = await gitStatus(outside, deviceId).expect(200);
      expect(git.body).toMatchObject({ device_id: deviceId, state: "repo", branch: "ws-fixture", commit: outsideCommit, changed: 2 });
      const firstExecs = fetchSpy.mock.calls.filter(([url]) => String(url) === `${engineUrl}/v1/devices/exec`);
      expect(firstExecs).toHaveLength(1);
      expect(JSON.parse(String(firstExecs[0]![1]?.body))).toMatchObject({ cwd: outside,
        workspace: { device: { id: deviceId } } });
      // The other host explicitly requires a sandbox. This is not a token tier.
      const restricted = await gitStatus(deviceRoot, restrictedDeviceId).expect(403);
      expect(restricted.body.code).toBe("PERMISSION_DENIED");
      // Its exec reached the Engine and was refused by the Device's host authority, before any launch.
      const restrictedExecs = fetchSpy.mock.calls.filter(([url]) => String(url) === `${engineUrl}/v1/devices/exec`);
      expect(restrictedExecs).toHaveLength(2);
      expect(JSON.parse(String(restrictedExecs[1]![1]?.body))).toMatchObject({ cwd: deviceRoot,
        workspace: { device: { id: restrictedDeviceId } } });
      // A cwd outside the saved data root is read on the selected (unsandboxed) device through its OS account.
      const sibling = await gitStatus(outside).expect(200);
      expect(sibling.body).toMatchObject({ device_id: gitDeviceId, path: outside, state: "repo",
        repo_root: process.platform === "win32" ? outside.replaceAll("\\", "/") : outside,
        branch: "ws-fixture", commit: outsideCommit, detached: false, changed: 2 });
      const execs = fetchSpy.mock.calls.filter(([url]) => String(url) === `${engineUrl}/v1/devices/exec`);
      expect(execs).toHaveLength(3);
      expect(JSON.parse(String(execs[2]![1]?.body))).toMatchObject({ cwd: outside,
        workspace: { device: { id: gitDeviceId } } });
    } finally { fetchSpy.mockRestore(); }
  });

  it("materializes and reuses a session workspace, then performs real file calls in it", async () => {
    const created = await createWorkspace(connection.connection_id, "ws-workspace");
    expect(created.body).toMatchObject({ id: expect.any(String), workspaces: [expect.any(Object)] });
    expect(created.status).toBe(200);
    const workspace = created.body.workspaces[0];
    expect(workspace).toMatchObject({ device_id: deviceId, type: "ws" });
    expect(workspace.path).toBe(path.join(deviceRoot, "workspaces", created.body.active_workspace_id));
    expect(fs.statSync(workspace.path).isDirectory()).toBe(true);
    const nested = path.join(workspace.path, "nested");
    await fileCall("mkdir", nested).expect(200);
    await fileCall("mkdir", nested).expect(200);
    const filePath = path.join(nested, "bytes.bin");
    const bytes = Buffer.from([0, 1, 2, 255]);
    const hash = createHash("sha256").update(bytes).digest("hex");
    const uploaded = await request(app).post("/api/files/upload").field("deviceId", deviceId).field("path", filePath)
      .field("overwrite", "false").attach("file", bytes, "bytes.bin").expect(200);
    expect(uploaded.body).toMatchObject({ size: bytes.length, content_hash: hash });
    const stat = await fileCall("stat", filePath).expect(200);
    expect(stat.body).toMatchObject({ path: filePath, type: "file", size: bytes.length, content_hash: hash });
    const read = await request(app).get("/api/files/get").query({ deviceId, path: filePath, offset: 1, length: 2 });
    expect({ status: read.status, body: read.body }).toEqual({ status: 200, body: bytes.subarray(1, 3) });
    const listed = await fileCall("list", nested, { connection_id: "untrusted-override", endpoint: "https://ignored.invalid" }).expect(200);
    expect(listed.body.entries).toEqual([expect.objectContaining({ name: "bytes.bin", type: "file", size: bytes.length })]);
    const missing = path.join(nested, "missing");
    const batch = await request(app).post("/api/files/batch-list").send({ deviceId, paths: [nested, missing] }).expect(200);
    expect(batch.body.results).toEqual([
      { path: nested, entries: listed.body.entries },
      { path: missing, error: { code: "PATH_NOT_FOUND", message: expect.any(String), retryable: false } },
    ]);
    const search = await request(app).post("/api/files/search").send({ deviceId, workspace: workspace.path, query: "bytes" }).expect(200);
    expect(search.body, JSON.stringify(search.body)).toMatchObject({ incomplete: false, items: [expect.objectContaining({ path: filePath })] });
    const moved = path.join(nested, "moved.bin");
    await fileCall("move", filePath, { dest: moved }).expect(200);
    expect(fs.readFileSync(moved)).toEqual(bytes);
    await runtimes[0]!.disconnect();
    try {
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      try {
        const replay = await createWorkspace(connection.connection_id, "ws-workspace").expect(200);
        expect(replay.body).toMatchObject({ id: created.body.id, status: "already_exists", workspaces: created.body.workspaces });
        expect(fetchSpy).not.toHaveBeenCalled();
        const unavailable = await createWorkspace(connection.connection_id, "offline-first-attempt").expect(409);
        expect(unavailable.body.code).toBe("WS_DEVICE_UNREACHABLE");
        expect(fetchSpy.mock.calls.filter(([url]) => String(url).endsWith("/v1/devices/probe"))).toHaveLength(1);
        expect(fetchSpy.mock.calls.some(([url]) => String(url).endsWith("/sessions/create"))).toBe(false);
      } finally { fetchSpy.mockRestore(); }
    } finally { await runtimes[0]!.start(); }
    expect(fs.readFileSync(moved)).toEqual(bytes);
    expect((await fileCall("delete", moved).expect(200)).body).toEqual({ deleted: true });
    expect((await fileCall("delete", moved).expect(200)).body).toEqual({ deleted: false });
    const metadata = await request(app).get("/api/sessions/metadata").query({ id: created.body.id }).expect(200);
    expect(metadata.body.item.workspaces).toEqual(created.body.workspaces);
    expect(JSON.stringify({ created: created.body, metadata: metadata.body })).not.toContain(operationToken);
    const terminal = await request(app).post("/api/terminals/open").send({ session_id: created.body.id,
      device_id: deviceId, cols: 80, rows: 24 }).expect(400);
    expect(terminal.body.code).toBe("DEVICE_UNSUPPORTED");
    expect(fixture.db.prepare("SELECT count(*) AS count FROM terminals").get()).toEqual({ count: 0 });
  });

  it("reuses the committed workspace when the actual mkdir reply is lost", async () => {
    const send = globalThis.fetch;
    let mkdirCount = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const response = await send(input, init);
      if (String(input) !== `${engineUrl}/v1/devices/files/mkdir`) return response;
      mkdirCount++;
      const receipt = await response.json();
      expect(receipt).toMatchObject({ status: "created" });
      throw new Error("fixture drops the acknowledged reply");
    });
    let saved: { path: string }[];
    try {
      const lost = await createWorkspace(connection.connection_id, "ws-lost-reply").expect(503);
      expect(lost.body).toMatchObject({ code: "RESULT_UNKNOWN", retryable: false });
      expect(mkdirCount).toBe(1);
      const row = fixture.db.prepare("SELECT workspaces FROM sessions ORDER BY rowid DESC LIMIT 1").get() as { workspaces: string };
      saved = JSON.parse(row.workspaces) as { path: string }[];
      expect(fs.statSync(saved[0]!.path).isDirectory()).toBe(true);
    } finally { fetchSpy.mockRestore(); }
    const replay = await createWorkspace(connection.connection_id, "ws-lost-reply").expect(200);
    expect(replay.body.workspaces).toEqual(saved);
  });

  it("refuses mismatched session connections and absent, ambiguous or unauthorized file sources", async () => {
    const { store } = engineBackendServices();
    const other = store.create({ ...verifiedInput, product_id: "other-product" }, "other-product-connection", true);
    const sharingInput = store.connection(ownerUserId, connection.connection_id)!;
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    try {
      const mismatch = await createWorkspace(other.connection_id, "ws-mismatch").expect(400);
      expect(mismatch.body.code).toBe("DEVICE_NOT_AVAILABLE");
      const hidden = await createWorkspace(connection.connection_id, "ws-workspace").set("X-User-Id", "other-owner").expect(403);
      expect(hidden.body.code).toBe("UNAUTHORIZED");
      const wrongOwner = await fileCall("list", deviceRoot).set("X-User-Id", "other-owner").expect(400);
      expect(wrongOwner.body.code).toBe("DEVICE_NOT_AVAILABLE");
      expect((await gitStatus(deviceRoot).set("X-User-Id", "other-owner").expect(400)).body.code).toBe("DEVICE_NOT_AVAILABLE");
      const duplicate = store.create(verifiedInput, "duplicate-source", true);
      const ambiguous = await fileCall("list", deviceRoot).expect(409);
      expect(ambiguous.body.code).toBe("WS_DEVICE_SOURCE_AMBIGUOUS");
      expect((await browserRoots(true).expect(409)).body.code).toBe("WS_DEVICE_SOURCE_AMBIGUOUS");
      store.remove(ownerUserId, duplicate.connection_id, duplicate.connection_revision);
      const denied = store.setConfigurationSharing(ownerUserId, connection.connection_id, sharingInput.connection_revision, false);
      try {
        const unshared = await fileCall("list", deviceRoot).expect(403);
        expect(unshared.body.code).toBe("ENGINE_RESOURCE_SHARING_REQUIRED");
        expect((await gitStatus(deviceRoot).expect(403)).body.code).toBe("ENGINE_RESOURCE_SHARING_REQUIRED");
      } finally { store.setConfigurationSharing(ownerUserId, connection.connection_id, denied.connection_revision, true); }
      fixture.db.prepare("UPDATE devices SET config=? WHERE id=?").run(JSON.stringify({ ...deviceConfig,
        ws: { ...deviceConfig.ws, engine_url: engineUrl + "/different-deployment" } }), rowId);
      try {
        const absent = await fileCall("list", deviceRoot).expect(409);
        expect(absent.body.code).toBe("WS_DEVICE_SOURCE_UNAVAILABLE");
      } finally { fixture.db.prepare("UPDATE devices SET config=? WHERE id=?").run(JSON.stringify(deviceConfig), rowId); }
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally { fetchSpy.mockRestore(); }
  });
});
