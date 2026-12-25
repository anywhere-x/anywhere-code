import type { AnnotationTokenPayload } from "../types/browserAnnotations";

/**
 * Self-describing annotation token syntax — the "custom Markdown grammar" the composer, the
 * bubble and the model all share. Everything a comment needs rides in the token text itself;
 * message metadata is never written for it.
 *
 *   @annotation[<selected text>|"comment"|agent:<id>]        conversation comment
 *   @annotation[#img<N>|<descriptor>|"comment"|agent:browser] sent browser-element comment
 *   @annotation[@<uuid>|<descriptor>|"comment"]              pending browser pick (pre-send)
 *
 * Quoted fields reuse the @content escaping: "" → ", \n → newline, \\ → backslash. The selected
 * text is unquoted-first-segment: it runs up to the first unescaped `"`, so prose with quotes
 * round-trips through the same escape rules.
 */

/** Selected/comment text hard cap: tokens stay light for editor diffs and drafts. */
export const ANNOTATION_TEXT_LIMIT = 500;
/** Descriptor cap, aligned with the browser picker's own limit. */
const DESCRIPTOR_LIMIT = 4096;
const AGENT_LIMIT = 512;

const UUID_RE = /^[a-f\d]{8}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{4}-[a-f\d]{12}$/i;

/** Escape a quoted-field body: " → "", \ → \\, newline → \n, | stays (field separator inside quotes is fine). */
function encodeField(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '""').replace(/\r/g, "").replace(/\n/g, "\\n").replace(/\|/g, "\\|");
}

/** Undo encodeField. Unknown escapes are rejected (strict round-trip). */
function decodeField(value: string): string | null {
  if (/\\(?!["n\\|])/.test(value)) return null;
  return value.replace(/\\\\|\\n|\\\||""/g, (escape) => escape === "\\\\" ? "\\" : escape === "\\n" ? "\n" : escape === "\\|" ? "|" : '"');
}

/** Build the token text for one payload. */
export function encodeAnnotationToken(payload: AnnotationTokenPayload): string {
  if (payload.kind === "conversation") {
    return `@annotation["${encodeField(payload.text)}"|"${encodeField(payload.comment)}"|agent:${payload.agentId}]`;
  }
  if (payload.kind === "browserImage") {
    return `@annotation[#img${payload.ordinal}|${encodeField(payload.descriptor)}|"${encodeField(payload.comment)}"|agent:browser]`;
  }
  return `@annotation[@${payload.uuid}|${encodeField(payload.descriptor)}|"${encodeField(payload.comment)}"]`;
}

const TOKEN_RE = /@annotation\[([^\]\n]*(?:"[^"\n]*"[^\]\n]*)*)\]/g;

/** All annotation tokens in a text, ascending by position (raw text included). */
export function annotationTokenRefs(text: string): Array<{ raw: string; from: number; to: number; payload: AnnotationTokenPayload }> {
  const out: ReturnType<typeof annotationTokenRefs> = [];
  TOKEN_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = TOKEN_RE.exec(text)) !== null) {
    const payload = parseAnnotationToken(m[1]!);
    if (payload) out.push({ raw: m[0], from: m.index, to: m.index + m[0].length, payload });
  }
  TOKEN_RE.lastIndex = 0;
  return out;
}

/** Parse the bracket body of one token; null when the grammar does not match. */
export function parseAnnotationToken(body: string): AnnotationTokenPayload | null {
  // Tokenize into fields: quoted segments ("" doubling) and \| escapes keep their content
  // inside one field; a bare | splits. Leading quotes open a quoted segment anywhere.
  const fields: string[] = [];
  let current = "", inQuotes = false, i = 0;
  while (i < body.length) {
    const char = body[i]!;
    if (inQuotes) {
      if (char === '"') {
        if (body[i + 1] === '"') { current += '""'; i += 2; continue; }
        inQuotes = false; current += '"'; i++; continue;
      }
      current += char; i++; continue;
    }
    if (char === '\\') {
      const next = body[i + 1];
      if (next === '|' || next === 'n' || next === '\\' || next === '"') { current += char + next!; i += 2; continue; }
      current += char; i++; continue;
    }
    if (char === '"') { inQuotes = true; current += '"'; i++; continue; }
    if (char === '|') { fields.push(current); current = ""; i++; continue; }
    current += char; i++;
  }
  if (inQuotes) return null;
  fields.push(current);
  if (fields.length < 2 || fields.length > 4) return null;

  const unquote = (field: string): string | null => {
    if (!field.startsWith('"') || !field.endsWith('"') || field.length < 2) return null;
    return decodeField(field.slice(1, -1));
  };
  const bare = (field: string): string | null => decodeField(field);

  const first = fields[0]!;
  const agentField = fields.find(f => f.startsWith("agent:"));
  const agentId = agentField ? agentField.slice("agent:".length) : undefined;
  if (agentId !== undefined && (agentId.length === 0 || agentId.length > AGENT_LIMIT)) return null;

  // Conversation: ["text"|"comment"|agent:id]
  if (agentId && agentId !== "browser" && fields.length === 3 && !first.startsWith("#img") && !first.startsWith("@")) {
    const comment = unquote(fields[1]!);
    const text = unquote(first);
    if (comment === null || text === null || !text || text.length > ANNOTATION_TEXT_LIMIT
      || comment.length > ANNOTATION_TEXT_LIMIT) return null;
    return { kind: "conversation", text, comment, agentId };
  }

  // Sent browser comment: [#imgN|descriptor|"comment"|agent:browser]
  if (first.startsWith("#img") && agentId === "browser" && fields.length === 4) {
    const ordinal = Number(first.slice(4));
    const descriptor = bare(fields[1]!);
    const comment = unquote(fields[2]!);
    if (!Number.isSafeInteger(ordinal) || ordinal < 1 || ordinal > 100) return null;
    if (descriptor === null || !descriptor || descriptor.length > DESCRIPTOR_LIMIT) return null;
    if (comment === null || comment.length > ANNOTATION_TEXT_LIMIT) return null;
    return { kind: "browserImage", ordinal, descriptor, comment };
  }

  // Pending browser pick: [@uuid|descriptor|"comment"]
  if (first.startsWith("@") && fields.length === 3) {
    const uuid = first.slice(1);
    const descriptor = bare(fields[1]!);
    const comment = unquote(fields[2]!);
    if (!UUID_RE.test(uuid)) return null;
    if (descriptor === null || !descriptor || descriptor.length > DESCRIPTOR_LIMIT) return null;
    if (comment === null || comment.length > ANNOTATION_TEXT_LIMIT) return null;
    return { kind: "browserPending", uuid, descriptor, comment };
  }
  return null;
}
