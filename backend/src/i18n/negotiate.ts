/**Accept-Language negotiation: parse the header and pick a supported language.
 *
 * Supported languages are a closed set: en and zh-CN. Parsing follows RFC 9110
 * quality values; zh/zh-CN/zh-* maps to zh-CN, everything else to en (fallback).
 * A missing header or no recognized tag falls back to en.
 */
export type SupportedLang = "en" | "zh-CN";
export const DEFAULT_LANG: SupportedLang = "en";

/**Normalize a language tag into the supported set; null when unrecognized. */
function normalizeTag(tag: string): SupportedLang | null {
  const lower = tag.toLowerCase().trim();
  if (lower.startsWith("zh")) return "zh-CN";
  if (lower.startsWith("en")) return "en";
  return null;
}

/**Parse an Accept-Language header into tags sorted by descending q. */
function parseAcceptLanguage(header: string): Array<{ tag: string; q: number }> {
  return header
    .split(",")
    .map((part) => {
      const [tag, ...params] = part.trim().split(";");
      let q = 1.0;
      for (const p of params) {
        const [k, v] = p.trim().split("=");
        if (k === "q" && v !== undefined) {
          const parsed = Number.parseFloat(v);
          if (!Number.isNaN(parsed)) q = parsed;
        }
      }
      return { tag: tag.trim(), q };
    })
    .filter((e) => e.tag.length > 0 && e.q > 0)
    .sort((a, b) => b.q - a.q);
}

/**Negotiate the language from request headers; shared by error rendering and any per-request-language output. */
export function negotiateLanguage(
  acceptLanguage: string | undefined,
): SupportedLang {
  if (!acceptLanguage) return DEFAULT_LANG;
  for (const { tag } of parseAcceptLanguage(acceptLanguage)) {
    const hit = normalizeTag(tag);
    if (hit) return hit;
  }
  return DEFAULT_LANG;
}
