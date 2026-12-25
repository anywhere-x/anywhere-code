/**
  * Source-independent Markdown + YAML frontmatter splitting.
  * Field semantics are not interpreted here; each source adapter owns them.
 */

import * as yamlStar from "js-yaml";

function yamlApi(): { load: (input: string) => unknown; dump: (obj: unknown, opts?: object) => string } {
  const mod = yamlStar as unknown as {
    load?: (input: string) => unknown;
    dump?: (obj: unknown, opts?: object) => string;
    default?: { load: (input: string) => unknown; dump: (obj: unknown, opts?: object) => string };
  };
  if (typeof mod.load === "function" && typeof mod.dump === "function") {
    return { load: mod.load, dump: mod.dump };
  }
  if (mod.default && typeof mod.default.load === "function") {
    return mod.default;
  }
  throw new Error("js-yaml is unavailable");
}

export interface SplitFrontmatterResult {
  data: Record<string, unknown> | null;
  body: string;
  error?: string;
}

export function splitMarkdownFrontmatter(raw: string): SplitFrontmatterResult {
  const m = raw.match(/^---[ \t]*\r?\n([\s\S]*?)\r?\n---[ \t]*(?:\r?\n)?([\s\S]*)$/);
  if (!m) {
    return { data: null, body: raw, error: "YAML frontmatter is missing" };
  }
  try {
    const loaded = yamlApi().load(m[1] ?? "");
    if (loaded == null) {
      return { data: {}, body: m[2] ?? "" };
    }
    if (typeof loaded !== "object" || Array.isArray(loaded)) {
      return { data: null, body: m[2] ?? "", error: "frontmatter must be a YAML object" };
    }
    return { data: loaded as Record<string, unknown>, body: m[2] ?? "" };
  } catch (err) {
    return {
      data: null,
      body: "",
      // YAMLException.message contains source snippets, potentially including credentials.
      error: `YAML parse failed${typeof (err as { mark?: { line?: unknown } })?.mark?.line === "number" ? ` (line ${(err as { mark: { line: number } }).mark.line + 1})` : ""}`,
    };
  }
}

export function dumpAnywhereFrontmatter(meta: Record<string, unknown>): string {
  return yamlApi().dump(meta, {
    lineWidth: 88,
    noRefs: true,
    quotingType: '"',
    forceQuotes: false,
  });
}
