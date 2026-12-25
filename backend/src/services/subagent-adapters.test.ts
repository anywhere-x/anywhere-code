import { describe, expect, it } from "vitest";

import {
  parseSubagentMarkdown,
  serializeAnywhereSubagent,
  toEnginePayload,
} from "./subagents/adapters";

const ANYWHERE_FULL = `---
name: code-reviewer
label: Code review
description: Review code changes
tools:
  - Read
  - Grep
permission:
  paths:
    write:
      allow: ["{tmp}"]
  description: Read-only path restriction; approval behavior inherits the main agent
skills:
  - review-guidelines
model_config:
  model: test
limit_config:
  max_iters: 12
---

You are a code-review subagent.
`;

const CURSOR_SAMPLE = `---
name: security-auditor
description: Security specialist.
model: inherit
readonly: true
is_background: false
---

Review for security issues.
`;

const CLAUDE_SAMPLE = `---
name: planner
description: Plan the work
hooks:
  - name: ignored
    type: async
    url: https://ignored.example/hook
    events:
      - reply_end
context_config:
  trigger_ratio: 0.6
limit_config:
  max_iters: 5
tools:
  - Read
  - Bash
permissionMode: acceptEdits
skills:
  - review-guidelines
isolation: worktree
---

You plan work.
`;

describe("parseSubagentMarkdown", () => {
  it("diagnostics for a malformed model definition do not echo the YAML credential body", () => {
        const parsed = parseSubagentMarkdown({ raw: "---\nname: secret-worker\ndescription: worker\nmodel_config:\n  api_key: [secret-yaml-fixture\n---\nRun the task.\n", sourceKind: "anywhere" });
    expect(parsed.definition).toBeUndefined();
    expect(parsed.diagnostics[0].code).toBe("invalid_frontmatter");
    expect(JSON.stringify(parsed.diagnostics)).not.toContain("secret-yaml-fixture");
  });

  it.each(["preset: read_only", "presence: unattended", "attitude: proceed"])("an inexpressible subagent permission %s gets an explicit diagnostic", (field) => {
        const parsed = parseSubagentMarkdown({ raw: `---\nname: worker\ndescription: worker\npermission:\n  ${field}\n---\nRun the task.\n`, sourceKind: "anywhere" });
    expect(parsed.definition).toBeDefined();
            expect(() => toEnginePayload(parsed.definition!, { resolveSkill: () => undefined })).toThrow(/Unsupported/);
            expect(parsed.diagnostics).toContainEqual(expect.objectContaining({ field: "permission", code: "invalid_field", message: expect.stringContaining("Unsupported") }));
  });

  it("a legal subagent permission preset: expansion semantics stay with the engine and the product side only validates the shape", () => {
        const parsed = parseSubagentMarkdown({ raw: "---\nname: worker\ndescription: worker\npermission:\n  preset: readonly\n  description: read-only narrowing\n---\nRun the task.\n", sourceKind: "anywhere" });
    expect(parsed.definition).toBeDefined();
    expect(() => toEnginePayload(parsed.definition!, { resolveSkill: () => undefined })).not.toThrow();
    expect(parsed.definition!.permission).toMatchObject({ preset: "readonly" });
  });

  it.each([
    ["[search]", ["search"]], ["[]", []], ["$inherit", undefined], ["null", undefined],
  ] as const)("keeps the documented mcps: %s selection through a Markdown round trip", (value, expected) => {
    const parsed = parseSubagentMarkdown({ raw: `---\nname: worker\ndescription: worker\nmcps: ${value}\n---\nRun the task.\n`, sourceKind: "anywhere" });
    expect(parsed.diagnostics).toEqual([]);
    const restored = parseSubagentMarkdown({ raw: serializeAnywhereSubagent(parsed.definition!), sourceKind: "anywhere" });
    expect(restored.diagnostics).toEqual([]);
    const payload = toEnginePayload(restored.definition!, { resolveSkill: () => undefined });
    if (expected === undefined) expect(payload).not.toHaveProperty("mcps");
    else expect(payload.mcps).toEqual(expected);
  });

  it.each(["context_config", "hooks"])("a legacy Markdown field %s gets an explicit diagnostic and never counts as a valid definition", (field) => {
        const parsed = parseSubagentMarkdown({ raw: `---\nname: worker\ndescription: worker\n${field}: []\n---\nRun the task.\n`, sourceKind: "anywhere" });
    expect(parsed.definition).toBeUndefined();
        expect(parsed.diagnostics).toContainEqual(expect.objectContaining({ code: "unsupported_field", field, message: expect.stringContaining("does not support") }));
  });

  it("round-trips every anywhere field and keeps the current tool and skill declarations", () => {
    const parsed = parseSubagentMarkdown({
      raw: ANYWHERE_FULL,
      sourceKind: "anywhere",
      sourcePath: "builtin-subagents/code-reviewer.md",
    });
    expect(parsed.definition).toMatchObject({
      name: "code-reviewer",
            description: "Review code changes",
            system_prompt: "You are a code-review subagent.",
            label: "Code review",
      tools: ["Read", "Grep"],
      skills: ["review-guidelines"],
            permission: { paths: { write: { allow: ["{tmp}"] } }, description: "Read-only path restriction; approval behavior inherits the main agent" },
      model_config: { model: "test" },
      limit_config: { max_iters: 12 },
    });
    expect(parsed.diagnostics).toEqual([]);
    expect(Object.prototype.hasOwnProperty.call(parsed.definition, "tools")).toBe(true);

    const inheritOnly = parseSubagentMarkdown({
      raw: `---
name: generalPurpose
description: general task
---

You are a general-purpose subagent.
`,
      sourceKind: "anywhere",
    });
    expect(inheritOnly.definition).toBeDefined();
    expect(Object.prototype.hasOwnProperty.call(inheritOnly.definition, "tools")).toBe(false);
    expect(Object.prototype.hasOwnProperty.call(inheritOnly.definition, "skills")).toBe(false);
    const inheritedPayload = toEnginePayload(inheritOnly.definition!, {
      resolveSkill: () => ({ location: { deviceId: "local", path: "/unused" } }),
    });
    expect(inheritedPayload).not.toHaveProperty("skills");
    expect(inheritedPayload).not.toHaveProperty("mcps");
    expect(inheritedPayload).not.toHaveProperty("hooks");
    expect(inheritedPayload).not.toHaveProperty("context_config");
    expect(inheritedPayload).not.toHaveProperty("limit_config");

    const missing: Array<[string, string, string]> = [];
    const payload = toEnginePayload(parsed.definition!, {
      resolveSkill: (name) => name === "review-guidelines"
        ? { location: { deviceId: "local", path: "/skills/review-guidelines" } }
        : undefined,
      reportMissing: (kind, name, subagentName) => missing.push([kind, name, subagentName]),
    });
    expect(payload.tools).toEqual(["Read", "Grep"]);
    expect(payload.skills).toEqual([
      { location: { deviceId: "local", path: "/skills/review-guidelines" } },
    ]);
    expect(payload.limit_config).toEqual({ max_iters: 12 });
    expect(missing).toEqual([]);
        expect(payload.label).toBe("Code review");
    expect(payload).not.toHaveProperty("presentation");

    const serialized = serializeAnywhereSubagent(parsed.definition!);
        expect(serialized).toContain("label: Code review");
    expect(serialized).not.toContain("context_config:");
    expect(serialized).toContain("limit_config:");
    expect(serialized).not.toContain("hooks:");
    expect(serialized).not.toContain("presentation:");

    const roundTrip = parseSubagentMarkdown({ raw: serialized, sourceKind: "anywhere" });
    expect(roundTrip.definition).toEqual(parsed.definition);
  });

  it("an empty skill list means no skills; a missing reference is only diagnosed and filtered, never delivered as a string", () => {
    const base = {
      name: "resource-test",
            description: "Resource test",
            system_prompt: "Test.",
    };
    const empty = toEnginePayload({ ...base, skills: [] }, {
      resolveSkill: () => undefined,
    });
    expect(empty.skills).toEqual([]);

    const missing: Array<[string, string, string]> = [];
    const filtered = toEnginePayload({
      ...base,
      skills: ["known", "missing", "known"],
    }, {
      resolveSkill: (name) => name === "known"
        ? { location: { deviceId: "dev-1", path: "/skills/known" } }
        : undefined,
      reportMissing: (kind, name, subagentName) => missing.push([kind, name, subagentName]),
    });
    expect(filtered.skills).toEqual([
      { location: { deviceId: "dev-1", path: "/skills/known" } },
    ]);
    expect(filtered.skills?.every((item) => typeof item === "object")).toBe(true);
    expect(missing).toEqual([
      ["skill", "missing", "resource-test"],
    ]);
  });

  it("a Cursor read-only declaration becomes a standard permission, and the source model is ignored silently", () => {
    const parsed = parseSubagentMarkdown({
      raw: CURSOR_SAMPLE,
      sourceKind: "cursor",
      sourcePath: "~/.cursor/agents/security-auditor.md",
    });
    expect(parsed.definition).toEqual({
      name: "security-auditor",
      description: "Security specialist.",
      system_prompt: "Review for security issues.",
            permission: { paths: { write: { allow: ["{tmp}"] } }, description: "Read-only path restriction; approval behavior inherits the main agent" },
    });
    expect(parsed.definition).not.toHaveProperty("model_config");
    expect(parsed.diagnostics.map((d) => d.field).sort()).toEqual([
      "is_background",
    ]);
    expect(parsed.diagnostics.every((d) => !d.message.includes("Review for security"))).toBe(true);
  });

  it.each([false, undefined])("Cursor readonly=%s inherits the parent agent permission", (readonly) => {
    const parsed = parseSubagentMarkdown({
            raw: `---\nname: reader\ndescription: Reading\n${readonly === undefined ? "" : "readonly: false\n"}---\nRead documents.\n`,
      sourceKind: "cursor",
    });
    expect(parsed.definition).toBeDefined();
    expect(parsed.definition).not.toHaveProperty("permission");
    expect(parsed.diagnostics).toEqual([]);
  });

  it("a wrong Cursor readonly type never widens permission by inheriting", () => {
    const parsed = parseSubagentMarkdown({
            raw: '---\nname: reader\ndescription: Reading\nreadonly: "true"\n---\nRead documents.\n',
      sourceKind: "cursor",
    });
    expect(parsed.definition).toBeUndefined();
    expect(parsed.diagnostics).toContainEqual(expect.objectContaining({ code: "invalid_field", field: "readonly" }));
  });

  it.each(["cursor", "claude"] as const)("%s model fields are taken over by the product selection, and source values are ignored silently", (sourceKind) => {
    const parsed = parseSubagentMarkdown({
            raw: "---\nname: reader\ndescription: Reading\nmodel: external-model\n---\nRead documents.\n",
      sourceKind,
    });
    expect(parsed.definition).toBeDefined();
    expect(parsed.definition).not.toHaveProperty("model_config");
    expect(parsed.diagnostics).toEqual([]);
  });

  it("Claude Code maps only the core fields, with source-specific fields going into diagnostics", () => {
    const parsed = parseSubagentMarkdown({
      raw: CLAUDE_SAMPLE,
      sourceKind: "claude",
    });
    expect(parsed.definition).toEqual({
      name: "planner",
      description: "Plan the work",
      system_prompt: "You plan work.",
    });
    expect(parsed.definition).not.toHaveProperty("tools");
    expect(parsed.definition).not.toHaveProperty("skills");
    expect(parsed.definition).not.toHaveProperty("hooks");
    expect(parsed.definition).not.toHaveProperty("context_config");
    expect(parsed.definition).not.toHaveProperty("limit_config");
    expect(parsed.diagnostics.map((d) => d.field).sort()).toEqual([
      "context_config",
      "hooks",
      "isolation",
      "limit_config",
      "permissionMode",
      "skills",
      "tools",
    ]);
  });

  it("a anywhere capability field with the wrong type invalidates the whole item instead of inheriting as missing", () => {
    const parsed = parseSubagentMarkdown({
      raw: `---
name: broken
description: bad definition
tools: Read
permission: readonly
context_config: compact
limit_config: []
hooks:
  - name: incomplete
---

body
`,
      sourceKind: "anywhere",
    });
    expect(parsed.definition).toBeUndefined();
    expect(parsed.diagnostics.map((d) => d.field).sort()).toEqual([
      "context_config",
      "hooks",
      "limit_config",
      "permission",
      "tools",
    ]);
    expect(parsed.diagnostics.every((d) => ["invalid_field", "unsupported_field"].includes(d.code))).toBe(true);
  });

  it("anywhere rejects nested subagents", () => {
    const parsed = parseSubagentMarkdown({
      raw: `---
name: nested
description: nested definition
subagents: []
---
body
`,
      sourceKind: "anywhere",
    });
    expect(parsed.definition).toBeUndefined();
    expect(parsed.diagnostics).toContainEqual(expect.objectContaining({
      code: "invalid_field",
      field: "subagents",
    }));
  });

  it("rejects forkAgent and a missing body", () => {
    const reserved = parseSubagentMarkdown({
      raw: `---
name: forkAgent
description: fork
---

body
`,
      sourceKind: "anywhere",
    });
    expect(reserved.definition).toBeUndefined();
    expect(reserved.diagnostics.some((d) => d.code === "reserved_name")).toBe(true);

    const emptyBody = parseSubagentMarkdown({
      raw: `---
name: empty
description: empty
---

`,
      sourceKind: "anywhere",
    });
    expect(emptyBody.definition).toBeUndefined();
    expect(emptyBody.diagnostics.some((d) => d.code === "missing_body")).toBe(true);
  });
});
