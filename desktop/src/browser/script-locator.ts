/** Data-only descriptors; RegExp never crosses the Worker boundary as a live object. */
export type TextMatcher = string | { source: string; flags: string };
export interface LocatorStep {
  kind: "css" | "role" | "text" | "label" | "placeholder" | "testId";
  value: TextMatcher;
  exact?: boolean;
  name?: TextMatcher;
}
export interface ScriptFrame { id: string; main: boolean; value: unknown }
export type ScriptInputOperation = "click" | "hover" | "fill" | "press";
export interface ScriptAccessibleInfo { role: string; name: string; hidden: boolean }

/** Shared snapshot/locator semantics. Embedded verbatim in the page; no host references. */
export function scriptAccessibleInfo(element: Element): ScriptAccessibleInfo {
  const norm = (value: string) => value.replace(/\s+/g, " ").trim();
  const parent = (el: Element): Element | null => el.parentElement || ((el.getRootNode() as ShadowRoot).host ?? null);
  const hidden = (el: Element): boolean => {
    for (let node: Element | null = el; node; node = parent(node)) {
      const style = getComputedStyle(node);
      if (node.getAttribute("aria-hidden") === "true" || style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") return true;
    }
    return false;
  };
  const role = (el: Element): string => {
    const explicit = el.getAttribute("role")?.trim().split(/\s+/)[0];
    if (explicit) return explicit;
    const tag = el.tagName.toLowerCase();
    const input = el as HTMLInputElement;
    if (tag === "input") {
      const type = input.type.toLowerCase();
      if (["button", "submit", "reset", "image"].includes(type)) return "button";
      if (["checkbox", "radio", "range", "number"].includes(type)) return ({ checkbox: "checkbox", radio: "radio", range: "slider", number: "spinbutton" })[type]!;
      if (type === "search") return input.hasAttribute("list") ? "combobox" : "searchbox";
      if (["text", "email", "tel", "url"].includes(type)) return input.hasAttribute("list") ? "combobox" : "textbox";
      return ""; // Password inputs have no implicit ARIA role.
    }
    if (tag === "a" || tag === "area") return el.hasAttribute("href") ? "link" : "";
    if (/^h[1-6]$/.test(tag)) return "heading";
    if (tag === "select") return (el as HTMLSelectElement).multiple || (el as HTMLSelectElement).size > 1 ? "listbox" : "combobox";
    if (tag === "img") return el.getAttribute("alt") === "" ? "presentation" : "img";
    const map: Record<string, string> = { button: "button", textarea: "textbox", option: "option", optgroup: "group", ul: "list", ol: "list", li: "listitem", table: "table", tr: "row", td: "cell", th: el.getAttribute("scope") === "row" ? "rowheader" : "columnheader", thead: "rowgroup", tbody: "rowgroup", tfoot: "rowgroup", nav: "navigation", main: "main", aside: "complementary", article: "article", dialog: "dialog", progress: "progressbar", meter: "meter", hr: "separator", output: "status", fieldset: "group" };
    if (tag === "form") return el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby") ? "form" : "";
    if (tag === "section") return el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby") ? "region" : "";
    if (tag === "header" || tag === "footer") return el.closest("article,aside,main,nav,section") ? "" : tag === "header" ? "banner" : "contentinfo";
    return map[tag] ?? "";
  };
  const content = (el: Element, seen = new Set<Element>()): string => {
    if (seen.has(el) || ["SCRIPT", "STYLE", "NOSCRIPT", "HEAD"].includes(el.tagName)) return "";
    seen.add(el);
    if (el.getAttribute("aria-label")?.trim()) return el.getAttribute("aria-label")!;
    if (el.tagName === "INPUT" && ["button", "submit", "reset"].includes((el as HTMLInputElement).type)) return (el as HTMLInputElement).value;
    if (el.tagName === "IMG") return el.getAttribute("alt") || "";
    const children = el.tagName === "SLOT" && (el as HTMLSlotElement).assignedNodes().length ? (el as HTMLSlotElement).assignedNodes() : el.shadowRoot ? el.shadowRoot.childNodes : el.childNodes;
    return Array.from(children).map((node) => {
      if (node.nodeType === 3) return node.textContent || "";
      if (node.nodeType !== 1 || hidden(node as Element)) return "";
      const child = node as Element;
      const text = content(child, seen);
      const display = getComputedStyle(child).display;
      return ["block", "flex", "grid", "list-item", "table"].includes(display) ? ` ${text} ` : text;
    }).join("");
  };
  const name = (el: Element, visited = new Set<Element>(), reference = false): string => {
    if (visited.has(el)) return "";
    visited.add(el);
    const ids = el.getAttribute("aria-labelledby");
    if (ids) {
      const root = el.getRootNode() as Document | ShadowRoot;
      const references = ids.split(/\s+/).map((id) => root.getElementById(id)).filter((item): item is HTMLElement => !!item);
      if (references.length) return norm(references.map((item) => name(item, visited, true)).join(" "));
    }
    const aria = el.getAttribute("aria-label");
    if (aria?.trim()) return norm(aria);
    const labels = (el as HTMLInputElement).labels;
    if (labels?.length) return norm(Array.from(labels).map((label) => content(label)).join(" "));
    const tag = el.tagName.toLowerCase();
    if (tag === "img" || tag === "area" || (tag === "input" && (el as HTMLInputElement).type === "image")) return el.getAttribute("alt") || el.getAttribute("title") || "";
    if (tag === "input" && ["button", "submit", "reset"].includes((el as HTMLInputElement).type)) return (el as HTMLInputElement).value || ((el as HTMLInputElement).type === "submit" ? "Submit" : (el as HTMLInputElement).type === "reset" ? "Reset" : "");
    if (tag === "fieldset") return norm(content(el.querySelector("legend") || el));
    if (tag === "table" && el.querySelector("caption")) return norm(content(el.querySelector("caption")!));
    const contentRoles = ["button", "link", "checkbox", "radio", "switch", "heading", "tab", "option", "menuitem", "menuitemcheckbox", "menuitemradio", "treeitem", "cell", "row", "rowheader", "columnheader", "tooltip", "listitem"];
    if (reference || contentRoles.includes(role(el))) {
      const text = content(el);
      if (norm(text)) return norm(text);
    }
    return el.getAttribute("title") || ((tag === "input" || tag === "textarea") ? el.getAttribute("placeholder") || "" : "");
  };
  return { role: role(element), name: name(element), hidden: hidden(element) };
}

/** Dependencies are injected when embedded, so this resolver never reads a host module. */
export function resolveScriptLocator(steps: LocatorStep[], accessibleInfo: (element: Element) => ScriptAccessibleInfo): Element[] {
  const norm = (value: string) => value.replace(/\s+/g, " ").trim();
  const matches = (value: string, expected: TextMatcher, exact = false) => {
    if (typeof expected !== "string") return new RegExp(expected.source, expected.flags).test(value);
    return exact ? norm(value) === norm(expected) : norm(value).toLowerCase().includes(norm(expected).toLowerCase());
  };
  const query = (root: Document | ShadowRoot | Element, selector: string): Element[] => {
    const result = Array.from(root.querySelectorAll(selector));
    if (root instanceof Element && root.shadowRoot) result.push(...query(root.shadowRoot, selector));
    for (const el of Array.from(root.querySelectorAll("*"))) if (el.shadowRoot) result.push(...query(el.shadowRoot, selector));
    return result;
  };
  const content = (el: Element, seen = new Set<Element>()): string => {
    if (seen.has(el) || ["SCRIPT", "STYLE", "NOSCRIPT", "HEAD"].includes(el.tagName)) return "";
    seen.add(el);
    if (el.tagName === "INPUT" && ["button", "submit", "reset"].includes((el as HTMLInputElement).type)) return (el as HTMLInputElement).value;
    if (el.tagName === "IMG") return "";
    const children = el.tagName === "SLOT" && (el as HTMLSlotElement).assignedNodes().length ? (el as HTMLSlotElement).assignedNodes() : el.shadowRoot ? el.shadowRoot.childNodes : el.childNodes;
    return Array.from(children).map((node) => node.nodeType === 3 ? node.textContent || "" : node.nodeType === 1 ? content(node as Element, seen) : "").join("");
  };
  const infoCache = new WeakMap<Element, ScriptAccessibleInfo>();
  const info = (el: Element): ScriptAccessibleInfo => {
    let value = infoCache.get(el);
    if (!value) { value = accessibleInfo(el); infoCache.set(el, value); }
    return value;
  };
  let roots: Array<Document | Element> = [document];
  for (const step of steps) {
    let candidates = [...new Set(roots.flatMap((root) => query(root, step.kind === "css" ? String(step.value) : "*")))];
    if (step.kind === "role") candidates = candidates.filter((el) => {
      const accessible = info(el);
      return !accessible.hidden && accessible.role === step.value && (step.name === undefined || matches(accessible.name, step.name, step.exact));
    });
    else if (step.kind === "text") {
      const hit = (el: Element) => !["SCRIPT", "STYLE", "NOSCRIPT", "HEAD"].includes(el.tagName) && matches(content(el), step.value, step.exact);
      candidates = candidates.filter((el) => hit(el) && !query(el, "*").some(hit));
    } else if (step.kind === "label") candidates = candidates.filter((el) => !!(el as HTMLInputElement).labels?.length || el.hasAttribute("aria-label") || el.hasAttribute("aria-labelledby")).filter((el) => matches(info(el).name, step.value, step.exact));
    else if (step.kind === "placeholder") candidates = candidates.filter((el) => el.hasAttribute("placeholder") && matches(el.getAttribute("placeholder")!, step.value, step.exact));
    else if (step.kind === "testId") candidates = candidates.filter((el) => el.hasAttribute("data-testid") && matches(el.getAttribute("data-testid")!, step.value, true));
    roots = candidates;
  }
  return roots as Element[];
}

/** The expression evaluates to an array of real page elements, never an Electron/Node object. */
export function locatorExpression(steps: LocatorStep[]): string {
  return `(${resolveScriptLocator.toString()})(${JSON.stringify(steps)},${scriptAccessibleInfo.toString()})`;
}

/** Embedded in the same frame as the selected element. */
export function scriptElementState(el: Element): { visible: boolean; enabled: boolean; checked: boolean | null } {
  let visible = true;
  let enabled = !el.matches(":disabled");
  for (let node: Element | null = el; node; node = node.parentElement || (node.getRootNode() as ShadowRoot).host || null) {
    const style = getComputedStyle(node);
    if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") visible = false;
    if (node.getAttribute("aria-disabled") === "true" || (node.tagName === "FIELDSET" && (node as HTMLFieldSetElement).disabled && !node.querySelector("legend")?.contains(el))) enabled = false;
  }
  const rect = el.getBoundingClientRect();
  visible = visible && rect.width > 0 && rect.height > 0;
  const checked = el.matches("input[type=checkbox],input[type=radio]") ? (el as HTMLInputElement).checked : ["checkbox", "radio", "switch"].includes(el.getAttribute("role") || "") ? el.getAttribute("aria-checked") === "true" : null;
  return { visible, enabled, checked };
}
