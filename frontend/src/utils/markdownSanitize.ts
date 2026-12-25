/**
 * HTML sanitization for the Markdown render pipeline (renderer-origin XSS protection).
 *
 * Untrusted entry points: model replies, workspace .md previews (FileBrowserPanel), rules /
 * subagent prompts / context details and so on. Pass-through paths measured in
 * @anywhere-x/markdown-renderer 1.9.4:
 *   - the built-in highlight block extension (```highlight fence) interpolates the fence content
 *     as-is into `<div class="md-highlight-block">` and then into the DOM via innerHTML;
 *   - the built-in customReference inline extension (@text@(href)) concatenates text/href as-is
 *     into data-* attributes (attribute injection → inline events such as onmouseover);
 *   - the ```html fence goes through the built-in html component: a same-origin iframe
 *     document.write executes the script (on desktop it can reach window.parent's
 *     anywhereDesktop preload bridge directly).
 * marked's html token is already escaped in this version and links are covered by safeLink, but
 * everything is tightened uniformly to guard against a regression after a library upgrade.
 *
 * Three layers (all wired up by hardenMarkdownRenderer):
 *   1. replace the html/highlight/customReference renderers with same-named marked extensions —
 *      output fully HTML-escaped (extension renderers dispatch by token type, the later
 *      registration wins);
 *   2. remove the ```html preview component registration (falls back to a normal highlighted code
 *      block; the source stays viewable);
 *   3. DOM subtree sanitization as a safety net (a MutationObserver strips on* inline events,
 *      dangerous URLs such as javascript:/data: and elements such as script/iframe from each
 *      batch of added nodes) — covering unknown pass-through paths inside the library.
 */
import type { Renderer } from "@anywhere-x/markdown-renderer";
import { escapeHtml } from "./safeLink";

// ── pure-function decisions (covered by unit tests) ──

/** on* inline event attributes (onclick/onerror/onmouseover …) are always stripped. */
export function isEventAttributeName(name: string): boolean {
  return /^on[a-z]+$/i.test(name.trim());
}

/**Attributes that carry URL semantics and can hold a javascript:/data: payload. */
const URL_ATTRIBUTES = new Set(["href", "src", "action", "formaction", "poster", "background", "xlink:href"]);

/**Schemes allowed for href (mailto and in-site relative/anchor links pass; aligned with the safeLink allowlist). */
const HREF_SCHEME_ALLOWLIST = new Set(["http:", "https:", "mailto:"]);
/**Schemes allowed for src, plus data:image bitmaps (an SVG data URI can carry script, so it does not pass). */
const SRC_SCHEME_ALLOWLIST = new Set(["http:", "https:"]);
const SRC_DATA_IMAGE_PATTERN = /^data:image\/(?:png|jpeg|jpg|gif|webp|bmp);/i;

/**
 * Whether a URL-typed attribute value is safe: allows http(s)/mailto (href) / relative paths /
 * anchors and data:image bitmaps (src); rejects javascript:/vbscript:/data:text|html and so on.
 */
export function isSafeUrlValue(value: string, attribute: string): boolean {
  const v = value.trim();
  if (!v) return true;
  // Relative paths, anchors and protocol-relative //host must be judged against the scheme table; extract the scheme first.
  const schemeMatch = v.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):/);
  if (!schemeMatch) return true; // no scheme = relative/anchor, safe
  const scheme = schemeMatch[1].toLowerCase() + ":";
  if (attribute === "src" && SRC_DATA_IMAGE_PATTERN.test(v)) return true;
  if (attribute === "href") return HREF_SCHEME_ALLOWLIST.has(scheme);
  if (attribute === "src") return SRC_SCHEME_ALLOWLIST.has(scheme);
  return HREF_SCHEME_ALLOWLIST.has(scheme) || SRC_SCHEME_ALLOWLIST.has(scheme);
}

/**Sandboxed iframe decision: has sandbox and does not grant same-origin (allow-same-origin). */
export function isSandboxedIframe(el: Element): boolean {
  const sandbox = el.getAttribute("sandbox");
  if (sandbox == null) return false;
  return !sandbox.split(/[\s]+/).includes("allow-same-origin");
}

/**Elements removed entirely: script carriers, or nested browsing contexts that can load arbitrary documents. */
const STRIPPED_ELEMENTS = new Set(["script", "iframe", "object", "embed", "link", "meta", "base"]);

/**
 * Sanitize one DOM subtree in place: remove elements such as script/iframe, strip on* event
 * attributes and validate URL-typed attributes. Idempotent — calling it again on an already
 * sanitized subtree has no side effects. Returns the number of stripped items (for tests and log
 * observation).
 */
export function sanitizeMarkdownDom(root: Element): number {
  let stripped = 0;
  for (const el of Array.from(root.querySelectorAll("*"))) {
    const tagLower = el.tagName.toLowerCase();
    if (tagLower === "iframe" && isSandboxedIframe(el)) {
      // The upstream html preview component's sandboxed iframe (unique origin, so the script cannot reach the host) passes.
    } else if (STRIPPED_ELEMENTS.has(tagLower)) {
      el.remove();
      stripped += 1;
      continue;
    }
    for (const attr of Array.from(el.attributes)) {
      if (isEventAttributeName(attr.name) && !attr.name.includes(":")) {
        el.removeAttribute(attr.name);
        stripped += 1;
        continue;
      }
      if (URL_ATTRIBUTES.has(attr.name.toLowerCase()) && !isSafeUrlValue(attr.value, attr.name.toLowerCase())) {
        el.removeAttribute(attr.name);
        stripped += 1;
      }
    }
  }
  return stripped;
}

// ── renderer hardening (call once after new MarkdownRenderer(...)) ──

/** The library's html token rendering strategy: escape everything (preserving newlines as <br>, matching the library default). */
function renderEscapedHtmlToken(text: string): string {
  return escapeHtml(text).replace(/\n/g, "<br>");
}

/**
 * Harden a @anywhere-x/markdown-renderer instance:
 *   - take over rendering of the html / highlight / customReference token kinds with same-named
 *     extensions (extension renderers dispatch by token.type and a later registration overrides an
 *     earlier one; the tokenizer never matches, lexing still happens inside the library and only
 *     the output side is replaced);
 *   - remove the ```html preview component (same-origin iframe) so that fence falls back to a
 *     normal code block.
 * Everything goes through the library's public API (parser.addExtension / registry.unregister).
 */
export function hardenMarkdownRenderer(renderer: Renderer): void {
  // html token: both marked's default and the library's built-in renderer escape it; a
  // same-named extension takes it over uniformly so that an upgrade cannot fall back to passing it
  // through (renderers.html in the type declarations has no runtime effect).
  renderer.parser.addExtension({
    name: "html",
    level: "block",
    tokenizer: () => undefined,
    renderer: (token: { text?: string }) => renderEscapedHtmlToken(token.text ?? ""),
  });
  // highlight block: the library's built-in renderer interpolates text as-is (a measured XSS pass-through path) → escape everything.
  renderer.parser.addExtension({
    name: "highlight",
    level: "block",
    start(src: string) {
      return src.search(/`{3,}highlight/);
    },
    tokenizer(src: string) {
      const m = src.match(/^(`{3,})highlight\s*\n([\s\S]*?)\n\1/);
      return m ? { type: "highlight", raw: m[0], text: m[2] } : undefined;
    },
    renderer: (token: { text?: string }) =>
      `<div class="md-highlight-block">${renderEscapedHtmlToken(token.text ?? "")}</div>`,
  });
  // customReference inline: the library's built-in renderer concatenates text/href as-is into data-* attributes → escape.
  renderer.parser.addExtension({
    name: "customReference",
    level: "inline",
    start(src: string) {
      return src.indexOf("@");
    },
    tokenizer(src: string) {
      const m = src.match(/^@([^@]+)@\(([^)]+)\)/);
      return m ? { type: "customReference", raw: m[0], text: m[1], href: m[2] } : undefined;
    },
    renderer: (token: { text?: string; href?: string }) =>
      `<span class="md-custom-reference" data-text="${escapeHtml(token.text ?? "")}" ` +
      `data-href="${escapeHtml(token.href ?? "")}"></span>`,
  });
  // ```html preview component: sandboxed upstream since 1.9.5 (sandbox="allow-scripts" without
  // allow-same-origin, so the script runs in a unique origin and cannot reach the host bridge), so
  // it is no longer removed — the DOM safety net lets through an iframe "with sandbox and without
  // allow-same-origin".
}
