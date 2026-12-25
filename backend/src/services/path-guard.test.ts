/**Path-traversal protection unit tests: the name whitelist and resolve checks of uploadSkill / deleteRule. */

import fs from "fs";
import os from "os";
import path from "path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

describe("resource service path-traversal protection", () => {
  let dataRoot: string;

  beforeEach(() => {
    dataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-path-guard-"));
    vi.stubEnv("ANYWHERE_PRODUCT_DATA_ROOT", dataRoot);
        // config / resource-paths resolve dataRoot on first import; reset the modules before loading.
    vi.resetModules();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.resetModules();
    fs.rmSync(dataRoot, { recursive: true, force: true });
  });

  async function loadServices(): Promise<typeof import("./skills-service") & typeof import("./rules-service")> {
    const skills = await import("./skills-service");
    const rules = await import("./rules-service");
    return { ...skills, ...rules } as typeof skills & typeof rules;
  }

  describe("uploadSkill", () => {
    it("a malicious name (../ traversal) is rejected without touching files outside skillsDir", async () => {
      const outside = path.join(dataRoot, "outside-secret.txt");
      fs.writeFileSync(outside, "keep");
            // Build a victim directory for the traversal delete to aim at.
      const victimDir = path.join(path.dirname(dataRoot), "anywhere-victim-dir");
      fs.mkdirSync(victimDir, { recursive: true });
      fs.writeFileSync(path.join(victimDir, "SKILL.md"), "x");

      const { uploadSkill } = await loadServices();
      const item = await uploadSkill("../../anywhere-victim-dir", Buffer.from("---\nname: safe\ndescription: safe\n---\n# hi\n"), "a.md");
            // The landing path must stay inside skillsDir (the traversal segment is cleaned).
      expect(item.location.path.startsWith(path.resolve(dataRoot, "skills") + path.sep)).toBe(true);
      expect(fs.existsSync(path.join(victimDir, "SKILL.md"))).toBe(true);
      fs.rmSync(victimDir, { recursive: true, force: true });
      expect(fs.existsSync(outside)).toBe(true);
    });

    it("an absolute-path name is cleaned into a safe directory name inside skillsDir", async () => {
      const { uploadSkill, listSkills } = await loadServices();
      const item = await uploadSkill("/etc/passwd", Buffer.from("---\nname: pwn\ndescription: d\n---\n"), "a.md");
      const resolved = path.resolve(item.location.path);
      const skillsRoot = path.resolve(dataRoot, "skills");
      expect(resolved.startsWith(skillsRoot + path.sep)).toBe(true);
      expect(listSkills().length).toBeGreaterThan(0);
    });
  });

  describe("deleteRule", () => {
    it("a malicious name (../ traversal) deletes no file outside rulesDir", async () => {
      const { upsertRule, deleteRule } = await loadServices();
      upsertRule("normal-rule", "content");
      const outside = path.join(dataRoot, "outside-rule.md");
      fs.writeFileSync(outside, "keep");
      fs.rmSync(path.join(dataRoot, "rules", "normal-rule.md"));

            // A traversal name: cleaned it points at a nonexistent safe path → 404, never touching external files.
      let caught: (Error & { status?: number }) | null = null;
      try {
        deleteRule("../../outside-rule");
      } catch (e) {
        caught = e as Error & { status?: number };
      }
      expect(caught?.status).toBe(404);
      expect(fs.existsSync(outside)).toBe(true);
    });

    it("deletes a normal self-managed rule", async () => {
      const { upsertRule, deleteRule, listOurRules } = await loadServices();
      upsertRule("safe-rule", "hello");
      expect(listOurRules().map((r) => r.name)).toContain("safe-rule");
      expect(() => deleteRule("safe-rule")).not.toThrow();
      expect(listOurRules().map((r) => r.name)).not.toContain("safe-rule");
    });
  });
});
