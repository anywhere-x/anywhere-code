/**Permission mapping unit tests (product permission group → the new engine's permission section):
  * - `resolveEnginePermission`: the 8 built-in groups deliver only `preset` (the engine preset table expands the semantics),
  *   while a custom group name must spell out presence/attitude/paths.write.allow/description;
  *   device directory selections retain their device identity and never generate Bash allow rules;
  *   changing baseline paths carries its own description (otherwise the engine rejects it as INVALID_CONFIG);
 * No suggested-rule storage is consulted; explicit current rules are preserved verbatim.
 */

import { describe, it, expect } from "vitest";
import {
  resolveEnginePermission,
} from "./_sessionHelpers";
describe("resolveEnginePermission: built-in groups deliver only a preset", () => {
  it("all 8 built-in group names are legal presets and carry no paths/description", () => {
    for (const preset of [
      "readonly", "readonly_deny", "workspace_default", "workspace_auto",
      "full_ask", "full_auto", "full_access", "full_access_auto",
    ]) {
      const payload = resolveEnginePermission(preset);
      expect(payload).toEqual({ preset });
    }
  });

  it("no permission declared → workspace_default (the engine default is the same value; delivering it explicitly eases layering rules)", () => {
    expect(resolveEnginePermission(undefined)).toEqual({ preset: "workspace_default" });
  });

  it("an unknown preset is rejected explicitly, while the product display name passes through independently", () => {
    for (const value of ["audit_group", { preset: "audit_group", name: "Audit", presence: "attended", attitude: "cautious", paths: { write: { allow: [] } }, description: "Audit permission" }]) {
      expect(() => resolveEnginePermission(value)).toThrow(/preset/);
    }
    const custom = { name: "  Audit mode  ", presence: "attended", attitude: "cautious", paths: { write: { allow: [] }, read: { deny: [] } }, description: "Audit permission" };
    expect(resolveEnginePermission(custom)).toMatchObject(custom);
    expect(resolveEnginePermission(custom)).not.toHaveProperty("preset");
    expect(resolveEnginePermission({ preset: "readonly", name: "Full-disk mode" })).toEqual({ preset: "readonly", name: "Full-disk mode" });
    expect(() => resolveEnginePermission({ name: 12, preset: "readonly" })).toThrow(/name/);
    expect(() => resolveEnginePermission({ name: "no valid structure" })).toThrow(/presence/);
  });
});

describe("resolveEnginePermission: rules and tightened paths", () => {
  it("directory choices form separate complete paths for each device", () => {
    const payload = resolveEnginePermission("workspace_default", {
      a: { write: ["downloads", "/data/projects"], deny: ["documents"] },
      b: { write: ["desktop"], deny: [] },
    });
    expect(payload.device_paths).toEqual({
      a: { write: { allow: ["{workspace}", "{tmp}", "{downloads}", "/data/projects"], deny: ["{documents}"] }, read: { deny: ["{documents}"] } },
      b: { write: { allow: ["{workspace}", "{tmp}", "{desktop}"], deny: [] }, read: { deny: [] } },
    });
    expect(payload).not.toHaveProperty("rules");
    expect(payload).not.toHaveProperty("paths");
  });

  it("preserves a complete incoming device scope without widening it with saved directory choices", () => {
    const scope = { write: { allow: ["/selected"], deny: ["/private"] }, read: { deny: ["/private"] } };
    const payload = resolveEnginePermission({ preset: "workspace_default", description: "Selected scope", device_paths: { a: scope } }, { a: { write: ["downloads"], deny: ["documents"] } });
    expect(payload.device_paths).toEqual({ a: { write: { allow: ["/selected"], deny: ["/private", "{documents}"] }, read: { deny: ["/private", "{documents}"] } } });
    expect(() => resolveEnginePermission({ preset: "workspace_default", device_paths: { a: { write: { allow: [] } } } })).toThrow(/complete/);
  });

  it("an explicit request write scope is not widened by saved extra directories", () => {
    const permission = resolveEnginePermission({ preset: "workspace_default", description: "Safe path only", paths: { write: { allow: ["/safe"] } } }, { a: { write: ["downloads"], deny: [] } });
    expect(permission.device_paths).toMatchObject({ a: { write: { allow: ["/safe"] } } });
  });

  it("the session-level current paths deny set is unioned in", () => {
    const payload = resolveEnginePermission(
        { preset: "workspace_default", description: "Restricted paths", paths: { write: { deny: ["/tmp/x"] }, read: { deny: ["/tmp/y"] } } },
    );
    expect(payload.paths).toEqual({
      write: { deny: ["/tmp/x"] },
      read: { deny: ["/tmp/y"] },
    });
  });

  it("no paths when the user customized nothing (exactly the built-in group semantics)", () => {
    const payload = resolveEnginePermission("full_access");
    expect(payload).not.toHaveProperty("paths");
    expect(payload).not.toHaveProperty("description");
  });

  it("current rules are kept verbatim while the old request vocabulary is rejected explicitly", () => {
    const rule = { tools: "Bash", decision: "deny", match: { command_contains: "rm -rf" }, agents: "*", reason: "keep the restriction" };
    expect(resolveEnginePermission({ preset: "workspace_default", rules: [rule] }).rules).toEqual([rule]);
    expect(() => resolveEnginePermission({ preset: "workspace_default", rules: [{ tool: "Bash", pattern: "rm -rf *", decision: "denied" }] })).toThrow(/accepts only the current/);
    expect(() => resolveEnginePermission({ rules: [{ tools: "Bash", decision: "trusted" }] })).toThrow(/accepts only the current/);
  });
});
