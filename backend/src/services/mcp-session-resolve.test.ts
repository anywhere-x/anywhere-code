/**
  * MCP session resolution and project scanning: the Context Panel detail must open a project-level MCP and bring back source_path.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resourceDeviceFixture, closeResourceDeviceFixtures } from "../../test-fixtures/resource-device";

describe("resolveSessionMcp / scanProjectResources MCP", () => {
  let dataRoot: string;
  let home: string;
  let projectDir: string;

  beforeEach(() => {
    dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-mcp-data-"));
    home = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-mcp-home-"));
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-mcp-proj-"));
    vi.stubEnv("ANYWHERE_PRODUCT_DATA_ROOT", dataRoot);
    vi.stubEnv("ANYWHERE_GLOBAL_HOME", home);
    vi.stubEnv("HOME", home); vi.stubEnv("USERPROFILE", home);
    vi.doMock("./device-runtime-client", () => ({
      connectProductDevice: (deviceId: string, owner: string, root: string, intent: { authorizationContextId: string }) => {
        expect(owner).toBe("test-owner");
        return resourceDeviceFixture({ deviceId, ownerUserId: owner, root, home, authorizationContextId: intent.authorizationContextId });
      },
    }));
    vi.resetModules();
  });

  afterEach(async () => {
    await closeResourceDeviceFixtures();
    vi.unstubAllEnvs();
    vi.resetModules();
    fs.rmSync(dataRoot, { recursive: true, force: true });
    fs.rmSync(home, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  it("resolveSessionMcp resolves a project .agents/mcp.json and brings back source_path", async () => {
    const mcpFile = path.join(projectDir, ".agents", "mcp.json");
    fs.mkdirSync(path.dirname(mcpFile), { recursive: true });
    fs.writeFileSync(
      mcpFile,
      JSON.stringify({
        mcpServers: {
          project_http: { type: "http", url: "https://example.com/mcp" },
        },
      }),
      "utf-8",
    );

    const { resolveSessionMcp } = await import("./mcp-service");
    const item = await resolveSessionMcp("project_http", projectDir, "local", "test-owner");
    expect(item).toMatchObject({
      name: "project_http",
      discovered_from: "Project",
      source_path: mcpFile,
      config: { transport: "http", url: "https://example.com/mcp" },
    });
  });

  it("resolveSessionMcp excludes the Claude projects.<path> local scope", async () => {
    const claudeJson = path.join(home, ".claude.json");
    fs.writeFileSync(
      claudeJson,
      JSON.stringify({
        mcpServers: {},
        projects: {
          [projectDir]: {
            mcpServers: {
              claude_proj: { type: "http", url: "https://claude.example/mcp" },
            },
          },
        },
      }),
      "utf-8",
    );

    const { resolveSessionMcp } = await import("./mcp-service");
    const item = await resolveSessionMcp("claude_proj", projectDir, "local", "test-owner");
    expect(item).toBeUndefined();
  });

  it("resolveSessionMcpByResourceKey restores a project MCP by stable identity, without guessing from the name", async () => {
    const mcpFile = path.join(projectDir, ".agents", "mcp.json");
    fs.mkdirSync(path.dirname(mcpFile), { recursive: true });
    fs.writeFileSync(
      mcpFile,
      JSON.stringify({
        mcpServers: { project_http: { type: "http", url: "https://example.com/mcp" } },
      }),
      "utf-8",
    );

    const { resolveSessionMcpByResourceKey } = await import("./mcp-service");
    const key = `project/${["test-owner", "local", projectDir, ".agents/mcp.json", "project_http"].map(encodeURIComponent).join("/")}`;
    const item = await resolveSessionMcpByResourceKey(key, projectDir, "local", "test-owner");
    expect(item).toMatchObject({
      name: "project_http",
      resource_key: key,
      enabled: true,
      source_path: mcpFile,
    });
  });

  it("without project_path, scanProjectResources injects no global/Claude project MCP", async () => {
    fs.writeFileSync(
      path.join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          top_only: { type: "http", url: "https://top.example/mcp" },
        },
        projects: {
          [projectDir]: {
            mcpServers: {
              leaked: { type: "http", url: "https://leak.example/mcp" },
            },
          },
        },
      }),
      "utf-8",
    );

    const { scanProjectResources } = await import("./project-resources");
    const scanned = await scanProjectResources(null, "local", "test-owner");
    expect(scanned.mcps.map((m) => (m as { name?: string }).name)).toEqual([]);
  });

  it("the project scan excludes root MCP and the matching Claude project scope", async () => {
    fs.writeFileSync(
      path.join(home, ".claude.json"),
      JSON.stringify({
        mcpServers: {
          top_only: { type: "http", url: "https://top.example/mcp" },
        },
        projects: {
          [projectDir]: {
            mcpServers: {
              matched: { type: "http", url: "https://match.example/mcp" },
            },
          },
          [path.join(home, "other")]: {
            mcpServers: {
              other: { type: "http", url: "https://other.example/mcp" },
            },
          },
        },
      }),
      "utf-8",
    );
    const mcpFile = path.join(projectDir, ".mcp.json");
    fs.writeFileSync(
      mcpFile,
      JSON.stringify({
        mcpServers: {
          root_mcp: { type: "http", url: "https://root.example/mcp" },
        },
      }),
      "utf-8",
    );

    const allowedMcpFile = path.join(projectDir, ".agents", "mcp.json");
    fs.mkdirSync(path.dirname(allowedMcpFile), { recursive: true });
    fs.writeFileSync(allowedMcpFile, JSON.stringify({ mcpServers: { allowed: { url: "https://allowed.example/mcp" } } }));

    const { scanProjectResources } = await import("./project-resources");
    const names = (await scanProjectResources(projectDir, "local", "test-owner")).mcps.map((m) => (m as { name?: string }).name).sort();
    expect(names).toEqual(["allowed"]);
  });
});
