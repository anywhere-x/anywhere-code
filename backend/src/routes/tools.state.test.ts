/** Current MCP state, retired route boundary, and credential propagation regressions. */
import fs from "fs";
import os from "os";
import path from "path";
import request from "supertest";
import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const engine = vi.hoisted(() => ({
  post: vi.fn<(url: string, body: unknown) => Promise<unknown>>(),
}));

// Probing moved to product-side local execution: mock probeMcp captures the parsed probe config (no real spawn).
const probeCapture = vi.hoisted(() => ({
  configs: [] as Array<Record<string, unknown>>,
}));

vi.mock("../services/mcp-probe", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../services/mcp-probe")>();
  return {
    ...actual,
    probeMcp: (config: Record<string, unknown>) => {
      probeCapture.configs.push(config);
      return Promise.resolve({ healthy: true, tools: [], error_code: "", error_message: "" });
    },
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

let dataRoot: string;
let home: string;

async function makeApp(): Promise<express.Express> {
  const { default: toolsRouter } = await import("./tools");
  const app = express();
  app.use(express.json());
  app.use("/api/tools", toolsRouter);
  return app;
}

beforeEach(() => {
  dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-tools-sb-data-"));
  home = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-tools-sb-home-"));
  vi.stubEnv("ANYWHERE_PRODUCT_DATA_ROOT", dataRoot);
  vi.stubEnv("ANYWHERE_GLOBAL_HOME", home);
  vi.resetModules();
  fs.writeFileSync(
    path.join(dataRoot, "mcp.json"),
    JSON.stringify(
      {
        mcpServers: {
          stdio_demo: { transport: "stdio", command: "npx", args: ["-y", "demo"], env: { TOKEN: "fixture-env" }, startup_timeout: 15, call_timeout: 30 },
          http_demo: { transport: "http", url: "https://example.com/mcp", headers: { Authorization: "Bearer fixture-http" } },
        },
      },
      null,
      2,
    ),
    "utf-8",
  );
  engine.post.mockReset();
  engine.post.mockResolvedValue({ healthy: true, tools: [] });
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  fs.rmSync(dataRoot, { recursive: true, force: true });
  fs.rmSync(home, { recursive: true, force: true });
});

describe("MCP resource state and current probe configuration", () => {
  it("retired sandbox route cannot mutate resource state; enable remains effective", async () => {
    const app = await makeApp();
    const stateFile = path.join(dataRoot, "resource-state.json");
    fs.writeFileSync(stateFile, JSON.stringify({ mcps: { "product/stdio_demo": { enabled: true, sandbox: false } } }));
    const before = fs.readFileSync(stateFile, "utf8");
    const removed = await request(app).post("/api/tools/sandbox").send({ key: "product/stdio_demo", sandbox: true });
    expect(removed.status).toBe(404); expect(fs.readFileSync(stateFile, "utf8")).toBe(before);
    const listed = await request(app).get("/api/tools");
    const item = listed.body.items.find((item: { name: string }) => item.name === "stdio_demo");
    expect(item).not.toHaveProperty("sandbox"); expect(item.enabled).toBe(true);
    const disabled = await request(app).post("/api/tools/enable").send({ key: "product/stdio_demo", enabled: false });
    expect(disabled.status).toBe(200);
    const { buildGlobalMcps } = await import("../services/product-config");
    expect(buildGlobalMcps().some((item) => item.name === "stdio_demo")).toBe(false);
    expect(JSON.parse(fs.readFileSync(stateFile, "utf8")).mcps["product/stdio_demo"]).toEqual({ enabled: false, sandbox: false });
  });
  it("legacy sandbox state does not propagate; HTTP auth and STDIO env/timeouts still reach probe", async () => {
    const app = await makeApp();
    fs.writeFileSync(path.join(dataRoot, "resource-state.json"), JSON.stringify({ mcps: { "product/stdio_demo": { sandbox: false } } }));
    const { buildGlobalMcps } = await import("../services/product-config");
    const mcps = buildGlobalMcps();
    expect(mcps.find((m) => m.name === "stdio_demo")).toMatchObject({ env: { TOKEN: "fixture-env" } });
    for (const item of mcps) { expect(item).not.toHaveProperty("startup_timeout"); expect(item).not.toHaveProperty("call_timeout"); expect(item).not.toHaveProperty("resource_key"); }
    for (const item of mcps) expect(item).not.toHaveProperty("no_sandbox");
    probeCapture.configs.length = 0;
    expect((await request(app).post("/api/tools/probe").send({ name: "stdio_demo" })).status).toBe(200);
    expect(probeCapture.configs[0]).toMatchObject({ env: { TOKEN: "fixture-env" }, startup_timeout: 15 });
    expect(probeCapture.configs[0]).not.toHaveProperty("no_sandbox");
    expect((await request(app).post("/api/tools/probe").send({ name: "http_demo" })).status).toBe(200);
    expect(probeCapture.configs[1]).toMatchObject({ headers: { Authorization: "Bearer fixture-http" } });
    expect(engine.post).not.toHaveBeenCalled();
  });
});
