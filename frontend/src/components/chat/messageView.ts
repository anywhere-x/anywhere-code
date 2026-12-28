/**
 * View of a message -> bubble/thinking copy (pure functions, stateless).
 *
 * Only **message-level** display conversions live here: the renderer builds text/file message blocks,
 * the bubble splits command lines and file/skill/element/content-range references into interleaved
 * inline blocks, and the thinking card needs one status word plus a one-line collapsed preview.
 * **How the timeline groups and how cards are classified does not belong here** — that is
 * the selected Harness style and the skeleton’s derived fold groups.
 *
 * The contract that keeps it decoupled from components: the only input is the message itself, the
 * module has zero component-state dependencies, and it knows no engine card `kind` (that belongs to the
 * read path).
 */

import {
  type MessageItem,
  type TextBlock,
} from "../../api";
import { elementChipLabel } from "../../utils/elementDescriptor";
import { extractAtomicTokens, type AtomicToken } from "../../utils/editorParser";
import { encodeFileLink } from "../../utils/markdownLinks";
import { t } from "../../composables/useLocale";
import { isCompactionRequest } from "./compactionIntent";
import { annotationDisplayMessage, messageBodyBlocks } from "../../utils/browserAnnotations";

/** Collapsed preview: the last non-empty line of the thinking text. */
export function lastThinkLine(text: string): string {
  const lines = text.replace(/\r\n/g, "\n").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (line) return line;
  }
  return "";
}

/** Typed render view of a user message block.
 * - command: a compact session operation, rendered at the head of the card;
 * - skill: a skill (/skill xxx), inline in the body;
 * - file: a file, inline in the body;
 * - text: plain text. */
export type UserRenderBlock =
  | { kind: "text"; text: string }
  | { kind: "file"; filename: string; path: string; deviceId: string; isDir: boolean }
  | { kind: "skill"; name: string }
  | { kind: "element"; descriptor: string; label: string }
  | { kind: "annotation"; id: string; label: string; payload: import("../../types/browserAnnotations").AnnotationTokenPayload }
  /** @content content-range reference: position mode carries a range, content mode carries text. */
  | {
      kind: "content";
      filename: string;
      path: string;
      deviceId: string;
      range?: { startLine: number; startCol: number; endLine: number | null; endCol: number | null };
      text?: string;
    };

/** User message render view: commands are the leading command labels, body is the inline block sequence (text/skill/file). */
export interface UserMessageView {
  commands: Array<{ kind: "command"; command: string; label: string; instruction: string }>;
  body: UserRenderBlock[];
  /** Command-free source, kept intact for Markdown parsing (including code and formatting). */
  markdown: string;
}

/** Convert the shared syntax parser's token into a message reference. */
function referenceBlock(token: AtomicToken): UserRenderBlock | undefined {
  const block = token.block;
  if (block.type === "command") return undefined;
  if (block.type === "annotation") {
    const payload = block.payload;
    const label = payload.kind === "conversation" ? t("chat.annotation.messageTextLabel") : t("chat.annotation.label");
    return { kind: "annotation", id: token.raw, label, payload };
  }
  if (block.type === "skill") return { kind: "skill", name: block.name };
  if (block.type === "element") return { kind: "element", descriptor: block.descriptor, label: elementChipLabel(block.descriptor) };
  if (block.type === "file") return { kind: "file", ...block.location, isDir: block.location.isDir === true };
  return { kind: "content", ...block.location, range: block.range, text: block.text };
}

/** Match at the Markdown lexer cursor; Markdown consumes code spans/fences first. */
export function userReferenceAtStart(text: string): { raw: string; block: UserRenderBlock } | undefined {
  if (!/^@(?:file|skill|element|content|annotation)\[/.test(text)) return undefined;
  const token = extractAtomicTokens(text)[0];
  if (!token || token.from !== 0) return undefined;
  const block = referenceBlock(token);
  return block ? { raw: token.raw, block } : undefined;
}

/** Preserve text between references using the exact same token boundaries as the composer. */
function splitTextInline(text: string): UserRenderBlock[] {
  const out: UserRenderBlock[] = [];
  let cursor = 0;
  for (const token of extractAtomicTokens(text)) {
    const block = referenceBlock(token);
    if (!block) continue;
    if (token.from > cursor) out.push({ kind: "text", text: text.slice(cursor, token.from) });
    out.push(block);
    cursor = token.to;
  }
  if (cursor < text.length) out.push({ kind: "text", text: text.slice(cursor) });
  return out;
}

/** Parses the leading compact command lines into command render blocks. */
function parseCommandLine(trimmed: string): UserMessageView["commands"][number] | null {
  const compactCn = /^压缩上下文(?:[:：]\s*(.*))?$/.exec(trimmed);
  if (compactCn) {
    return { kind: "command", command: "compact", label: t("chat.message.compactLabel"), instruction: compactCn[1] || "" };
  }
  const cmdMatch = /^\/(compact|compress)(?:\s+(.*))?$/.exec(trimmed);
  if (cmdMatch) {
    return { kind: "command", command: "compact", label: t("chat.message.compactLabel"), instruction: cmdMatch[2] || "" };
  }
  const cmdRef = /^@cmd\[compact\](?:\s*(.*))?$/.exec(trimmed);
  if (cmdRef) {
    return { kind: "command", command: "compact", label: t("chat.message.compactLabel"), instruction: cmdRef[1] || "" };
  }
  return null;
}

/**
 * Normalizes user-message blocks into a render view: commands (leading command labels) + body (inline
 * blocks).
 *
 * - /compact is extracted into commands as a session operation and rendered at the head of the card;
 * - /skill xxx stays inline in the body and renders as a skill label (the same effect as a file chip);
 * - file blocks stay inline in the body (keeping the original block order);
 */

/**Restores user-message blocks into text the editor can refill (file links / @skill / @cmd / @element / @content). */
export function userMessageToEditorText(msg: MessageItem): string {
  if (isCompactionRequest(msg)) {
    const instruction = userMessageToEditorText({ ...msg, compactionIntent: false });
    return `@cmd[compact]${instruction ? ` ${instruction}` : ""}`;
  }
  const blocks = messageBodyBlocks(msg);
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === "text" && typeof (block as TextBlock).text === "string") {
      parts.push((block as TextBlock).text);
      continue;
    }
    if (block.type === "file") {
      const f = block;
      const loc = f.location as
        | { deviceId?: string; path?: string; filename?: string }
        | undefined;
      const path = typeof f.path === "string" ? f.path : (loc?.path || "");
      const tail = path ? path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() : undefined;
      const filename =
        (typeof f.filename === "string" ? f.filename : undefined)
        || loc?.filename
        || tail
        || t("chat.message.attachment");
      const deviceId = loc?.deviceId || "";
      const isDir = f.is_dir === true;
      // Standard file link (the same format as the editor's insertFile); a directory is expressed by a trailing slash.
      parts.push(encodeFileLink(deviceId, path, filename, isDir));
      continue;
    }
  }
  return parts.join("");
}

/** Full user message view (commands + body) for sectioned card rendering.
 *
 * Algorithm: one pass over blocks while maintaining the stillLeading flag:
 * - while stillLeading, text blocks are checked line by line: a command line goes to commands, blank
 *   lines are skipped, and the first non-command line ends the command region, entering body from that
 *   line on;
 * - a file block ends the command region immediately and enters body;
 * - text blocks outside the command region go to body as a whole (with inline /skill splitting).
 */
export function userMessageView(msg: MessageItem): UserMessageView {
  msg = annotationDisplayMessage(msg);
  // Text annotations of this message come from its own metadata; browser-element ones render via images.
  const commands: UserMessageView["commands"] = [];
  const body: UserRenderBlock[] = [];
  const markdown: string[] = [];
  let stillLeading = true;
  for (const block of messageBodyBlocks(msg)) {
    if (block.type === "file") {
      stillLeading = false;
      const source = userMessageToEditorText({ blocks: [block] } as MessageItem);
      markdown.push(source);
      body.push(...splitTextInline(source));
      continue;
    }
    if (block.type !== "text" || typeof (block as TextBlock).text !== "string") continue;
    const text = (block as TextBlock).text;
    if (!stillLeading) {
      markdown.push(text);
      body.push(...splitTextInline(text));
      continue;
    }
    const remaining: string[] = [];
    for (const line of text.split("\n")) {
      if (stillLeading) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        // Four spaces/a tab starts Markdown code, even when its contents look like a command.
        const command = /^(?: {4}|\t)/.test(line) ? null : parseCommandLine(trimmed);
        if (command) {
          commands.push(command);
          if (command.instruction) {
            stillLeading = false;
            remaining.push(command.instruction);
          }
          continue;
        }
        stillLeading = false;
      }
      remaining.push(line);
    }
    const source = remaining.join("\n");
    markdown.push(source);
    body.push(...splitTextInline(source));
  }
  return { commands, body, markdown: markdown.join("") };
}
