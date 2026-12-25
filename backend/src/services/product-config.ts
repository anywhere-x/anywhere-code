/**
  * Global resource pools → the format the engine consumes (for chat injection).
 *
  * Split out of resource-service.ts: parse the global Skill / MCP pools (uploaded local + discovered scan)
  * into the engine's delivery format (EngineSkillConfig / EngineMcpConfig), filtering by enabled and deduping by name.
 */

import { posix } from "node:path";
import { isResourceEnabled } from "./resource-paths";
import { listSkills } from "./skills-service";
import { listMcp, type McpItem } from "./mcp-service";
import type {
  EngineMcpConfig,
  EngineSkillConfig,
  SubagentResourceResolver,
} from "./subagents/contracts";

export type { EngineMcpConfig, EngineSkillConfig } from "./subagents/contracts";

export interface NamedEngineSkillConfig {
  name: string;
  description: string;
  config: EngineSkillConfig;
}

/**
  * Parse the global Skill pool (uploaded local + discovered scan) into the engine's consumption format.
  * Returns everything (injected by default) and dedupes by name: when local and discovered share a name, local wins
  * (listSkills puts ours first, so the first one wins).
 */
export function buildGlobalNamedSkills(): NamedEngineSkillConfig[] {
  const seen = new Set<string>();
  const result: NamedEngineSkillConfig[] = [];
  for (const skill of listSkills()) {
    if (skill.enabled === false || seen.has(skill.name)) continue;
    if (typeof skill.description !== "string" || !skill.description.trim()) {
      console.warn(`[skills] skill '${skill.name}' has no usable description; skipped`);
      continue;
    }
    seen.add(skill.name);
    // The local catalog may display a label, but only a managed release can supply a wire version.
    result.push({ name: skill.name, description: skill.description, config: { location: skill.location } });
  }
  return result;
}

function toEngineMcpConfig(item: McpItem): EngineMcpConfig | undefined {
  const cfg = item.config;
  const transport = cfg.transport || (cfg.url ? "http" : "stdio");
  // Skip MCPs missing required fields (stdio without command, http without url) so engine loading does not fail.
  if (transport === "stdio" && !cfg.command) return undefined;
  if (transport === "http" && !cfg.url) return undefined;
  const entry: EngineMcpConfig = {
    name: item.name,
    transport,
  };
  if (cfg.command) entry.command = cfg.command;
  if (transport === "stdio" && cfg.source_uri !== undefined) {
    entry.source_uri = cfg.source_uri;
    if (cfg.version !== undefined) entry.version = cfg.version;
  }
  if (cfg.args) entry.args = cfg.args;
  if (cfg.url) entry.url = cfg.url;
  if (cfg.device !== undefined) entry.device = cfg.device;
  if (cfg.env) entry.env = cfg.env;
  if (cfg.headers) entry.headers = cfg.headers;
  if (cfg.meta) entry.meta = cfg.meta;
  return entry;
}
/**
  * Parse the global MCP pool (our mcp.json + discovered scan) into the engine's consumption format.
  * Returns everything (injected by default) and dedupes by name: local wins.
 */
export function buildGlobalMcps(options?: { managedStdioOnly?: boolean }): EngineMcpConfig[] {
  const seen = new Set<string>();
  const result: EngineMcpConfig[] = [];
  for (const item of listMcp()) {
    if (item.enabled === false || seen.has(item.name)) continue;
    const entry = toEngineMcpConfig(item);
    if (!entry || (options?.managedStdioOnly && entry.transport === 'stdio' && !managedStdioEntry(item, entry))) continue;
    seen.add(item.name);
    result.push(entry);
  }
  return result;
}

/**
 * Whether a STDIO entry may be delivered to a Device that cannot read this
 * host's repository: only a product-managed entry the user enabled, with a
 * well-formed command line. Launch approval is not the Device's question
 * (DV-48); this filter answers whose configuration it is.
 */
function managedStdioEntry(item: McpItem, entry: EngineMcpConfig): boolean {
  if (item.source_kind !== 'managed' || item.enabled !== true || !isResourceEnabled('mcps', item.state_key, false)
    || entry.transport !== 'stdio' || entry.device !== undefined || typeof entry.command !== 'string'
    || !posix.isAbsolute(entry.command) || entry.command !== posix.normalize(entry.command) || entry.command.startsWith('//')
    || !entry.name || (entry.args != null && (!Array.isArray(entry.args) || entry.args.some(value => typeof value !== 'string' || !value)))
    || (entry.env != null && (typeof entry.env !== 'object' || Array.isArray(entry.env)))) return false;
  const env = Object.entries(entry.env ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  if (env.some(([key, value]) => !key || typeof value !== 'string' || /[=\0]/.test(key) || value.includes('\0')
    || /^(PATH$|PWD$|HOME$|LD_|DYLD$|BASH_ENV$|ENV$|NODE_OPTIONS$|NODE_PATH$|PYTHONPATH$|PYTHONHOME$|RUBYOPT$|RUBYLIB$|PERL5OPT$|PERL5LIB$|JAVA_TOOL_OPTIONS$|JDK_JAVA_OPTIONS$|CLASSPATH$|GLIBC_TUNABLES$|GCONV_PATH$|LOCPATH$|NLSPATH$|MALLOC_)/.test(key))) return false;
  return !(entry.command.includes('\0')) && !(entry.args ?? []).some(value => value.includes('\0'));
}

export function createSubagentResourceResolver(input?: {
  skills?: NamedEngineSkillConfig[];
  reportMissing?: SubagentResourceResolver["reportMissing"];
}): SubagentResourceResolver {
  const skills = input?.skills ?? buildGlobalNamedSkills();
  const skillByName = new Map<string, EngineSkillConfig>();
  for (const item of skills) {
    if (!skillByName.has(item.name)) skillByName.set(item.name, item.config);
  }
  return {
    resolveSkill: (name) => skillByName.get(name),
    reportMissing: input?.reportMissing ?? ((kind, name, subagentName) => {
      console.warn(`[subagents] ${subagentName} references ${kind} '${name}', which is unavailable; filtered out of the engine config`);
    }),
  };
}
