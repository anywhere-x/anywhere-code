/**
  * Built-in subagent materialization: in-package seeds → overwrite sync into the data root.
 */
import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// Materialization does not use project discovery or the engine/Device SDK.
vi.mock("./product-config", () => ({ createSubagentResourceResolver: vi.fn() }));

describe("ensureBuiltinSubagentsMaterialized", () => {
  let dataRoot: string;
  let seedRoot: string;

  beforeEach(() => {
    dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-builtin-sub-mat-"));
    seedRoot = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-builtin-sub-seed-"));
    vi.stubEnv("ANYWHERE_PRODUCT_DATA_ROOT", dataRoot);
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    fs.rmSync(dataRoot, { recursive: true, force: true });
    fs.rmSync(seedRoot, { recursive: true, force: true });
  });

  async function loadWithSeed(): Promise<{
    ensureBuiltinSubagentsMaterialized: () => { synced: string[]; pruned: string[] };
  }> {
    vi.doMock("./resource-paths", async () => {
      const actual = await vi.importActual<typeof import("./resource-paths")>("./resource-paths");
      return {
        ...actual,
        packagedBuiltinSubagentsDir: () => seedRoot,
        builtinSubagentsDir: () => path.join(dataRoot, "builtin-subagents"),
        productResourceRoot: () => dataRoot,
      };
    });
    return import("./subagents-service");
  }

  it("overwrite-syncs the seed Markdown into the data root and prunes withdrawn items", async () => {
    fs.writeFileSync(
      path.join(seedRoot, "keep-agent.md"),
            "---\nname: keep-agent\ndescription: keep\n---\nBody\n",
    );

    const destRoot = path.join(dataRoot, "builtin-subagents");
    fs.mkdirSync(destRoot, { recursive: true });
    fs.writeFileSync(
      path.join(destRoot, "orphan-agent.md"),
            "---\nname: orphan-agent\ndescription: old\n---\nOld\n",
    );

    const { ensureBuiltinSubagentsMaterialized } = await loadWithSeed();
    const result = ensureBuiltinSubagentsMaterialized();

    expect(result.synced).toEqual(["keep-agent"]);
    expect(result.pruned).toEqual(["orphan-agent"]);
    expect(fs.existsSync(path.join(destRoot, "keep-agent.md"))).toBe(true);
    expect(fs.existsSync(path.join(destRoot, "orphan-agent.md"))).toBe(false);

        fs.writeFileSync(path.join(destRoot, "keep-agent.md"), "dirtied content\n");
    const again = ensureBuiltinSubagentsMaterialized();
    expect(again.synced).toEqual(["keep-agent"]);
    expect(fs.readFileSync(path.join(destRoot, "keep-agent.md"), "utf-8")).toContain("name: keep-agent");
  });

  it("keeps unchanged Markdown untouched and detects same-mtime updates and missing files", async () => {
    const source = path.join(seedRoot, "agent.md");
    fs.writeFileSync(source, "AAAA");
    const { ensureBuiltinSubagentsMaterialized } = await loadWithSeed();
    expect(ensureBuiltinSubagentsMaterialized()).toEqual({ synced: ["agent"], pruned: [] });
    const target = path.join(dataRoot, "builtin-subagents", "agent.md");
    const fixed = new Date("2001-01-01T00:00:00Z");
    fs.utimesSync(target, fixed, fixed);
    const original = fs.statSync(target);
    expect(ensureBuiltinSubagentsMaterialized()).toEqual({ synced: [], pruned: [] });
    expect(fs.statSync(target).mtimeMs).toBe(original.mtimeMs);
    expect(fs.statSync(target).ino).toBe(original.ino);
    fs.writeFileSync(source, "BBBB");
    fs.utimesSync(source, fixed, fixed);
    expect(ensureBuiltinSubagentsMaterialized().synced).toEqual(["agent"]);
    expect(fs.readFileSync(target, "utf8")).toBe("BBBB");
    fs.rmSync(target);
    expect(ensureBuiltinSubagentsMaterialized().synced).toEqual(["agent"]);
    expect(fs.readFileSync(target, "utf8")).toBe("BBBB");
  });

  it("removes stale non-Markdown entries inside the exclusively owned builtin directory", async () => {
    fs.writeFileSync(path.join(seedRoot, "agent.md"), "agent");
    fs.writeFileSync(path.join(seedRoot, "not-an-agent.txt"), "ignored seed");
    const destRoot = path.join(dataRoot, "builtin-subagents");
    fs.mkdirSync(path.join(destRoot, "old-assets"), { recursive: true });
    fs.writeFileSync(path.join(destRoot, "old-assets", "old.txt"), "old");
    const { ensureBuiltinSubagentsMaterialized } = await loadWithSeed();
    expect(ensureBuiltinSubagentsMaterialized()).toEqual({ synced: ["agent"], pruned: ["old-assets"] });
    expect(fs.readdirSync(destRoot)).toEqual(["agent.md"]);
  });

  it("warns only and returns an empty result when the seeds are missing", async () => {
    fs.rmSync(seedRoot, { recursive: true, force: true });
    const { ensureBuiltinSubagentsMaterialized } = await loadWithSeed();
    const result = ensureBuiltinSubagentsMaterialized();
    expect(result).toEqual({ synced: [], pruned: [] });
  });
});
