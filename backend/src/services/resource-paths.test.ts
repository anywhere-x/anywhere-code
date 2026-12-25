import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
const root = vi.hoisted(() => ({ path: "" }));
vi.mock("../config", () => ({ globalHome: () => root.path, productConfig: { get dataRoot() { return root.path; } } }));
import { discoveredResourceDefault, isResourceEnabled, setResourceEnabled } from "./resource-paths";
afterEach(() => { if (root.path) fs.rmSync(root.path, { recursive: true, force: true }); });
describe("global resource source defaults", () => {
  it("recognizes complete .agents segments on both platforms and never name lookalikes", () => {
    for (const value of ["/home/user/.agents/skills/guide", "C:\\Users\\user\\.agents\\agents\\worker.md"]) expect(discoveredResourceDefault(value)).toBe(true);
    for (const value of ["/home/user/.agents-backup/skills", "/home/user/agents/skills", "/home/user/.claude/agents", "/home/user/.cursor/rules"]) expect(discoveredResourceDefault(value)).toBe(false);
  });
  it("applies source defaults to all four kinds and explicit choices override either default", () => {
    root.path = fs.mkdtempSync(path.join(os.tmpdir(), "resource-state-"));
    for (const kind of ["rules", "skills", "mcps", "subagents"] as const) {
      const convention = "discovered:agents/sample", other = "discovered:claude/sample";
      expect(isResourceEnabled(kind, convention, discoveredResourceDefault("/home/.agents/source"))).toBe(true);
      expect(isResourceEnabled(kind, other, discoveredResourceDefault("/home/.claude/source"))).toBe(false);
      expect(isResourceEnabled(kind, "product/sample")).toBe(true);
      setResourceEnabled(kind, convention, false); setResourceEnabled(kind, other, true);
      expect(isResourceEnabled(kind, convention, true)).toBe(false);
      expect(isResourceEnabled(kind, other, false)).toBe(true);
      setResourceEnabled(kind, "product/sample", false); expect(isResourceEnabled(kind, "product/sample")).toBe(false);
    }
  });
});
