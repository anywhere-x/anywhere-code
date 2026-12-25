/**
 * Markdown YAML frontmatter parsing (the ---...--- block at the start of a file).
 *
 * SKILL.md and similar declare name/description in frontmatter; the preview splits it into a
 * metadata card plus the body.
 * Only single-line key: value is supported (matching the original skill detail implementation);
 * with no frontmatter, entries is empty.
 */

export interface FrontmatterEntry {
  key: string;
  value: string;
}

export interface ParsedMarkdownFrontmatter {
  entries: FrontmatterEntry[];
  /** The body after removing the frontmatter (the original text when there is none). */
  body: string;
}

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---\s*\r?\n?/;

/** Parse the YAML frontmatter at the start of a Markdown document. */
export function parseMarkdownFrontmatter(text: string): ParsedMarkdownFrontmatter {
  const match = text.match(FRONTMATTER_RE);
  if (!match) return { entries: [], body: text };

  const entries: FrontmatterEntry[] = [];
  for (const line of match[1].split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx < 0) continue;
    const key = trimmed.slice(0, colonIdx).trim();
    const value = trimmed.slice(colonIdx + 1).trim().replace(/^["']|["']$/g, "");
    if (key) entries.push({ key, value });
  }

  return {
    entries,
    body: text.replace(FRONTMATTER_RE, ""),
  };
}
