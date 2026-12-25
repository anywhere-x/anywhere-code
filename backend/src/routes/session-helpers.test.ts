/**Session helper pure-function unit tests: cleanSessionTitle strips the editor's placeholder syntax. */

import fs from "fs";
import os from "os";
import path from "path";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import type { Response } from "express";
import { resourceDeviceFixture, closeResourceDeviceFixtures } from "../../test-fixtures/resource-device";
import {
  cleanSessionTitle,
  SESSION_TITLE_MAX_LEN,
  errorResponse,
  resolveRequestId,
  resolveChatScanRoot,
  resolveSessionScanRoot,
} from "./_sessionHelpers";

describe("errorResponse", () => {
  it("a structured validation error maps to 400 VALIDATION_FAILED by status/code", () => {
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    } as unknown as Response;
    errorResponse(
      res,
      Object.assign(new Error("invalid thinking level: bogus"), {
        status: 400,
        code: "VALIDATION_FAILED",
        retryable: false,
      }),
    );
    expect(res.status).toHaveBeenCalledWith(400);
    expect(res.json).toHaveBeenCalledWith({
      error: "invalid thinking level: bogus",
      code: "VALIDATION_FAILED",
      retryable: false,
    });
  });

  it("a bare Error keeps the default 500 (no code)", () => {
    const res = {
      status: vi.fn().mockReturnThis(),
      json: vi.fn(),
    } as unknown as Response;
    errorResponse(res, new Error("boom"));
    expect(res.status).toHaveBeenCalledWith(500);
    expect(res.json).toHaveBeenCalledWith({
      error: "boom",
      code: "",
      retryable: false,
    });
  });
});

describe("cleanSessionTitle", () => {
  it("strips the skill placeholder", () => {
    expect(cleanSessionTitle("analyze with @skill[git-workflow]")).toBe("analyze with");
  });
  it("strips the file placeholder", () => {
    expect(cleanSessionTitle("look at @file[a.py:/a.py] this file")).toBe("look at this file");
  });
  it("strips the file-link form (current syntax, with a trailing directory slash and a line number)", () => {
    expect(cleanSessionTitle("look at [a.py](file://local/tmp/a.py) this file")).toBe("look at this file");
    expect(cleanSessionTitle("outputs are in [charts](file://local/tmp/charts/) directory")).toBe("outputs are in directory");
    expect(cleanSessionTitle("see [a.py](file://local/tmp/a.py:18) notes")).toBe("see notes");
  });
  it("strips the command placeholder", () => {
    expect(cleanSessionTitle("@cmd[compact] compact it")).toBe("compact it");
  });
  it("strips mixed placeholders and collapses whitespace", () => {
    expect(cleanSessionTitle("use @skill[git] see @file[a.py:/a.py]")).toBe("use see");
    expect(cleanSessionTitle("use @skill[git] see [a.py](file://local/a.py)")).toBe("use see");
  });
  it("returns an empty string when everything is a placeholder", () => {
    expect(cleanSessionTitle("@skill[git]")).toBe("");
  });
  it("plain text is unchanged", () => {
    expect(cleanSessionTitle("an ordinary message")).toBe("an ordinary message");
  });
  it("an empty string or empty title returns the original value", () => {
    expect(cleanSessionTitle("")).toBe("");
  });
  it("an over-long title is truncated to the maximum length", () => {
    const long = "a".repeat(SESSION_TITLE_MAX_LEN + 10);
    const result = cleanSessionTitle(long);
    expect(result.length).toBe(SESSION_TITLE_MAX_LEN);
    expect(result).toBe(long.slice(0, SESSION_TITLE_MAX_LEN));
  });
  it("a title within the limit is not truncated", () => {
    const short = "short title";
    expect(cleanSessionTitle(short)).toBe(short);
  });
  it("truncates after stripping placeholders", () => {
    const long = `@skill[git] ${"a".repeat(SESSION_TITLE_MAX_LEN)}`;
    const result = cleanSessionTitle(long);
    expect(result.length).toBe(SESSION_TITLE_MAX_LEN);
  });
});


describe("resolveRequestId", () => {
  it("a legal key (visible ASCII, 1..128) is returned as is — retrying with the same key is a safe resend", () => {
    expect(resolveRequestId("abc-123")).toBe("abc-123");
    expect(resolveRequestId("x".repeat(128))).toBe("x".repeat(128));
  });

  it("a malformed key (empty / too long / control characters / non-string) gets a freshly generated key (never undefined)", () => {
        // Passing undefined explicitly overrides the SDK's default fill-in → the field vanishes → the engine 400s that request_id is required.
    for (const raw of [undefined, null]) {
      const id = resolveRequestId(raw);
      expect(typeof id).toBe("string");
      expect(id.length).toBeGreaterThan(0);
    }
    for (const raw of ["", "x".repeat(129), "bad\nkey", "bad\u0000key", 42]) {
      const id = resolveRequestId(raw);
      expect(typeof id).toBe("string");
      expect(id).not.toBe(raw);
    }
  });
});

describe("resolveChatScanRoot", () => {
  let tmpRoot: string;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  function mkdirp(p: string): string {
    fs.mkdirSync(p, { recursive: true });
    return p;
  }

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-scanroot-"));
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("the workspace is a subdirectory of project_path → scan the workspace itself (never walk up to the project root)", () => {
    const project = mkdirp(path.join(tmpRoot, "proj-a"));
    fs.writeFileSync(path.join(project, "AGENTS.md"), "# a");
    const ws = mkdirp(path.join(project, "sub", "dir"));
    expect(resolveChatScanRoot(project, [{ id: "d1", type: "local", path: ws }], "d1"))
      .toBe(path.resolve(ws));
  });

  it("the workspace differs from project_path → scan the workspace itself, never relocating to the parent project root", () => {
    const projectA = mkdirp(path.join(tmpRoot, "proj-a"));
    const projectB = mkdirp(path.join(tmpRoot, "proj-b"));
    fs.writeFileSync(path.join(projectB, "CLAUDE.md"), "# b");
    const ws = mkdirp(path.join(projectB, "pkg", "src"));
    expect(resolveChatScanRoot(projectA, [{ id: "d1", type: "local", path: ws }], "d1"))
      .toBe(path.resolve(ws));
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("a workspace with no project marker → still scan the workspace itself (the workspace is the boundary)", () => {
    const projectA = mkdirp(path.join(tmpRoot, "proj-a"));
    const bare = mkdirp(path.join(tmpRoot, "bare-ws"));
    expect(resolveChatScanRoot(projectA, [{ id: "d1", type: "local", path: bare }], "d1"))
      .toBe(path.resolve(bare));
  });

  it("a session with no project_path → scan the workspace itself (markers do not change the root)", () => {
    const projectB = mkdirp(path.join(tmpRoot, "proj-b"));
    fs.writeFileSync(path.join(projectB, ".mcp.json"), "{}");
    const ws = mkdirp(path.join(projectB, "deep"));
    expect(resolveChatScanRoot(null, [{ id: "d1", type: "local", path: ws }], "d1"))
      .toBe(path.resolve(ws));

    const bare = mkdirp(path.join(tmpRoot, "bare-ws2"));
    expect(resolveChatScanRoot(null, [{ id: "d1", type: "local", path: bare }], "d1"))
      .toBe(path.resolve(bare));
  });

  it("an HTTP workspace is scanned on its own device without falling back to the product host", () => {
    const result = resolveChatScanRoot("/host/project", [{ id: "d1", type: "http", path: "/remote/ws" }], "d1");
    expect(result).toBe("/remote/ws");
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("no device info / no workspace / the current device is missing → keep project_path (status quo)", () => {
    expect(resolveChatScanRoot("/some/project", null, "d1")).toBe("/some/project");
    expect(resolveChatScanRoot("/some/project", [], "d1")).toBe("/some/project");
    expect(
      resolveChatScanRoot("/some/project", [{ id: "d1", type: "local", path: "/ws" }], "d1"),
    ).toBe("/ws");
    expect(
      resolveChatScanRoot("/some/project", [{ id: "d1", type: "local", path: "  " }], "d1"),
    ).toBe("/some/project");
  });

  it("existence belongs to the device scan, without substituting another project root", () => {
    const missing = path.join(tmpRoot, "ghost");
    expect(resolveChatScanRoot("/other/project", [{ id: "d1", type: "local", path: missing }], "d1")).toBe(missing);
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("a case variant path → normalized to the same workspace directory (existsSync hits)", () => {
    const project = mkdirp(path.join(tmpRoot, "case-proj"));
    const ws = path.join(project, "SUB");
    mkdirp(ws);
    const result = resolveChatScanRoot(
      project,
      [{ id: "d1", type: "local", path: path.join(project, "sub") }],
      "d1",
    );
    expect(result).toBe(path.join(project, "sub"));
    expect(warnSpy).not.toHaveBeenCalled();
  });

  it("a workspace whose ancestors carry global markers (HOME-like) → still scan only the workspace, reading no ancestor directory", () => {
        // Boundary semantics (user decision): the workspace is the unified boundary for resource injection and file execution —
        // even when the ancestor chain holds markers such as .claude/AGENTS.md, nothing may reach outside the workspace.
    const parent = mkdirp(path.join(tmpRoot, "parent-with-markers"));
    fs.mkdirSync(path.join(parent, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(parent, "AGENTS.md"), "# parent");
    const projectA = mkdirp(path.join(tmpRoot, "proj-a"));
    const ws = mkdirp(path.join(parent, "work", "pkg"));

    expect(resolveChatScanRoot(projectA, [{ id: "d1", type: "local", path: ws }], "d1"))
      .toBe(path.resolve(ws));
  });
});

describe("resolveSessionScanRoot (read surface shares its source with chat)", () => {
  let tmpRoot: string;
  let warnSpy: ReturnType<typeof vi.spyOn>;

  function mkdirp(p: string): string {
    fs.mkdirSync(p, { recursive: true });
    return p;
  }

  beforeEach(() => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-sess-scanroot-"));
    warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
  });

  afterEach(() => {
    warnSpy.mockRestore();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("computed live from the persisted workspaces + active_workspace_id: when the active directory differs from project_path it wins", () => {
    const projectA = mkdirp(path.join(tmpRoot, "proj-a"));
    const ws = mkdirp(path.join(tmpRoot, "proj-b", "pkg"));
    expect(
      resolveSessionScanRoot({
        project_path: projectA,
        workspaces: JSON.stringify([{ id: "d1", type: "local", path: ws }]),
        active_workspace_id: "d1",
      }),
    ).toBe(path.resolve(ws));
  });

  it("the create-time shape (project_path only, no device binding) → fall back to project_path", () => {
    expect(resolveSessionScanRoot({ project_path: path.join(tmpRoot, "proj-a") }))
      .toBe(path.join(tmpRoot, "proj-a"));
  });

  it("corrupt devices JSON → treated as no devices, falling back to project_path (no throw)", () => {
    const projectA = mkdirp(path.join(tmpRoot, "proj-a"));
    expect(
      resolveSessionScanRoot({
        project_path: projectA,
        devices: "{broken json",
        current_device_id: "d1",
      }),
    ).toBe(projectA);
  });

  it("no session row / an empty row → null (standalone workspace, no project-level scan)", () => {
    expect(resolveSessionScanRoot(undefined)).toBeNull();
    expect(resolveSessionScanRoot(null)).toBeNull();
    expect(resolveSessionScanRoot({})).toBeNull();
  });
});

const TEST_OWNER = "session-helper-user";

describe("collectChatResources resource list and new-engine shapes", () => {
  let dataRoot: string;
  let projectDir: string;

  beforeEach(async () => {
    dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-sub-inject-"));
    projectDir = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-sub-proj-"));
    vi.stubEnv("ANYWHERE_PRODUCT_DATA_ROOT", dataRoot);
    vi.stubEnv("ANYWHERE_GLOBAL_HOME", dataRoot);
    vi.stubEnv("HOME", dataRoot); vi.stubEnv("USERPROFILE", dataRoot);
    // These resource tests exercise browser MCP assembly; provide the same dedicated bridge
    // credentials that the production desktop bridge injects, without inheriting a developer shell's values.
    vi.stubEnv("ANYWHERE_DESKTOP_BROWSER_BRIDGE", "http://127.0.0.1:1");
    vi.stubEnv("ANYWHERE_DESKTOP_BROWSER_TOKEN", "session-helpers-browser-fixture");
    vi.doMock("../services/device-runtime-client", () => ({
      connectProductDevice: (deviceId: string, owner: string, root: string, intent: { authorizationContextId: string }) => {
        expect(owner).toBe(TEST_OWNER);
        return resourceDeviceFixture({ deviceId, ownerUserId: owner, root, home: dataRoot, authorizationContextId: intent.authorizationContextId });
      },
    }));
    vi.resetModules();
    const { getDb } = await import("../db");
    getDb(path.join(dataRoot, "product.db"));
  });

  afterEach(async () => {
    await closeResourceDeviceFixtures();
    const { closeDb } = await import("../db");
    closeDb();
    vi.unstubAllEnvs();
    vi.resetModules();
    fs.rmSync(dataRoot, { recursive: true, force: true });
    fs.rmSync(projectDir, { recursive: true, force: true });
  });

  it("global defaults and explicit disables never bypass builders through repository discovery; same-named repository definitions still apply", async () => {
    const write = (file: string, content: string) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); };
    for (const [directory, name] of [[".agents", "agents"], [".cursor", "cursor"], [".claude", "claude"]]) {
      write(path.join(dataRoot, directory, "agents", `${name}-worker.md`), `---\nname: ${name}-worker\ndescription: Global ${name} worker\n---\nGlobal ${name} instructions`);
      write(path.join(dataRoot, directory, "skills", `${name}-guide`, "SKILL.md"), `---\nname: ${name}-guide\ndescription: Global ${name} guide\n---\nGlobal guide`);
      write(path.join(dataRoot, directory, "rules", `${name}-rule.md`), `Global ${name} rule`);
      write(path.join(dataRoot, directory === ".claude" ? ".claude.json" : `${directory}/mcp.json`), JSON.stringify({ mcpServers: { [`${name}-mcp`]: { url: `https://${name}.example/mcp` } } }));
    }
    const { setResourceEnabled } = await import("../services/resource-paths");
    setResourceEnabled("subagents", "discovered:agents/agents-worker", false);
    setResourceEnabled("skills", "discovered:agents/agents-guide", false);
    setResourceEnabled("mcps", "discovered:agents/agents-mcp", false);
    setResourceEnabled("rules", "discovered:~/.agents/rules/agents-rule.md", false);
    const { collectChatResources, globalRulesAll } = await import("./_sessionHelpers");
    const { scanProjectResources, scanGlobalProjectResources } = await import("../services/project-resources");
    const emptyRepository = await scanProjectResources(projectDir, "local", TEST_OWNER);
    expect(emptyRepository.subagents).toEqual([]); expect(emptyRepository.globalRules).toEqual([]);
    expect(emptyRepository.skills).toEqual([]); expect(emptyRepository.mcps).toEqual([]);
    expect(scanGlobalProjectResources().subagents.map(item => item.name)).toContain("claude-worker");
    expect(scanGlobalProjectResources().globalRules.join("\n")).toContain("Global agents rule");
    const withoutRepository = await collectChatResources(projectDir, TEST_OWNER);
    for (const prefix of ["agents", "cursor", "claude"]) {
      expect(withoutRepository.subagents.some(item => item.name === `${prefix}-worker`)).toBe(false);
      expect(withoutRepository.skills.some(item => item.name === `${prefix}-guide`)).toBe(false);
      expect(withoutRepository.mcps.some(item => item.name === `${prefix}-mcp`)).toBe(false);
    }
    expect(globalRulesAll()).toEqual([]);
    setResourceEnabled("subagents", "discovered:claude/claude-worker", false);
    setResourceEnabled("skills", "discovered:claude/claude-guide", false);
    setResourceEnabled("mcps", "discovered:claude/claude-mcp", false);
    write(path.join(projectDir, ".agents/agents/claude-worker.md"), "---\nname: claude-worker\ndescription: Repository worker\n---\nRepository instructions");
    write(path.join(projectDir, ".agents/skills/claude-guide/SKILL.md"), "---\nname: claude-guide\ndescription: Repository guide\n---\nRepository guide");
    write(path.join(projectDir, ".agents", "mcp.json"), JSON.stringify({ mcpServers: { "claude-mcp": { url: "https://repository.example/mcp" } } }));
    const repository = await scanProjectResources(projectDir, "local", TEST_OWNER);
    expect(repository.subagents).toHaveLength(1); expect(repository.subagents[0].description).toBe("Repository worker");
    const withRepository = await collectChatResources(projectDir, TEST_OWNER);
    expect(withRepository.subagents).toContainEqual(expect.objectContaining({ name: "claude-worker", description: "Repository worker", system_prompt: "Repository instructions" }));
    expect(withRepository.skills).toContainEqual(expect.objectContaining({ name: "claude-guide", description: "Repository guide" }));
    expect(withRepository.mcps).toContainEqual(expect.objectContaining({ name: "claude-mcp", url: "https://repository.example/mcp" }));
    expect(withRepository.subagents.some(item => item.name === "agents-worker")).toBe(false);
    expect(withRepository.subagents.some(item => item.name === "cursor-worker")).toBe(false);
  });

  it("the skill list carries name plus device location (the engine needs {name, device, path} and verifies the device is in the list)", async () => {
    const skillDir = path.join(projectDir, ".agents", "skills", "project-guide");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
            "---\nname: project-guide\ndescription: Project guide\n---\nGuide body\n",
    );

    const { collectChatResources } = await import("./_sessionHelpers");
    const { setResourceEnabled } = await import("../services/resource-paths");
    const globalSkillDir = path.join(dataRoot, "skills", "project-guide");
    fs.mkdirSync(globalSkillDir, { recursive: true });
    fs.writeFileSync(path.join(globalSkillDir, "SKILL.md"), "---\nname: project-guide\ndescription: Disabled global guide\n---\nGlobal body");
    fs.writeFileSync(path.join(dataRoot, "mcp.json"), JSON.stringify({ mcpServers: { shared: { url: "https://global.example/mcp" } } }));
    fs.writeFileSync(path.join(projectDir, ".agents", "mcp.json"), JSON.stringify({ mcpServers: { shared: { url: "https://repository.example/mcp" } } }));
    fs.mkdirSync(path.join(dataRoot, "rules"), { recursive: true });
    fs.writeFileSync(path.join(dataRoot, "rules", "shared.md"), "Disabled global rule");
    fs.mkdirSync(path.join(projectDir, ".agents", "rules"), { recursive: true });
    fs.writeFileSync(path.join(projectDir, ".agents", "rules", "shared.md"), "Repository rule");
    setResourceEnabled("skills", "product/project-guide", false);
    setResourceEnabled("mcps", "product/shared", false);
    setResourceEnabled("rules", "product/shared", false);
    // Legacy project switch records are ignored; repository resources cannot be disabled.
    const legacyKey = `project/${[TEST_OWNER, "local", projectDir, ".agents/skills/project-guide/SKILL.md", "project-guide"].map(encodeURIComponent).join("/")}`;
    setResourceEnabled("skills", legacyKey, false);
    const bundle = await collectChatResources(projectDir, TEST_OWNER);

    expect(bundle.mcps).toContainEqual(expect.objectContaining({ name: "shared", url: "https://repository.example/mcp" }));
    const { globalRulesAll } = await import("./_sessionHelpers");
    const { scanProjectResources } = await import("../services/project-resources");
    expect(globalRulesAll().join("\n")).not.toContain("Disabled global rule");
    expect((await scanProjectResources(projectDir, "local", TEST_OWNER)).rules.join("\n")).toContain("Repository rule");
    expect(bundle.skills).toContainEqual({
      name: "project-guide",
            description: "Project guide",
      deviceId: "local",
      path: skillDir,
    });
  });

  it("subagent: name references expand into the engine definition, description passes through verbatim, and no legacy protocol field is delivered", async () => {
    const skillDir = path.join(projectDir, ".agents", "skills", "project-guide");
    fs.mkdirSync(skillDir, { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, "SKILL.md"),
            "---\nname: project-guide\ndescription: Project guide\n---\nGuide body\n",
    );
    fs.writeFileSync(
      path.join(projectDir, ".agents", "mcp.json"),
      JSON.stringify({
        mcpServers: {
          project_api: {
            type: "http",
            url: "https://mcp.example/api",
            headers: { Authorization: "Bearer test" },
          },
        },
      }),
    );
    const agentsDir = path.join(projectDir, ".agents", "agents");
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentsDir, "project-worker.md"),
      `---
name: project-worker
description: project worker
skills:
  - project-guide
  - missing-skill
limit_config:
  max_iters: 9
---
Project worker body.
`,
    );

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { collectChatResources } = await import("./_sessionHelpers");
      const bundle = await collectChatResources(projectDir, TEST_OWNER);
      const worker = bundle.subagents.find((item) => item.name === "project-worker")!;

            // Skills: {name, device, path}, with the name looked up back by location (engine list items need name).
      expect(worker.skills).toEqual([
                { name: "project-guide", description: "Project guide", device: "local", path: skillDir },
      ]);
            // budget comes from the legacy limit_config.max_iters (the new engine has only max_steps).
      expect(worker.budget).toEqual({ max_steps: 9 });
            // description is required by the engine (CF-11) and passes through verbatim.
            expect(worker.description).toBe("project worker");
            // No legacy protocol field is delivered at all (unknown keys are an immediate INVALID_CONFIG).
      // `mcps` is absent HERE because the service selection is computed later, in buildEngineRequestConfig, against the
      // session's final services (TL-38); `disabled_tools` is removed outright (TL-37).
      for (const legacy of ["mcps", "hooks", "context_config", "limit_config", "disabled_tools"]) {
        expect(worker).not.toHaveProperty(legacy);
      }
            // Diagnostics for missing references still come from the parser as warnings.
      expect(warnSpy.mock.calls.map((call: unknown[]) => String(call[0]))).toEqual(expect.arrayContaining([
        expect.stringContaining("missing-skill"),
      ]));
    } finally {
      warnSpy.mockRestore();
    }
  });

  it("the current subagent permission paths and description survive real resource scanning and config assembly", async () => {
    const agentsDir = path.join(projectDir, ".agents", "agents");
    fs.mkdirSync(agentsDir, { recursive: true });
        fs.writeFileSync(path.join(agentsDir, "restricted.md"), "---\nname: restricted\ndescription: Restricted task\npermission:\n  description: Restrict to safe directories\n  paths:\n    write:\n      allow: [/safe]\n      deny: [/private]\n    read:\n      deny: [/private]\n  rules:\n    - tools: Bash\n      decision: deny\n      match:\n        command_contains: rm\n---\nRun the task.\n");
    vi.doMock("../services/engine/seal", () => ({ sealSecret: async () => ({ $enc: "fixture" }) }));
    try {
      const { collectChatResources, buildEngineRequestConfig } = await import("./_sessionHelpers");
      const config = await buildEngineRequestConfig({ agentName: "m", agentLabel: "M", systemPrompt: "s", modelConfig: { model: "m", api_key: "fixture" }, resources: await collectChatResources(projectDir, TEST_OWNER) });
            expect((config.subagents as Array<Record<string, unknown>>).find((item) => item.name === "restricted")?.permission).toEqual({ description: "Restrict to safe directories", paths: { write: { allow: ["/safe"], deny: ["/private"] }, read: { deny: ["/private"] } }, rules: [{ tools: "Bash", decision: "deny", match: { command_contains: "rm" } }] });
    } finally { vi.doUnmock("../services/engine/seal"); }
  });

  it("keeps only Worker as a built-in and preserves project definitions", async () => {
    const { builtinSubagentsDir } = await import("../services/resource-paths");
    const { ensureBuiltinSubagentsMaterialized, listSubagentsForUi } = await import("../services/subagents-service");
    const retired = ["code-reviewer", "explore", "generalPurpose", "reviewer"];
    const builtinDir = builtinSubagentsDir();
    fs.mkdirSync(builtinDir, { recursive: true });
    for (const name of retired) {
      fs.writeFileSync(path.join(builtinDir, `${name}.md`), `---\nname: ${name}\ndescription: Retired built-in\n---\nOld instructions.\n`);
    }

    const { pruned } = ensureBuiltinSubagentsMaterialized();
    expect(pruned.sort()).toEqual(retired);
    const builtins = listSubagentsForUi().filter(item => item.source === "builtin");
    expect(builtins.map(({ state_key, label, permission_policy, enabled, editable }) => ({ state_key, label, permission_policy, enabled, editable }))).toEqual([
      { state_key: "builtin/worker", label: "Worker", permission_policy: "inherit", enabled: true, editable: false },
    ]);
    const agentsDir = path.join(projectDir, ".agents", "agents");
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.writeFileSync(
      path.join(agentsDir, "proj-writer.md"),
            "---\nname: proj-writer\ndescription: Project writer\nskills: []\n---\nYou are a project writer.\n",
    );

    const { collectChatResources } = await import("./_sessionHelpers");
    const bundle = await collectChatResources(projectDir, TEST_OWNER);
    const byName = Object.fromEntries(bundle.subagents.map((item) => [item.name, item]));

    expect(bundle.subagents.map(item => item.name).sort()).toEqual(["proj-writer", "worker"]);
    expect(byName.worker?.label).toBe("Worker");
    expect(byName.worker).not.toHaveProperty("permission");
    expect(byName["proj-writer"]).toMatchObject({
            system_prompt: "You are a project writer.",
    });
        // No label written → the definition name is the fallback (the engine frontend needs a name).
    expect(byName["proj-writer"]?.label).toBe("proj-writer");
        // An explicit empty skill list remains explicit on the wire, so it cannot be confused with inheritance.
    expect(byName["proj-writer"]?.skills).toEqual([]);
  });
});
