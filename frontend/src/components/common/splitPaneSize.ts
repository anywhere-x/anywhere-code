/**
 * Pure functions for SplitPane size parsing and drag clamping (no DOM dependency, so they are easy to unit test).
 */

/** Size: plain px | plain percentage | calc(pct% + px) */
export type SizeValue =
  | number
  | `${number}%`
  | { pct?: number; px?: number };

export type PaneConfig = {
  id: string;
  /** At most one pane: takes the remaining space. */
  flex?: boolean;
  /** Recommended for non-flex panes; may be omitted for flex. */
  default?: SizeValue;
  min?: SizeValue;
  max?: SizeValue;
  collapsible?: boolean;
  /** Opt in to collapsing when a drag crosses the pane's declared minimum width. */
  collapseOnMin?: boolean;
  /** Initial collapsed state when this storage key has no persisted record yet. */
  defaultCollapsed?: boolean;
  stableWhenCollapsed?: boolean;
};

export const DIVIDER_WIDTH = 5;

/** Resolve a SizeValue into pixels. */
export function resolveSize(
  v: SizeValue | undefined,
  containerW: number,
  fallback = 0,
): number {
  if (v === undefined) return fallback;
  if (typeof v === "number") return Number.isFinite(v) ? v : fallback;
  if (typeof v === "string") {
    const m = /^(\d+(?:\.\d+)?)%$/.exec(v.trim());
    if (m) return (containerW * parseFloat(m[1]!)) / 100;
    return fallback;
  }
  const pct = v.pct ?? 0;
  const px = v.px ?? 0;
  return (containerW * pct) / 100 + px;
}

function paneMin(p: PaneConfig, containerW: number): number {
  return Math.max(0, resolveSize(p.min, containerW, 0));
}

function paneMax(p: PaneConfig, containerW: number): number {
  if (p.max === undefined) return Number.POSITIVE_INFINITY;
  return Math.max(0, resolveSize(p.max, containerW));
}

function paneDefault(p: PaneConfig, containerW: number): number {
  const min = paneMin(p, containerW);
  return Math.max(min, resolveSize(p.default, containerW, min || 200));
}

/** Visible (not collapsed) panes. */
export function visiblePanes(
  panes: PaneConfig[],
  collapsed: ReadonlySet<string> | readonly string[],
): PaneConfig[] {
  const set = collapsed instanceof Set ? collapsed : new Set(collapsed);
  return panes.filter((p) => !set.has(p.id));
}

/**
 * Initialize the "desired width" — the user's intent (the persisted object): stored / default plus each
 * pane's min/max, **with no container-deficit shrinking**. Widths measured while parked (a stable pane collapsed to a 1×1
 * compositing surface) or in a transiently narrow container must not destroy the user's stored value; the rendered width is
 * derived from the desired width by clampAllSizes against the current container.
 */
export function desiredSizes(
  panes: PaneConfig[],
  containerW: number,
  stored: Record<string, number> | null | undefined,
): Record<string, number> {
  const result: Record<string, number> = {};
  for (const p of panes) {
    if (p.flex) continue;
    const min = paneMin(p, containerW);
    const max = paneMax(p, containerW);
    const raw = stored?.[p.id];
    const v = typeof raw === "number" && Number.isFinite(raw) ? raw : paneDefault(p, containerW);
    result[p.id] = Math.max(min, Math.min(max, v));
  }
  return result;
}

/**
 * Constrain every non-flex pane: each pane's own min/max, while keeping the flex pane able to reach its min.
 */
export function clampAllSizes(
  panes: PaneConfig[],
  sizes: Record<string, number>,
  containerW: number,
  collapsed: ReadonlySet<string> | readonly string[] = [],
): Record<string, number> {
  const visible = visiblePanes(panes, collapsed);
  const result: Record<string, number> = { ...sizes };
  const dividers = Math.max(0, visible.length - 1) * DIVIDER_WIDTH;

  for (const p of visible) {
    if (p.flex) continue;
    const min = paneMin(p, containerW);
    const max = paneMax(p, containerW);
    const cur = result[p.id] ?? paneDefault(p, containerW);
    result[p.id] = Math.max(min, Math.min(max, cur));
  }

  const flexPane = visible.find((p) => p.flex);
  const flexMin = flexPane ? paneMin(flexPane, containerW) : 0;

  const sizedSum = () =>
    visible.filter((p) => !p.flex).reduce((acc, p) => acc + (result[p.id] ?? 0), 0);

  let deficit = sizedSum() + flexMin + dividers - containerW;
  if (deficit > 0) {
    for (let i = visible.length - 1; i >= 0 && deficit > 0; i--) {
      const p = visible[i]!;
      if (p.flex) continue;
      const min = paneMin(p, containerW);
      const reducible = (result[p.id] ?? 0) - min;
      if (reducible <= 0) continue;
      const take = Math.min(reducible, deficit);
      result[p.id] = (result[p.id] ?? 0) - take;
      deficit -= take;
    }
  }

  return result;
}

/**
 * New sizes after dragging dividerIndex (the divider between visible[i] and visible[i+1]).
 * deltaPx > 0 means the left pane gets wider.
 */
export function applyDrag(
  panes: PaneConfig[],
  sizes: Record<string, number>,
  containerW: number,
  collapsed: ReadonlySet<string> | readonly string[],
  dividerIndex: number,
  deltaPx: number,
): Record<string, number> {
  const visible = visiblePanes(panes, collapsed);
  const left = visible[dividerIndex];
  const right = visible[dividerIndex + 1];
  if (!left || !right) return sizes;

  const result = { ...sizes };
  const dividers = Math.max(0, visible.length - 1) * DIVIDER_WIDTH;

  const nonFlexSum = visible
    .filter((p) => !p.flex)
    .reduce((acc, p) => acc + (result[p.id] ?? paneDefault(p, containerW)), 0);
  const flexSize = containerW - nonFlexSum - dividers;

  const sizeOf = (p: PaneConfig): number => {
    if (p.flex) return flexSize;
    return result[p.id] ?? paneDefault(p, containerW);
  };

  const leftSize = sizeOf(left);
  const rightSize = sizeOf(right);
  const pairSum = leftSize + rightSize;

  const leftMin = paneMin(left, containerW);
  const rightMin = paneMin(right, containerW);
  const leftMax = Math.min(paneMax(left, containerW), pairSum - rightMin);
  const rightMax = Math.min(paneMax(right, containerW), pairSum - leftMin);

  let newLeft = leftSize + deltaPx;
  newLeft = Math.max(leftMin, Math.min(leftMax, newLeft));
  let newRight = pairSum - newLeft;

  newRight = Math.max(rightMin, Math.min(rightMax, newRight));
  newLeft = pairSum - newRight;

  if (!left.flex) result[left.id] = newLeft;
  if (!right.flex) result[right.id] = newRight;

  return clampAllSizes(panes, result, containerW, collapsed);
}

/** Double-clicking a divider: adjacent non-flex panes return to their default. */
export function resetDividerDefaults(
  panes: PaneConfig[],
  sizes: Record<string, number>,
  containerW: number,
  collapsed: ReadonlySet<string> | readonly string[],
  dividerIndex: number,
): Record<string, number> {
  const visible = visiblePanes(panes, collapsed);
  const left = visible[dividerIndex];
  const right = visible[dividerIndex + 1];
  const result = { ...sizes };
  if (left && !left.flex) result[left.id] = paneDefault(left, containerW);
  if (right && !right.flex) result[right.id] = paneDefault(right, containerW);
  return clampAllSizes(panes, result, containerW, collapsed);
}
