/**
  * Built-in skill materialization: in-package seeds → overwrite sync into the data root.
 */
import fs from "fs";
import os from "os";
import path from "path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SCHEMA_SQL } from "../db/schema";

const { testDb } = vi.hoisted(() => ({ testDb: { current: null as unknown as Database.Database } }));
vi.mock("../db", () => ({ getDb: () => testDb.current }));

describe("ensureBuiltinSkillsMaterialized", () => {
  let dataRoot: string;
  let seedRoot: string;

  beforeEach(() => {
    dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-builtin-mat-"));
    seedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-builtin-seed-"));
    testDb.current = new Database(":memory:");
    testDb.current.exec(SCHEMA_SQL);
    vi.stubEnv("ANYWHERE_PRODUCT_DATA_ROOT", dataRoot);
    vi.stubEnv("ANYWHERE_GLOBAL_HOME", path.join(dataRoot, "home"));
        // config / resource-paths resolve dataRoot on first import; import dynamically in the test and reset the modules.
    vi.resetModules();
  });

  afterEach(() => {
    testDb.current.close();
    testDb.current = null as unknown as Database.Database;
    vi.unstubAllEnvs();
    vi.resetModules();
    fs.rmSync(dataRoot, { recursive: true, force: true });
    fs.rmSync(seedRoot, { recursive: true, force: true });
  });

  async function loadWithSeed(): Promise<{
    ensureBuiltinSkillsMaterialized: () => { synced: string[]; pruned: string[] };
  }> {
    vi.doMock("./resource-paths", async () => {
      const actual = await vi.importActual<typeof import("./resource-paths")>("./resource-paths");
      return {
        ...actual,
        packagedBuiltinSkillsDir: () => seedRoot,
        builtinSkillsDir: () => path.join(dataRoot, "builtin-skills"),
        productResourceRoot: () => dataRoot,
      };
    });
    return import("./skills-service");
  }

  it("overwrite-syncs the skills in the seed directory into the data root and prunes withdrawn items", async () => {
    const keep = path.join(seedRoot, "keep-skill");
    fs.mkdirSync(keep, { recursive: true });
    fs.writeFileSync(path.join(keep, "SKILL.md"), "---\nname: keep-skill\ndescription: keep\n---\n# Keep\n");

    const destRoot = path.join(dataRoot, "builtin-skills");
    fs.mkdirSync(path.join(destRoot, "orphan-skill"), { recursive: true });
    fs.writeFileSync(
      path.join(destRoot, "orphan-skill", "SKILL.md"),
      "---\nname: orphan-skill\ndescription: old\n---\n",
    );

    const { ensureBuiltinSkillsMaterialized } = await loadWithSeed();
    const result = ensureBuiltinSkillsMaterialized();

    expect(result.synced).toEqual(["keep-skill"]);
    expect(result.pruned).toEqual(["orphan-skill"]);
    expect(fs.existsSync(path.join(destRoot, "keep-skill", "SKILL.md"))).toBe(true);
    expect(fs.existsSync(path.join(destRoot, "orphan-skill"))).toBe(false);
  });

  it("preserves unchanged nested files and removes withdrawn attachments without a cache", async () => {
    const source = path.join(seedRoot, "guide");
    fs.mkdirSync(path.join(source, "references"), { recursive: true });
    fs.writeFileSync(path.join(source, "SKILL.md"), "guide");
    fs.writeFileSync(path.join(source, "references", "old.txt"), "old");
    const { ensureBuiltinSkillsMaterialized } = await loadWithSeed();
    expect(ensureBuiltinSkillsMaterialized().synced).toEqual(["guide"]);
    const target = path.join(dataRoot, "builtin-skills", "guide", "SKILL.md");
    const fixed = new Date("2001-01-01T00:00:00Z");
    fs.utimesSync(target, fixed, fixed);
    const original = fs.statSync(target);
    expect(ensureBuiltinSkillsMaterialized()).toEqual({ synced: [], pruned: [] });
    fs.rmSync(path.join(source, "references"), { recursive: true });
    expect(ensureBuiltinSkillsMaterialized().synced).toEqual(["guide"]);
    expect(fs.statSync(target).mtimeMs).toBe(original.mtimeMs);
    expect(fs.statSync(target).ino).toBe(original.ino);
    expect(fs.existsSync(path.join(path.dirname(target), "references"))).toBe(false);
    fs.writeFileSync(target, "local edit");
    expect(ensureBuiltinSkillsMaterialized().synced).toEqual(["guide"]);
    expect(fs.readFileSync(target, "utf8")).toBe("guide");
  });

  it("deploys browser references and nested binary attachments alongside the loadable manual", async () => {
    const source = path.join(seedRoot, "browser-guide");
    fs.mkdirSync(path.join(source, "references", "assets", "nested"), { recursive: true });
    const manual = fs.readFileSync(path.join(__dirname, "../../builtin-skills/browser-guide/SKILL.md"));
    const assets: Record<string, Buffer> = {
      "SKILL.md": manual,
      "references/api.md": Buffer.from("# Generated API fixture\n"),
      "references/capabilities.json": Buffer.from('{"fixture":true}\n'),
      "references/assets/nested/example.png": Buffer.from([137, 80, 78, 71, 0, 255, 128, 10]),
    };
    for (const [relative, bytes] of Object.entries(assets)) fs.writeFileSync(path.join(source, relative), bytes);
    // A directory without SKILL.md must never become a separately listed skill.
    fs.mkdirSync(path.join(seedRoot, "references-only"));
    fs.writeFileSync(path.join(seedRoot, "references-only", "api.md"), "not a skill");
    const { ensureBuiltinSkillsMaterialized } = await loadWithSeed();
    expect(ensureBuiltinSkillsMaterialized()).toEqual({ synced: ["browser-guide"], pruned: [] });
    const deployed = path.join(dataRoot, "builtin-skills", "browser-guide");
    for (const [relative, bytes] of Object.entries(assets)) expect(fs.readFileSync(path.join(deployed, relative))).toEqual(bytes);
    expect(fs.existsSync(path.join(dataRoot, "builtin-skills", "references-only"))).toBe(false);
    const { buildGlobalNamedSkills } = await import("./product-config");
    vi.stubEnv("ANYWHERE_DESKTOP_BROWSER_BRIDGE", "http://127.0.0.1:1");
    vi.stubEnv("ANYWHERE_DESKTOP_BROWSER_TOKEN", "builtin-materialization-fixture-token");
    const skill = buildGlobalNamedSkills().find(skill => skill.name === "browser-guide");
    expect(skill?.config.location.path).toBe(deployed);
    for (const reference of ["references/api.md", "references/capabilities.json"]) {
      expect(manual.toString()).toContain(`](${reference})`);
      expect(fs.existsSync(path.join(skill!.config.location.path, reference))).toBe(true);
    }
    fs.rmSync(path.join(deployed, "references", "assets"), { recursive: true });
    fs.writeFileSync(path.join(deployed, "references", "api.md"), "stale API");
    expect(ensureBuiltinSkillsMaterialized().synced).toEqual(["browser-guide"]);
    for (const [relative, bytes] of Object.entries(assets)) expect(fs.readFileSync(path.join(deployed, relative))).toEqual(bytes);
    expect(ensureBuiltinSkillsMaterialized()).toEqual({ synced: [], pruned: [] });
  });

  it("publishes the APP control reference with all current tool names and valid example arguments", async () => {
    const name = "anywhere-usage-guide";
    fs.cpSync(path.join(__dirname, "../../builtin-skills", name), path.join(seedRoot, name), { recursive: true });
    const { ensureBuiltinSkillsMaterialized } = await loadWithSeed();
    expect(ensureBuiltinSkillsMaterialized().synced).toEqual([name]);
    const { buildGlobalNamedSkills } = await import("./product-config");
    const skill = buildGlobalNamedSkills().find(entry => entry.name === name)!;
    const root = skill.config.location.path;
    const guide = fs.readFileSync(path.join(root, "SKILL.md"), "utf8");
    expect(guide).toContain("](references/app-control.md)");
    const chapter = fs.readFileSync(path.join(root, "references/app-control.md"), "utf8");
    const { AjvJsonSchemaValidator } = await import("@modelcontextprotocol/sdk/validation/ajv");
    const validator = new AjvJsonSchemaValidator();
    const examples = [...chapter.matchAll(/```json\r?\n([\s\S]*?)\r?\n```/g)].map(match => JSON.parse(match[1]));
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js");
    const { InMemoryTransport } = await import("@modelcontextprotocol/sdk/inMemory.js");
    const { createProductToolsServer, productCommands } = await import("./product-tools");
    const server = createProductToolsServer("fixture");
    const client = new Client({ name: "guide-check", version: "1" });
    const [host, peer] = InMemoryTransport.createLinkedPair();
    try {
      await server.connect(host);
      await client.connect(peer);
      const { tools } = await client.listTools();
      // The declaration has two fields, and the guide carries the command signatures.
      const published = tools.flatMap(tool => {
        const fields = tool.inputSchema.properties as { command: { enum: string[] }; command_args: { type: string } };
        expect(Object.keys(tool.inputSchema.properties as object)).toEqual(["command", "command_args"]);
        expect(tool.inputSchema.required).toEqual(["command", "command_args"]);
        expect(tool.inputSchema.additionalProperties).toBe(false);
        expect(fields.command_args.type).toBe("object");
        for (const command of fields.command.enum) expect(tool.description, command).not.toContain(`${command} {`);
        return fields.command.enum.map(command => `${tool.name}/${command}`);
      });
      expect(published).toHaveLength(productCommands.length);
      const documented = examples.map(entry => `${entry.name}/${entry.arguments.command}`);
      expect([...new Set(documented)].sort()).toEqual(published.sort());
      for (const { name, arguments: input } of examples) {
        const advertised = tools.find(tool => tool.name === name)!;
        const tool = productCommands.find(item => item.name === input.command)!;
        // The example passes the declaration, and `command_args` satisfies the command's own schema.
        expect(validator.getValidator(advertised.inputSchema)(input), name).toMatchObject({ valid: true });
        expect(input, "the retired args name").not.toHaveProperty("args");
        expect(validator.getValidator(tool.inputSchema)(input.command_args), input.command).toMatchObject({ valid: true });
        // The guide entry for this command agrees with its schema: every field is named with its type,
        // optional fields alone carry "?", and an enum's allowed values are spelled out. The model fills the
        // call from this line, so it must not drift from what the command accepts.
        const line = chapter.split("\n").find(text => text.startsWith(`${input.command} {`))!;
        const inside = line.slice(line.indexOf("{") + 1, line.indexOf("}"));
        // A command without fields shows "{}". Fields are separated by ", " outside parentheses: a hint in
        // parentheses may itself contain a comma and a colon, as in (model:tier, from list_models).
        const items: string[] = [];
        let depth = 0, current = "";
        for (const ch of inside) {
          if (ch === "(") depth++;
          if (ch === ")") depth--;
          if (ch === "," && depth === 0) { items.push(current); current = ""; continue; }
          current += ch;
        }
        if (current.trim()) items.push(current);
        const spelled = new Map(items.map(item => {
          // Split on the first colon: the hint in parentheses may itself contain one, as in (model:tier, …).
          const colon = item.trim().indexOf(":");
          const text = item.trim();
          const hintAt = text.indexOf("(");
          const end = hintAt === -1 ? text.length : hintAt;
          const head = text.slice(0, colon);
          return [head.replace(/\?$/, ""), { optional: head.endsWith("?"), type: text.slice(colon + 1, end), hint: hintAt === -1 ? "" : text.slice(hintAt) }];
        }));
        const properties = tool.inputSchema.properties as Record<string, {
          type?: string; enum?: string[]; minimum?: number; maximum?: number; maxLength?: number;
          minItems?: number; maxItems?: number; uniqueItems?: boolean;
        }>;
        expect([...spelled.keys()].sort(), input.command).toEqual(Object.keys(properties).sort());
        const requiredFields = new Set(tool.inputSchema.required ?? []);
        for (const [key, field] of Object.entries(properties)) {
          const shown = spelled.get(key)!;
          expect(shown.optional, `${input.command}.${key} optional`).toBe(!requiredFields.has(key));
          expect(shown.type, `${input.command}.${key} type`).toBe(field.enum ? "string" : field.type ?? "string");
          const hint = expect(shown.hint, `${input.command}.${key} limits`);
          const lower = field.minimum ?? field.minItems;
          const upper = field.maximum ?? field.maxItems;
          if (lower !== undefined && upper !== undefined) hint.toContain(`${lower}..${upper}`);
          else if (lower !== undefined) hint.toContain(`>=${lower}`);
          else if (upper !== undefined) hint.toContain(`<=${upper}`);
          if (field.maxLength !== undefined) hint.toContain(`max ${field.maxLength} chars`);
          if (field.uniqueItems) hint.toContain("unique");
          if (field.enum) expect(shown.hint, `${input.command}.${key} values`).toBe(`(${field.enum.join("|")})`);
        }
      }
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("warns only and returns an empty result when the seeds are missing", async () => {
    fs.rmSync(seedRoot, { recursive: true, force: true });
    const { ensureBuiltinSkillsMaterialized } = await loadWithSeed();
    const result = ensureBuiltinSkillsMaterialized();
    expect(result).toEqual({ synced: [], pruned: [] });
  });
});

it("shipping subagent guide examples parse and assemble under the current contracts", async () => {
  const { parseSubagentMarkdown, toEnginePayload } = await import("./subagents/adapters");
  const { BUILTIN_SUBAGENT_TOOLS } = await import("./engine-catalogs");
  const markdown = fs.readFileSync(path.join(__dirname, "../../builtin-skills/anywhere-usage-guide/references/register-subagent.md"), "utf8");
  const examples = [...markdown.matchAll(/```markdown\r?\n([\s\S]*?)\r?\n```/g)].map((match) => match[1]);
  expect(examples).toHaveLength(1);
  for (const raw of examples) {
    const result = parseSubagentMarkdown({ raw, sourceKind: "anywhere" });
    expect(result.diagnostics).toEqual([]); expect(result.definition).toBeDefined();
    const payload = toEnginePayload(result.definition!, { resolveSkill: () => undefined });
    expect(payload.mcps).toEqual(["search"]);
    // The guide's example fixes a model the way a person writes it: model name, colon, thinking tier — one field.
    expect(payload.model).toMatch(/^[^:\s]+:[^:\s]+$/);
    expect(payload.thinking_level).toBeUndefined();
    expect(payload.model_selection).toBe("fixed");
    const overview = fs.readFileSync(path.join(__dirname, "../../builtin-skills/anywhere-usage-guide/references/product-overview.md"), "utf8");
    const dispatch = JSON.parse(overview.match(/```json\r?\n([\s\S]*?)\r?\n```/)![1]);
    expect(dispatch).toMatchObject({ template: payload.name, task: expect.stringMatching(/\S/) });
    expect(payload.tools?.every((name) => BUILTIN_SUBAGENT_TOOLS.some((tool) => tool.name === name))).toBe(true);
  }
  const { load } = await import("js-yaml");
  const fragments = [...markdown.matchAll(/```yaml\r?\n([\s\S]*?)\r?\n```/g)].map((match) => match[1]);
  expect(fragments).toHaveLength(2);
  const permissions = fragments.map((fragment) => {
    const source = load(fragment) as { permission: Record<string, unknown> };
        const withFragment = parseSubagentMarkdown({ raw: `---\nname: reader\ndescription: Reading\n${fragment}\n---\nRead documents.\n`, sourceKind: "anywhere" });
    expect(withFragment.diagnostics).toEqual([]);
    expect(withFragment.definition).toBeDefined();
    const permission = toEnginePayload(withFragment.definition!, { resolveSkill: () => undefined }).permission;
    expect(permission).toEqual(source.permission);
    return permission;
  });
    expect(permissions[0]).toEqual({ preset: "readonly", name: "代码审查模式" });
    expect(permissions[1]).toMatchObject({ name: "产品临时目录模式", paths: { write: { allow: ["{tmp}"] }, read: { deny: ["/private"] } },
    rules: [{ tools: "Bash", decision: "ask", match: { command_contains: "git push" } }] });
  expect(permissions[1]).not.toHaveProperty("preset");
});
