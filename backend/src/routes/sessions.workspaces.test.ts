/**Mapping from working directories onto the new engine's `devices` + `workspaces` legs, plus the "accept path never pre-probes" contract:
  * - only product-trusted bindings are stored (id/device_id/type/name/path); endpoints/credentials smuggled
  *   in the request body are never persisted;
  * - someone else's device → 400 with the session unchanged;
  * - a `local` device carries root (the data root) and the working directory references it;
  * - a `local` device carries **no** product-guessed `shell`/`shell_syntax`: the paired Rust Device Ready is the
  *   only Shell authority, and the accept path neither starts nor waits for a Device, so both fields are omitted;
  * - an `http` device's token is sealed into `$enc`;
  * - `virtualfs` has no counterpart in the new engine → 400 DEVICE_UNSUPPORTED (no silent degradation);
  * - one device referenced by several working directories is delivered once;
  * - the accept path **never probes** (the new engine has no cached health channel): not a single probe is sent, and an unreachable
  *   device is answered at run time with `DEVICE_UNAVAILABLE` (retryable) and passed to the frontend truthfully.
 */

import Database from "better-sqlite3";
import request from "supertest";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SCHEMA_SQL } from "../db/schema";
import { deviceFileUri } from "@anywhere-x/engine-sdk";

const { testDb, client, seal } = vi.hoisted(() => ({
  testDb: { current: null as unknown as Database.Database },
  client: {
    createSessionNext: vi.fn(async () => ({ session_id: "created", status: "created" })),
    submitSessionInput: vi.fn(async (body: { request_id: string; config: Record<string, unknown> }) => ({ status: "accepted", request_id: body.request_id })),
    probeDevice: vi.fn(async () => ({ reachable: true })),
  },
    /** Signature step of config assembly: the model key must be sealed into `$enc`. If assembly never ran, it is never called —
      * used to assert that "directory validation comes before assembly" (see the chat case with no directory). */
  seal: { sealSecret: vi.fn(async (value: string) => ({ $enc: `enc(${value})` })) },
}));

const runtime = vi.hoisted(() => ({
  connect: vi.fn(() => { throw new Error("Workspace configuration must not connect to a Device Runtime"); }),
  scan: vi.fn(async () => {
    const { emptyProjectResources } = await import("../services/project-resource-types");
    return emptyProjectResources();
  }),
}));
// Resource discovery legitimately connects and reads capabilities for home-directory expansion.
// Keep it outside this workspace-shape suite so the guards below only cover config assembly.
vi.mock("../services/project-resources", async importOriginal => ({
  ...await importOriginal<object>(),
  scanProjectResources: runtime.scan,
}));
vi.mock("../services/device-runtime-client", () => ({
  connectDeviceDetail: runtime.connect,
  connectProductDevice: runtime.connect,
}));

vi.mock("../db", () => ({ getDb: () => testDb.current }));
vi.mock("../services/engine/connection", () => ({
  getClient: () => client,
  EngineNotRegisteredError: class EngineNotRegisteredError extends Error {},
}));
vi.mock("../services/engine/seal", () => ({
  sealSecret: seal.sealSecret,
  sealFor: async (value: string) => ({ $enc: `enc(${value})` }),
}));
vi.mock("../services/local-device-runtime", () => ({
  productLocalDeviceBinding: vi.fn(async () => ({ endpoint: "http://127.0.0.1:19299", credential: "local-owner-fixture-token", stableDeviceId: "stable-local-fixture", runtimeInstanceId: "instance-local-fixture" })),
}));
vi.mock("../services/engine/request-context", async (importOriginal) => ({
  ...await importOriginal<typeof import("../services/engine/request-context")>(),
  // This suite substitutes the Engine client and checks workspace shape, not persisted session bindings.
  commitEngineSessionBinding: vi.fn(),
}));

import { withEngineRequest, type EngineRequestScope } from "../services/engine/request-context";

function inWorkspaceEngineRequest<T>(run: () => T): T {
  const principal = { owner_user_id: "local-user", authentication_mode: "trusted_local_single_user", principal_epoch: "1" } as const;
  const context = { principal, connection: { owner_user_id: principal.owner_user_id, kind: "builtin_local" },
    target: { scope: "agent_session", product_session_id: "s1", engine_session_id: "s1", main_agent_id: "agent_default",
      connection_id: "c1", product_id: "p1", binding_revision: "1" } };
  return withEngineRequest({ principal, context, sessions: new Map(), pendingBindings: new Map() } as unknown as EngineRequestScope, run);
}
vi.mock("../services/product-tools-scope", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/product-tools-scope")>();
  // Workspace-shape tests run without the engine-session-context middleware, so no persisted
  // agent-session context exists: the product-tools MCP degrades to its legitimate catalogue mode.
  return { ...actual, captureProductToolsScope: () => undefined };
});

import sessionsRouter from "./sessions";

function makeApp(): express.Express {
  const app = express();
  app.use(express.json(), (_req, _res, next) => inWorkspaceEngineRequest(next));
  app.use("/api/sessions", sessionsRouter);
  return app;
}

function insertSession(id: string): void {
  const now = new Date().toISOString();
  testDb.current
    .prepare(
      "INSERT INTO sessions (id, agent_id, owner_user_id, title, created_at, updated_at) "
        + "VALUES (?, 'agent_default', 'local-user', ?, ?, ?)",
    )
    .run(id, id, now, now);
}

function insertDevice(
  deviceId: string,
  type: "local" | "http" | "virtualfs",
  options: {
    owner?: string;
    config?: Record<string, unknown>;
    baseUrl?: string;
    headers?: Record<string, string>;
  } = {},
): void {
  const now = new Date().toISOString();
  testDb.current.prepare(
    "INSERT INTO devices (id, device_id, name, description, type, base_url, headers, config, enabled, owner_user_id, created_at, updated_at) "
      + "VALUES (?,?,?,?,?,?,?,?,1,?,?,?)",
  ).run(
    `row_${deviceId}`,
    deviceId,
    deviceId,
    "",
    type,
    options.baseUrl ?? null,
    JSON.stringify(options.headers ?? {}),
    JSON.stringify(options.config ?? {}),
    options.owner ?? "local-user",
    now,
    now,
  );
}

function insertDefaultAgent(): void {
  const now = new Date().toISOString();
  testDb.current.prepare(
    "INSERT INTO agents (id,name,description,is_default,created_at,updated_at) VALUES (?,?,?,1,?,?)",
    ).run("agent_default", "Main agent", "Test main agent", now, now);
}

function insertModel(): void {
  const ts = new Date().toISOString();
  testDb.current.prepare(
    `INSERT INTO providers (id, owner_user_id, name, provider_type, base_url, api_key, enabled, created_at, updated_at)
     VALUES ('p1','local-user','p1','openai','https://api.example.com/v1','sk-test',1,?,?)`,
  ).run(ts, ts);
  testDb.current.prepare(
    // Every real model declares thinking tiers, and a run names one.
    `INSERT INTO models (id, owner_user_id, provider_id, model, api_format, context_size, created_at, updated_at, definition)
     VALUES ('m1','local-user','p1','gpt-4o-mini','chat',128000,?,?,?)`,
  ).run(ts, ts, JSON.stringify({ thinking: { supports_off: false, levels: [{ name: "low" }, { name: "high" }] } }));
}

async function chat(payload: Record<string, unknown>): Promise<request.Response> {
  return request(makeApp()).post("/api/sessions/chat").send({ model_id: "m1", thinking: "high", content: "hi", ...payload });
}

/** One request's working directories (frontend shape): `{id, device_id, path}`. */
function workspace(deviceId: string, workspacePath: string, id = deviceId) {
  return { id, device_id: deviceId, path: workspacePath };
}

beforeEach(() => {
  testDb.current = new Database(":memory:");
  testDb.current.exec(SCHEMA_SQL);
  insertDefaultAgent();
  insertModel();
  client.createSessionNext.mockClear();
  client.submitSessionInput.mockClear();
  client.probeDevice.mockClear();
  seal.sealSecret.mockClear();
  runtime.connect.mockClear();
});

afterEach(() => {
  testDb.current?.close();
});

describe("POST /api/sessions/update working-directory binding persistence", () => {
  it("stores only product-trusted bindings, keeps the chosen path and persists no endpoints/credentials", async () => {
    insertSession("s-device");
    insertDevice("local", "local", { config: { root_path: "/tmp" } });

    const resp = await request(makeApp()).post("/api/sessions/update").send({
      id: "s-device",
      active_workspace_id: "local",
      workspaces: [{
        id: "local",
        device_id: "local",
        path: "/chosen",
        endpoints: { headers: { Authorization: "must-not-persist" } },
        config: { credentials: { secret_access_key: "must-not-persist" } },
      }],
    });

    expect(resp.status).toBe(200);
    const row = testDb.current
      .prepare("SELECT workspaces, active_workspace_id FROM sessions WHERE id = ?")
      .get("s-device") as { workspaces: string; active_workspace_id: string };
    expect(JSON.parse(row.workspaces)).toEqual([
      expect.objectContaining({ id: "local", device_id: "local", type: "local", path: "/chosen" }),
    ]);
    expect(row.workspaces).not.toContain("must-not-persist");
    expect(row.active_workspace_id).toBe("local");
  });

  it("someone else's device → 400 with the session binding unchanged", async () => {
    insertSession("s-device");
    insertDevice("private", "local", { owner: "other-owner", config: { root_path: "/private" } });

    const resp = await request(makeApp()).post("/api/sessions/update").send({
      id: "s-device",
      workspaces: [workspace("private", "/private/ws")],
    });

    expect(resp.status).toBe(400);
    expect(testDb.current
      .prepare("SELECT workspaces FROM sessions WHERE id = ?")
      .get("s-device")).toEqual({ workspaces: "[]" });
  });
});

describe("chat working directories → the engine devices + workspaces legs", () => {
  it("a local device carries no product-guessed Shell: the paired Rust Device Ready is the only source, so the accept path omits both fields", async () => {
    insertSession("s-shell");
    insertDevice("d-shell", "local", { config: { root_path: "/tmp/runtime-root" } });

    const response = await chat({
      session_id: "s-shell",
      workspaces: [workspace("d-shell", "/tmp/runtime-root/ws")],
      active_workspace_id: "d-shell",
    });

    expect(response.status).toBe(200);
    const config = client.submitSessionInput.mock.calls[0][0].config as { devices: { list: Array<Record<string, unknown>> } };
    const device = config.devices.list[0];
    expect(device).toMatchObject({ id: "d-shell", type: "local", root: "/tmp/runtime-root" });
    // No Rust Device was paired on this path, so there is no Shell fact to deliver. The Engine reads
    // `shell`/`shell_syntax` from the Device's own Ready, never from this declaration; a value guessed
    // from the product host (`$SHELL`, `process.platform`) would be a second, contradicting authority.
    expect(device).not.toHaveProperty("shell");
    expect(device).not.toHaveProperty("shell_syntax");
    expect(JSON.stringify(config)).not.toMatch(/-lc\.|Native \/bin\/zsh|Native \/bin\/bash/);
    // Accepting the session must not start or wait for a Device.
    expect(runtime.connect).not.toHaveBeenCalled();
    expect(client.probeDevice).not.toHaveBeenCalled();
  });

  it("a local device carries root (the data root) and the working directory references it", async () => {
    insertSession("s1");
    insertDevice("d-local", "local", { config: { root_path: "/tmp/anywhere-dev" } });

    const res = await chat({
      session_id: "s1",
      workspaces: [workspace("d-local", "/tmp/anywhere-dev/ws")],
      active_workspace_id: "d-local",
    });

    expect(res.status).toBe(200);
    const config = client.submitSessionInput.mock.calls[0][0].config as Record<string, unknown>;
    const devices = config.devices as { list: Array<Record<string, unknown>> };
    const workspaces = config.workspaces as {
      active: string;
      list: Array<Record<string, unknown>>;
    };
    expect(workspaces.active).toBe("d-local");
    expect(workspaces.list[0]).toMatchObject({
      id: "d-local",
      root_uri: deviceFileUri("d-local", "/tmp/anywhere-dev/ws"),
    });
    expect(devices.list[0]).toMatchObject({
      id: "d-local",
      type: "local",
      root: "/tmp/anywhere-dev",
    });
    expect(devices.list[0]).not.toHaveProperty("token");
    expect(devices.list[0]).not.toHaveProperty("base_url");
  });

  it("one device referenced by two working directories: the device is delivered once", async () => {
    insertSession("s1");
    insertDevice("d-local", "local", { config: { root_path: "/tmp/anywhere-dev" } });

    const res = await chat({
      session_id: "s1",
      workspaces: [
        workspace("d-local", "/tmp/anywhere-dev/ws-a", "ws-a"),
        workspace("d-local", "/tmp/anywhere-dev/ws-b", "ws-b"),
      ],
      active_workspace_id: "ws-b",
    });

    expect(res.status).toBe(200);
    const config = client.submitSessionInput.mock.calls[0][0].config as Record<string, unknown>;
    const devices = config.devices as { list: Array<Record<string, unknown>> };
    const workspaces = config.workspaces as {
      active: string;
      list: Array<Record<string, unknown>>;
    };
    expect(devices.list).toHaveLength(1);
    expect(workspaces.list.map((item) => item.id)).toEqual(["ws-a", "ws-b"]);
    expect(workspaces.active).toBe("ws-b");
  });

  it("an http device token is taken from the Authorization header and sealed into $enc", async () => {
    insertSession("s1");
    insertDevice("d-remote", "http", {
      baseUrl: "https://device.example",
      headers: { Authorization: "Bearer remote-token" },
      config: { root_path: "/srv/app" },
    });

    const res = await chat({
      session_id: "s1",
      workspaces: [workspace("d-remote", "/srv/app/ws")],
      active_workspace_id: "d-remote",
    });

    expect(res.status).toBe(200);
    const config = client.submitSessionInput.mock.calls[0][0].config as Record<string, unknown>;
    const entry = (config.devices as { list: Array<Record<string, unknown>> }).list[0];
    expect(entry).toMatchObject({
      id: "d-remote",
      type: "http",
      root: "/srv/app",
      base_url: "https://device.example",
    });
    expect(entry.token).toEqual({ $enc: "enc(remote-token)" });
    expect(entry).not.toHaveProperty("shell");
    expect(entry).not.toHaveProperty("shell_syntax");
    expect(runtime.connect).not.toHaveBeenCalled();
  });

  it.each(["/api/sessions/create", "/api/sessions/chat"])("%s rejects an HTTP device without a data root and submits nothing to the engine", async (endpoint) => {
    insertSession("missing-root");
    insertDevice("no-root", "http", { baseUrl: "https://device.example", headers: { Authorization: "Bearer token" } });
    const response = await request(makeApp()).post(endpoint).send({
      session_id: "missing-root", model_id: "m1",
      // /create ignores a tier; /chat requires it beside the model.
      thinking: "high", content: "hi",
      workspaces: [workspace("no-root", "/remote/project")], active_workspace_id: "no-root",
    });
    expect(response.status).toBe(400);
    expect(response.body.error).toMatch(/root_path/);
    expect(client.createSessionNext).not.toHaveBeenCalled();
    expect(client.submitSessionInput).not.toHaveBeenCalled();
  });

  it("a virtualfs device has no counterpart in the new engine → 400 DEVICE_UNSUPPORTED with no engine call", async () => {
    insertSession("s1");
    insertDevice("d-vfs", "virtualfs", { baseUrl: "https://vfs.example", config: { endpoint: "https://vfs.example" } });

    const res = await chat({
      session_id: "s1",
      workspaces: [workspace("d-vfs", "/vfs/ws")],
      active_workspace_id: "d-vfs",
    });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("DEVICE_UNSUPPORTED");
    expect(client.submitSessionInput).not.toHaveBeenCalled();
  });

  it("the accept path does not pre-probe devices: not a single probe is sent", async () => {
    insertSession("s1");
    insertDevice("d-local", "local", { config: { root_path: "/tmp/anywhere-dev" } });

    const res = await chat({
      session_id: "s1",
      workspaces: [workspace("d-local", "/tmp/anywhere-dev/ws")],
      active_workspace_id: "d-local",
    });

    expect(res.status).toBe(200);
    expect(client.probeDevice).not.toHaveBeenCalled();
  });

  it("an unreachable device is passed through truthfully at run time (DEVICE_UNAVAILABLE, retryable)", async () => {
    insertSession("s1");
    insertDevice("d-local", "local", { config: { root_path: "/tmp/anywhere-dev" } });
    client.submitSessionInput.mockRejectedValueOnce(Object.assign(
            new Error("device unreachable"),
      { status: 503, code: "DEVICE_UNAVAILABLE", retryable: true },
    ));

    const res = await chat({
      session_id: "s1",
      workspaces: [workspace("d-local", "/tmp/anywhere-dev/ws")],
      active_workspace_id: "d-local",
    });

    expect(res.status).toBe(503);
        expect(res.body).toEqual({ error: "device unreachable", code: "DEVICE_UNAVAILABLE", retryable: true });
  });
});

/**
  * Regression: a chat without workspaces must reach a conclusion **at once** and never hang.
 *
  * The product has exactly one rule (`resolveRequestWorkspaces`): the request body's override wins, otherwise fall back to the
  * snapshot persisted on the session row — so "workspaces not passed" is not an error by itself; the error is only "neither the request nor the session has a directory".
  * The point is that this check must come **before config assembly**: assembly fetches the engine transport public key (a network round trip),
  * scans resources and seals secrets, which is slow and externally dependent; put it first and a request that is bound to be rejected
  * would run the whole assembly, and once assembly stalls that check — which should have returned at once — never comes back, showing
  * up as a hanging request with later writes queued behind it.
 *
  * Every case carries a 2s timeout: if the order regresses (or a new wait point appears) this fails as a timeout rather than
  * silently hanging the whole run.
 */
describe("chat without workspaces: validate first, never hang", () => {
  it("starts workspace discovery while the device credential is still being sealed", async () => {
    insertSession("parallel-scan");
    insertDevice("remote-scan", "http", { baseUrl: "https://device.example",
      headers: { Authorization: "Bearer scan-fixture-token" }, config: { root_path: "/remote/data" } });
    const { promise, resolve } = Promise.withResolvers<{ $enc: string }>();
    const { promise: sealing, resolve: signalSealing } = Promise.withResolvers<void>();
    const { emptyProjectResources } = await import("../services/project-resource-types");
    runtime.scan.mockClear();
    runtime.scan.mockResolvedValueOnce({ ...emptyProjectResources(), rules: ["Parallel scan rule"] });
    seal.sealSecret.mockImplementationOnce(() => {
      signalSealing();
      return promise;
    });
    const response = chat({ session_id: "parallel-scan", workspaces: [workspace("remote-scan", "/remote/work")] });
    try {
      await sealing;
      await vi.waitFor(() => expect(runtime.scan).toHaveBeenCalledWith("/remote/work", "remote-scan", "local-user"));
      expect(client.submitSessionInput).not.toHaveBeenCalled();
    } finally {
      resolve({ $enc: "fixture" });
      await response;
    }
    expect((await response).status).toBe(200);
    expect(client.submitSessionInput.mock.calls[0][0].config).toMatchObject({
      agent: { system_prompt: expect.stringContaining("Parallel scan rule") },
    });
  });

  it("a session with no working directory → **not rejected**: empty directories are delivered as usual and a missing one fails at run time", async () => {
        // Semantics: the interface layer does no config validation. The turn goes out even without a working directory,
        // the engine fails it during execution → the reason comes back on the run card.
    insertSession("s-no-dev");
    insertDevice("d-local", "local", { config: { root_path: "/tmp/anywhere-dev" } });

    const res = await chat({ session_id: "s-no-dev" });

    expect(res.status).toBe(200);
    expect(client.submitSessionInput).toHaveBeenCalled();
    const config = client.submitSessionInput.mock.calls[0][0].config as Record<string, unknown>;
    expect((config.devices as { list: unknown[] }).list).toEqual([]);
    expect((config.workspaces as { list: unknown[] }).list).toEqual([]);
    expect(config.workspaces).not.toHaveProperty("active");
  }, 2000);

  it("a session with a binding → restored from the binding and delivered normally (200, no 400, no hang)", async () => {
    insertSession("s-recover");
    insertDevice("d-local", "local", { config: { root_path: "/tmp/anywhere-dev" } });
    testDb.current.prepare(
      "UPDATE sessions SET workspaces = ?, active_workspace_id = ? WHERE id = ?",
    ).run(
      JSON.stringify([{
        id: "d-local",
        device_id: "d-local",
        type: "local",
        name: "",
        path: "/tmp/anywhere-dev/ws",
      }]),
      "d-local",
      "s-recover",
    );

    const res = await chat({ session_id: "s-recover" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "delivered", request_id: client.submitSessionInput.mock.calls[0][0].request_id });
    const config = client.submitSessionInput.mock.calls[0][0].config as Record<string, unknown>;
    const workspaces = config.workspaces as {
      active: string;
      list: Array<Record<string, unknown>>;
    };
    expect(workspaces.active).toBe("d-local");
    expect(workspaces.list[0]).toMatchObject({
      id: "d-local",
      root_uri: deviceFileUri("d-local", "/tmp/anywhere-dev/ws"),
    });
  }, 2000);

  it("a stale session binding (device deleted) → 400 VALIDATION_FAILED with no engine call and no hang", async () => {
    insertSession("s-stale");
    testDb.current.prepare(
      "UPDATE sessions SET workspaces = ?, active_workspace_id = ? WHERE id = ?",
    ).run(
      JSON.stringify([{ id: "gone", device_id: "gone", type: "local", path: "/gone" }]),
      "gone",
      "s-stale",
    );

    const res = await chat({ session_id: "s-stale" });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe("DEVICE_NOT_AVAILABLE");
    expect(client.submitSessionInput).not.toHaveBeenCalled();
  }, 2000);
});

describe("current HTTP device headers across session and direct paths", () => {
  it("legacy custom headers reject create/chat/direct mapping before sealing or SDK submission without secret values", async () => {
    insertSession("headers");
    const headers = { Authorization: "Bearer secret-auth-fixture", "X-Required-Tenant": "secret-tenant-fixture" };
    insertDevice("legacy-http", "http", { baseUrl: "https://device.example", headers, config: { root_path: "/remote/data" } });
    insertDevice("valid-first", "http", { baseUrl: "https://device.example", headers: { Authorization: "Bearer valid-first" }, config: { root_path: "/remote/data" } });
    const { toDeviceDefinition } = await import("../services/device-definition");
    const { requireDeviceForEngine } = await import("../services/device-resolver");
    for (const endpoint of ["/api/sessions/create", "/api/sessions/chat"]) {
      const response = await request(makeApp()).post(endpoint).send({
        session_id: "headers",
        model_id: "m1",
        // /create ignores a tier; /chat requires it beside the model.
        thinking: "high",
        content: "hi",
        workspaces: [workspace("valid-first", "/ws/valid", "ws-valid"), workspace("legacy-http", "/ws/legacy", "ws-legacy")],
        active_workspace_id: "ws-legacy",
      });
      expect(response.status).toBe(400);
      expect(response.body.code).toBe("DEVICE_UNSUPPORTED");
            expect(response.body.error).toMatch(/headers/);
      expect(JSON.stringify(response.body)).not.toContain("secret-auth-fixture");
      expect(JSON.stringify(response.body)).not.toContain("secret-tenant-fixture");
    }
    await expect(toDeviceDefinition(requireDeviceForEngine("legacy-http", "local-user")))
      .rejects.toMatchObject({ code: "DEVICE_UNSUPPORTED", status: 400 });
    expect(seal.sealSecret).not.toHaveBeenCalled();
    expect(client.createSessionNext).not.toHaveBeenCalled();
    expect(client.submitSessionInput).not.toHaveBeenCalled();
    expect(client.probeDevice).not.toHaveBeenCalled();
  });

  it.each([
    { authorization: "raw-token-fixture" },
    { " Authorization ": "  bEaReR  raw-token-fixture  ", "content-type": "application/json" },
  ])("valid current tokens have matching direct/session mapping %j", async (headers) => {
    insertSession("valid-headers");
    insertDevice("valid-http", "http", { baseUrl: "https://device.example", headers, config: { root_path: "/remote/data" } });
    const { toDeviceDefinition } = await import("../services/device-definition");
    const { requireDeviceForEngine } = await import("../services/device-resolver");
    const direct = await inWorkspaceEngineRequest(() => toDeviceDefinition(requireDeviceForEngine("valid-http", "local-user")));
    const response = await chat({
      session_id: "valid-headers",
      workspaces: [workspace("valid-http", "/ws/valid")],
      active_workspace_id: "valid-http",
    });
    expect(response.status).toBe(200);
    const config = client.submitSessionInput.mock.calls[0][0].config as {
      devices: { list: Array<Record<string, unknown>> };
    };
    expect(direct.token).toEqual({ $enc: "enc(raw-token-fixture)" });
    expect(config.devices.list[0].token).toEqual(direct.token);
    expect(config.devices.list[0].root).toBe("/remote/data");
    expect(direct.root).toBe("/remote/data");
  });
});
