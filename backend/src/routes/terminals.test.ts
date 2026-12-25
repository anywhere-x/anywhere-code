import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import express from "express";
import request from "supertest";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { rootCertificates } from "node:tls";
import { SCHEMA_SQL } from "../db/schema";
import { productConfig } from "../config";
import { prepareHttpDeviceToken } from "../services/http-device-config";
import agentDeviceEnvRouter from "./agent-device-env";
import { terminalEnvironment } from "../services/agent-device-env";

const state = vi.hoisted(() => ({ db: null as unknown as Database.Database,
  open: vi.fn(), input: vi.fn(), resize: vi.fn(), close: vi.fn(), output: vi.fn(), status: vi.fn(), stat: vi.fn(), capabilities: vi.fn(),
  local: vi.fn(), connectHttps: vi.fn(), connectLocal: vi.fn(), httpsCapabilities: vi.fn(), endpoint: "https://runtime.example.test" }));
vi.mock("../db", () => ({ getDb: () => state.db }));
vi.mock("../middleware/auth", () => ({ resolveRequestUserId: (req: express.Request) => req.get("X-User-Id") || "alice" }));
vi.mock("@anywhere-x/engine-sdk", async importOriginal => ({
  ...await importOriginal<typeof import("@anywhere-x/engine-sdk")>(),
  connectDevice: state.connectHttps,
  connectLocalDevice: state.connectLocal,
}));
vi.mock("../services/device-runtime-client", async importOriginal => {
  const actual = await importOriginal<typeof import("../services/device-runtime-client")>();
  return {
    ...actual,
    connectProductDevice: (...args: Parameters<typeof actual.connectProductDevice>) =>
      args[0] === "local" ? state.local(...args) : actual.connectProductDevice(...args),
    connectTerminalDevice: (...args: Parameters<typeof actual.connectTerminalDevice>) => {
      const [row] = args;
      return row.device_id === "local"
        ? state.local(row.device_id, row.owner_user_id, row.root, { authorizationContextId: row.id })
        : actual.connectTerminalDevice(...args);
    },
    rememberOpenedTerminalDevice: vi.fn(),
    forgetTerminalDevice: vi.fn(),
  };
});
vi.mock("../services/device-resolver", async importOriginal => {
  const actual = await importOriginal<typeof import("../services/device-resolver")>();
  return {
    ...actual,
    requireDeviceForEngine: (id: string, owner: string) => {
      if (id !== "local") return actual.requireDeviceForEngine(id, owner);
      return { device_id: id, type: "local", config: { root_path: "/device" } };
    },
  };
});
import router from "./terminals";

function app() { return express().use(express.json(), router); }
function session(id = "session-a", owner = "alice") {
  state.db.prepare("INSERT INTO sessions (id, agent_id, owner_user_id, workspaces, active_workspace_id, created_at, updated_at) VALUES (?, 'agent', ?, ?, 'ws', 'now', 'now')")
    .run(id, owner, JSON.stringify([{ id: "ws", device_id: "local", path: "/project" }]));
}
function terminal(id = "term-a", owner = "alice", device = "local", sid = "session-a") {
  state.db.prepare("INSERT INTO terminals (id, owner_user_id, session_id, label, device_id, stable_device_id, runtime_instance_id, runtime_terminal_id, root, cwd, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'stable-local', 'runtime-instance', ?, '/device', '/project', 'running', 'now', 'now')")
    .run(id, owner, sid, id, device, `runtime-${id}`);
}
function deviceError(code: string) { return Object.assign(new Error(code), { code }); }

const httpsRoot = "/remote/data";
const httpsCredential = "fixture-device-token";
const httpsCa = rootCertificates[0]!;
const httpsFacts = { device_id: "stable-https", runtime_instance_id: "https-runtime", os: "linux", sandbox: "bubblewrap", terminal_input_dedupe_window: 4096 };
let fixtureRoot: string;
let previousDataRoot: string;

function insertHttpsDevice() {
  const rowId = "row-https";
  const headers = prepareHttpDeviceToken({ ownerUserId: "alice", rowId, endpoint: state.endpoint, tlsCaPem: httpsCa, token: httpsCredential });
  state.db.prepare(`INSERT INTO devices (id, owner_user_id, device_id, type, name, base_url, headers, config, created_at, updated_at)
    VALUES (?, 'alice', 'https', 'http', 'Rust HTTPS fixture', ?, ?, ?, 'now', 'now')`)
    .run(rowId, state.endpoint, headers, JSON.stringify({ root_path: httpsRoot, tls_ca_pem: httpsCa, https_runtime_device_id: httpsFacts.device_id }));
}

function insertRetiredSshDevice() {
  state.db.prepare(`INSERT INTO devices (id, owner_user_id, device_id, type, name, config, created_at, updated_at)
    VALUES ('row-ssh', 'alice', 'ssh', 'ssh', 'Retired device', ?, 'now', 'now')`)
    .run(JSON.stringify({ root_path: "~/.anywhere", ssh: { host: "retired.example.test", port: 22, username: "alice" } }));
}

beforeEach(() => {
  // Clear queued one-shot responses, including an adapter error a rejected route never consumed.
  vi.resetAllMocks();
  previousDataRoot = productConfig.dataRoot;
  fixtureRoot = mkdtempSync(path.join(tmpdir(), "terminals-route-"));
  productConfig.dataRoot = fixtureRoot;
  state.db = new Database(":memory:");
  state.db.exec(SCHEMA_SQL);
  session();
  const device = { capabilities: state.capabilities, files: { stat: state.stat }, terminalOpen: state.open, terminalInput: state.input, terminalResize: state.resize,
    terminalClose: state.close, terminalStatus: state.status, terminalOutput: (...args: unknown[]) => state.output(...args) };
  state.local.mockReturnValue(device);
  state.httpsCapabilities.mockResolvedValue(httpsFacts);
  state.connectHttps.mockResolvedValue({ ...device, capabilities: state.httpsCapabilities });
  state.stat.mockImplementation(async (path: string) => ({ exists: true, type: "dir", resolved_path: path }));
  state.capabilities.mockResolvedValue({ device_id: "stable-local", runtime_instance_id: "runtime-instance", os: "darwin", directories: { home: "/" } });
  state.open.mockResolvedValue({ terminal_id: "runtime-new", state: "running", cols: 80, rows: 24 });
  state.input.mockResolvedValue({ accepted: true });
  state.resize.mockResolvedValue({ cols: 80, rows: 24 });
  state.close.mockResolvedValue({ state: "closed" });
  state.status.mockResolvedValue({ state: "running", cols: 80, rows: 24 });
  state.output.mockImplementation(async function* () {});
});
afterEach(() => {
  state.db.close();
  productConfig.dataRoot = previousDataRoot;
  rmSync(fixtureRoot, { recursive: true, force: true });
});

describe("terminal device boundary", () => {
  const httpsOpen = { session_id: "session-a", device_id: "https", cols: 100, rows: 30 };
  function bindHttpsWorkspaces() {
    state.db.prepare("UPDATE sessions SET workspaces = ?, active_workspace_id = 'active' WHERE id = 'session-a'").run(JSON.stringify([
      { id: "ws", device_id: "local", path: "/local-project" },
      { id: "first", device_id: "https", path: "/remote/First Project" },
      { id: "active", device_id: "https", path: "/remote/active" },
    ]));
  }
  it.each([
    [{ cwd: "/remote/First Project" }, "/remote/First Project"],
    [{}, "/remote/active"],
  ])("opens an HTTPS workspace via the unified PTY API without Bubblewrap: %j", async (extra, cwd) => {
    insertHttpsDevice();
    bindHttpsWorkspaces();
    state.httpsCapabilities.mockResolvedValue({ ...httpsFacts, sandbox: "none" });
    const { body } = await request(app()).post("/open").send({ ...httpsOpen, ...extra }).expect(200);
    expect(body).toMatchObject({ device_id: "https", root: httpsRoot, cwd, state: "running" });
    expect(state.connectHttps).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      endpoint: state.endpoint, credential: httpsCredential, root: httpsRoot, tlsCaPem: expect.stringContaining("BEGIN CERTIFICATE"),
      stableDeviceId: httpsFacts.device_id,
      authContext: { kind: "direct_device", authorization_context_id: body.terminal_id },
    }));
    expect(state.stat).not.toHaveBeenCalled();
    expect(state.open).toHaveBeenCalledExactlyOnceWith(undefined, {
      root: httpsRoot, cwd, cols: 100, rows: 30, env: undefined,
      apply_sandbox: undefined, sandbox_paths: undefined, outside_sandbox: undefined,
    });
    expect(state.db.prepare("SELECT owner_user_id, session_id, device_id, root, cwd, stable_device_id, runtime_instance_id, runtime_terminal_id FROM terminals").get()).toEqual({
      owner_user_id: "alice", session_id: "session-a", device_id: "https", root: httpsRoot, cwd,
      stable_device_id: httpsFacts.device_id, runtime_instance_id: httpsFacts.runtime_instance_id, runtime_terminal_id: "runtime-new",
    });
    await request(app()).post("/input").set("X-User-Id", "bob").send({ terminal_id: body.terminal_id }).expect(404);
    expect(state.connectHttps).toHaveBeenCalledTimes(1);
    await request(app()).post("/input").send({ terminal_id: body.terminal_id, input_id: "one", data_base64: "Aw==" }).expect(200);
    expect(state.input).toHaveBeenCalledExactlyOnceWith("runtime-new", "one", Buffer.from([3]), { signal: expect.any(AbortSignal) });
    await request(app()).post("/close").send({ terminal_id: body.terminal_id }).expect(200);
    expect(state.close).toHaveBeenCalledExactlyOnceWith("runtime-new");
  });
  it("uses the configured HTTPS data root when no workspace belongs to the selected device", async () => {
    insertHttpsDevice();
    await request(app()).post("/open").send({ ...httpsOpen, apply_sandbox: false }).expect(200).expect(res => expect(res.body.cwd).toBe(httpsRoot));
    expect(state.open).toHaveBeenCalledExactlyOnceWith(undefined, {
      root: httpsRoot, cwd: httpsRoot, cols: 100, rows: 30, env: undefined,
      apply_sandbox: false, outside_sandbox: undefined, sandbox_paths: undefined,
    });
  });
  it.each([
    { apply_sandbox: false },
    { apply_sandbox: true, outside_sandbox: false, sandbox_paths: { writable: ["/chosen/write"], read_denied: ["/protected"] } },
  ])("passes identical terminal parameters to Local and HTTPS adapters: %j", async policy => {
    insertHttpsDevice();
    const parameters = { root: "/explicit-root", cwd: "/chosen/Working Directory", command: "fixture", env: { PROBE: "a request cannot set this" } };
    for (const device_id of ["local", "https"]) {
      const { body } = await request(app()).post("/open").send({ ...httpsOpen, device_id, ...parameters, ...policy }).expect(200);
      expect(body).toMatchObject({ device_id, root: parameters.root, cwd: parameters.cwd, state: "running" });
      if (device_id === "local") {
        expect(state.local).toHaveBeenCalledExactlyOnceWith(device_id, "alice", parameters.root, { authorizationContextId: body.terminal_id });
      } else {
        expect(state.connectHttps).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
          endpoint: state.endpoint, root: parameters.root,
          authContext: { kind: "direct_device", authorization_context_id: body.terminal_id },
        }));
      }
    }
    // The open request takes no `env`: the settings are the only source of a terminal's
    // variables, so what the request carried is not a parameter and reaches no Device.
    const { command, env: _ignored, ...options } = parameters;
    const expected = [command, { ...options, cols: 100, rows: 30, env: undefined,
      outside_sandbox: undefined, sandbox_paths: undefined, ...policy }];
    expect(state.open.mock.calls).toStrictEqual([expected, expected]);
    expect(state.stat).not.toHaveBeenCalled();
  });
  it("rejects cross-user session or device access before connecting", async () => {
    insertHttpsDevice();
    bindHttpsWorkspaces();
    session("session-b", "bob");
    await request(app()).post("/open").set("X-User-Id", "bob").send(httpsOpen).expect(404);
    const denied = await request(app()).post("/open").set("X-User-Id", "bob").send({ ...httpsOpen, session_id: "session-b" }).expect(400);
    expect(denied.body.code).toBe("DEVICE_NOT_AVAILABLE");
    expect(state.connectHttps).not.toHaveBeenCalled();
    expect(state.local).not.toHaveBeenCalled();
    expect(state.open).not.toHaveBeenCalled();
  });
  it("rejects retired SSH devices before dialing, even with an explicit root or an old PTY reference", async () => {
    insertRetiredSshDevice();
    const retiredOpen = { ...httpsOpen, device_id: "ssh" };
    session("session-b", "bob");
    const denied = await request(app()).post("/open").set("X-User-Id", "bob")
      .send({ ...retiredOpen, session_id: "session-b" }).expect(400);
    expect(denied.body.code).toBe("DEVICE_NOT_AVAILABLE");
    for (const root of [undefined, "/explicit-root"]) {
      const rejected = await request(app()).post("/open").send({ ...retiredOpen, root }).expect(409);
      expect(rejected.body).toMatchObject({ code: "DEVICE_UNSUPPORTED", retryable: false });
    }
    expect(state.db.prepare("SELECT count(*) AS n FROM terminals").get()).toEqual({ n: 0 });
    terminal("retired-pty", "alice", "ssh");
    const input = { terminal_id: "retired-pty", input_id: "one", data_base64: "Aw==" };
    await request(app()).post("/input").set("X-User-Id", "bob").send(input).expect(404);
    const rejected = await request(app()).post("/input").send(input).expect(409);
    expect(rejected.body).toMatchObject({ code: "DEVICE_UNSUPPORTED", retryable: false });
    expect(state.connectHttps).not.toHaveBeenCalled();
    expect(state.connectLocal).not.toHaveBeenCalled();
    expect(state.local).not.toHaveBeenCalled();
    expect(state.open).not.toHaveBeenCalled();
    expect(state.input).not.toHaveBeenCalled();
  });
  it.each([
    [{ terminal_input_dedupe_window: undefined }, {}, "DEVICE_UNSUPPORTED", "PTY is unavailable", 400],
    [{}, { cwd: "/protected" }, "PERMISSION_DENIED", "Working directory is outside device scope", 403],
  ])("preserves HTTPS adapter rejections for PTY or directory access: %s", async (facts, options, code, message, status) => {
    insertHttpsDevice();
    state.httpsCapabilities.mockResolvedValue({ ...httpsFacts, ...facts });
    state.open.mockRejectedValueOnce(Object.assign(new Error(message), { code, status, retryable: false }));
    await request(app()).post("/open").send({ ...httpsOpen, ...options }).expect(status, { error: message, code, retryable: false });
    expect(state.open).toHaveBeenCalledExactlyOnceWith(undefined, expect.objectContaining({ cwd: "cwd" in options ? options.cwd : httpsRoot }));
    expect(state.stat).not.toHaveBeenCalled();
    expect(state.db.prepare("SELECT COUNT(*) AS count FROM terminals").get()).toEqual({ count: 0 });
  });
  it.each(["local", "https"])("does not downgrade sandbox requests after an adapter failure on %s", async device_id => {
    insertHttpsDevice();
    state.httpsCapabilities.mockResolvedValue({ ...httpsFacts, sandbox: "none" });
    const policy = { apply_sandbox: true, outside_sandbox: false, sandbox_paths: { writable: ["/chosen/write"] } };
    const error = "Requested command sandbox is unavailable: no trusted system bwrap executable";
    state.open.mockRejectedValueOnce(Object.assign(new Error(error), { code: "DEVICE_UNSUPPORTED", status: 400, retryable: false }));
    await request(app()).post("/open").send({ ...httpsOpen, device_id, ...policy }).expect(400, {
      error, code: "DEVICE_UNSUPPORTED", retryable: false,
    });
    expect(state.open).toHaveBeenCalledExactlyOnceWith(undefined, expect.objectContaining(policy));
    expect(state.db.prepare("SELECT COUNT(*) AS count FROM terminals").get()).toEqual({ count: 0 });
  });
  it("opens the default shell via the same device API, resolves the session workspace and persists cwd", async () => {
    // `env` is not a parameter of this request: it is ignored, not refused, and nothing
    // from it reaches the Device.
    const response = await request(app()).post("/open").send({ session_id: "session-a", device_id: "local", cols: 80, rows: 24, label: "Terminal 1", env: { PROBE: "spaces $ quotes'" } });
    expect(response.status).toBe(200);
    expect(state.local).toHaveBeenCalledWith("local", "alice", "/device", expect.objectContaining({ authorizationContextId: expect.any(String) }));
    expect(state.open).toHaveBeenCalledWith(undefined, expect.objectContaining({ root: "/device", cwd: "/project", env: undefined }));
    expect(state.db.prepare("SELECT cwd, session_id, label FROM terminals").get()).toEqual({ cwd: "/project", session_id: "session-a", label: "Terminal 1" });
  });
  it("allocates and persists default labels in session creation order across concurrent callers", async ({ onTestFinished }) => {
    let arrived = 0, notifyArrived!: () => void, notifyOpening!: () => void, release!: () => void, serial = 0;
    const allArrived = new Promise<void>(resolve => { notifyArrived = resolve; });
    const opening = new Promise<void>(resolve => { notifyOpening = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    onTestFinished(release);
    state.open.mockImplementation(async () => {
      const number = ++serial;
      if (number === 1) { notifyOpening(); await gate; }
      return { terminal_id: `runtime-${number}`, state: "running", cols: 80, rows: 24 };
    });
    const server = express().use(express.json(), (_req, _res, next) => { if (++arrived === 3) notifyArrived(); next(); }, router);
    const pending = [1, 2, 3].map(() => request(server).post("/open")
      .send({ session_id: "session-a", device_id: "local", cols: 80, rows: 24, default_label_prefix: "终端" }).then(response => response));
    try {
      await Promise.race([
        Promise.all([allArrived, opening]),
        Promise.race(pending).then(response => { throw new Error(`PTY request completed before the gate opened (${response.status})`); }),
      ]);
      expect(state.open).toHaveBeenCalledTimes(1);
    } finally {
      release();
      await Promise.allSettled(pending);
    }
    const responses = await Promise.all(pending);
    expect(responses.map(response => response.status)).toEqual([200, 200, 200]);
    expect(responses.map(response => response.body.label).sort()).toEqual(["终端 1", "终端 2", "终端 3"]);
    const listed = await request(app()).get("/list?session_id=session-a");
    expect(listed.body.terminals.map((row: { label: string }) => row.label)).toEqual(["终端 1", "终端 2", "终端 3"]);
  });
  // Numbering takes the smallest number no live tab uses. A closed tab frees its number,
  // so a session that opens and closes many terminals is not driven to ever larger numbers;
  // only running tabs are listed, so no two visible tabs ever share a number.
  describe("default terminal numbering", () => {
    let serial: number;
    const open = (extra: object = {}) => request(app()).post("/open").send({ session_id: "session-a", device_id: "local", cols: 80, rows: 24, default_label_prefix: "Terminal", ...extra });
    const close = (body: { terminal_id: string }) => request(app()).post("/close").send({ terminal_id: body.terminal_id });
    const labels = async () => (await request(app()).get("/list?session_id=session-a")).body.terminals.map((row: { label: string }) => row.label);
    beforeEach(() => {
      serial = 0;
      state.open.mockImplementation(async () => ({ terminal_id: `runtime-${++serial}`, state: "running", cols: 80, rows: 24 }));
    });
    it("numbers in order while nothing is closed", async () => {
      const opened = [await open(), await open(), await open()];
      expect(opened.map(result => result.body.label)).toEqual(["Terminal 1", "Terminal 2", "Terminal 3"]);
    });
    it("reuses the number a closed tab freed, and starts over at 1 once every tab is closed", async () => {
      const first = await open(), second = await open(), third = await open();
      expect((await close(third.body)).status).toBe(200);
      expect((await open()).body.label).toBe("Terminal 3");
      expect((await close(second.body)).status).toBe(200);
      const refilled = await open();
      expect(refilled.body.label).toBe("Terminal 2");
      // Listed in creation order: the tab that took the freed number is the newest. The
      // tab that was never closed keeps its number throughout.
      expect(await labels()).toEqual(["Terminal 1", "Terminal 3", "Terminal 2"]);
      expect((await request(app()).post("/rename").send({ terminal_id: first.body.terminal_id, label: "still here" })).status).toBe(200);
      for (const row of await (await request(app()).get("/list?session_id=session-a")).body.terminals) await close({ terminal_id: row.terminal_id });
      expect(await labels()).toEqual([]);
      expect((await open()).body.label).toBe("Terminal 1");
    });
    it("does not grow with the session's history when tabs are opened and closed one after another", async () => {
      for (let round = 0; round < 5; round++) {
        const opened = await open();
        expect(opened.body.label).toBe("Terminal 1");
        expect((await close(opened.body)).status).toBe(200);
      }
      expect(state.db.prepare("SELECT COUNT(*) AS count FROM terminals WHERE session_id = 'session-a'").get()).toEqual({ count: 5 });
    });
    it("leaves a renamed tab's name alone and does not count it against the default numbers", async () => {
      const first = await open(), second = await open();
      expect((await request(app()).post("/rename").send({ terminal_id: first.body.terminal_id, label: "build logs" })).status).toBe(200);
      // The renamed tab no longer holds "Terminal 1", so that number is free again.
      expect((await open()).body.label).toBe("Terminal 1");
      expect((await close(second.body)).status).toBe(200);
      // A new tab is always appended at the end, whichever number it took: the list is in
      // creation order, so the numbers on it need not be in order.
      const refilled = await open();
      expect(refilled.body.label).toBe("Terminal 2");
      const live = await labels();
      expect(live.slice().sort()).toEqual(["Terminal 1", "Terminal 2", "build logs"]);
      expect(live.at(-1)).toBe("Terminal 2");
      // The closed row keeps its own label as history; it no longer holds the number.
      expect(state.db.prepare("SELECT label, state FROM terminals WHERE id=?").get(second.body.terminal_id)).toEqual({ label: "Terminal 2", state: "closed" });
    });
    it("does not hand out a number another live tab already carries in a custom name", async () => {
      await open({ label: "Terminal 1" });
      expect((await open()).body.label).toBe("Terminal 2");
    });
    it("matches the prefix exactly, so a similar prefix or an embedded number does not block a number", async () => {
      await open({ label: "Terminal 2" });
      expect((await open()).body.label).toBe("Terminal 1");
      await open({ label: "Terminal 2 (build)" });
      expect((await open()).body.label).toBe("Terminal 3");
      expect((await open({ default_label_prefix: "Term" })).body.label).toBe("Term 1");
    });
    it("treats a prefix with regular-expression characters literally", async () => {
      for (const expected of ["(t) 1", "(t) 2"]) expect((await open({ default_label_prefix: "(t)" })).body.label).toBe(expected);
    });
  });
  it("isolates numbering by owner and product session while preserving explicit labels and old callers", async () => {
    let serial = 0;
    state.open.mockImplementation(async () => ({ terminal_id: `runtime-${++serial}`, state: "running", cols: 80, rows: 24 }));
    session("alice-other"); session("bob-session", "bob");
    const open = (sid: string, owner: string, extra: object = {}) => request(app()).post("/open").set("X-User-Id", owner)
      .send({ session_id: sid, device_id: "local", cols: 80, rows: 24, ...extra });
    const custom = await open("session-a", "alice", { label: "Build", default_label_prefix: 123 });
    expect(custom.status).toBe(200); expect(custom.body.label).toBe("Build");
    // A custom name holds no default number: the first default tab is "终端 1".
    expect((await open("session-a", "alice", { default_label_prefix: "终端" })).body.label).toBe("终端 1");
    expect((await open("alice-other", "alice", { default_label_prefix: "终端" })).body.label).toBe("终端 1");
    expect((await open("bob-session", "bob", { default_label_prefix: "Terminal" })).body.label).toBe("Terminal 1");
    const forbidden = await open("session-a", "bob", { default_label_prefix: "Terminal" });
    expect(forbidden.status).toBe(404);
    expect((await open("alice-other", "alice")).body.label).toBeNull();
    const listed = await request(app()).get("/list?session_id=session-a");
    expect(listed.body.terminals.map((row: { label: string }) => row.label)).toEqual(["Build", "终端 1"]);
  });
  it.each([null, "", "  ", 123, [], {}, "x".repeat(33)])("rejects an invalid default label prefix before creating a PTY: %j", async prefix => {
    const result = await request(app()).post("/open").send({ session_id: "session-a", device_id: "local", cols: 80, rows: 24, default_label_prefix: prefix });
    expect(result.status).toBe(400); expect(state.open).not.toHaveBeenCalled();
    expect(state.db.prepare("SELECT COUNT(*) AS count FROM terminals").get()).toEqual({ count: 0 });
  });
  it("does not consume a default number when device creation fails", async () => {
    state.open.mockRejectedValueOnce(deviceError("DEVICE_UNAVAILABLE"));
    const payload = { session_id: "session-a", device_id: "local", cols: 80, rows: 24, default_label_prefix: "终端" };
    expect((await request(app()).post("/open").send(payload)).status).toBe(502);
    const retry = await request(app()).post("/open").send(payload);
    expect(retry.status).toBe(200); expect(retry.body.label).toBe("终端 1");
  });
  it("closes a newly opened shell when its session was removed while opening", async () => {
    state.open.mockImplementation(async () => {
      state.db.prepare("DELETE FROM sessions WHERE id='session-a'").run();
      return { terminal_id: "runtime-raced", state: "running", cols: 80, rows: 24 };
    });
    const result = await request(app()).post("/open").send({ session_id: "session-a", device_id: "local", cols: 80, rows: 24 });
    expect(result.status).toBe(404);
    expect(state.close).toHaveBeenCalledWith("runtime-raced");
    expect(state.db.prepare("SELECT COUNT(*) AS count FROM terminals").get()).toEqual({ count: 0 });
  });
  it("does not use a local workspace as cwd on a different device", async () => {
    insertHttpsDevice();
    const result = await request(app()).post("/open").send(httpsOpen);
    expect(result.status).toBe(200);
    expect(state.open).toHaveBeenCalledWith(undefined, expect.objectContaining({ cwd: httpsRoot }));
  });
  it("rejects another owner's session before creating a PTY", async () => {
    const result = await request(app()).post("/open").set("X-User-Id", "bob").send({ session_id: "session-a", device_id: "local", cols: 80, rows: 24 });
    expect(result.status).toBe(404); expect(state.open).not.toHaveBeenCalled();
  });
  it.each(["archived", "cleanup-pending"])("rejects new PTYs and recovery probes while the owning session is %s", async phase => {
    if (phase === "archived") state.db.prepare("UPDATE sessions SET archived=1 WHERE id='session-a'").run();
    else state.db.prepare("INSERT INTO session_resource_closures(session_id,owner_user_id,phase) VALUES('session-a','alice','archive_confirmed')").run();
    const opened = await request(app()).post("/open").send({ session_id: "session-a", device_id: "local", cols: 80, rows: 24 }).expect(409);
    expect(opened.body.code).toBe(phase === "archived" ? "SESSION_ARCHIVED" : "SESSION_ARCHIVE_PENDING");
    await request(app()).get("/list?session_id=session-a").expect(409);
    expect(state.open).not.toHaveBeenCalled();
    expect(state.local).not.toHaveBeenCalled();
    expect(state.connectHttps).not.toHaveBeenCalled();
  });
  it("compensates a shell opened while a durable closure reservation appeared before publication", async () => {
    state.open.mockImplementation(async () => {
      state.db.prepare("INSERT INTO session_resource_closures(session_id,owner_user_id,phase) VALUES('session-a','alice','requested')").run();
      return { terminal_id: "runtime-raced-closure", state: "running", cols: 80, rows: 24 };
    });
    const result = await request(app()).post("/open").send({ session_id: "session-a", device_id: "local", cols: 80, rows: 24 }).expect(409);
    expect(result.body.code).toBe("SESSION_ARCHIVE_PENDING");
    expect(state.close).toHaveBeenCalledWith("runtime-raced-closure");
    expect(state.db.prepare("SELECT count(*) AS n FROM terminals").get()).toEqual({ n: 0 });
  });
  it.each([{ cols: 1001 }])("rejects malformed open arguments %j", async extra => {
    const result = await request(app()).post("/open").send({ session_id: "session-a", device_id: "local", cols: 80, rows: 24, ...extra });
    expect(result.status).toBe(400); expect(state.open).not.toHaveBeenCalled();
  });
  it("filters definite missing/ended PTYs through lightweight status and retains offline PTYs", async () => {
    terminal("missing"); terminal("exited"); terminal("offline"); terminal("active");
    state.status.mockImplementation(async (id: string) => {
      if (id === "runtime-missing") throw deviceError("TERMINAL_NOT_FOUND");
      if (id === "runtime-offline") throw deviceError("DEVICE_UNAVAILABLE");
      return { state: id === "runtime-exited" ? "exited" : "running", cols: 80, rows: 24 };
    });
    const result = await request(app()).get("/list?session_id=session-a");
    expect(result.status).toBe(200);
    expect(result.body.terminals.map((item: { terminal_id: string }) => item.terminal_id).sort()).toEqual(["active", "offline"]);
    expect(state.output).not.toHaveBeenCalled();
    expect(state.db.prepare("SELECT state FROM terminals WHERE id='missing'").get()).toEqual({ state: "lost" });
    expect(state.db.prepare("SELECT state FROM terminals WHERE id='exited'").get()).toEqual({ state: "exited" });
    expect(state.db.prepare("SELECT state FROM terminals WHERE id='offline'").get()).toEqual({ state: "running" });
  });
  it("retires a lost original Runtime before sending output, input or close to a new PTY", async () => {
    for (const endpoint of ["output", "input", "close"]) {
      const id = `old-${endpoint}`; terminal(id);
      state.local.mockRejectedValueOnce(deviceError("TERMINAL_NOT_FOUND"));
      const result = await request(app()).post(`/${endpoint}`).send({ terminal_id: id, offset: 0, input_id: "input", data_base64: "eA==" });
      expect(result.status).toBe(endpoint === "close" ? 200 : 404);
      if (endpoint === "close") expect(result.body.state).toBe("lost");
      expect(state.db.prepare("SELECT state FROM terminals WHERE id=?").get(id)).toEqual({ state: "lost" });
    }
    expect(state.output).not.toHaveBeenCalled(); expect(state.input).not.toHaveBeenCalled(); expect(state.close).not.toHaveBeenCalled();
    const listed = await request(app()).get("/list?session_id=session-a");
    expect(listed.body.terminals).toEqual([]);
  });
  it("allocates monotonic resize sequences across independent requests and rejects unresolved identity", async () => {
    terminal();
    expect((await request(app()).post("/resize").send({ terminal_id: "term-a", cols: 81, rows: 25 })).status).toBe(200);
    expect((await request(app()).post("/resize").send({ terminal_id: "term-a", cols: 82, rows: 26 })).status).toBe(200);
    expect(state.resize).toHaveBeenNthCalledWith(1, "runtime-term-a", 81, 25, { resizeSeq: "1" });
    expect(state.resize).toHaveBeenNthCalledWith(2, "runtime-term-a", 82, 26, { resizeSeq: "2" });
    expect(state.db.prepare("SELECT next_resize_seq FROM terminals WHERE id='term-a'").get()).toEqual({ next_resize_seq: 2 });
    state.db.prepare("UPDATE terminals SET stable_device_id=NULL, runtime_instance_id=NULL WHERE id='term-a'").run();
    const rejected = await request(app()).post("/resize").send({ terminal_id: "term-a", cols: 83, rows: 27 });
    expect(rejected.status).toBe(400);
    expect(state.resize).toHaveBeenCalledTimes(2);
  });
  it("keeps a still-running shell after Ctrl+C and relays control bytes without interpreting them", async () => {
    terminal();
    const result = await request(app()).post("/input").send({ terminal_id: "term-a", input_id: "interrupt-1", data_base64: "Aw==" });
    expect(result.status).toBe(200);
    expect(state.input).toHaveBeenCalledWith("runtime-term-a", "interrupt-1", Buffer.from([3]), { signal: expect.any(AbortSignal) });
    expect(state.db.prepare("SELECT state FROM terminals").get()).toEqual({ state: "running" });
  });
  it("returns missing-device errors before writing SSE headers and marks definite loss", async () => {
    terminal(); state.output.mockImplementation(() => ({
      [Symbol.asyncIterator]: () => ({ next: async () => { throw deviceError("TERMINAL_NOT_FOUND"); } }),
    }));
    const result = await request(app()).post("/output").send({ terminal_id: "term-a", offset: 0 });
    expect(result.status).toBe(404); expect(result.body.code).toBe("TERMINAL_NOT_FOUND");
    expect(state.db.prepare("SELECT state FROM terminals").get()).toEqual({ state: "lost" });
  });
  it("relays exit as a device fact and persists the end state", async () => {
    terminal(); state.output.mockImplementation(async function* () { yield { event: "end", state: "exited", reason: "process_exited" }; });
    const result = await request(app()).post("/output").send({ terminal_id: "term-a", offset: 0 });
    expect(result.status).toBe(200); expect(result.text).toContain('"event":"end"');
    expect(state.db.prepare("SELECT state FROM terminals").get()).toEqual({ state: "exited" });
  });
  it("persists labels and order, and forbids reordering another owner's terminal", async () => {
    terminal("one"); terminal("two"); session("session-b", "bob"); terminal("other", "bob", "local", "session-b");
    expect((await request(app()).post("/rename").send({ terminal_id: "one", label: "Build" })).status).toBe(200);
    expect((await request(app()).post("/reorder").send({ session_id: "session-a", terminal_ids: ["two", "one"] })).status).toBe(200);
    const restored = await request(app()).get("/list?session_id=session-a");
    expect(restored.body.terminals.map((item: { label: string }) => item.label)).toEqual(["two", "Build"]);
    expect((await request(app()).post("/reorder").send({ session_id: "session-a", terminal_ids: ["other"] })).status).toBe(404);
  });
  it("can dismiss an already missing terminal, without claiming an offline one was closed", async () => {
    terminal(); state.close.mockRejectedValue(deviceError("TERMINAL_NOT_FOUND"));
    expect((await request(app()).post("/close").send({ terminal_id: "term-a" })).body.state).toBe("lost");
    state.close.mockRejectedValue(deviceError("DEVICE_UNAVAILABLE"));
    const result = await request(app()).post("/close").send({ terminal_id: "term-a" });
    expect(result.status).toBe(502);
  });
});

// Product decision: an interactive terminal inherits the Device's configured script
// environment. Variables are stored through the real settings route (so the stored shape,
// the encryption and the key are the production ones) and read through the real terminal
// route; what the Device is asked to launch is the assertion.
describe("terminal inherits the configured script environment", () => {
  // Two identity resolutions meet here. This file replaces the auth module, so the terminal
  // route takes the user from the `X-User-Id` header; the settings route uses the real
  // module, which with authentication off always resolves the system login user. So the
  // terminal is opened as that same system user: one owner stores the table and reads it.
  const settings = express().use(express.json()).use("/api/settings/device-env", agentDeviceEnvRouter);
  const save = (body: object) => request(settings).put("/api/settings/device-env").send(body).expect(200);
  const owner = productConfig.auth.defaultUserId;
  const open = (extra: object = {}) => request(app()).post("/open").set("X-User-Id", owner)
    .send({ session_id: "session-a", device_id: "local", cols: 80, rows: 24, ...extra });
  const openedEnv = () => state.open.mock.calls.at(-1)?.[1].env;
  beforeEach(() => { state.db.prepare("UPDATE sessions SET owner_user_id = ? WHERE id = 'session-a'").run(owner); });

  it("sends the merged table to the Device: device scope over public scope, secrets decrypted", async () => {
    await save({ scope: "public", env: { PUBLIC_ONLY: "for everyone", SHARED: "public", EMPTY: "" } });
    await save({ scope: "device", device_id: "local", env: { SHARED: "device wins", DEVICE_ONLY: "only here", TOKEN: { secret: true, value: "terminal-secret-value" } } });
    const { body } = await open().expect(200);
    // The exact table the terminal process is started with.
    expect(openedEnv()).toEqual({
      PUBLIC_ONLY: "for everyone", SHARED: "device wins", EMPTY: "", DEVICE_ONLY: "only here", TOKEN: "terminal-secret-value",
    });
    // The decrypted value exists for the launch only: it is in no response and not in the stored row.
    expect(JSON.stringify(body)).not.toContain("terminal-secret-value");
    expect(state.db.prepare("SELECT env_json FROM device_exec_env WHERE device_id = 'local'").get()?.env_json).not.toContain("terminal-secret-value");
  });

  it("takes the table from the settings only: an `env` in the request is ignored", async () => {
    await save({ scope: "device", device_id: "local", env: { FROM_SETTINGS: "settings" } });
    // The request carries a value for a configured name and one for an unconfigured name:
    // neither replaces the configured value nor adds a variable.
    await open({ env: { FROM_SETTINGS: "caller tries to override", INJECTED: "by the caller" } }).expect(200);
    expect(openedEnv()).toEqual({ FROM_SETTINGS: "settings" });
  });
  it("takes the table from the settings only: with nothing configured, an `env` in the request still adds nothing", async () => {
    await open({ env: { INJECTED: "by the caller" } }).expect(200);
    expect(openedEnv()).toBeUndefined();
  });

  it("sends no env at all when nothing is configured", async () => {
    await open().expect(200);
    expect(openedEnv()).toBeUndefined();
  });
  it("refuses an unknown Device instead of opening its terminal without a table", async () => {
    await save({ scope: "device", device_id: "local", env: { LOCAL_ONLY: "x" } });
    // A device scope belongs to the one Device it was saved for. A Device that does not
    // exist is refused: it must never look like a Device that simply has no variables.
    expect(terminalEnvironment(owner, "local")).toEqual({ LOCAL_ONLY: "x" });
    expect(() => terminalEnvironment(owner, "no-such-device")).toThrow(expect.objectContaining({ code: "DEVICE_NOT_AVAILABLE" }));
    await request(app()).post("/open").set("X-User-Id", owner).send({ session_id: "session-a", device_id: "no-such-device", cols: 80, rows: 24 })
      .expect(400);
    expect(state.open).not.toHaveBeenCalled();
  });
  it("does not open the terminal, and contacts no Device, when a configured secret cannot be decrypted", async () => {
    await save({ scope: "device", device_id: "local", env: { TOKEN: { secret: true, value: "unreadable" } } });
    // The key that decrypts stored secrets is removed: the table can no longer be read in full.
    const key = path.join(fixtureRoot, "secrets", "session-device-env.key");
    expect(readdirSync(path.dirname(key)), "the fixture really created an environment key").toContain("session-device-env.key");
    rmSync(key);
    const result = await open();
    expect(result.status).toBe(503);
    expect(result.body.code).toBe("ENV_KEY_UNAVAILABLE");
    expect(JSON.stringify(result.body)).not.toContain("unreadable");
    // Not a terminal with the secret silently missing: the Device is never asked.
    expect(state.open).not.toHaveBeenCalled();
    expect(state.local).not.toHaveBeenCalled();
  });
});
