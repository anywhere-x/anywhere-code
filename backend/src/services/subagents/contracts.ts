/**
  * The standard subagent definition shared by product and engine, plus source-parsing diagnostics.
 *
  * A missing or empty tools list inherits the parent's tools; only inheritance or a non-empty whitelist is supported.
  * A missing skills field inherits the product's current resource catalog; an explicit empty list disables skills.
  * Named skill references select a subset of that catalog before the engine request is assembled.
 * `disabled_tools` is removed (engine TL-37): it is neither parsed nor delivered; exclusions are expressed on `tools`.
 * `mcps` is a per-definition MCP service selection (engine TL-38): omitted = inherit the parent's services, an
 * array = the exact service-name set. Markdown front matter is the authoritative source for this field.
 */

import type { SubagentModelMode } from "../../../../contracts/subagent-model";

export const FORK_AGENT_NAME = "forkAgent";

export type SubagentSourceKind = "anywhere" | "cursor" | "claude";

export interface EngineLocation {
  deviceId: string;
  path: string;
}

export interface EngineSkillConfig {
  location: EngineLocation;
}

/**
  * The session service name of the product MCP. The whole service belongs to session mains only (TL-38): an MCP
  * service enters an agent whole or not at all, so request assembly removes this name from every subagent's `mcps`
  * selection instead of masking individual tools (the removed `disabled_tools`, TL-37).
  *
  * Declared here, in a module with no runtime dependencies, so a consumer that only needs the name (the subagent
  * editor's option catalogue) does not load the product-tools server and, through it, the engine client.
  */
export const PRODUCT_TOOLS_MCP_NAME = "anywhere-app";

export interface EngineMcpConfig {
  source_uri?: string;
  version?: string | null;
  name: string;
  transport: "stdio" | "http";
  /** Fixed HTTP execution device reference from this config's devices.list. */
  device?: string;
  /** HTTP request budget in seconds; omitted values retain the engine default. */
  timeout_s?: number;
  command?: string;
  args?: string[] | null;
  url?: string;
  env?: Record<string, string> | null;
  headers?: Record<string, string> | null;
  meta?: Record<string, unknown>;
}

export interface EngineLimitConfig {
  max_iters?: number;
    /**Total run time (seconds; the wall-clock cap for one run). Same unit as the main agent's `budget.max_wall_s`:
      * a value in the definition overrides it, otherwise the run config is inherited. */
  max_wall_s?: number;
}

/** The sub-permission input shares the SDK contract; approval behavior always inherits the parent agent. */
export type { SubagentPermissionInput as SubagentPermission } from "@anywhere-x/engine-sdk";
import type { SubagentPermissionInput as SubagentPermission } from "@anywhere-x/engine-sdk";

/**
  * Product-internal definition. Markdown/UI keep skills as name references; only the wire payload
  * expands them into full objects.
 */
export interface EngineSubagentDefinition {
  name: string;
  label?: string;
  description: string;
  system_prompt: string;
  tools?: string[];
  permission?: SubagentPermission;
  model?: string | null;
  thinking_level?: string | null;
  model_config?: Record<string, unknown>;
  limit_config?: EngineLimitConfig;
  skills?: string[];
  /** MCP service names this definition may use (TL-38); omitted = inherit the parent's services. */
  mcps?: string[];
}

export function definitionModelMode(definition: EngineSubagentDefinition): SubagentModelMode {
  if (definition.model_config || definition.model || definition.thinking_level) return "fixed";
  return definition.model === null || definition.thinking_level === null ? "inheritFixed" : "automatic";
}

/** The subagent layer of the engine wire's unified AgentConfig; depth is fixed at one level, no nested subagents. */
export interface EngineSubagentPayload {
  name: string;
  model_selection: SubagentModelMode;
  label?: string;
  description: string;
  system_prompt: string;
  tools?: string[];
  permission?: SubagentPermission;
  model?: string;
  thinking_level?: string | null;
  model_config?: Record<string, unknown>;
  limit_config?: EngineLimitConfig;
  skills?: EngineSkillConfig[];
  /** MCP service names this definition may use (TL-38); omitted = inherit the parent's services. */
  mcps?: string[];
}

export type SubagentResourceKind = "skill";

export interface SubagentResourceResolver {
  resolveSkill(name: string): EngineSkillConfig | undefined;
  reportMissing?(kind: SubagentResourceKind, name: string, subagentName: string): void;
}

export interface SubagentSourceDiagnostic {
  code: string;
  field?: string;
  message: string;
  source_path?: string;
}

export interface ParseSubagentInput {
  raw: string;
  sourceKind: SubagentSourceKind;
  sourcePath?: string;
  fallbackName?: string;
}

export interface ParseSubagentResult {
  definition?: EngineSubagentDefinition;
  diagnostics: SubagentSourceDiagnostic[];
}

export const ANYWHERE_CAPABILITY_KEYS = [
  "tools",
  "permission",
  "model",
  "thinking_level",
  "model_config",
  "limit_config",
  "skills",
  "mcps",
] as const;

export const CURSOR_MAPPED_KEYS = new Set(["name", "description", "readonly"]);
export const CLAUDE_MAPPED_KEYS = new Set(["name", "description"]);
export const ANYWHERE_KNOWN_KEYS = new Set([
  "name",
  "label",
  "description",
  ...ANYWHERE_CAPABILITY_KEYS,
]);
