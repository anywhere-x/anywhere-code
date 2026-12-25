/**
  * Resource management infrastructure — path resolution, global resource enabled state (resource-state.json), shared dedupe helpers.
 *
  * Split out of resource-service.ts: shared by the skills / mcp / rules / subagents / product-config
  * domains. It depends on no resource-domain module, making it the bottom layer of the resource stack.
 */

import fs from "fs";
import path from "path";
import { globalHome, productConfig } from "../config";

/** Product-selected source for materialized resource files. */
export const RESOURCE_SOURCE_DEVICE_ID = productConfig.resourceSourceDeviceId || "";

// globalHome is exported from config.ts; re-exporting here keeps existing callers unchanged.
export { globalHome };

/** The product resource root (where our self-managed resources live). Resolved by config.ts. */
export function productResourceRoot(): string {
  return productConfig.dataRoot;
}

/** Root of our Skill directory. */
export function skillsDir(): string {
  return path.join(productResourceRoot(), "skills");
}

/**
  * In-package built-in skill seed directory (the read-only publication source).
 *
  * It lives in the source tree at backend/builtin-skills/; both dev (__dirname=src/services) and prod
  * (__dirname=dist/services) resolve it two levels up into backend/. tsc does not copy non-.ts
  * resources, so this directory must ship as a static sibling of src/dist.
 *
  * It is not referenced directly at runtime: at startup ensureBuiltinSkillsMaterialized materializes it into
  * builtinSkillsDir() (under the data root), and listSkills / chat injection read from there.
 */
export function packagedBuiltinSkillsDir(): string {
  return path.join(__dirname, "..", "..", "builtin-skills");
}

/**
  * The materialized built-in skill directory (under the product data root).
 *
  * Sits alongside skillsDir() (user-managed): `<dataRoot>/builtin-skills/<name>/SKILL.md`.
  * Always enabled and immutable, with source marked "builtin". The in-package seed directory remains the authority
  * and is overwrite-synced on every product start.
 */
export function builtinSkillsDir(): string {
  return path.join(productResourceRoot(), "builtin-skills");
}

/** Root of our Rules directory (self-managed rules, one .md each). */
export function rulesDir(): string {
  return path.join(productResourceRoot(), "rules");
}

/** Root of our Subagents directory (self-managed subagents, one .md each). */
export function subagentsDir(): string {
  return path.join(productResourceRoot(), "subagents");
}

/**
  * In-package built-in subagent seed directory (the read-only publication source).
  * Sibling of builtin-skills: `backend/builtin-subagents/*.md`.
 */
export function packagedBuiltinSubagentsDir(): string {
  return path.join(__dirname, "..", "..", "builtin-subagents");
}

/**
  * The materialized built-in subagent directory (under the product data root).
  * `<dataRoot>/builtin-subagents/<name>.md`, always enabled and immutable.
 */
export function builtinSubagentsDir(): string {
  return path.join(productResourceRoot(), "builtin-subagents");
}

/** Path of our MCP config file. */
export function mcpConfigPath(): string {
  return path.join(productResourceRoot(), "mcp.json");
}

/** Path of the global resource enabled-state config file. */
export function resourceStatePath(): string {
  return path.join(productResourceRoot(), "resource-state.json");
}

/**
  * Global resource switches live in this file. Repository resources follow the selected workspace and have no switch.
  * Global .agents resources start enabled; other discovered directories start disabled. Explicit choices always win.
  * Managed resources and subagents retain their existing defaults.
 */
export interface ResourceState {
  rules?: Record<string, { enabled: boolean }>;
  skills?: Record<string, { enabled: boolean }>;
  mcps?: Record<string, { enabled: boolean }>;
  subagents?: Record<string, { enabled: boolean }>;
}

/** Read resource-state.json; an absent file returns empty, while a corrupt or unreadable one must raise to the caller. */
export function readResourceState(): ResourceState {
  try {
    const raw = fs.readFileSync(resourceStatePath(), "utf-8");
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? (parsed as ResourceState) : {};
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw new Error(`Failed to read the resource state: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/** Write resource-state.json. */
function writeResourceState(state: ResourceState): void {
  const dir = path.dirname(resourceStatePath());
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(resourceStatePath(), JSON.stringify(state, null, 2), "utf-8");
}

/** Set the enabled state of one global resource. kind ∈ rules/skills/mcps/subagents. Merged writes keep existing records; runtime only reads enabled. */
export function setResourceEnabled(
  kind: "rules" | "skills" | "mcps" | "subagents",
  key: string,
  enabled: boolean,
): void {
  const state = readResourceState();
  const bucket = state[kind] || {};
  bucket[key] = { ...bucket[key], enabled };
  state[kind] = bucket;
  writeResourceState(state);
}

/** Whether a global resource is enabled. Explicit choices win over the scanner's source default. */
export function isResourceEnabled(
  kind: "rules" | "skills" | "mcps" | "subagents",
  key: string,
  enabledByDefault = key.startsWith("product/") || key.startsWith("builtin/"),
): boolean {
  const state = readResourceState();
  const entry = state[kind]?.[key];
  return entry?.enabled ?? enabledByDefault;
}

/** A complete .agents path segment identifies its convention; lookalike names never opt in. */
export function discoveredResourceDefault(sourcePath: string): boolean {
  return sourcePath.split(/[\\/]+/).includes(".agents");
}

/** Dedupe by canonical name; the source priority is the order the caller passes in. */
export function dedupResourceItems<T extends { name: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  return items.filter((item) => {
    if (seen.has(item.name)) return false;
    seen.add(item.name);
    return true;
  });
}

/** Map a discovery source label to its enable/disable key prefix. */
export function discoveredPrefix(label: string): string {
  if (label === "Agents convention") return "discovered:agents";
  if (label === "Cursor") return "discovered:cursor";
  if (label === "Claude Code") return "discovered:claude";
  return "discovered";
}
