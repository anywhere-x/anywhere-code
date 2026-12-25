/** Coordinates are product-owned. Only text is submitted as the message. HTML and state are product metadata. */
export interface HtmlAction {
  answer_id: string;
  block: number;
  /** Present only for a direct show file, calculated before sandbox injection. */
  file_sha256?: string;
  text?: string;
  html?: string;
  data: string | Record<string, unknown>;
}

/** Plain text for the model, search, copy, edit and withdrawal. Old cards used a single data argument. */
export function htmlActionText({ text, data }: HtmlAction): string {
  return text ?? (typeof data === "string" ? data : JSON.stringify(data));
}

export function readHtmlAction(value: unknown): HtmlAction | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { answer_id, block, data, file_sha256, text, html } = value as Partial<HtmlAction>;
  if (typeof answer_id !== "string" || !answer_id.trim() || typeof block !== "number" || !Number.isSafeInteger(block) || block < 0) return null;
  if (typeof data === "string" ? !data.trim() : !data || typeof data !== "object" || Array.isArray(data) || !Object.keys(data).length) return null;
  if (data === undefined || (typeof data === "string" ? data : JSON.stringify(data)).length > 8192) return null;
  if (text !== undefined && (typeof text !== "string" || !text.trim() || text.length > 8192)) return null;
  if (html !== undefined && (!text || typeof html !== "string" || html.length > 16384)) return null;
  if (file_sha256 !== undefined && (typeof file_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(file_sha256))) return null;
  return { answer_id, block, data, ...(text && { text }), ...(html?.trim() && { html }), ...(file_sha256 && { file_sha256 }) };
}
