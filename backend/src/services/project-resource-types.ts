/**
  * Shared types and parsing helpers for project resource scanning.
 *
  * Split out of project-resources.ts: the ProjectResources interface, globalHome, frontmatter/YAML
  * parsing and other basics shared by the per-domain scanners (rules/skills/subagents/mcps).
 */

import { globalHome } from "../config";
import type { EngineSubagentDefinition } from "./subagents/contracts";
import type { McpItem } from "./mcp-service";

// globalHome is exported from config.ts; re-exporting here keeps existing callers unchanged.
export { globalHome };

export interface ProjectResources {
  /** Internal valid MCP detail/probe candidates with Device provenance. */
  mcpCandidates?: McpItem[];
  /** Project-level rule text ([source]\ncontent), spliced into the system_prompt project-rules block. */
  rules: string[];
  /** Global-level rule text ([source]\ncontent), spliced into the system_prompt global-rules block. */
  globalRules: string[];
  skills: Array<{ name: string; description?: string; location: { deviceId: string; path: string } }>;
  subagents: EngineSubagentDefinition[];
  mcps: Array<Record<string, unknown>>;
}

export function emptyProjectResources(): ProjectResources {
  return { rules: [], globalRules: [], skills: [], subagents: [], mcps: [] };
}

/** Parse frontmatter (a --- delimited YAML head plus Markdown body). */
export function parseFrontmatter(raw: string): { frontmatter: Record<string, string>; body: string } {
  const frontmatter: Record<string, string> = {};
  let body = raw;
  const m = raw.match(/^---\s*\n([\s\S]*?)\n---\s*\n?([\s\S]*)$/);
  if (m) {
    const head = m[1];
    body = m[2] || "";
    for (const line of head.split("\n")) {
      const kv = line.match(/^(\w+)\s*:\s*(.*)$/);
      if (kv) frontmatter[kv[1].trim()] = kv[2].trim().replace(/^["']|["']$/g, "");
    }
  }
  return { frontmatter, body };
}
