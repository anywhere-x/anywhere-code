import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { rootCertificates } from "node:tls";
import Database from "better-sqlite3";
import express from "express";
import request from "supertest";
import { DeviceHttpError, deviceFileUri } from "@anywhere-x/engine-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "../db/schema";
import type { EngineRequestScope } from "../services/engine/request-context";
import { prepareHttpDeviceToken } from "../services/http-device-config";
import type { EngineMcpConfig } from "../services/subagents/contracts";

const state = vi.hoisted(() => ({
  db: null as unknown as Database.Database,
  root: "",
  remote: false,
  sharing: true,
  /** Device access for the remote Engine. `undefined` follows `sharing`; a case sets it to make the two differ. */
  localDevice: undefined as boolean | undefined,
  mkdir: vi.fn<(directory: string) => Promise<void>>(),
  connect: vi.fn(),
  sshEndpoint: vi.fn(),
  mcps: [] as EngineMcpConfig[],
  lookupSelected: vi.fn(async (_context: unknown, _detail: { type: string }) => ({
    deviceId: "physical-local-fixture", endpoint: "de_local_fixture", credential: "reverse-operation-fixture",
  })),
  client: {
    createSessionNext: vi.fn(async (input: { request_id: string; main_agent_id: string }) => ({
      request_id: input.request_id, main_agent_id: input.main_agent_id, session_id: `product-${input.request_id}`, status: "created",
    })),
    submitSessionInput: vi.fn(async (body: { request_id: string; config: Record<string, unknown> }) => ({ status: "accepted", request_id: body.request_id })),
  },
}));
vi.mock("../db", () => ({ getDb: () => state.db }));
vi.mock("../config", async importOriginal => {
  const actual = await importOriginal<typeof import("../config")>();
  return { ...actual, productConfig: { ...actual.productConfig, get localDeviceDataRoot() { return path.join(state.root, "local"); } } };
});
vi.mock("../services/engine/connection", () => ({ getClient: () => state.client, EngineNotRegisteredError: class extends Error {} }));
vi.mock("../services/engine/request-context", async importOriginal => ({
  ...await importOriginal<object>(),
  // This suite isolates creation/working-directory plumbing. The real binding lookup is
  // exercised by ws-device-files.test.ts through middleware and the actual SDK facade.
  commitEngineSessionBinding: vi.fn(),
  committedNewSessionId: (requestId: string) => state.db.prepare("SELECT id FROM sessions WHERE id=? AND owner_user_id='local-user'")
    .get(`product-${requestId}`) ? `product-${requestId}` : undefined,
}));
vi.mock("../services/engine/seal", () => ({ sealSecret: async (value: string) => ({ $enc: `fixture(${value})` }) }));
vi.mock("../services/device-runtime-client", () => ({ connectDeviceDetail: (...args: unknown[]) => state.connect(...args) }));
vi.mock("../services/ssh-device-host", () => ({ sshDeviceEndpoint: state.sshEndpoint }));
vi.mock("../services/product-tools-scope", async importOriginal => ({ ...await importOriginal<object>(), captureProductToolsScope: () => undefined }));
vi.mock("../services/project-resources", async importOriginal => ({
  ...await importOriginal<object>(),
  scanProjectResources: async () => (await import("../services/project-resource-types")).emptyProjectResources(),
}));
vi.mock("../services/resource-service", () => ({
  buildGlobalNamedSkills: () => [], buildGlobalMcps: () => state.mcps, buildGlobalSubagents: () => [],
  buildGlobalRules: () => [], createSubagentResourceResolver: () => ({}),
}));
import { withEngineRequest } from "../services/engine/request-context";
import sessionsRouter from "./sessions";

function app() {
  const instance = express();
  instance.use(express.json());
  instance.use((req, res, next) => {
    const principal = { owner_user_id: "local-user", authentication_mode: "trusted_local_single_user", principal_epoch: "1" };
    // `state.sharing` makes the remote connection usable or unusable as a whole. Device access and configuration
    // sharing are independent grants in the product; a case that needs them to differ sets them separately.
    const context = { principal, connection: { kind: state.remote ? "manual_remote" : "builtin_local", endpoint: state.remote ? "https://engine.test" : "http://127.0.0.1:19199",
      configuration_sharing_allowed: state.sharing, local_device_allowed: state.localDevice ?? state.sharing }, target: { scope: "new_session" } };
    withEngineRequest({ principal, context, sessions: new Map(), pendingBindings: new Map(),
      reverseDevices: { lookupSelected: state.lookupSelected },
    } as unknown as EngineRequestScope, next);
  });
  instance.use("/api/sessions", sessionsRouter);
  return instance;
}
function create(input: Record<string, unknown> = {}) {
  return request(app()).post("/api/sessions/create").send({ model_id: "m", request_id: "new", standalone_device_id: "local", ...input });
}
const sshConfig = { host: "pinned.example.test", port: 22, username: "runner", host_key_fingerprint: `SHA256:${"a".repeat(43)}` };
function device(id: string, options: { root?: string; owner?: string; type?: string; enabled?: boolean; headers?: Record<string, string>; baseUrl?: string } = {}) {
  const ssh = options.type === "ssh";
  state.db.prepare(`INSERT INTO devices(id,device_id,name,type,base_url,headers,config,enabled,owner_user_id,created_at,updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,'now','now')`).run(
    `row-${id}`, id, id, options.type ?? "http", ssh ? null : options.baseUrl ?? "https://fixture.invalid",
    JSON.stringify(options.headers ?? (ssh ? {} : { Authorization: "Bearer secret-fixture" })),
    JSON.stringify({ root_path: options.root, ...(ssh ? { ssh: sshConfig } : {}) }),
    options.enabled === false ? 0 : 1, options.owner ?? "local-user",
  );
}
beforeEach(() => {
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-standalone-"));
  vi.stubEnv("ANYWHERE_GLOBAL_HOME", state.root);
  state.db = new Database(":memory:");
  state.db.exec(SCHEMA_SQL);
  state.db.prepare("INSERT INTO agents(id,name,is_default,created_at,updated_at) VALUES ('agent_default','Main',1,'now','now')").run();
  state.db.prepare("INSERT INTO providers(id,owner_user_id,name,provider_type,api_key,enabled,created_at,updated_at) VALUES ('p','local-user','Fixture','openai','fixture-key',1,'now','now')").run();
  // Every real model declares thinking tiers, and a run names one.
  state.db.prepare("INSERT INTO models(id,owner_user_id,provider_id,model,api_format,context_size,created_at,updated_at,definition) VALUES ('m','local-user','p','fixture','chat',32000,'now','now',?)")
    .run(JSON.stringify({ thinking: { supports_off: false, levels: [{ name: "low" }, { name: "high" }] } }));
  state.remote = false;
  state.sharing = true;
  state.localDevice = undefined;
  state.mcps = [];
  vi.clearAllMocks();
  state.sshEndpoint.mockReset();
  state.mkdir.mockReset().mockImplementation(async directory => {
    expect(directory.startsWith(state.root + path.sep)).toBe(true);
    await fs.promises.mkdir(directory, { recursive: true });
  });
  state.connect.mockReset().mockImplementation(async () => ({ files: { mkdir: state.mkdir } }));
});
afterEach(() => {
  state.db.close();
  vi.unstubAllEnvs();
  fs.rmSync(state.root, { recursive: true, force: true });
});

describe("new-session no-project working location", () => {
  it("allocates a concrete local directory, restores it from metadata, and delivers first/subsequent chats using it", async () => {
    const result = await create().expect(200);
    const binding = result.body.workspaces[0];
    expect(binding).toEqual({ id: expect.stringMatching(/^ws-[A-Za-z0-9_-]{12}$/), device_id: "local", type: "local", name: "", path: expect.any(String) });
    expect(binding.path).toBe(path.join(state.root, "local", "workspaces", binding.id));
    expect(fs.statSync(binding.path).isDirectory()).toBe(true);
    expect(result.body).toMatchObject({ project_id: null, project_path: null, active_workspace_id: binding.id });
    expect(state.connect).toHaveBeenCalledWith(expect.objectContaining({ device_id: "local", type: "local" }), path.join(state.root, "local"), {
      authContext: { kind: "direct_device", authorization_context_id: `workspace:${result.body.id}:${binding.id}` },
    });
    const metadata = await request(app()).get("/api/sessions/metadata").query({ id: result.body.id }).expect(200);
    expect(metadata.body.item.workspaces).toEqual([binding]);
    expect(metadata.body.item.active_workspace_id).toBe(binding.id);
    for (const requestId of ["first", "next"]) {
      await request(app()).post("/api/sessions/chat").send({ session_id: result.body.id, request_id: requestId, model_id: "m", thinking: "high", content: "hello" }).expect(200);
      const sent = state.client.submitSessionInput.mock.lastCall![0].config as Record<string, unknown>;
      expect(sent.workspaces).toEqual({ active: binding.id, list: [{ id: binding.id, root_uri: deviceFileUri("local", binding.path) }] });
    }
    expect(state.mkdir).toHaveBeenCalledTimes(1);
  });

  it("reuses the committed binding on create replay and never changes files inside it", async () => {
    const first = await create().expect(200);
    const file = path.join(first.body.workspaces[0].path, "keep.txt");
    fs.writeFileSync(file, "user result");
    const second = await create().expect(200);
    expect(second.body.status).toBe("already_exists");
    expect(second.body.id).toBe(first.body.id);
    expect(second.body.workspaces).toEqual(first.body.workspaces);
    expect(fs.readFileSync(file, "utf8")).toBe("user result");
    expect(state.db.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 1 });
  });

  it("concurrent creates share one binding even while the first mkdir is pending", async () => {
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    state.mkdir.mockImplementationOnce(async () => { entered(); await gate; });
    const first = create().then(response => response);
    await started;
    let second: request.Response;
    try { second = await create().expect(200); } finally { release(); }
    const original = await first;
    expect(original.status).toBe(200);
    expect(original.body.workspaces).toEqual(second!.body.workspaces);
    expect(state.db.prepare("SELECT COUNT(*) AS n FROM sessions").get()).toEqual({ n: 1 });
  });

  it("retains the same allocation after a device failure so retry can finish creation", async () => {
    state.mkdir.mockRejectedValueOnce(Object.assign(new Error("device offline"), { code: "DEVICE_UNAVAILABLE", retryable: true }));
    const failed = await create().expect(502);
    expect(failed.body).toMatchObject({ code: "DEVICE_UNAVAILABLE", retryable: true });
    const pending = state.db.prepare("SELECT workspaces FROM sessions").get() as { workspaces: string };
    expect(state.client.submitSessionInput).not.toHaveBeenCalled();
    const retried = await create().expect(200);
    expect(retried.body.workspaces).toEqual(JSON.parse(pending.workspaces));
    expect(fs.statSync(retried.body.workspaces[0].path).isDirectory()).toBe(true);
  });

  it("different new sessions receive separate directories and do not create project records", async () => {
    const first = await create().expect(200);
    const next = await create({ request_id: "other" }).expect(200);
    expect(next.body.workspaces[0].path).not.toBe(first.body.workspaces[0].path);
    expect(state.db.prepare("SELECT COUNT(*) AS n FROM projects").get()).toEqual({ n: 0 });
  });

  it("reports device authentication rejection without challenging the product login", async () => {
    state.mkdir.mockRejectedValueOnce(new DeviceHttpError(401));
    const result = await create().expect(502);
    expect(result.body).toMatchObject({ code: "CREDENTIAL_INVALID", retryable: false });
    expect(result.headers["www-authenticate"]).toBeUndefined();
    const retry = await create().expect(200);
    expect(retry.body.status).toBe("created");
  });

  it("creates on a saved HTTP device without exposing credentials and retains desktop tools for chat", async () => {
    const root = path.join(state.root, "remote");
    device("remote", { root, baseUrl: "http://legacy-device.invalid" });
    state.remote = true;
    const result = await create({ standalone_device_id: "remote" }).expect(200);
    expect(result.body.workspaces[0]).toMatchObject({ device_id: "remote", type: "http", path: path.join(root, "workspaces", result.body.active_workspace_id) });
    expect(state.connect).toHaveBeenCalledWith(expect.objectContaining({ device_id: "remote", type: "http" }), root, expect.any(Object));
    expect(JSON.stringify(result.body)).not.toContain("secret-fixture");
    expect(state.db.prepare("SELECT workspaces FROM sessions").get()).not.toEqual(expect.objectContaining({ workspaces: expect.stringContaining("secret-fixture") }));
    await request(app()).post("/api/sessions/chat").send({ session_id: result.body.id, request_id: "http-turn", model_id: "m", thinking: "high", content: "hello" }).expect(200);
    const sent = state.client.submitSessionInput.mock.lastCall![0].config as { mcps: unknown[] };
    expect(sent.mcps).toContainEqual(expect.objectContaining({ name: "anywhere-app", connect_from_device: "local" }));
    expect(state.lookupSelected).toHaveBeenCalledExactlyOnceWith(expect.any(Object), expect.objectContaining({ device_id: "local" }), undefined);
  });

  it.each(["manual", "installed"] as const)("sends a %s remote HTTPS workspace with its trust settings and no automatic Desktop MCP", async mode => {
    const id = "secure-remote", root = path.join(state.root, "remote-https"), endpoint = "https://secure-device.invalid";
    const tlsCaPem = `${rootCertificates[0]!.trim()}\n`;
    const token = "fixture-https-token";
    const headers = prepareHttpDeviceToken({ ownerUserId: "local-user", rowId: `row-${id}`, endpoint, tlsCaPem, token });
    expect(headers).not.toContain(token);
    device(id, { root, baseUrl: endpoint });
    state.db.prepare("UPDATE devices SET config=?, headers=? WHERE device_id=?")
      .run(JSON.stringify({ root_path: root, tls_ca_pem: tlsCaPem,
        ...(mode === "installed" ? { https_installed: true } : {}) }), headers, id);
    state.remote = true;
    vi.stubEnv("ANYWHERE_DESKTOP_BROWSER_BRIDGE", "http://127.0.0.1:1");
    vi.stubEnv("ANYWHERE_DESKTOP_BROWSER_TOKEN", "fixture-browser-token");
    const created = await create({ standalone_device_id: id }).expect(200);
    expect(JSON.stringify(created.body)).not.toContain(token);
    const send = (requestId: string) => request(app()).post("/api/sessions/chat").send({ session_id: created.body.id,
      request_id: requestId, model_id: "m", thinking: "high", content: "hello" }).expect(200);
    const sentConfig = () => state.client.submitSessionInput.mock.lastCall![0].config as { devices: { list: unknown[] }; mcps?: unknown[] };
    await send("https-turn");
    expect(sentConfig().devices.list).toEqual([{ id, name: id, type: "http", root, base_url: endpoint, tls_ca_pem: tlsCaPem,
      ...(mode === "installed" ? { device_id: id } : {}), token: { $enc: `fixture(${token})` } }]);
    expect(sentConfig().mcps).toBeUndefined();
    expect(state.lookupSelected).not.toHaveBeenCalled();

    state.mcps = [{ name: "user-local", transport: "http", url: "http://127.0.0.1:25000/mcp", device: "local" }];
    await send("https-and-user-mcp");
    expect(sentConfig().mcps).toEqual([expect.objectContaining({ name: "user-local", connect_from_device: "local" })]);
    expect(state.lookupSelected).toHaveBeenCalledExactlyOnceWith(expect.any(Object), expect.objectContaining({ device_id: "local" }), undefined);
  });

  it.each([false, true])("rejects new workspaces on a retired SSH device with remote Engine=%s", async remote => {
    state.remote = remote;
    device("ssh-device", { type: "ssh", root: "/fixture-ssh" });
    const requests = [
      { standalone_device_id: "ssh-device" },
      { standalone_device_id: undefined, workspaces: [{ id: "ssh-ws", device_id: "ssh-device", path: "/project" }] },
    ];
    for (const input of requests) {
      const result = await create(input).expect(409);
      expect(result.body).toMatchObject({ code: "DEVICE_UNSUPPORTED", retryable: false });
      expect(result.text).not.toContain(sshConfig.host);
    }
    expect(state.client.createSessionNext).not.toHaveBeenCalled();
    expect(state.connect).not.toHaveBeenCalled();
    expect(state.mkdir).not.toHaveBeenCalled();
    expect(state.sshEndpoint).not.toHaveBeenCalled();
    expect(state.lookupSelected).not.toHaveBeenCalled();
    expect(state.db.prepare("SELECT count(*) AS n FROM sessions").get()).toEqual({ n: 0 });
  });

  it("never reads a tunnel for a non-sharing engine or invalid or unauthorized workspace bindings", async () => {
    device("ssh-device", { type: "ssh", root: "/fixture-ssh" });
    device("private-ssh", { type: "ssh", root: "/fixture-private-ssh", owner: "another-user" });
    await create({ standalone_device_id: "private-ssh" }).expect(400);
    const specs = [{ id: "ssh-ws", device_id: "ssh-device", path: "/project" }];
    await create({ standalone_device_id: undefined, workspaces: specs, active_workspace_id: "unknown" }).expect(400);
    state.remote = true;
    state.sharing = false;
    state.localDevice = true;
    await create({ standalone_device_id: "ssh-device" }).expect(403).expect(response => expect(response.body.code).toBe("ENGINE_RESOURCE_SHARING_REQUIRED"));
    state.localDevice = false;
    // An explicitly submitted directory is projected for this Engine. Without device access no channel is opened
    // for it, so the Engine never registered the device: it is answered like a device that does not exist.
    await create({ standalone_device_id: undefined, workspaces: specs }).expect(400).expect(response => expect(response.body.code).toBe("DEVICE_NOT_AVAILABLE"));
    expect(state.client.createSessionNext).not.toHaveBeenCalled();
    expect(state.connect).not.toHaveBeenCalled();
    expect(state.sshEndpoint).not.toHaveBeenCalled();
  });

  it("keeps a stored SSH workspace visible and rejects chat that would use it", async () => {
    state.remote = true;
    const created = await create({ standalone_device_id: undefined }).expect(200);
    const sessionId = created.body.id;
    device("ssh-device", { type: "ssh", root: "/fixture-ssh" });
    const binding = { id: "ssh-ws", device_id: "ssh-device", type: "ssh", name: "", path: "/fixture-ssh" };
    const stored = JSON.stringify([binding]);
    state.db.prepare("UPDATE sessions SET workspaces=?, active_workspace_id=? WHERE id=? AND owner_user_id='local-user'")
      .run(stored, binding.id, sessionId);
    vi.clearAllMocks();

    const metadata = await request(app()).get("/api/sessions/metadata").query({ id: sessionId }).expect(200);
    expect(metadata.body.item.workspaces).toEqual([binding]);
    const chat = await request(app()).post("/api/sessions/chat").send({
      session_id: sessionId, request_id: "ssh-turn", model_id: "m", thinking: "high", content: "hello",
    }).expect(409);
    expect(chat.body).toMatchObject({ code: "DEVICE_UNSUPPORTED", retryable: false });
    expect(state.client.submitSessionInput).not.toHaveBeenCalled();
    expect(state.connect).not.toHaveBeenCalled();
    expect(state.lookupSelected).not.toHaveBeenCalled();
    expect(state.sshEndpoint).not.toHaveBeenCalled();
    expect(state.db.prepare("SELECT workspaces FROM sessions WHERE id=?").get(sessionId)).toEqual({ workspaces: stored });
  });

  it("joins a Windows device root using its own path syntax", async () => {
    device("windows", { root: "C:\\Anywhere\\data" });
    state.mkdir.mockResolvedValueOnce();
    const result = await create({ standalone_device_id: "windows" }).expect(200);
    expect(result.body.workspaces[0].path).toBe(`C:\\Anywhere\\data\\workspaces\\${result.body.active_workspace_id}`);
  });

  it.each([
    { standalone_device_id: null },
    { standalone_device_id: " " },
    { standalone_device_id: 3 },
    { project_id: "project" },
    { project_path: "/project" },
    { workspaces: [{ id: "explicit", device_id: "local", path: "/project" }] },
    { workspaces: {} },
    { active_workspace_id: "explicit" },
  ])("rejects ambiguous or malformed selection before engine/disk writes: %j", async input => {
    await create(input).expect(400);
    expect(state.client.createSessionNext).not.toHaveBeenCalled();
    expect(state.connect).not.toHaveBeenCalled();
    expect(state.db.prepare("SELECT COUNT(*) AS n FROM projects").get()).toEqual({ n: 0 });
  });

  it.each([
    { id: "private", owner: "another-user", root: "/private" },
    { id: "disabled", enabled: false, root: "/disabled" },
    { id: "missing-root" },
    { id: "unsupported", type: "virtualfs", root: "/unsupported" },
    { id: "invalid-headers", root: "/headers", headers: { Authorization: "Bearer secret-fixture", "X-Tenant": "secret-tenant" } },
  ])("rejects unusable or unauthorized device $id before engine creation", async ({ id, ...options }) => {
    device(id, options);
    const result = await create({ standalone_device_id: id }).expect(400);
    expect(JSON.stringify(result.body)).not.toMatch(/secret-fixture|secret-tenant/);
    expect(state.client.createSessionNext).not.toHaveBeenCalled();
    expect(state.connect).not.toHaveBeenCalled();
  });

  it("rejects a closed local grant before checking the channel or creating an Engine session", async () => {
    state.remote = true;
    state.localDevice = false;
    await create().expect(400).expect(response => expect(response.body.code).toBe("DEVICE_NOT_AVAILABLE"));
    expect(state.lookupSelected).not.toHaveBeenCalled();
    expect(state.client.createSessionNext).not.toHaveBeenCalled();
    expect(state.connect).not.toHaveBeenCalled();
    expect(state.db.prepare("SELECT id FROM sessions").all()).toEqual([]);
  });

  it.each(["ENGINE_DEVICE_NOT_READY", "ENGINE_IDENTITY_UNAVAILABLE"])("rejects channel %s before Engine create and permits retry when ready", async code => {
    state.remote = true;
    state.lookupSelected.mockRejectedValueOnce(Object.assign(new Error("fixture channel unavailable"), { code, status: 409 }));
    await create().expect(409).expect(response => expect(response.body.code).toBe(code));
    expect(state.client.createSessionNext).not.toHaveBeenCalled();
    expect(state.connect).not.toHaveBeenCalled();
    await create().expect(200);
    expect(state.client.createSessionNext).toHaveBeenCalledTimes(1);
  });

  it("replays a completed local workspace receipt after its grant closes without opening a channel or writing files", async () => {
    state.remote = true;
    const created = await create().expect(200);
    state.localDevice = false;
    vi.clearAllMocks();
    const replay = await create().expect(200);
    expect(replay.body).toMatchObject({ id: created.body.id, status: "already_exists", workspaces: created.body.workspaces });
    expect(state.lookupSelected).not.toHaveBeenCalled();
    expect(state.client.createSessionNext).not.toHaveBeenCalled();
    expect(state.connect).not.toHaveBeenCalled();
  });

  it("uses a reverse ws projection for local on a remote engine and still requires configuration sharing", async () => {
    state.remote = true;
    const created = await create().expect(200);
    await request(app()).post("/api/sessions/chat").send({ session_id: created.body.id, request_id: "remote-local-turn", model_id: "m", thinking: "high", content: "hello" }).expect(200);
    const sent = state.client.submitSessionInput.mock.lastCall![0].config as { devices: { list: unknown[] }; mcps: unknown[] };
    expect(sent.devices.list).toEqual([expect.objectContaining({ id: "local", type: "ws", endpoint: "de_local_fixture", token: { $enc: "fixture(reverse-operation-fixture)" } })]);
    expect(sent.mcps).toContainEqual(expect.objectContaining({ name: "anywhere-app", connect_from_device: "local" }));
    device("remote", { root: path.join(state.root, "remote") });
    state.sharing = false; state.client.createSessionNext.mockClear(); state.connect.mockClear();
    await create({ standalone_device_id: "remote" }).expect(403).expect(response => expect(response.body.code).toBe("ENGINE_RESOURCE_SHARING_REQUIRED"));
    expect(state.client.createSessionNext).not.toHaveBeenCalled();
    expect(state.connect).not.toHaveBeenCalled();
  });

  it.each(["root", "type", "disabled"] as const)("revalidates device %s changes made while engine creation is pending", async change => {
    const originalRoot = path.join(state.root, "remote");
    device("remote", { root: originalRoot });
    state.remote = true;
    let entered!: () => void;
    let release!: () => void;
    const started = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    state.client.createSessionNext.mockImplementationOnce(async input => {
      entered();
      await gate;
      return { request_id: input.request_id, main_agent_id: input.main_agent_id, session_id: `product-${input.request_id}`, status: "created" };
    });
    const pending = create({ standalone_device_id: "remote" }).then(response => response);
    await started;
    try {
      if (change === "root") state.db.prepare("UPDATE devices SET config = ? WHERE device_id = 'remote'").run(JSON.stringify({ root_path: path.join(state.root, "changed") }));
      if (change === "type") state.db.prepare("UPDATE devices SET type = 'local' WHERE device_id = 'remote'").run();
      if (change === "disabled") state.db.prepare("UPDATE devices SET enabled = 0 WHERE device_id = 'remote'").run();
    } finally { release(); }
    const result = await pending;
    expect(result.status).toBe(change === "disabled" ? 400 : 409);
    expect(state.connect).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(originalRoot, "workspaces"))).toBe(false);
  });

  it("refuses a cross-request HTTP-to-local transport change even when the root string stays the same", async () => {
    device("mutable", { root: path.join(state.root, "same-root") });
    state.mkdir.mockRejectedValueOnce(Object.assign(new Error("offline"), { code: "DEVICE_UNAVAILABLE", retryable: true }));
    await create({ standalone_device_id: "mutable" }).expect(502);
    const original = state.db.prepare("SELECT workspaces FROM sessions").get();
    state.connect.mockClear();
    state.db.prepare("UPDATE devices SET type = 'local' WHERE device_id = 'mutable'").run();
    await create({ standalone_device_id: "mutable" }).expect(409);
    expect(state.connect).not.toHaveBeenCalled();
    expect(state.db.prepare("SELECT workspaces FROM sessions").get()).toEqual(original);
  });

  it("retries an uncertain mkdir result without losing files already created", async () => {
    let file = "";
    state.mkdir.mockImplementationOnce(async directory => {
      await fs.promises.mkdir(directory, { recursive: true });
      file = path.join(directory, "keep.txt");
      await fs.promises.writeFile(file, "created before response loss");
      throw Object.assign(new Error("result was lost"), { code: "DEVICE_UNAVAILABLE", retryable: true, result_certainty: "unknown" });
    });
    await create().expect(502);
    const saved = state.db.prepare("SELECT workspaces FROM sessions").get() as { workspaces: string };
    const retried = await create().expect(200);
    expect(retried.body.workspaces).toEqual(JSON.parse(saved.workspaces));
    expect(fs.readFileSync(file, "utf8")).toBe("created before response loss");
  });

  it("refuses to change devices or roots when replaying an existing creation", async () => {
    const first = await create().expect(200);
    state.connect.mockClear();
    device("remote", { root: path.join(state.root, "remote") });
    await create({ standalone_device_id: "remote" }).expect(409);
    expect(state.connect).not.toHaveBeenCalled();
    const current = await request(app()).get("/api/sessions/metadata").query({ id: first.body.id }).expect(200);
    expect(current.body.item.workspaces).toEqual(first.body.workspaces);
    device("root-change", { root: path.join(state.root, "old") });
    await create({ request_id: "root", standalone_device_id: "root-change" }).expect(200);
    state.db.prepare("UPDATE devices SET config = ? WHERE device_id = 'root-change'").run(JSON.stringify({ root_path: path.join(state.root, "new") }));
    await create({ request_id: "root", standalone_device_id: "root-change" }).expect(409);
  });
});
