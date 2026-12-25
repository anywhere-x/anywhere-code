/** Browser manual visibility, resource delivery and the model-facing JS entry must agree. */
import fs from "fs";
import os from "os";
import path from "path";
import Database from "better-sqlite3";
import express from "express";
import request from "supertest";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "../db/schema";

const { testDb } = vi.hoisted(() => ({
  testDb: { current: null as unknown as Database.Database },
}));
vi.mock("../db", () => ({ getDb: () => testDb.current }));

const SKILL_NAME = "browser-guide";
const ENV_BRIDGE = "ANYWHERE_DESKTOP_BROWSER_BRIDGE";
const seedPath = path.join(__dirname, "../../builtin-skills/browser-guide/SKILL.md");

describe("conditional delivery of the built-in browser manual and JS MCP", () => {
  let dataRoot: string;

  beforeEach(() => {
    dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-browser-guide-"));
    const dir = path.join(dataRoot, "builtin-skills", SKILL_NAME);
    fs.mkdirSync(dir, { recursive: true });
    fs.copyFileSync(seedPath, path.join(dir, "SKILL.md"));
    // Explicit temporary profile; never rely on the developer's product configuration/home.
    const configPath = path.join(dataRoot, "product.yaml");
    fs.writeFileSync(configPath, JSON.stringify({ devices: {
      resource_source_device_id: "local", default_device_id: "local", instances: [{
        device_id: "local", name: "Fixture", type: "local", config: { root_path: path.join(dataRoot, "device") },
      }],
    } }));
    vi.stubEnv("ANYWHERE_PRODUCT_CONFIG", configPath);
    vi.stubEnv("ANYWHERE_PRODUCT_DATA_ROOT", dataRoot);
    vi.stubEnv("ANYWHERE_GLOBAL_HOME", path.join(dataRoot, "home"));
    vi.stubEnv(ENV_BRIDGE, "");
    vi.stubEnv("ANYWHERE_DESKTOP_BROWSER_TOKEN", "fixture-browser-token");
    testDb.current = new Database(":memory:");
    testDb.current.exec(SCHEMA_SQL);
    vi.resetModules();
  });

  afterEach(() => {
    testDb.current.close();
    testDb.current = null as unknown as Database.Database;
    vi.unstubAllEnvs();
    vi.resetModules();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  });

  async function browserResources() {
    const { listSkills } = await import("./skills-service");
    const { collectChatResources } = await import("../routes/_sessionHelpers");
    const resources = await collectChatResources(null, "local-user");
    return {
      listed: listSkills().filter(skill => skill.name === SKILL_NAME),
      injected: resources.skills.filter(skill => skill.name === SKILL_NAME),
      mcps: resources.mcps.filter(mcp => mcp.name === "anywhere-browser"),
    };
  }

  it("web deployment omits both the manual and browser MCP", async () => {
    expect(await browserResources()).toEqual({ listed: [], injected: [], mcps: [] });
  });

  it("an unavailable desktop bridge credential leaves no dead manual entry", async () => {
    vi.stubEnv(ENV_BRIDGE, "http://127.0.0.1:1");
    vi.stubEnv("ANYWHERE_DESKTOP_BROWSER_TOKEN", "");
    expect(await browserResources()).toEqual({ listed: [], injected: [], mcps: [] });
  });

  it("desktop with the master switch on injects the materialized manual and browser MCP together", async () => {
    vi.stubEnv(ENV_BRIDGE, "http://127.0.0.1:1");
    const resources = await browserResources();
    expect(resources.listed).toHaveLength(1);
    expect(resources.listed[0]).toMatchObject({ name: SKILL_NAME, source: "builtin", editable: false, enabled: true });
    expect(resources.injected).toEqual([{
      name: SKILL_NAME,
      description: resources.listed[0].description,
      deviceId: "local",
      path: path.join(dataRoot, "builtin-skills", SKILL_NAME),
    }]);
    expect(resources.mcps).toEqual([expect.objectContaining({
      name: "anywhere-browser", transport: "http", url: "http://127.0.0.1:1/mcp",
    })]);
    expect(fs.readFileSync(path.join(resources.injected[0].path, "SKILL.md"), "utf8")).toBe(fs.readFileSync(seedPath, "utf8"));
  });

  it("desktop with the master switch off leaves no built-in skill or MCP entry", async () => {
    vi.stubEnv(ENV_BRIDGE, "http://127.0.0.1:1");
    const { saveBrowserSettings } = await import("./browser-feature");
    saveBrowserSettings({ enabled: false });
    expect(await browserResources()).toEqual({ listed: [], injected: [], mcps: [] });
  });

  it.each([true, false])("keeps a same-name user skill authoritative when the browser switch is %s", async enabled => {
    vi.stubEnv(ENV_BRIDGE, "http://127.0.0.1:1");
    const { saveBrowserSettings } = await import("./browser-feature");
    saveBrowserSettings({ enabled });
    const dir = path.join(dataRoot, "skills", SKILL_NAME);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: browser-guide\ndescription: My browser workflow\n---\nCustom instructions.\n");
    const resources = await browserResources();
    expect(resources.listed).toHaveLength(1);
    expect(resources.listed[0]).toMatchObject({ source: "local", editable: true, description: "My browser workflow" });
    expect(resources.injected).toEqual([{ name: SKILL_NAME, description: "My browser workflow", deviceId: "local", path: dir }]);
    expect(resources.mcps).toHaveLength(enabled ? 1 : 0);
  });

  it("does not resurrect the builtin when the higher-priority same-name user skill is disabled", async () => {
    vi.stubEnv(ENV_BRIDGE, "http://127.0.0.1:1");
    const dir = path.join(dataRoot, "skills", SKILL_NAME);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "SKILL.md"), "---\nname: browser-guide\ndescription: My browser workflow\n---\nCustom instructions.\n");
    const { setResourceEnabled } = await import("./resource-paths");
    setResourceEnabled("skills", `product/${SKILL_NAME}`, false);
    const resources = await browserResources();
    expect(resources.listed).toHaveLength(1);
    expect(resources.listed[0]).toMatchObject({ source: "local", enabled: false });
    expect(resources.injected).toEqual([]);
  });

  it("materializes the shipping generated references byte-for-byte at the injected skill location", async () => {
    vi.stubEnv(ENV_BRIDGE, "http://127.0.0.1:1");
    const { ensureBuiltinSkillsMaterialized } = await import("./skills-service");
    ensureBuiltinSkillsMaterialized();
    const { injected } = await browserResources();
    expect(injected).toHaveLength(1);
    const source = path.dirname(seedPath);
    const destination = injected[0].path;
    function compareTree(relative = ""): void {
      const entries = fs.readdirSync(path.join(source, relative), { withFileTypes: true });
      expect(fs.readdirSync(path.join(destination, relative)).sort()).toEqual(entries.map(entry => entry.name).sort());
      for (const entry of entries) {
        const child = path.join(relative, entry.name);
        if (entry.isDirectory()) compareTree(child);
        else expect(fs.readFileSync(path.join(destination, child))).toEqual(fs.readFileSync(path.join(source, child)));
      }
    }
    compareTree();
    const manual = fs.readFileSync(path.join(destination, "SKILL.md"), "utf8");
    const references = [...manual.matchAll(/\]\((references\/[^)]+)\)/g)].map(match => match[1]);
    expect(references.sort()).toEqual(["references/api.md", "references/capabilities.json"]);
    for (const reference of references) expect(fs.statSync(path.join(destination, reference)).isFile()).toBe(true);
    expect(JSON.parse(fs.readFileSync(path.join(destination, "references/capabilities.json"), "utf8"))).toBeTruthy();
    expect(fs.readFileSync(path.join(destination, "references/api.md"), "utf8").trim()).not.toBe("");
    expect(ensureBuiltinSkillsMaterialized()).toEqual({ synced: [], pruned: [] });
  });
});

describe("shipping browser manual contract", () => {
  it("documents exactly the tool and schema returned by the real MCP tools/list", async () => {
    const { handleBrowserMcpRequest } = await import("../../../desktop/src/browser/mcp-server");
    type Deps = Parameters<typeof handleBrowserMcpRequest>[2];
    const app = express();
    // Catalogue discovery must not touch guest pages or credentials.
    const unavailable = new Proxy({}, { get: (_target, key) => { throw new Error(`Unexpected catalogue host access: ${String(key)}`); } });
    app.use((req, res, next) => {
      void handleBrowserMcpRequest(req, res, {
        host: unavailable as Deps["host"], vault: unavailable as Deps["vault"], token: "catalogue-only",
      }).then(handled => { if (!handled) next(); }).catch(next);
    });
    const response = await request(app).post("/mcp")
      .set("Authorization", "Bearer catalogue-only")
      .set("Accept", "application/json, text/event-stream")
      .send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }).expect(200);
    const tools = response.body.result.tools;
    expect(tools.map((tool: { name: string }) => tool.name)).toEqual(["use"]);
    const schema = tools[0].inputSchema;
    expect(schema.type).toBe("object");
    expect(Object.keys(schema.properties).sort()).toEqual(["code", "timeout_ms", "title"]);
    expect(schema.required).toEqual(expect.arrayContaining(["code", "title"]));
    expect(schema.required).not.toContain("timeout_ms");
    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties.code.type).toBe("string");
    expect(schema.properties.title.type).toBe("string");
    expect(schema.properties.timeout_ms).toMatchObject({ type: "integer", default: 60000, maximum: 120000 });

    const manual = fs.readFileSync(seedPath, "utf8");
    expect([...new Set(manual.match(/\b(?:mcp__)?anywhere-browser__[a-z_]+\b/g))]).toEqual([`anywhere-browser__${tools[0].name}`]);
    expect(manual).toContain("60000");
    expect(manual).toContain("120000");
    expect(manual).toContain("references/api.md");
    expect(manual).toContain("references/capabilities.json");
  });

  it("ships standalone JavaScript examples that bootstrap every fresh call", () => {
    const manual = fs.readFileSync(seedPath, "utf8");
    const examples = [...manual.matchAll(/```js\r?\n([\s\S]*?)\r?\n```/g)].map(match => match[1]);
    expect(examples.length).toBeGreaterThanOrEqual(3);
    const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
    for (const code of examples) {
      expect(() => new AsyncFunction(code)).not.toThrow();
      expect(code).toContain("const { setupBrowserRuntime } = await import('anywhere:browser');");
      expect(code).toContain("await setupBrowserRuntime({ globals: globalThis });");
      expect(code).toContain("const browser = await agent.browsers.get('iab');");
      expect(code).not.toMatch(/process\.env|node:fs|node:path|mcp__node_repl|\.at\(-1\)|\btabs\[0\]/);
    }
    expect(manual).not.toMatch(/"action"\s*:|"params"\s*:/);
  });
});
