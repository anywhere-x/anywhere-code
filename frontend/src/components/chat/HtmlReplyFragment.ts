import { defineComponent, h, type VNodeChild } from "vue";

// Parse in an inert template. Never attach parsed nodes or reparse serialized HTML.
// Only recreate text, presentational HTML elements and vetted style properties.
const elements = new Set("div span p strong b em i small s u sub sup mark code br hr ul ol li dl dt dd table thead tbody tr td th".split(" "));
const styles = new Set([
  "color", "background-color", "font-size", "font-style", "font-weight", "line-height", "letter-spacing",
  "text-align", "text-decoration-line", "vertical-align", "white-space", "overflow-wrap", "word-break",
  "display", "flex-direction", "flex-wrap", "flex-grow", "flex-shrink", "flex-basis", "align-items", "align-self",
  "justify-content", "justify-items", "grid-template-columns", "column-gap", "row-gap", "width", "max-width",
  "height", "max-height", "box-sizing", "border-collapse", "border-top-left-radius", "border-top-right-radius",
  "border-bottom-left-radius", "border-bottom-right-radius",
]);
for (const side of ["top", "right", "bottom", "left"]) {
  for (const property of ["padding", "margin"]) styles.add(`${property}-${side}`);
  for (const property of ["width", "style", "color"]) styles.add(`border-${side}-${property}`);
}

// A shorthand containing var() has no expanded values until the element gets a theme.
const shorthands = ["border", "border-radius", "border-color", "padding", "margin", "gap", "flex"];

function fragment(html: string, fallback: string): VNodeChild[] | string {
  const template = document.createElement("template");
  template.innerHTML = html;
  let remaining = 256;
  let hasText = false;
  function children(parent: ParentNode, depth: number): VNodeChild[] {
    const result: VNodeChild[] = [];
    for (const child of parent.childNodes) {
      if (--remaining < 0 || depth > 16) { remaining = -1; return []; }
      if (child.nodeType === Node.TEXT_NODE) {
        const text = child.textContent ?? "";
        if (text.trim()) hasText = true;
        result.push(text);
      } else if (child instanceof HTMLElement && elements.has(child.localName)) {
        const style: Record<string, string> = {};
        for (const name of shorthands) {
          const value = child.style.getPropertyValue(name);
          if (value.includes("var(")) style[name] = value;
        }
        // Only a color can cross from a background shorthand, never an image or URL.
        if (/^var\(--md-color-[a-z-]+\)$/.test(child.style.background)) style["background-color"] = child.style.background;
        for (const name of child.style) {
          if (!styles.has(name)) continue;
          const value = child.style.getPropertyValue(name);
          if (!value) continue;
          if (name === "display" && !/^(?:inline|block|inline-block|(?:inline-)?(?:flex|grid))$/.test(value)) continue;
          style[name] = value;
        }
        result.push(h(child.localName, { style }, children(child, depth + 1)));
      }
    }
    return result;
  }
  const nodes = children(template.content, 0);
  return hasText && remaining >= 0 ? nodes : fallback;
}

export default defineComponent({
  name: "HtmlReplyFragment",
  props: { html: { type: String, required: true }, text: { type: String, required: true } },
  setup(props) {
    return () => h("div", { class: "html-reply-fragment" }, fragment(props.html, props.text));
  },
});
