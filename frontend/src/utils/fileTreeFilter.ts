/** Filters the directory tree by file name (already-loaded nodes; matching branches expand while searching). */

export interface FilterableTreeNode {
  name: string;
  path: string;
  type: "file" | "directory";
  children?: FilterableTreeNode[];
}

/** Keeps nodes whose own name matches, plus directories on the way to matching descendants. */
export function filterFileTree<T extends FilterableTreeNode>(nodes: T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return nodes;
  const out: T[] = [];
  for (const n of nodes) {
    const nameHit = n.name.toLowerCase().includes(q);
    if (n.type === "directory") {
      const kids = n.children?.length ? filterFileTree(n.children as T[], query) : [];
      if (nameHit || kids.length) {
        out.push({ ...n, children: kids });
      }
    } else if (nameHit) {
      out.push(n);
    }
  }
  return out;
}

/** Flattens the tree into visible rows; expandAll ignores collapse state (search results expand every matching branch). */
export function flattenFileTree<T extends { path: string; type: string; children?: T[] }>(
  nodes: T[],
  expanded: Record<string, boolean>,
  expandAll = false,
): T[] {
  const result: T[] = [];
  function walk(list: T[]) {
    for (const n of list) {
      result.push(n);
      if (n.type === "directory" && n.children && (expandAll || expanded[n.path])) {
        walk(n.children);
      }
    }
  }
  walk(nodes);
  return result;
}
