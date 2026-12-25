import { BUILTIN_PERMISSION_PRESETS } from "../engine-catalogs";
import type { SubagentPermission } from "./contracts";

export const READONLY_CHILD_PERMISSION: SubagentPermission = {
  paths: { write: { allow: ["{tmp}"] } },
  description: "Read-only path restriction; approval behavior inherits the main agent",
};

/**
  * The sub-permission contract lives in engine PM-25/26/28: preset is a reference the engine expands in full, name is only echoed back.
  * Normalization must not erase either config field, and permissions are never guessed from a reference or a label name.
  * Even after expansion and explicit merging the result must pass the parent permission ceiling; presence/attitude/reviewer inherit from the parent.
 */
export function normalizeSubagentPermission(raw: unknown): SubagentPermission {
  const invalid = (message: string): never => { throw Object.assign(new Error(`Subagent permission: ${message}`), { status: 400, code: "INVALID_CONFIG", retryable: false }); };
  const object = (value: unknown): value is Record<string, unknown> => Boolean(value && typeof value === "object" && !Array.isArray(value));
  if (!object(raw)) return invalid("must be an object");
  // Looking up a preset and expanding it fully is the engine's job; the product does not copy default paths/rules in its place.
  // Whether the result narrows is decided by the engine on the expanded form; the product preserves the reference and display name and validates the input shape.
  if (raw.preset !== undefined) {
    if (typeof raw.preset !== "string" || !BUILTIN_PERMISSION_PRESETS.some((preset) => preset.name === raw.preset)) invalid(`Unsupported preset ${String(raw.preset)}; use a current built-in permission group name and put the product display name in name`);
  }
  for (const key of Object.keys(raw)) if (!["preset", "name", "paths", "rules", "description"].includes(key)) invalid(`Unsupported field ${key}; only preset/name/paths/rules/description are allowed, and approval inherits the main agent`);
  if (raw.name !== undefined && typeof raw.name !== "string") invalid("name must be a string");
  if (raw.description !== undefined && (typeof raw.description !== "string" || !raw.description.trim())) invalid("description must be a non-empty string");
  if (raw.paths !== undefined) {
    if (!object(raw.paths)) return invalid("paths must be an object");
    for (const [axis, value] of Object.entries(raw.paths)) {
      if (!["write", "read"].includes(axis) || !object(value)) return invalid(`paths.${axis} is not supported`);
      for (const [side, paths] of Object.entries(value)) {
        if (!(axis === "write" ? ["allow", "deny"] : ["deny"]).includes(side)) invalid(`paths.${axis}.${side} is not supported`);
        if (!Array.isArray(paths) || paths.some((path) => typeof path !== "string")) invalid(`paths.${axis}.${side} must be an array of strings`);
      }
    }
    if (Object.keys(raw.paths).length && !raw.description) invalid("Changing paths requires a description");
  }
  if (raw.rules !== undefined) {
    if (!Array.isArray(raw.rules)) return invalid("rules must be an array");
    for (const rule of raw.rules) {
      if (!object(rule)) return invalid("rule must be an object");
      for (const key of Object.keys(rule)) if (!["tools", "agents", "decision", "reason", "match"].includes(key)) invalid(`rule does not support field ${key}`);
      if (rule.decision !== "ask" && rule.decision !== "deny") invalid("rule.decision only supports ask/deny; a subagent cannot widen permissions");
      for (const key of ["tools", "agents"]) {
        const value = rule[key];
        if (key === "agents" && value === undefined) continue;
        if (typeof value !== "string" || !value || value !== "*" && value.includes("*")) invalid(`rule.${key} must be a full name or *`);
      }
      if (rule.reason !== undefined && typeof rule.reason !== "string") invalid("rule.reason must be a string");
      if (rule.match !== undefined && (!object(rule.match) || Object.entries(rule.match).some(([key, value]) => !key || typeof value !== "string"))) invalid("rule.match must map match expression names to strings");
    }
  }
  return structuredClone(raw) as SubagentPermission;
}
