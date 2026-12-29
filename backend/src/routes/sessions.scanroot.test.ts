/**chat resource scan-root consistency tests (new engine protocol):
  * before injecting resources, chat aligns the current device workspace with sessions.project_path —
  * the working directory is the scan root (never relocated upwards); a request without workspaces falls back to the session's persisted snapshot.
 *
  * Same criterion as the old implementation with a different assembly path: the device list is delivered whole with the request config
  * (the new engine's `devices` + `workspaces` legs), and the scan root is still computed live by
  * `resolveChatScanRoot`.
 */

import fs from "fs";
import os from "os";
import path from "path";
import Database from "better-sqlite3";
import request from "supertest";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EngineError, deviceFileUri } from "@anywhere-x/engine-sdk";

import { SCHEMA_SQL } from "../db/schema";
import { emptyProjectResources } from "../services/project-resource-types";

const { testDb, client, scan } = vi.hoisted(() => ({
  testDb: { current: null as unknown as Database.Database },
  client: {
    submitSessionInput: vi.fn(async (body: { request_id: string; config: Record<string, unknown> }) => ({ status: "accepted", request_id: body.request_id })),
    deleteSession: vi.fn(async (input: { session_id: string; request_id: string }) => ({ ...input, status: "deleted" })),
    processLog: vi.fn(),
  },
  scan: { calls: [] as Array<string | null>, identities: [] as Array<{ deviceId: string; userId: string }> },
}));

vi.mock("../db", () => ({ getDb: () => testDb.current }));
vi.mock("../services/engine/connection", () => ({
  getClient: () => client,
  EngineNotRegisteredError: class EngineNotRegisteredError extends Error {},
}));
vi.mock("../services/engine/seal", () => ({
  sealSecret: async (value: string) => ({ $enc: `enc(${value})` }),
  sealFor: async (value: string) => ({ $enc: `enc(${value})` }),
}));
// Covers both imports (sessions.ts and _sessionHelpers.ts) since they share one module registry.
vi.mock("../services/project-resources", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/project-resources")>();
  return {
    ...actual,
    scanProjectResources: async (projectPath: string | null | undefined, deviceId: string, userId: string) => {
      scan.calls.push(projectPath ?? null);
      scan.identities.push({ deviceId, userId });
      return emptyProjectResources();
    },
  };
});
vi.mock("../services/local-device-runtime", () => ({
  productLocalDeviceBinding: vi.fn(async () => ({ endpoint: "http://127.0.0.1:19299", credential: "local-owner-fixture-token", stableDeviceId: "stable-local-fixture", runtimeInstanceId: "instance-local-fixture" })),
}));
vi.mock("../services/engine/request-context", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/engine/request-context")>();
  return { ...actual, currentEngineRequest: () => ({
    context: { connection: { kind: "builtin_local" } },
    sessions: new Map([["delete-race", { target: {
      scope: "agent_session", connection_id: "local", product_id: "fixture", engine_session_id: "delete-race",
    } }]]),
    clients: { assert: () => undefined },
  }) };
});
vi.mock("../services/product-tools-scope", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/product-tools-scope")>();
  // Workspace-shape tests run without the engine-session-context middleware, so no persisted
  // agent-session context exists: the product-tools MCP degrades to its legitimate catalogue mode.
  return { ...actual, captureProductToolsScope: () => undefined };
});

import sessionsRouter from "./sessions";
import { withSessionTerminalLock } from "../services/session-terminals";

function makeApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use("/api/sessions", sessionsRouter);
  return app;
}

let tmpRoot: string;

function mkdirp(p: string): string {
  fs.mkdirSync(p, { recursive: true });
  return p;
}

function insertSession(
  id: string,
  projectPath: string | null,
  devicesJson?: string,
  currentDeviceId?: string,
): void {
  const now = new Date().toISOString();
  testDb.current
    .prepare(
      "INSERT INTO sessions (id, agent_id, owner_user_id, title, project_path, workspaces, active_workspace_id, "
        + "created_at, updated_at) VALUES (?, 'agent', 'local-user', ?, ?, ?, ?, ?, ?)",
    )
    .run(id, id, projectPath, devicesJson || "[]", currentDeviceId || null, now, now);
}

async function chat(payload: Record<string, unknown>): Promise<request.Response> {
  return request(makeApp()).post("/api/sessions/chat").send({ model_id: "m1", thinking: "high", content: "hi", ...payload });
}

function scanRoots(): Array<string | null> {
  return [...scan.calls];
}

function insertDefaultAgent(): void {
  const now = new Date().toISOString();
  testDb.current.prepare(
    "INSERT INTO agents (id,name,description,is_default,created_at,updated_at) VALUES (?,?,?,1,?,?)",
    ).run("agent_default", "Main agent", "Test main agent", now, now);
}

/** One usable model (the new engine needs a model config on every message). */
function insertModel(): void {
  const ts = new Date().toISOString();
  testDb.current.prepare(
    `INSERT INTO providers (id, owner_user_id, name, provider_type, base_url, api_key, enabled, created_at, updated_at)
     VALUES ('p1','local-user','p1','openai','https://api.openai.com/v1','sk-test',1,?,?)`,
  ).run(ts, ts);
  testDb.current.prepare(
    // Every real model declares thinking tiers, and a run names one.
    `INSERT INTO models (id, owner_user_id, provider_id, model, api_format, context_size, created_at, updated_at, definition)
     VALUES ('m1','local-user','p1','gpt-4o-mini','chat',128000,?,?,?)`,
  ).run(ts, ts, JSON.stringify({ thinking: { supports_off: false, levels: [{ name: "low" }, { name: "high" }] } }));
}

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-chat-scan-"));
  testDb.current = new Database(":memory:");
  testDb.current.exec(SCHEMA_SQL);
  testDb.current.prepare("INSERT INTO devices (id,device_id,name,type,config,created_at,updated_at) VALUES ('test-local','d1','Test Local','local',?,datetime('now'),datetime('now'))").run(JSON.stringify({ root_path: tmpRoot }));
  insertDefaultAgent();
  insertModel();
  client.submitSessionInput.mockClear();
  client.deleteSession.mockReset();
  client.deleteSession.mockImplementation(async input => ({ ...input, status: "deleted" }));
  scan.calls.length = 0;
  scan.identities.length = 0;
});

afterEach(() => {
  testDb.current?.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("POST /api/sessions/chat scan-root consistency", () => {
  it("the workspace is inside project_path → scan the workspace itself (no upward walk)", async () => {
    const project = mkdirp(path.join(tmpRoot, "proj-a"));
    fs.writeFileSync(path.join(project, "AGENTS.md"), "# a");
    insertSession("s1", project);
    const ws = mkdirp(path.join(project, "sub"));

    const res = await chat({
      session_id: "s1",
      workspaces: [{ id: "d1", device_id: "d1", path: ws }],
      active_workspace_id: "d1",
    });

    expect(res.status).toBe(200);
    expect(scanRoots()).toContain(path.resolve(ws));
  });

  it("the workspace differs from project_path → scan the workspace itself, never relocating to the parent project root", async () => {
    const projectA = mkdirp(path.join(tmpRoot, "proj-a"));
    const projectB = mkdirp(path.join(tmpRoot, "proj-b"));
    fs.writeFileSync(path.join(projectB, "CLAUDE.md"), "# b");
    insertSession("s1", projectA);
    const ws = mkdirp(path.join(projectB, "pkg"));

    const res = await chat({
      session_id: "s1",
      workspaces: [{ id: "d1", device_id: "d1", path: ws }],
      active_workspace_id: "d1",
    });

    expect(res.status).toBe(200);
    expect(scanRoots()).toContain(path.resolve(ws));
    expect(scanRoots()).not.toContain(path.resolve(projectA));
    expect(scanRoots()).not.toContain(projectB);
  });

  it("a request without workspaces falls back to the session snapshot to locate the scan root", async () => {
    const projectA = mkdirp(path.join(tmpRoot, "proj-a"));
    const projectB = mkdirp(path.join(tmpRoot, "proj-b"));
    const ws = mkdirp(path.join(projectB, "deep"));
    insertSession(
      "s1",
      projectA,
      JSON.stringify([{ id: "d1", device_id: "d1", type: "local", path: ws }]),
      "d1",
    );

    const res = await chat({ session_id: "s1" });

    expect(res.status).toBe(200);
    expect(scanRoots()).toContain(path.resolve(ws));
  });

  it("sending a message hands the body and the device list to the engine (through the SDK submitSessionInput)", async () => {
    const project = mkdirp(path.join(tmpRoot, "proj-a"));
    insertSession("s1", project);
    const ws = mkdirp(path.join(project, "ws"));

    const res = await chat({
      session_id: "s1",
            content: "hello",
      workspaces: [{ id: "d1", device_id: "d1", path: ws }],
      active_workspace_id: "d1",
    });

    expect(res.status).toBe(200);
    const [payload] = client.submitSessionInput.mock.calls[0];
    expect(res.body).toEqual({ status: "delivered", request_id: payload.request_id });
    expect(payload).toMatchObject({ session_id: "s1", input: { kind: "message", text: "hello" } });
    const config = payload.config as {
      devices: { list: Array<Record<string, unknown>> };
      workspaces: { active: string; list: Array<Record<string, unknown>> };
    };
    expect(config.workspaces.active).toBe("d1");
    expect(config.workspaces.list[0]).toMatchObject({ id: "d1", root_uri: deviceFileUri("d1", ws) });
    expect(config.devices.list[0]).toMatchObject({ id: "d1", type: "local" });
    expect(config.devices.list[0]).not.toHaveProperty("base_url");
    expect(config.devices.list[0]).not.toHaveProperty("token");
    expect(scanRoots()).toEqual([ws]);
    expect(scan.identities).toEqual([{ deviceId: "d1", userId: "local-user" }]);
  });
});

describe("session deletion holds the terminal lock across engine deletion and browser cleanup", () => {
  it.each(["delete", "batch-delete"])("%s prevents a concurrent terminal open from slipping between cleanup and deletion", async endpoint => {
    insertSession("delete-race", null);
    testDb.current.prepare("UPDATE sessions SET archived=1 WHERE id='delete-race'").run();
    let release!: () => void;
    let entered!: () => void;
    const paused = new Promise<void>(resolve => { release = resolve; });
    const engineDeleting = new Promise<void>(resolve => { entered = resolve; });
    client.deleteSession.mockImplementation(async input => { entered(); await paused; return { ...input, status: "deleted" }; });
    const deleting = request(makeApp()).post(`/api/sessions/${endpoint}`)
      .send(endpoint === "delete" ? { id: "delete-race" } : { ids: ["delete-race"] }).then(response => response);
    await engineDeleting;
    let openEntered = false;
    const concurrentOpen = withSessionTerminalLock("delete-race", "local-user", async () => {
      openEntered = true;
      return testDb.current.prepare("SELECT id FROM sessions WHERE id = 'delete-race'").get();
    });
    expect(openEntered).toBe(false);
    release();
    const response = await deleting;
    expect(response.status).toBe(200);
    expect(await concurrentOpen).toBeUndefined();
  });
});

describe("managed process log observation lifecycle", () => {
  async function listen() {
    const server = makeApp().listen(0, "127.0.0.1");
    await new Promise<void>(resolve => server.once("listening", resolve));
    const address = server.address() as { port: number };
    return { server, url: `http://127.0.0.1:${address.port}/api/sessions/processes/log` };
  }
  const body = JSON.stringify({ session_id: "process-session", agent_id: "child-owner", process_id: "process-one", offset: 0 });

  it("an engine authentication rejection before SSE opens cannot challenge the product login", async () => {
    insertSession("process-session", null);
    client.processLog.mockRejectedValueOnce(new EngineError("UNAUTHORIZED", "Missing resource provenance", 401));
    const warning = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const response = await request(makeApp()).post("/api/sessions/processes/log").send(JSON.parse(body));
      expect(response.status).toBe(502);
      expect(response.body).toMatchObject({ code: "UNAUTHORIZED", retryable: false });
      expect(response.headers["content-type"]).toContain("application/json");
    } finally { warning.mockRestore(); }
  });

  it("a fully read POST body does not abort the continuing log response", async () => {
    insertSession("process-session", null);
    let signal!: AbortSignal;
    let release!: () => void;
    const next = new Promise<void>(resolve => { release = resolve; });
    const close = vi.fn(async () => {});
    client.processLog.mockImplementation(async (_sid, _aid, _pid, _offset, options) => {
      signal = options.signal;
      return { close, events: (async function* () {
        yield { type: "log", data: "first", base_offset: 0, next_offset: 5, mode: "file_snapshot" };
        await next;
        yield { type: "log", data: "", base_offset: 9, next_offset: 9, mode: "file_snapshot" };
        yield { type: "log", data: "second", base_offset: 9, next_offset: 15, mode: "file_snapshot" };
        yield { type: "error", code: "PROCESS_LOG_UNAVAILABLE", detail: "Snapshot file became unavailable" };
      })() };
    });
    const { server, url } = await listen();
    try {
      const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body });
      const reader = response.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain("first");
      expect(signal.aborted).toBe(false);
      expect(client.processLog).toHaveBeenCalledWith("process-session", "child-owner", "process-one", 0, expect.objectContaining({ signal }));
      release();
      let remainder = "";
      for (;;) { const item = await reader.read(); if (item.done) break; remainder += new TextDecoder().decode(item.value); }
      expect(remainder.split("\n").filter(line => line.startsWith("data:")).map(line => JSON.parse(line.slice(5)))).toEqual([
        { type: "log", data: "", base_offset: 9, next_offset: 9, mode: "file_snapshot" },
        { type: "log", data: "second", base_offset: 9, next_offset: 15, mode: "file_snapshot" },
        { type: "error", code: "PROCESS_LOG_UNAVAILABLE", detail: "Snapshot file became unavailable" },
      ]);
      expect(close).toHaveBeenCalledTimes(1);
      expect(signal.aborted).toBe(false);
    } finally { release(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  });

  it("disconnect aborts upstream observation and closes it exactly once without stopping the process", async () => {
    insertSession("process-session", null);
    let signal!: AbortSignal;
    let closed!: () => void;
    const finished = new Promise<void>(resolve => { closed = resolve; });
    const close = vi.fn(async () => { closed(); });
    client.processLog.mockImplementation(async (_sid, _aid, _pid, _offset, options) => {
      signal = options.signal;
      return { close, events: (async function* () {
        yield { type: "log", data: "first", base_offset: 0, next_offset: 5 };
        await new Promise<void>(resolve => {
          if (signal.aborted) resolve();
          else signal.addEventListener("abort", () => resolve(), { once: true });
        });
      })() };
    });
    const { server, url } = await listen();
    const controller = new AbortController();
    try {
      const response = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body, signal: controller.signal });
      const reader = response.body!.getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toContain("first");
      controller.abort();
      await finished;
      expect(signal.aborted).toBe(true);
      expect(close).toHaveBeenCalledTimes(1);
    } finally { controller.abort(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
  });
});
