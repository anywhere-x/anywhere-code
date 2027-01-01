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

/** The APP tool submits the whole AI message as one ordinary Engine user input. */
export function wrapAppMessage(text: string, source: AnywhereMessageSource): string {
  return OPEN + "<product_session_id>" + escapeXmlText(source.session_id) + "</product_session_id>" + BODY + text.replaceAll("]]>", CDATA_SPLIT) + CLOSE;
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
