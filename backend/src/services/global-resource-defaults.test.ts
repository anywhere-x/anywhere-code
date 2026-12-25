import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "global-resource-defaults-"));
  vi.stubEnv("ANYWHERE_PRODUCT_DATA_ROOT", path.join(root, "product"));
  vi.stubEnv("ANYWHERE_GLOBAL_HOME", root);
  vi.resetModules();
});
afterEach(() => { vi.unstubAllEnvs(); vi.resetModules(); fs.rmSync(root, { recursive: true, force: true }); });
function write(file: string, content: string) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); }
it("all four global scanners use actual .agents sources, preserve explicit overrides and build valid enabled resources", async () => {
  for (const [prefix, name] of [[".agents", "agents"], [".cursor", "cursor"], [".claude", "claude"]]) {
    write(path.join(root, prefix, "skills", `${name}-skill`, "SKILL.md"), `---\nname: ${name}-skill\ndescription: ${name} guide\n---\nGuide body`);
    write(path.join(root, prefix, "agents", `${name}-worker.md`), `---\nname: ${name}-worker\ndescription: ${name} worker\nskills: [${name}-skill]\n---\nRun task`);
    write(path.join(root, prefix, "rules", `${name}-rule.md`), `${name} rule body`);
    write(path.join(root, prefix === ".claude" ? ".claude.json" : `${prefix}/mcp.json`), JSON.stringify({ mcpServers: { [`${name}-mcp`]: { url: `https://${name}.example/mcp` } } }));
  }
  const skills = await import("./skills-service"), mcps = await import("./mcp-service"), rules = await import("./rules-service"), agents = await import("./subagents-service");
  const { setResourceEnabled } = await import("./resource-paths");
  const pools = () => ({ skills: skills.listSkills(), mcps: mcps.listMcp(), rules: rules.listAllRules(), subagents: agents.listSubagents() });
  for (const [kind, items] of Object.entries(pools())) {
    const convention = items.find(item => item.name === `agents-${kind === "skills" ? "skill" : kind === "mcps" ? "mcp" : kind === "rules" ? "rule" : "worker"}`)!;
    const other = items.find(item => item.name.startsWith("claude-"))!;
    expect(convention, kind).toBeDefined(); expect(convention.enabled).toBe(true); expect(other.enabled).toBe(false);
    setResourceEnabled(kind as "rules" | "skills" | "mcps" | "subagents", convention.state_key, false);
    setResourceEnabled(kind as "rules" | "skills" | "mcps" | "subagents", other.state_key, true);
  }
  for (const items of Object.values(pools())) {
    expect(items.find(item => item.name.startsWith("agents-"))!.enabled).toBe(false);
    expect(items.find(item => item.name.startsWith("claude-"))!.enabled).toBe(true);
  }
  const product = await import("./product-config");
  expect(product.buildGlobalNamedSkills().map(item => item.name)).toEqual(["claude-skill"]);
  expect(product.buildGlobalMcps()).toEqual([expect.objectContaining({ name: "claude-mcp", url: "https://claude.example/mcp" })]);
  expect(rules.buildGlobalRules()).toEqual([expect.stringContaining("claude rule body")]);
  expect(agents.buildGlobalSubagents()).toContainEqual(expect.objectContaining({ name: "claude-worker", description: "claude worker", system_prompt: "Run task" }));
  // The .agents adapter supports named skills; exercise its real resolver after opting back in.
  setResourceEnabled("skills", "discovered:agents/agents-skill", true);
  setResourceEnabled("subagents", "discovered:agents/agents-worker", true);
  expect(agents.buildGlobalSubagents()).toContainEqual(expect.objectContaining({ name: "agents-worker", skills: [{ location: expect.objectContaining({ path: path.join(root, ".agents/skills/agents-skill") }) }] }));
});

it("projects only enabled, valid product-managed STDIO to a Device that cannot read this repository", async () => {
  const { buildGlobalMcps } = await import("./product-config");
  const { upsertMcp } = await import("./mcp-service");
  const { setResourceEnabled } = await import("./resource-paths");
  const config = { transport: "stdio" as const, command: "/usr/bin/node", args: ["/opt/fixture.mjs"], env: { Z: "last", A: "first" } };
  upsertMcp("approved", config);
  upsertMcp("implicit", config);
  upsertMcp("disabled", config);
  upsertMcp("invalid", { ...config, command: "./workspace-executable" });
  upsertMcp("path-override", { ...config, env: { PATH: "." } });
  for (const name of ["approved", "invalid", "path-override"]) setResourceEnabled("mcps", `product/${name}`, true);
  setResourceEnabled("mcps", "product/disabled", false);
  write(path.join(root, ".agents", "mcp.json"), JSON.stringify({ mcpServers: { discovered: config, web: { url: "https://fixture.invalid/mcp" } } }));
  expect(buildGlobalMcps({ managedStdioOnly: true }).map(item => item.name)).toEqual(["approved", "web"]);
  expect(buildGlobalMcps().map(item => item.name)).toContain("discovered");
  upsertMcp("approved", { ...config, args: ["/opt/changed.mjs"] });
  expect(buildGlobalMcps({ managedStdioOnly: true }).map(item => item.name)).toEqual(["approved", "web"]);
});
