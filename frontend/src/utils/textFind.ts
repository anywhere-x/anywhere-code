/** Match rendered text across inline formatting, but never join unrelated rows or table cells. */
export function textRanges(root: HTMLElement, query: string, exact = false): Range[] {
  if (!query) return [];
  const pattern = new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), exact ? "gu" : "giu");
  const matches: Range[] = [];
  const doc = root.ownerDocument;
  const walker = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let block: Element | null = null;
  let text = "";
  const nodes: Array<{ node: Text; at: number }> = [];
  function flush() {
    let index = 0;
    for (const hit of text.matchAll(pattern)) {
      const start = hit.index, end = start + hit[0].length;
      while (nodes[index + 1]?.at <= start) index++;
      const range = doc.createRange();
      range.setStart(nodes[index].node, start - nodes[index].at);
      while (nodes[index + 1]?.at < end) index++;
      range.setEnd(nodes[index].node, end - nodes[index].at);
      matches.push(range);
    }
    nodes.length = 0;
    text = "";
  }
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const parent = node.parentElement;
    if (!parent || !node.nodeValue || parent.closest('script,style,select,textarea,[hidden],[aria-hidden="true"],.page-find,.cm-gutters,.cm-announced')) continue;
    if (!parent.checkVisibility({ visibilityProperty: true })) continue;
    const next = parent.closest("p,div,li,td,th,pre,h1,h2,h3,h4,h5,h6,button,section");
    if (block !== next) { flush(); block = next; }
    nodes.push({ node: node as Text, at: text.length });
    text += node.nodeValue;
  }
  flush();
  return matches;
}

/** Raw offsets count code points. The DOM omits Markdown syntax and splits inline tokens. */
export function messageRange(root: HTMLElement, source: string, offset: number, length: number): Range | undefined {
  const chars = [...source];
  if (offset + length > chars.length) return;
  const needle = chars.slice(offset, offset + length).join("");
  const occurrence = chars.slice(0, offset).join("").split(needle).length - 1;
  return textRanges(root, needle, true)[occurrence];
}

export function revealRange(range: Range) {
  const parent = range.startContainer.parentElement;
  if (!parent) return;
  const event = new CustomEvent("find-range", { bubbles: true, cancelable: true, detail: range });
  if (!parent.dispatchEvent(event)) return;
  for (let el: HTMLElement | null = parent; el; el = el.parentElement) {
    const rect = range.getBoundingClientRect(), frame = el.getBoundingClientRect();
    if (el.scrollHeight > el.clientHeight && /auto|scroll/.test(getComputedStyle(el).overflowY)) {
      el.scrollTop += rect.top + rect.height / 2 - frame.top - el.clientHeight / 2;
    }
    if (el.scrollWidth > el.clientWidth && /auto|scroll/.test(getComputedStyle(el).overflowX)) {
      el.scrollLeft += rect.left + rect.width / 2 - frame.left - el.clientWidth / 2;
    }
  }
}
