import { htmlActionText, readHtmlAction } from "./html-action";
import type { AnywhereMessageSource } from "../../../contracts/product-tools";

const OPEN = "<anywhere_ai_message>\n";
type SessionSource = Pick<AnywhereMessageSource, "kind" | "session_id">;
const BODY = "\n<message><![CDATA[";
const CLOSE = "]]></message>\n</anywhere_ai_message>";
const CDATA_SPLIT = "]]]]><![CDATA[>";

export const USER_TEXT_FORMAT_KEY = "anywhere_text_format";
export const USER_XML_TEXT_FORMAT = "xml_text";

export function escapeXmlText(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function unescapeXmlText(text: string): string {
  return text.replace(/&(?:amp|lt|gt);/g, entity => {
    if (entity === "&amp;") return "&";
    return entity === "&lt;" ? "<" : ">";
  });
}

function invalidMessage(reason: string): never {
  throw Object.assign(new Error(reason), { status: 400, code: "INVALID_ARGUMENT", retryable: false });
}

function validXmlText(value: unknown): value is string {
  if (typeof value !== "string") return false;
  for (const char of value) {
    const n = char.codePointAt(0)!;
    if ((n < 32 && n !== 9 && n !== 10 && n !== 13) || (n >= 0xd800 && n <= 0xdfff)
      || n === 0xfffe || n === 0xffff) return false;
  }
  return true;
}

/** The product's existing cross-session envelope is ordinary user content to the engine. */
export function wrapAppMessage(text: string, source: AnywhereMessageSource): string {
  if (source?.kind !== "anywhere_code" || !validXmlText(source.session_id) || !source.session_id.trim()
    || typeof source.agent_id !== "string" || !source.agent_id.trim() || !validXmlText(text)) {
    invalidMessage("Invalid cross-session message");
  }
  return OPEN + "<product_session_id>" + escapeXmlText(source.session_id) + "</product_session_id>"
    + BODY + text.replaceAll("]]>", CDATA_SPLIT) + CLOSE;
}

/** Only for new plain-text input. Inherited content never passes through this encoder. */
export function prepareHistoryMessages(messages: unknown) {
  if (!Array.isArray(messages)) invalidMessage("messages must be an array");
  return messages.map((message: unknown, index) => {
    if (!message || typeof message !== "object" || Array.isArray(message)) invalidMessage(`Invalid historical message at index ${index}`);
    const { role, content, attachments } = message as Record<string, unknown>;
    if ((role !== "user" && role !== "assistant" && role !== "tool") || !validXmlText(content)
      || Object.keys(message).some(key => !["role", "content", "attachments"].includes(key))
      || (attachments !== undefined && (!Array.isArray(attachments)
        || attachments.some(item => !item || typeof item.device_id !== "string" || typeof item.path !== "string")))) {
      invalidMessage(`Invalid historical message at index ${index}`);
    }
    return { role, content: role === "user" ? escapeXmlText(content) : content,
      ...(attachments === undefined ? {} : { attachments }) } as const;
  });
}

/** A complete product envelope is decoded only on product read surfaces. */
export function unwrapAppMessage(text: string): { text: string; source: SessionSource } | null {
  if (!text.startsWith(OPEN) || !text.endsWith(CLOSE)) return null;
  const bodyStart = text.indexOf(BODY, OPEN.length);
  if (bodyStart < 0) return null;
  // Older stored messages also carried a sender ID. Never project it into a session read.
  const ids = /^<product_session_id>([^<>]+)<\/product_session_id>(?:\n<agent_id>[^<>]+<\/agent_id>)?$/.exec(text.slice(OPEN.length, bodyStart));
  if (!ids?.[1].trim()) return null;
  const body = text.slice(bodyStart + BODY.length, -CLOSE.length);
  const decoded = body.replaceAll(CDATA_SPLIT, "]]>");
  // A terminator from ordinary text must use the same split emitted by the encoder.
  if (body.split(CDATA_SPLIT).some(part => part.includes("]]>"))) return null;
  return {
    text: decoded,
    source: { kind: "anywhere_code", session_id: unescapeXmlText(ids[1]) },
  };
}

export function visibleProductMessage(text: string, metadata: unknown): { text: string; source?: SessionSource } | null {
  const action = readHtmlAction((metadata as Record<string, unknown> | null)?.anywhere_html);
  if (action?.text) return { text: htmlActionText(action) };
  if ((metadata as Record<string, unknown> | null)?.[USER_TEXT_FORMAT_KEY] === USER_XML_TEXT_FORMAT) {
    return { text: unescapeXmlText(text) };
  }
  return unwrapAppMessage(text);
}
