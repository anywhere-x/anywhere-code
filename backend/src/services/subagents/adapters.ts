/**
  * Resolve subagent Markdown for an explicit source and normalize it into an EngineSubagentDefinition.
  * The source is declared by the caller, never guessed from field shapes.
 */

import {
  CLAUDE_MAPPED_KEYS,
  CURSOR_MAPPED_KEYS,
  FORK_AGENT_NAME,
  ANYWHERE_CAPABILITY_KEYS,
  ANYWHERE_KNOWN_KEYS,
  definitionModelMode,
  type EngineLimitConfig,
  type EngineSubagentDefinition,
  type EngineSubagentPayload,
  type ParseSubagentInput,
  type ParseSubagentResult,
  type SubagentPermission,
  type SubagentResourceResolver,
  type SubagentSourceDiagnostic,
} from "./contracts";
import { normalizeSubagentPermission, READONLY_CHILD_PERMISSION } from "./permission";
import { dumpAnywhereFrontmatter, splitMarkdownFrontmatter } from "./frontmatter";

export type { EngineSubagentPayload } from "./contracts";

function diagnostic(
  code: string,
  message: string,
  sourcePath?: string,
  field?: string,
): SubagentSourceDiagnostic {
  return {
    code,
    message,
    ...(sourcePath ? { source_path: sourcePath } : {}),
    ...(field ? { field } : {}),
  };
}

function asNonEmptyString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asStringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  return value.map((item) => String(item));
}

function asObject<T extends object>(value: unknown): T | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as T
    : undefined;
}

const IGNORED_SOURCE_FIELDS = new Set(["model"]);

function unmappedFields(
  data: Record<string, unknown>,
  mappedKeys: Set<string>,
  sourcePath?: string,
): SubagentSourceDiagnostic[] {
  return Object.keys(data)
    .filter((key) => !mappedKeys.has(key) && !IGNORED_SOURCE_FIELDS.has(key))
    .sort()
    .map((field) =>
      diagnostic("unmapped_field", `Source field ${field} does not map to the engine standard definition`, sourcePath, field),
    );
}

function finishCoreDefinition(
  input: ParseSubagentInput,
  data: Record<string, unknown>,
  body: string,
  diagnostics: SubagentSourceDiagnostic[],
): ParseSubagentResult {
  const name = asNonEmptyString(data.name) || asNonEmptyString(input.fallbackName);
  const description = asNonEmptyString(data.description);
  const systemPrompt = body.trim();
  if (!name) {
    diagnostics.push(diagnostic("missing_name", "name is missing", input.sourcePath, "name"));
    return { diagnostics };
  }
  if (name === FORK_AGENT_NAME) {
    diagnostics.push(
      diagnostic("reserved_name", "forkAgent is an engine run mode and cannot be a product definition", input.sourcePath, "name"),
    );
    return { diagnostics };
  }
  if (!description) {
    diagnostics.push(diagnostic("missing_description", "description is missing", input.sourcePath, "description"));
    return { diagnostics };
  }
  if (!systemPrompt) {
    diagnostics.push(diagnostic("missing_body", "Markdown body is missing", input.sourcePath));
    return { diagnostics };
  }
  return {
    definition: {
      name,
      description,
      system_prompt: systemPrompt,
    },
    diagnostics,
  };
}

/** Only budgets consumed by the current engine are editable. */
export function normalizeSubagentLimits(raw: unknown): EngineLimitConfig {
  const invalid = (field: string): never => { throw Object.assign(new Error(`Subagent limit_config has an unsupported or invalid field ${field}; only positive-integer max_iters/max_wall_s are supported`), { status: 400, code: "INVALID_CONFIG", retryable: false }); };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return invalid("limit_config");
  for (const [key, value] of Object.entries(raw)) {
    if (!["max_iters", "max_wall_s"].includes(key) || typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) invalid(key);
  }
  return structuredClone(raw);
}

function parseAnywhere(input: ParseSubagentInput, data: Record<string, unknown>, body: string): ParseSubagentResult {
  const diagnostics: SubagentSourceDiagnostic[] = [];
  for (const field of Object.keys(data).sort()) {
    if (field === "subagents") {
      diagnostics.push(
        diagnostic("invalid_field", "A subagent cannot nest subagents", input.sourcePath, field),
      );
    } else if (field === "disabled_tools") {
      // Removed by the engine (TL-37). Refused by name: silently dropping it would leave the user believing a tool is excluded.
      diagnostics.push(
        diagnostic("invalid_field", "disabled_tools has been removed; exclude built-in tools with a tools entry like \"!Bash\" instead", input.sourcePath, field),
      );
    } else if (["context_config", "hooks"].includes(field)) {
      diagnostics.push(diagnostic("unsupported_field", `The current engine does not support subagent field ${field}; remove it before saving`, input.sourcePath, field));
    } else if (!ANYWHERE_KNOWN_KEYS.has(field)) {
      diagnostics.push(
        diagnostic("unknown_field", `The Anywhere protocol does not define field ${field}`, input.sourcePath, field),
      );
    }
  }
  const name = asNonEmptyString(data.name) || asNonEmptyString(input.fallbackName);
  const description = asNonEmptyString(data.description);
  const systemPrompt = body.trim();
  const label = asNonEmptyString(data.label);
  if (!name) {
    diagnostics.push(diagnostic("missing_name", "name is missing", input.sourcePath, "name"));
    return { diagnostics };
  }
  if (name === FORK_AGENT_NAME) {
    diagnostics.push(
      diagnostic("reserved_name", "forkAgent is an engine run mode and cannot be a product definition", input.sourcePath, "name"),
    );
    return { diagnostics };
  }
  if (!description) {
    diagnostics.push(diagnostic("missing_description", "description is missing", input.sourcePath, "description"));
    return { diagnostics };
  }
  if (!systemPrompt) {
    diagnostics.push(diagnostic("missing_body", "Markdown body is missing", input.sourcePath));
    return { diagnostics };
  }

  const definition: EngineSubagentDefinition = {
    name,
    description,
    system_prompt: systemPrompt,
    ...(label ? { label } : {}),
  };

  if (Object.prototype.hasOwnProperty.call(data, "tools")) {
    const tools = asStringArray(data.tools);
    if (data.tools === null || data.tools === "$inherit" || tools?.length === 0) { /* inherit parent tools */ }
    else if (tools) definition.tools = tools;
    else diagnostics.push(diagnostic("invalid_field", "tools must be an array or $inherit", input.sourcePath, "tools"));
  }
  if (Object.prototype.hasOwnProperty.call(data, "skills")) {
    const skills = asStringArray(data.skills);
    if (data.skills === null) definition.skills = [];
    else if (skills) definition.skills = skills;
    else if (data.skills !== "$inherit") diagnostics.push(diagnostic("invalid_field", "skills must be an array or $inherit", input.sourcePath, "skills"));
  }
  if (Object.prototype.hasOwnProperty.call(data, "mcps")) {
    const mcps = asStringArray(data.mcps);
    if (data.mcps === null || data.mcps === "$inherit") {
      // Omitted and explicit inheritance are the same wire meaning; do not emit a field.
    } else if (mcps && mcps.every((name) => name.trim().length > 0)) {
      const normalized = mcps.map((name) => name.trim());
      if (new Set(normalized).size !== normalized.length) {
        diagnostics.push(diagnostic("invalid_field", "mcps must not repeat a service name", input.sourcePath, "mcps"));
      } else {
        definition.mcps = normalized;
      }
    } else {
      diagnostics.push(diagnostic("invalid_field", "mcps must be an array of non-empty service names or $inherit", input.sourcePath, "mcps"));
    }
  }
  if (Object.prototype.hasOwnProperty.call(data, "permission")) {
    const permission = asObject<SubagentPermission>(data.permission);
    if (permission) {
      try { definition.permission = normalizeSubagentPermission(permission); } catch (error) { definition.permission = permission; diagnostics.push(diagnostic("invalid_field", (error as Error).message, input.sourcePath, "permission")); }
    }
    else { definition.permission = data.permission as SubagentPermission; diagnostics.push(diagnostic("invalid_field", "permission must be an object", input.sourcePath, "permission")); }
  }
  if (Object.prototype.hasOwnProperty.call(data, "model_config")) {
    const modelConfig = asObject<Record<string, unknown>>(data.model_config);
    if (modelConfig) definition.model_config = modelConfig;
    else diagnostics.push(diagnostic("invalid_field", "model_config must be an object", input.sourcePath, "model_config"));
  }
  for (const key of ["model", "thinking_level"] as const) {
    if (!Object.hasOwn(data, key)) continue;
    if (data[key] === null || data[key] === "$inherit") {
      definition[key] = null;
      continue;
    }
    const value = asNonEmptyString(data[key]);
    if (value) definition[key] = value;
    else diagnostics.push(diagnostic("invalid_field", `${key} must be a non-empty string, null or $inherit`, input.sourcePath, key));
  }
  if (definition.model_config && (definition.model || definition.thinking_level)) {
    diagnostics.push(diagnostic("invalid_field", "Use model and thinking_level for a catalogue model, or model_config for an inline model", input.sourcePath, "model_config"));
  }
  if (Object.prototype.hasOwnProperty.call(data, "limit_config")) {
    try { definition.limit_config = normalizeSubagentLimits(data.limit_config); }
    catch (error) {
      definition.limit_config = data.limit_config as EngineLimitConfig;
      diagnostics.push(diagnostic("invalid_field", (error as Error).message, input.sourcePath, "limit_config"));
    }
  }

  if (diagnostics.some((item) => item.code === "invalid_field" && item.field !== "permission" && item.field !== "limit_config" || item.code === "unsupported_field")) {
    return { diagnostics };
  }
  return { definition, diagnostics };
}

export function parseSubagentMarkdown(input: ParseSubagentInput): ParseSubagentResult {
  const split = splitMarkdownFrontmatter(input.raw);
  if (!split.data) {
    return {
      diagnostics: [diagnostic("invalid_frontmatter", split.error || "frontmatter is invalid", input.sourcePath)],
    };
  }
  if (input.sourceKind === "anywhere") {
    return parseAnywhere(input, split.data, split.body);
  }
  const mappedKeys = input.sourceKind === "cursor" ? CURSOR_MAPPED_KEYS : CLAUDE_MAPPED_KEYS;
  const diagnostics = unmappedFields(split.data, mappedKeys, input.sourcePath);
  const parsed = finishCoreDefinition(input, split.data, split.body, diagnostics);
  if (input.sourceKind === "cursor" && Object.prototype.hasOwnProperty.call(split.data, "readonly")) {
    if (typeof split.data.readonly !== "boolean") {
      diagnostics.push(diagnostic("invalid_field", "readonly must be a boolean", input.sourcePath, "readonly"));
      return { diagnostics };
    }
    if (split.data.readonly && parsed.definition) {
      parsed.definition.permission = structuredClone(READONLY_CHILD_PERMISSION);
    }
  }
  return parsed;
}

export function serializeAnywhereSubagent(definition: EngineSubagentDefinition): string {
  const meta: Record<string, unknown> = {
    name: definition.name,
    description: definition.description,
  };
  if (definition.label && definition.label !== definition.name) {
    meta.label = definition.label;
  }
  for (const key of ANYWHERE_CAPABILITY_KEYS) {
    if (Object.prototype.hasOwnProperty.call(definition, key) && definition[key] !== undefined) {
      meta[key] = definition[key];
    }
  }
  return `---\n${dumpAnywhereFrontmatter(meta)}---\n\n${definition.system_prompt.trim()}\n`;
}

function expandResourceNames<T>(
  names: string[],
  definition: EngineSubagentDefinition,
  kind: "skill",
  resolve: (name: string) => T | undefined,
  reportMissing: SubagentResourceResolver["reportMissing"],
): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const rawName of names) {
    const name = rawName.trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const resolved = resolve(name);
    if (resolved) result.push(resolved);
    else reportMissing?.(kind, name, definition.name);
  }
  return result;
}

function setOptionalPayloadField(
  payload: EngineSubagentPayload,
  definition: EngineSubagentDefinition,
  key: "tools" | "permission" | "model_config" | "limit_config" | "mcps",
): void {
  if (Object.prototype.hasOwnProperty.call(definition, key) && definition[key] !== undefined) {
    (payload as unknown as Record<string, unknown>)[key] = definition[key];
  }
}

export function toEnginePayload(
  definition: EngineSubagentDefinition,
  resolver: SubagentResourceResolver,
): EngineSubagentPayload {
  const payload: EngineSubagentPayload = {
    name: definition.name,
    model_selection: definitionModelMode(definition),
    description: definition.description,
    system_prompt: definition.system_prompt,
    ...(definition.label ? { label: definition.label } : {}),
    ...(definition.model ? { model: definition.model } : {}),
    ...(typeof definition.thinking_level === "string" || (definition.model && definition.thinking_level === null)
      ? { thinking_level: definition.thinking_level } : {}),
  };
  for (const key of [
    "tools",
    "permission",
    "model_config",
    "limit_config",
    "mcps",
  ] as const) {
    setOptionalPayloadField(payload, definition, key);
  }
  if (Object.prototype.hasOwnProperty.call(definition, "skills") && definition.skills !== undefined) {
    payload.skills = expandResourceNames(
      definition.skills,
      definition,
      "skill",
      resolver.resolveSkill,
      resolver.reportMissing,
    );
  }
  if (Object.hasOwn(definition, "permission")) payload.permission = normalizeSubagentPermission(definition.permission);
  if (Object.hasOwn(definition, "limit_config")) payload.limit_config = normalizeSubagentLimits(definition.limit_config);
  return payload;
}
