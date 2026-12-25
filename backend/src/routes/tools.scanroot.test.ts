/**MCP detail/probe scan-root consistency tests:
  * When GET /api/tools/detail and POST /api/tools/probe resolve project-level MCPs with a session_id,
  * the scan root must share its source with chat injection — computed live from the persisted devices + current_device_id
  * (the workspace is the root) — and must no longer read a stale sessions.project_path.
 */

import fs from "fs";
import os from "os";
import path from "path";
import Database from "better-sqlite3";
import request from "supertest";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { SCHEMA_SQL } from "../db/schema";

const { testDb, engine, probeCalls, resolveCalls } = vi.hoisted(() => ({
  testDb: { current: null as unknown as Database.Database },
  engine: {
    post: vi.fn<(path: string, body: unknown) => Promise<unknown>>(),
  },
  probeCalls: { configs: [] as Array<Record<string, unknown>> },
  resolveCalls: { paths: [] as Array<string | null | undefined> },
}));

vi.mock("../db", () => ({ getDb: () => testDb.current }));
// Probing moved to product-side local execution (mcp-probe-to-product): this test locks scan-root resolution,
// with no real connection — mocking probeMcp to capture the parsed probe config is enough.
vi.mock("../services/mcp-probe", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/mcp-probe")>();
  return {
    ...actual,
    probeMcp: (config: Record<string, unknown>) => {
      probeCalls.configs.push(config);
      return Promise.resolve({ healthy: true, tools: [], error_code: "", error_message: "" });
    },
  };
});
// Only the session-level resolution entry resolveSessionMcp is replaced (recording scan-root arguments), and global pool queries return empty
// — the subject is lookupMcp's scan-root computation, not project MCP discovery itself. Other exports keep
// their real implementation (named imports in modules like _sessionHelpers are unaffected).
vi.mock("../services/resource-service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/resource-service")>();
  const globalStdio = (name: string) => name === "global-stdio" ? {
    name, scope: "global", source: "local", config: { transport: "stdio", command: "configured-fixture" },
  } : undefined;
  return {
    ...actual,
    listMcp: vi.fn(() => []),
    findMcp: vi.fn(globalStdio),
    resolveSessionMcp: (name: string, projectPath: string | null | undefined, deviceId: string) => {
      resolveCalls.paths.push(projectPath);
      if (name === "global-stdio") return globalStdio(name);
      if (!projectPath) return undefined;
      return {
        name,
        scope: "project",
        project_device_id: deviceId,
        state_key: `project/${name}`,
        source: "discovered",
                        discovered_from: "Project",
        source_path: path.join(projectPath, ".agents", "mcp.json"),
        config: { transport: "http", url: `https://${name}.example.com/mcp` },
        editable: false,
        enabled: true,
      };
    },
    redactMcpItem: vi.fn((item: unknown) => item),
  };
});
vi.mock("../services/browser-settings", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/browser-settings")>();
  return {
    ...actual,
    browserMcpLocked: vi.fn(() => false),
    isBrowserMcpItem: vi.fn(() => false),
    listBrowserMcps: vi.fn(() => []),
  };
});

import toolsRouter from "./tools";

function makeApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use("/api/tools", toolsRouter);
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

beforeEach(() => {
  tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-tools-scan-"));
  testDb.current = new Database(":memory:");
  testDb.current.exec(SCHEMA_SQL);
  testDb.current.prepare("INSERT INTO devices(id,device_id,name,type,config,enabled,owner_user_id,created_at,updated_at) VALUES('fixture-d1','d1','Local fixture','local','{}',1,'local-user','now','now')").run();
  engine.post.mockReset();
  engine.post.mockResolvedValue({ healthy: true, tools: [] });
  probeCalls.configs.length = 0;
  resolveCalls.paths.length = 0;
});

afterEach(() => {
  testDb.current?.close();
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

describe("session-level MCP resolution scan root for tools detail/probe", () => {
  it("refuses host probing for an HTTP Device regardless of its local-looking name", async () => {
    testDb.current.prepare("INSERT INTO devices(id,device_id,name,type,base_url,config,enabled,owner_user_id,created_at,updated_at) VALUES('http-row','local-looking','Local device','http','https://remote.example','{}',1,'local-user','now','now')").run();
    insertSession("remote-session", "/remote/project", JSON.stringify([{ id: "workspace", device_id: "local-looking", path: "/remote/project" }]), "workspace");
    const response = await request(makeApp()).post("/api/tools/probe").send({ name: "remote-mcp", session_id: "remote-session" });
    expect(response.status).toBe(409);
    expect(response.body.code).toBe("DEVICE_MCP_PROBE_UNSUPPORTED");
    expect(probeCalls.configs).toEqual([]);
  });
  it("does not run a global STDIO diagnostic on the product host for an SSH session", async () => {
    const ssh = { host: "mcp-fixture.invalid", port: 22, username: "fixture" };
    testDb.current.prepare("INSERT INTO devices(id,device_id,name,type,config,enabled,owner_user_id,created_at,updated_at) VALUES('ssh-row','ssh-device','SSH fixture','ssh',?,1,'local-user','now','now')").run(JSON.stringify({ ssh }));
    const workspaces = (device_id: string) => JSON.stringify([{ id: "workspace", device_id, path: "/fixture/project" }]);
    insertSession("ssh-session", null, workspaces("ssh-device"), "workspace");
    insertSession("local-session", null, workspaces("d1"), "workspace");
    insertSession("missing-device", null, workspaces("d1"), "not-a-workspace");
    const app = makeApp();
    for (const sessionId of ["ssh-session", "missing-device"]) {
      const response = await request(app).post("/api/tools/probe").send({ name: "global-stdio", session_id: sessionId });
      expect(response.status).toBe(409);
      expect(response.body.code).toBe("DEVICE_MCP_PROBE_UNSUPPORTED");
    }
    expect(probeCalls.configs).toEqual([]);
    for (const sessionId of ["local-session", undefined]) {
      const response = await request(app).post("/api/tools/probe").send({ name: "global-stdio", session_id: sessionId, command: "untrusted-request-field" });
      expect(response.status).toBe(200);
    }
    expect(probeCalls.configs.map(config => config.command)).toEqual(["configured-fixture", "configured-fixture"]);
  });
  it("probe: when workspace≠project_path, project-level MCPs are resolved by the current device workspace", async () => {
    const projectA = mkdirp(path.join(tmpRoot, "proj-a"));
    const ws = mkdirp(path.join(tmpRoot, "proj-b", "pkg"));
    insertSession(
      "s1",
      projectA,
      JSON.stringify([{ id: "d1", device_id: "d1", type: "local", path: ws }]),
      "d1",
    );

    const res = await request(makeApp())
      .post("/api/tools/probe")
      .send({ name: "proj-mcp", session_id: "s1" });

    expect(res.status).toBe(200);
    expect(res.body.healthy).toBe(true);
        // The scan root is the workspace (the same source as chat injection), not a stale project_path.
    expect(resolveCalls.paths).toEqual([path.resolve(ws)]);
        // The probe config comes from the project-level MCP resolved at the workspace (local execution, zero engine calls).
    expect(probeCalls.configs[0]).toMatchObject({
      name: "proj-mcp",
      transport: "http",
      url: "https://proj-mcp.example.com/mcp",
    });
    expect(engine.post).not.toHaveBeenCalled();
  });

  it("detail: resolves the same way by workspace (the Context Panel opening a project-level MCP detail)", async () => {
    const projectA = mkdirp(path.join(tmpRoot, "proj-a"));
    const ws = mkdirp(path.join(tmpRoot, "proj-b", "pkg"));
    insertSession(
      "s1",
      projectA,
      JSON.stringify([{ id: "d1", device_id: "d1", type: "local", path: ws }]),
      "d1",
    );

    const res = await request(makeApp()).get("/api/tools/detail?name=proj-mcp&session_id=s1");

    expect(res.status).toBe(200);
    expect(resolveCalls.paths).toEqual([path.resolve(ws)]);
            expect(res.body.discovered_from).toBe("Project");
  });

  it("a session with no device binding → fall back to project_path (status quo compatibility)", async () => {
    const projectA = mkdirp(path.join(tmpRoot, "proj-a"));
    insertSession("s1", projectA);

    const res = await request(makeApp()).get("/api/tools/detail?name=proj-mcp&session_id=s1");

    expect(res.status).toBe(200);
    expect(resolveCalls.paths).toEqual([projectA]);
  });
});
