/**
  * Product-global subagent discovery.
 *
  * The source protocol is chosen by directory: `.agents/agents` uses Anywhere, `.cursor/agents` uses Cursor,
  * `.claude/agents` uses Claude Code. Only Markdown is recognized.
 */

import fs from "fs";
import path from "path";

import { globalHome, type ProjectResources } from "./project-resource-types";
import { parseSubagentMarkdown } from "./subagents/adapters";
import type { EngineSubagentDefinition, SubagentSourceKind } from "./subagents/contracts";

function scanAgentsDir(dir: string, sourceKind: SubagentSourceKind): EngineSubagentDefinition[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const result: EngineSubagentDefinition[] = [];
  for (const fname of entries.sort()) {
    if (!fname.endsWith(".md")) continue;
    const fpath = path.join(dir, fname);
    try {
      if (!fs.statSync(fpath).isFile()) continue;
      const parsed = parseSubagentMarkdown({
        raw: fs.readFileSync(fpath, "utf-8"),
        sourceKind,
        sourcePath: fpath,
        fallbackName: fname.slice(0, -3),
      });
      if (parsed.definition) result.push(parsed.definition);
      else if (parsed.diagnostics.length) {
        console.warn(`[subagents] skipping invalid definition ${fpath}: ${parsed.diagnostics.map((d) => d.code).join(",")}`);
      }
    } catch {
      /* skip */
    }
  }
  return result;
}

/** Global-level subagents: ~/.agents/agents, ~/.cursor/agents, ~/.claude/agents. */
export function scanGlobalAgents(result: ProjectResources): void {
  const home = globalHome();
  const dirs: Array<{ dir: string; sourceKind: SubagentSourceKind }> = [
    { dir: path.join(home, ".agents", "agents"), sourceKind: "anywhere" },
    { dir: path.join(home, ".cursor", "agents"), sourceKind: "cursor" },
    { dir: path.join(home, ".claude", "agents"), sourceKind: "claude" },
  ];
  for (const { dir, sourceKind } of dirs) {
    result.subagents.push(...scanAgentsDir(dir, sourceKind));
  }
}
