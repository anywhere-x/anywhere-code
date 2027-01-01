import { describe, expect, it } from "vitest";
import { escapeXmlText, USER_TEXT_FORMAT_KEY, USER_XML_TEXT_FORMAT, unwrapAppMessage, visibleProductMessage, wrapAppMessage } from "./app-message";

const source = { kind: "anywhere_code" as const, session_id: "ps_a&b", agent_id: "agent:<one>" };

describe("APP cross-session message envelope", () => {
  it("rejects invalid sources and invalid XML characters before serialization", () => {
    expect(() => wrapAppMessage("hello", { ...source, session_id: "" })).toThrow(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
    for (const text of ["invalid\u0000", "\ud800"]) {
      expect(() => wrapAppMessage(text, source)).toThrow(expect.objectContaining({ code: "INVALID_ARGUMENT" }));
    }
  });

  it("round-trips the source and the entire body including XML and CDATA terminators", () => {
    const text = "\n  <sample>中文 🪴 ]]> & literal\n";
    const xml = wrapAppMessage(text, source);
    expect(xml).toContain("<product_session_id>ps_a&amp;b</product_session_id>");
    expect(xml).not.toContain("<agent_id>");
    const visible = { text, source: { kind: source.kind, session_id: source.session_id } };
    expect(unwrapAppMessage(xml)).toEqual(visible);
    const prior = xml.replace("<message>", "<agent_id>agent:&lt;one&gt;</agent_id>\n<message>");
    expect(unwrapAppMessage(prior)).toEqual(visible);
  });

  it("keeps quoted XML and partial envelopes as ordinary message text", () => {
    const xml = wrapAppMessage("body", source);
    expect(unwrapAppMessage("Example:\n" + xml)).toBeNull();
    expect(unwrapAppMessage(xml.replace("</anywhere_ai_message>", ""))).toBeNull();
  });

  it("decodes manual input exactly once and keeps literal entities in older unmarked messages", () => {
    const original = wrapAppMessage("x < y & &lt; z", source);
    const encoded = escapeXmlText(original);
    expect(encoded).toContain("&lt;anywhere_ai_message&gt;");
    expect(encoded).toContain("&amp;lt;");
    expect(visibleProductMessage(encoded, { [USER_TEXT_FORMAT_KEY]: USER_XML_TEXT_FORMAT })).toEqual({ text: original });
    expect(visibleProductMessage("literal &lt;", undefined)).toBeNull();
  });
});
