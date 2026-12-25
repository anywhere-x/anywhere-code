/**
 * Chip hover detail popover (shared by the user message bubble and the input editor chips).
 *
 * A singleton DOM popover, so the popup logic is not maintained twice. Pure DOM (no dependency on
 * the Vue component tree), because CodeMirror's chip widgets are constructed from pure DOM too.
 *
 * Theming: all styling goes through the CSS variables defined on :root (--color-bg-tertiary and so
 * on), so light/dark themes follow automatically without knowing the current theme.
 */
const POPOVER_MAX_WIDTH = 360;
const POPOVER_GAP = 8;
const POPOVER_HIDE_DELAY = 150;
// A screenshot is the point of an annotation hover, so it sits above the text and keeps its height
// inside the popover's scroll box; the descriptor/meta below it scroll instead of pushing it out of view.
const POPOVER_IMAGE_MAX_HEIGHT = 160;

let popoverEl: HTMLElement | null = null;
let activeOwner: object | undefined;
let presentationVersion = 0;
let hideTimer: ReturnType<typeof setTimeout> | null = null;
let activeAnchor: HTMLElement | null = null;
let anchorObserver: MutationObserver | null = null;

function anchorIdentity(anchor: HTMLElement): string {
  return JSON.stringify([anchor.textContent, anchor.dataset.referenceSource, anchor.dataset.path,
    anchor.dataset.deviceId, anchor.dataset.chipDetail]);
}

function dismissOnScroll(event: Event): void {
  if (event.target instanceof Node && popoverEl?.contains(event.target)) return;
  hideElementPopover();
}
function dismissOnKey(event: KeyboardEvent): void {
  if (event.key === "Escape") hideElementPopover();
}
function dismissOutside(event: PointerEvent): void {
  if (event.target instanceof Node && (activeAnchor?.contains(event.target) || popoverEl?.contains(event.target))) return;
  hideElementPopover();
}
function stopWatchingAnchor(): void {
  anchorObserver?.disconnect();
  anchorObserver = null;
  activeAnchor = null;
  window.removeEventListener("scroll", dismissOnScroll, true);
  window.removeEventListener("resize", hideOnViewportChange);
  window.removeEventListener("keydown", dismissOnKey, true);
  window.removeEventListener("pointerdown", dismissOutside, true);
  window.removeEventListener("blur", hideOnViewportChange);
}
function hideOnViewportChange(): void { hideElementPopover(); }
function watchAnchor(anchor: HTMLElement): void {
  activeAnchor = anchor;
  const identity = anchorIdentity(anchor);
  anchorObserver = new MutationObserver(() => {
    if (!anchor.isConnected || anchorIdentity(anchor) !== identity || !anchor.getClientRects().length) hideElementPopover();
  });
  anchorObserver.observe(document.body, {
    subtree: true, childList: true, characterData: true, attributes: true,
    attributeFilter: ["data-reference-source", "data-path", "data-device-id", "data-chip-detail", "hidden", "style", "class"],
  });
  window.addEventListener("scroll", dismissOnScroll, true);
  window.addEventListener("resize", hideOnViewportChange);
  window.addEventListener("keydown", dismissOnKey, true);
  window.addEventListener("pointerdown", dismissOutside, true);
  window.addEventListener("blur", hideOnViewportChange);
}

function ensurePopover(): HTMLElement {
  if (popoverEl) return popoverEl;
  const el = document.createElement("div");
  el.className = "element-descriptor-popover";
  el.setAttribute("role", "tooltip");
  el.addEventListener("mouseenter", cancelHide);
  el.addEventListener("mouseleave", scheduleHideElementPopover);
  document.body.appendChild(el);
  popoverEl = el;
  return el;
}

/**Delayed hide (cancelled by moving into the popover itself), called on the anchor's mouseleave. */
export function scheduleHideElementPopover(): void {
  if (hideTimer) clearTimeout(hideTimer);
  hideTimer = setTimeout(() => hideElementPopover(), POPOVER_HIDE_DELAY);
}

function cancelHide(): void {
  if (hideTimer) {
    clearTimeout(hideTimer);
    hideTimer = null;
  }
}

/** All detail values are plain text and escaped before entering the shared tooltip. */
export function showChipPopover(anchor: HTMLElement, title: string, body?: string, owner?: object, meta?: string, imageSrc?: string): void {
  if (!title.trim() || !anchor.isConnected) return;
  cancelHide();
  stopWatchingAnchor();
  presentationVersion++;
  activeOwner = owner;
  const el = ensurePopover();
  const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c] ?? c));
  const detail = body?.trim();
  el.innerHTML = `<div class="edp-title">${esc(title)}</div>${detail && detail !== title.trim() ? `<div class="edp-chip-body">${esc(detail)}</div>` : ""}${meta ? `<div class="edp-meta">${esc(meta)}</div>` : ""}`;
  if (imageSrc && (/^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(imageSrc) || /^blob:/.test(imageSrc)
    || /^\/api\/files\/get\?/.test(imageSrc))) {
    const img = document.createElement("img");
    img.src = imageSrc; img.alt = title; img.className = "edp-image";
    el.querySelector(".edp-title")?.after(img);
  }
  el.style.visibility = "hidden";
  el.style.display = "block";
  const rect = anchor.getBoundingClientRect();
  const h = el.offsetHeight;
  const width = el.offsetWidth;
  const below = rect.bottom + POPOVER_GAP;
  const flip = below + h > window.innerHeight && rect.top - POPOVER_GAP - h >= 0;
  el.style.left = `${Math.max(12, Math.min(rect.left, window.innerWidth - width - 12))}px`;
  el.style.top = `${Math.max(12, Math.min(flip ? rect.top - POPOVER_GAP - h : below, window.innerHeight - h - 12))}px`;
  el.style.visibility = "visible";
  watchAnchor(anchor);
}

export interface ChipPopoverDetail { title: string; body?: string; meta?: string; imageSrc?: string }

/** A late resource response must not replace another anchor or reopen a dismissed tooltip. */
export function showAsyncChipPopover(
  anchor: HTMLElement,
  initial: ChipPopoverDetail,
  load: () => Promise<ChipPopoverDetail | undefined>,
  owner?: object,
): void {
  showChipPopover(anchor, initial.title, initial.body, owner, initial.meta, initial.imageSrc);
  const version = presentationVersion;
  void load().then((detail) => {
    if (!detail || hideTimer !== null || version !== presentationVersion || !anchor.isConnected || popoverEl?.style.display === "none") return;
    showChipPopover(anchor, detail.title, detail.body, owner, detail.meta, detail.imageSrc);
  }).catch(() => { /* Resource resolvers provide their own visible failure detail. */ });
}

/**Attach the generic hover detail to chips of every kind. */
export function bindChipPopover(el: HTMLElement, getTitle: () => string, getBody?: () => string): void {
  el.addEventListener("mouseenter", () => showChipPopover(el, getTitle(), getBody?.()));
  el.addEventListener("mouseleave", scheduleHideElementPopover);
}

/** Hide immediately; an owner may only dismiss the popover it last opened. */
export function hideElementPopover(owner?: object): void {
  if (owner !== undefined && activeOwner !== owner) return;
  if (hideTimer) clearTimeout(hideTimer);
  hideTimer = null;
  stopWatchingAnchor();
  activeOwner = undefined;
  presentationVersion++;
  popoverEl?.remove();
  popoverEl = null;
}

// Global styles injected once (theme variables live on :root, so light/dark follows automatically).
if (typeof document !== "undefined") {
  const style = document.createElement("style");
  style.textContent = `
.element-descriptor-popover {
  position: fixed;
  z-index: 3000;
  width: max-content;
  max-width: min(${POPOVER_MAX_WIDTH}px, calc(100vw - 24px));
  box-sizing: border-box;
  padding: 10px 12px;
  border-radius: 6px;
  max-height: min(280px, calc(100vh - 24px));
  overflow: auto;
  overflow-wrap: anywhere;
  background: var(--color-bg-primary, #fff);
  border: 1px solid var(--color-border-light, #e5e1da);
  box-shadow: 0 2px 8px rgb(0 0 0 / 5%);
  font-family: inherit;
  font-size: var(--font-size-sm, 13px);
  line-height: 1.55;
  color: var(--color-text-primary, #2d2a26);
  display: none;
  pointer-events: auto;
}
.element-descriptor-popover .edp-title {
  font-size: var(--font-size-xs, 12px);
  font-weight: 400;
  color: var(--color-text-secondary, #6e6860);
}
.element-descriptor-popover .edp-meta {
  margin-top: 6px;
  color: var(--color-text-tertiary, #9e978d);
  font-size: var(--font-size-xs, 12px);
  white-space: pre-wrap;
}
.element-descriptor-popover .edp-chip-body {
  margin-top: 4px;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
  line-height: 1.6;
}
.element-descriptor-popover .edp-image {
  display: block;
  max-width: 100%;
  max-height: ${POPOVER_IMAGE_MAX_HEIGHT}px;
  object-fit: contain;
  margin-top: 8px;
  border-radius: 4px;
}
.element-descriptor-popover:has(.edp-image) { max-height: min(360px, calc(100vh - 24px)); }
  `;
  document.head.appendChild(style);
}
