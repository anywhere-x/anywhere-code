import type { Directive } from "vue";

/**
 * v-scan — sweep highlight for the unfinished state of a work-process title (text highlight: an overlaid copy of the same copy + a moving mask).
 *
 * Usage:
 *   <span v-scan>always sweeping</span>
 *   <div v-scan="!done">sweeps only while unfinished</div>
 *
 * Mounted on plain text nodes. The directive writes `data-scan` so ::after overlays a copy of the same copy,
 * then uses brightness + a moving mask to sweep across the glyphs without changing the row background.
 *
 * Coherent whole-row sweep (one light crossing the entire row): mark the row container with
 * `.scan-row`. In row mode every text segment's mask shares the **row coordinate system** — the directive measures
 * the whole row's text span (--scan-span, written on the row) and each segment's offset (--scan-left, written on the
 * segment), and the row-scan keyframes move the mask in row coordinates: every segment's mask translates at the same speed and
 * in the same rhythm, which mathematically is one light sweeping across the whole row of text. Outside a row (thinking labels etc.)
 * the original 220% in-segment sweep is kept.
 */
const SCAN_CLASS = "is-scan";
const SCAN_ROW_CLASS = "scan-row";
const SCAN_ROW_ATTR = "data-scan-row";
const scanStates = new WeakMap<HTMLElement, { active: boolean; text: string; row: HTMLElement | null }>();

function scanText(el: HTMLElement): string {
  return (el.textContent || "").replace(/\s+/g, " ").trim();
}

/**Row mode: sync the geometry of every sweeping segment in the row (span on the row, left on the segment).
 * Called after any segment activates or changes geometry — measurement uses the current DOM, segment counts are small, so the cost is negligible. */
function syncScanRow(row: HTMLElement): void {
  const segments = Array.from(
    row.querySelectorAll<HTMLElement>(`.${SCAN_CLASS}[${SCAN_ROW_ATTR}]`),
  );
  const rowLeft = row.getBoundingClientRect().left;
  let spanRight = 0;
  for (const seg of segments) {
    spanRight = Math.max(spanRight, seg.getBoundingClientRect().right - rowLeft);
  }
  const span = Math.ceil(spanRight);
  if (!span) return;
  row.style.setProperty("--scan-span", `${span}px`);
  for (const seg of segments) {
    seg.style.setProperty("--scan-left", `${Math.round(seg.getBoundingClientRect().left - rowLeft)}px`);
  }
}

function applyScan(el: HTMLElement, value: unknown): void {
  const active = value === undefined || value === "" || Boolean(value);
  const row = el.closest<HTMLElement>(`.${SCAN_ROW_CLASS}`);
  const text = active ? scanText(el) : "";
  const previous = scanStates.get(el);
  if (previous?.active === active && previous.text === text && previous.row === row) return;
  scanStates.set(el, { active, text, row });
  if (!active) {
    el.classList.remove(SCAN_CLASS);
    delete el.dataset.scan;
    el.removeAttribute(SCAN_ROW_ATTR);
    el.style.removeProperty("--scan-left");
    return;
  }
  if (previous?.active !== true) el.classList.add(SCAN_CLASS);
  if (el.dataset.scan !== text) el.dataset.scan = text;
  if (row && !el.hasAttribute(SCAN_ROW_ATTR)) el.setAttribute(SCAN_ROW_ATTR, "");
  if (!row && previous?.row) {
    el.removeAttribute(SCAN_ROW_ATTR);
    el.style.removeProperty("--scan-left");
  }
  if (row) syncScanRow(row);
}

export const vScan: Directive<HTMLElement, unknown> = {
  mounted(el, binding) {
    applyScan(el, binding.value);
  },
  updated(el, binding) {
    applyScan(el, binding.value);
  },
  unmounted(el) {
    scanStates.delete(el);
    el.classList.remove(SCAN_CLASS);
    delete el.dataset.scan;
    el.removeAttribute(SCAN_ROW_ATTR);
    el.style.removeProperty("--scan-left");
  },
};
