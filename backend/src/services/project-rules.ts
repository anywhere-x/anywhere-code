/** Product-global rules only. Workspace rules are read on the selected Device. */
import fs from "fs";
import path from "path";

import { globalHome, parseFrontmatter, type ProjectResources } from "./project-resource-types";

/** Scan a single rules directory (*.md / *.mdc), returning rule blocks. */
function scanRuleDir(dir: string, relPrefix: string): Array<{ rel: string; text: string }> {
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch {
    return [];
  }
  const result: Array<{ rel: string; text: string }> = [];
  for (const name of entries.sort()) {
    if (!name.endsWith(".md") && !name.endsWith(".mdc")) continue;
    const fpath = path.join(dir, name);
    try {
      if (!fs.statSync(fpath).isFile()) continue;
      const raw = fs.readFileSync(fpath, "utf-8");
      const { frontmatter, body } = parseFrontmatter(raw);
      const text = body.trim();
      if (!text) continue;
      // Keep the frontmatter metadata (globs/alwaysApply) — it takes no part in filtering today, only display.
      const meta = Object.keys(frontmatter).length
        ? `<!-- rule-meta: ${JSON.stringify(frontmatter)} -->\n`
        : "";
      result.push({ rel: `${relPrefix}/${name}`, text: meta + text });
    } catch {
      /* skip */
    }
  }
  return result;
}

/** Read global-level rules: ~/.agents/rules, ~/.claude/rules, ~/.claude/CLAUDE.md. */
export function readGlobalRules(result: ProjectResources): void {
  const home = globalHome();
  const globalDirs = [
    { dir: path.join(home, ".agents", "rules"), rel: "~/.agents/rules" },
    { dir: path.join(home, ".claude", "rules"), rel: "~/.claude/rules" },
  ];
  for (const { dir, rel } of globalDirs) {
    for (const item of scanRuleDir(dir, rel)) {
      result.globalRules.push(`[${item.rel}]\n${item.text}`);
    }
  }
  // The ~/.claude/CLAUDE.md single file.
  const claudeMd = path.join(home, ".claude", "CLAUDE.md");
  try {
    if (fs.existsSync(claudeMd) && fs.statSync(claudeMd).isFile()) {
      const text = fs.readFileSync(claudeMd, "utf-8").trim();
      if (text) result.globalRules.push(`[~/.claude/CLAUDE.md]\n${text}`);
    }
  } catch {
    /* skip */
  }
}
