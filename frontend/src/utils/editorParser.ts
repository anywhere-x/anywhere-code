/**
 * Chat editor content syntax parser (stateless pure functions).
 *
 * ChatEditor's document is plain text; on send this module parses it into the structured
 * payload of the engine chat contract. Atomic blocks (file / compact command / skill) are
 * rendered as non-editable chips in the editor (CodeMirror `Decoration.replace + WidgetType`)
 * and stored underneath as regex-recognizable token text, giving a reversible
 * widget↔text↔parser mapping:
 *
 *   - `[filename](file://deviceId/path[/])` → file block (the same format used when rendering
 *     model replies / user messages; a directory ends the path with a slash)
 *   - `@file[deviceId:filename|dir:path]` → file block (legacy marker, parsed only so old
 *     drafts/messages keep working)
 *   - `@cmd[compact]`       → compact command block
 *   - `@skill[name]`        → skill block
 *
 * Plain text is emitted as-is as text blocks. All atomic blocks and text are interleaved into
 * content in order of appearance.
 *
 * The parse result yields both the "model-readable semantic text" (commandText keeps the raw
 * command wording) and the "engine-executable structured content block array".
 */
import { markdownLanguage } from "@codemirror/lang-markdown";
import { extractFileLinks } from "./markdownLinks";
import { annotationTokenRefs } from "./annotationToken";
import type { AnnotationTokenPayload } from "../types/browserAnnotations";

export interface AnnotationRefBlock { type: "annotation"; payload: AnnotationTokenPayload }

export type EditorCommand =
  | { kind: "compact"; instruction: string }
  | { kind: "skill"; skillName: string; instruction: string }
  | { kind: "unknown"; raw: string };

export interface FileRefBlock {
  type: "file";
  location: { deviceId: string; filename: string; path: string; isDir?: boolean };
}

export interface TextBlock {
  type: "text";
  text: string;
}

/** Atomic compact-command block. */
export interface CommandRefBlock {
  type: "command";
  command: "compact";
}

/** Atomic skill block. */
export interface SkillRefBlock {
  type: "skill";
  name: string;
}

/** Browser page element reference block. descriptor is the human-readable locator description generated on selection. */
export interface ElementRefBlock {
  type: "element";
  descriptor: string;
}

/**
 * File content range reference block (the upgraded form of @file) — references a selection
 * inside a file.
 *
 * Two modes:
 * - Position mode: an editor selection, precise to line and column. range = { startLine,
 *   startCol, endLine, endCol } (lines 1-based, columns 0-based; for a single-line or caret
 *   selection endLine/endCol is null, meaning to the end of that line or the same point).
 * - Content mode: rendered views such as the Markdown preview cannot be mapped back to source
 *   line/column, so they carry the selected text directly.
 */
export interface ContentRefBlock {
  type: "content";
  location: { deviceId: string; filename: string; path: string };
  /** Position mode: source line/column range. */
  range?: { startLine: number; startCol: number; endLine: number | null; endCol: number | null };
  /** Content mode: the selected source text. */
  text?: string;
}

export type EditorContentBlock = TextBlock | FileRefBlock | CommandRefBlock | SkillRefBlock | ElementRefBlock | ContentRefBlock | AnnotationRefBlock;

export interface ParsedEditorInput {
  /** The parsed command (first command/skill block; null when absent). */
  command: EditorCommand | null;
  /** Raw command line (so the model can see it; empty string when there is no command). */
  commandText: string;
  /** content block array with the body split by inline atomic blocks (command/skill/file/text). */
  content: EditorContentBlock[];
  /** Body plain text (file links / @cmd / @skill references keep their raw text). */
  bodyText: string;
}

/** === Unified inline marker syntax (one syntax shared by CodeMirror storage, backend send and
 * card parsing) ===
 *
 *   [name](file://deviceId/path)   file reference (standard form)
 *   @skill[name]           skill reference
 *   @cmd[compact]          compact command (bare command, no descriptive text)
 *   @file[dev:name:path]   file reference (legacy marker, parse-only, no longer emitted)
 *
 * Every marker is matched exactly by regex and never collides with plain text.
 * A command is a standalone operation with no parameters/description — description text is
 * body text and stays after the command token.
 */

/** Matches the legacy marker @file[deviceId:filename:path] (old drafts / withdrawn messages; no longer emitted). */
const FILE_REF_RE = /@file\[([^\]]+):([^\]]+):([^\]]+)\]/g;
/** Matches @cmd[compact] — a bare command token with no parameters. */
const CMD_REF_RE = /@cmd\[(compact)\]/g;
/** Matches @skill[name] — an atomic skill token. */
const SKILL_REF_RE = /@skill\[([^\]\r\n]+)\]/g;
/** Matches a browser element reference; newlines are forbidden and the length is bounded to avoid runaway tokens. */
export const MAX_ELEMENT_DESCRIPTOR_LENGTH = 4096;
const ELEMENT_REF_RE = new RegExp(`@element\\[([^\\]\\n]{1,${MAX_ELEMENT_DESCRIPTOR_LENGTH}})\\]`, "g");
/**
 * Matches an @content file content range reference (the upgraded form of @file).
 *
 *   @content[dev:/p:L10-L25]                    line range
 *   @content[dev:/p:L10:C2-L25:C40]             line/column range
 *   @content[dev:/p:#"selected text"]           content mode
 *
 * Three segments: deviceId / path / payload. The path is the full path, so the filename is no
 * longer stored a second time.
 */
const CONTENT_REF_RE = /@content\[([^:\]\r\n]+):([^\]\r\n]+?):(L\d+(?::C\d+)?(?:-L\d+(?::C\d+)?)?|#"(?:\\.|""|[^"\\\r\n])*")\]/g;

/** Parse the @content payload segment into a structured range/text; null when invalid. */
export function parseContentPayload(payload: string): ContentRefBlock["range"] | { text: string } | null {
  if (payload.startsWith('#"')) {
    // Content mode: #"...". Escape restoration (the counterpart of encodeContentPayload):
    // "" → ", \\n → newline, \\\\ → backslash.
    if (!payload.endsWith('"')) return null;
    const text = payload.slice(2, -1).replace(/\\\\|\\n|""/g, (escape) =>
      escape === "\\\\" ? "\\" : escape === "\\n" ? "\n" : '"',
    );
    return text ? { text } : null;
  }
  const m = /^L(\d+)(?::C(\d+))?(?:-L(\d+)(?::C(\d+))?)?$/.exec(payload);
  if (!m) return null;
  const startLine = Number(m[1]);
  const startCol = m[2] != null ? Number(m[2]) : 0;
  // Single point/line: endLine=null means "to the end of that line"; with a -L segment it is a full range.
  const endLine = m[3] != null ? Number(m[3]) : null;
  const endCol = m[4] != null ? Number(m[4]) : endLine != null ? 0 : null;
  if (!Number.isSafeInteger(startLine) || startLine < 1
    || !Number.isSafeInteger(startCol) || startCol < 0
    || (endLine != null && (!Number.isSafeInteger(endLine) || endLine < startLine))
    || (endCol != null && (!Number.isSafeInteger(endCol) || endCol < 0))
    || (endLine === startLine && endCol != null && endCol < startCol)) return null;
  return { startLine, startCol, endLine, endCol };
}

/** Encode a selection into the @content payload segment (the inverse of parseContentPayload). */
export function encodeContentPayload(sel: {
  range?: ContentRefBlock["range"];
  text?: string;
}): string | null {
  if (sel.text != null) {
    if (!sel.text) return null;
    // Newlines must be escaped: the token has to stay on one line (the payload segment regex
    // #[^\]]* would allow \n, but a multi-line token spans several physical lines in the editor
    // and shows up as a pile of blank lines).
    // \n → \\n, \r dropped; the parse side restores them accordingly.
    const text = sel.text.replace(/\r/g, "").replace(/\\/g, "\\\\").replace(/\n/g, "\\n");
    return `#"${text.replace(/"/g, '""')}"`;
  }
  const r = sel.range;
  if (!r || !Number.isFinite(r.startLine) || r.startLine < 1) return null;
  let payload = `L${r.startLine}`;
  if (r.startCol > 0) payload += `:C${r.startCol}`;
  if (r.endLine != null && (r.endLine !== r.startLine || (r.endCol ?? 0) > 0)) {
    payload += `-L${r.endLine}`;
    if ((r.endCol ?? 0) > 0) payload += `:C${r.endCol}`;
  }
  return payload;
}

/** Extract all @content references from the text (reused by the editor widgets for highlighting). */
export function extractContentRefs(text: string): Array<{
  deviceId: string; filename: string; path: string;
  range: ContentRefBlock["range"]; contentText: string | undefined;
  from: number; to: number; raw: string;
}> {
  CONTENT_REF_RE.lastIndex = 0;
  const refs: ReturnType<typeof extractContentRefs> = [];
  let m: RegExpExecArray | null;
  while ((m = CONTENT_REF_RE.exec(text)) !== null) {
    const parsed = parseContentPayload(m[3]!);
    if (!parsed) continue;
    const path = m[2]!;
    refs.push({
      deviceId: m[1]!,
      filename: path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || path,
      path,
      range: "text" in parsed ? undefined : parsed,
      contentText: "text" in parsed ? parsed.text : undefined,
      from: m.index,
      to: m.index + m[0].length,
      raw: m[0],
    });
  }
  CONTENT_REF_RE.lastIndex = 0;
  return refs;
}

/** Extract all file references from the text (new link form plus legacy @file marker
 * compatibility), ascending by position. Reused by the editor widgets for highlighting and by
 * body splitting; isDir is already normalized (new = trailing slash, legacy = |dir marker). */
export function extractFileRefs(text: string): Array<{ deviceId: string; filename: string; path: string; isDir: boolean; from: number; to: number; raw: string }> {
  const refs: Array<{ deviceId: string; filename: string; path: string; isDir: boolean; from: number; to: number; raw: string }> = [];
  for (const link of extractFileLinks(text)) {
    refs.push({
      deviceId: link.deviceId || "local",
      filename: link.filename,
      path: link.path,
      isDir: link.isDir,
      from: link.from,
      to: link.to,
      raw: link.raw,
    });
  }
  FILE_REF_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = FILE_REF_RE.exec(text)) !== null) {
    const isDir = m[2]!.endsWith("|dir");
    refs.push({
      deviceId: m[1]!,
      filename: isDir ? m[2]!.slice(0, -4) : m[2]!,
      path: m[3]!,
      isDir,
      from: m.index,
      to: m.index + m[0].length,
      raw: m[0],
    });
  }
  FILE_REF_RE.lastIndex = 0;
  refs.sort((a, b) => a.from - b.from);
  return refs;
}

/** Extract all compact command tokens from the text. */
export function extractCommandRefs(text: string): Array<{ command: "compact"; from: number; to: number; raw: string }> {
  CMD_REF_RE.lastIndex = 0;
  const refs: Array<{ command: "compact"; from: number; to: number; raw: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = CMD_REF_RE.exec(text)) !== null) {
    refs.push({
      command: "compact",
      from: m.index,
      to: m.index + m[0].length,
      raw: m[0],
    });
  }
  CMD_REF_RE.lastIndex = 0;
  return refs;
}

/** Extract all atomic skill tokens (@skill[name]) from the text. */
export function extractSkillRefs(text: string): Array<{ name: string; from: number; to: number; raw: string }> {
  SKILL_REF_RE.lastIndex = 0;
  const refs: Array<{ name: string; from: number; to: number; raw: string }> = [];
  let m: RegExpExecArray | null;
  while ((m = SKILL_REF_RE.exec(text)) !== null) {
    refs.push({
      name: m[1],
      from: m.index,
      to: m.index + m[0].length,
      raw: m[0],
    });
  }
  SKILL_REF_RE.lastIndex = 0;
  return refs;
}

/** Unified interval view of all atomic tokens, shared by editor decorations and body splitting. */
export interface AtomicToken {
  kind: "file" | "command" | "skill" | "element" | "content" | "annotation";
  from: number;
  to: number;
  raw: string;
  /** The structured block for this token (text excluded). */
  block: FileRefBlock | CommandRefBlock | SkillRefBlock | ElementRefBlock | ContentRefBlock | AnnotationRefBlock;
}

/** Extract all atomic tokens (file/cmd/skill) from the text, ascending by position. */
export function extractAtomicTokens(text: string): AtomicToken[] {
  const tokens: AtomicToken[] = [];
  for (const r of annotationTokenRefs(text)) tokens.push({ from: r.from, to: r.to, raw: r.raw, kind: "annotation", block: { type: "annotation", payload: r.payload } });
  for (const r of extractFileRefs(text)) {
    tokens.push({
      kind: "file",
      from: r.from,
      to: r.to,
      raw: r.raw,
      block: {
        type: "file",
        location: { deviceId: r.deviceId, filename: r.filename, path: r.path, isDir: r.isDir },
      },
    });
  }
  for (const r of extractCommandRefs(text)) {
    tokens.push({
      kind: "command",
      from: r.from,
      to: r.to,
      raw: r.raw,
      block: { type: "command", command: r.command },
    });
  }
  for (const r of extractSkillRefs(text)) {
    tokens.push({
      kind: "skill",
      from: r.from,
      to: r.to,
      raw: r.raw,
      block: { type: "skill", name: r.name },
    });
  }
  ELEMENT_REF_RE.lastIndex = 0;
  let elementMatch: RegExpExecArray | null;
  while ((elementMatch = ELEMENT_REF_RE.exec(text)) !== null) {
    tokens.push({
      kind: "element",
      from: elementMatch.index,
      to: elementMatch.index + elementMatch[0].length,
      raw: elementMatch[0],
      block: { type: "element", descriptor: elementMatch[1].trim() },
    });
  }
  ELEMENT_REF_RE.lastIndex = 0;
  for (const r of extractContentRefs(text)) {
    tokens.push({
      kind: "content",
      from: r.from,
      to: r.to,
      raw: r.raw,
      block: {
        type: "content",
        location: { deviceId: r.deviceId, filename: r.filename, path: r.path },
        range: r.range,
        text: r.contentText,
      },
    });
  }
  tokens.sort((a, b) => a.from - b.from || b.to - a.to);
  // The outer reference owns its payload, including any marker-looking selected text.
  let end = 0;
  return tokens.filter((token) => {
    if (token.from < end) return false;
    end = token.to;
    return true;
  });
}

/**
 * Turn the body into the "content blocks sent to the backend".
 *
 * Under the unified syntax, file link / @skill / @cmd markers in the body are sent **as-is** as
 * text blocks — editor storage format = send format = card parse format, with no intermediate
 * conversion. The model sees readable link text (such as
 * ``look at [a.py](file://local/path/to/a.py)``), and the card restores the link into a file
 * reference with the same parser.
 */
function bodyToContent(body: string): EditorContentBlock[] {
  return body ? [{ type: "text", text: body }] : [];
}

/**
 * Parse the editor's full text. Only top-level command tokens in normal Markdown prose
 * execute. Code examples and tokens owned by another reference remain literal content.
 * Keep the original content for editing, and remove executable tokens from bodyText so the
 * sender can pass an explicit command with all surrounding text as its instruction.
 */
export function parseEditorContent(text: string): ParsedEditorInput {
  const literalRanges: Array<{ from: number; to: number }> = [];
  // Markdown treats [compact] as a shortcut link, which can hide a containing attachment
  // link. Mask only command spelling for syntax analysis, keeping every source offset intact.
  const markdownText = text.replace(CMD_REF_RE, (raw) => "x".repeat(raw.length));
  markdownLanguage.parser.parse(markdownText).iterate({
    enter(node) {
      if (["InlineCode", "FencedCode", "CodeBlock", "Link", "Image"].includes(node.name)) {
        literalRanges.push({ from: node.from, to: node.to });
        return false;
      }
    },
  });
  const commands = extractAtomicTokens(text).filter((token) => token.kind === "command"
    && !literalRanges.some((range) => token.from >= range.from && token.to <= range.to));
  if (commands.length) {
    let end = 0;
    const parts: string[] = [];
    for (const token of commands) {
      parts.push(text.slice(end, token.from));
      end = token.to;
    }
    parts.push(text.slice(end));
    const instruction = parts.join("").trim();
    return {
      command: { kind: "compact", instruction },
      commandText: "/compact",
      content: bodyToContent(text),
      bodyText: instruction,
    };
  }
  return { command: null, commandText: "", content: bodyToContent(text), bodyText: text };
}
