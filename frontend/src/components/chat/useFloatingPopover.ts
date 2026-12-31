import {
  nextTick,
  onBeforeUnmount,
  ref,
  watch,
  type CSSProperties,
  type Ref,
} from "vue";

const GAP = 8;
const VIEWPORT_PAD = 12;

/**
 * Popovers teleport to body so either a detail footer or the main composer can scroll without
 * clipping them. Position follows the anchor's viewport rect, including ancestor scrolling.
 * The first frame stays hidden until measurement completes.
 */
export function useFloatingPopover(options: {
  anchor: Ref<HTMLElement | null>;
  open: () => boolean;
  enabled: () => boolean;
  /** Horizontal anchor alignment before applying the viewport padding. */
  align?: "start" | "center";
  placement?: "above" | "below";
}) {
  const { anchor, open, enabled, align = "center" } = options;
  const panelEl = ref<HTMLElement | null>(null);
  const style = ref<CSSProperties>({ visibility: "hidden" });

  let frame: number | null = null;
  let disposed = false;

  async function sync(): Promise<void> {
    if (disposed || !enabled() || !open()) return;
    await nextTick();
    if (disposed || !enabled() || !open()) return;
    const anchorEl = anchor.value;
    const panel = panelEl.value;
    if (!anchorEl || !panel) return;
    const rect = anchorEl.getBoundingClientRect();
    const width = Math.min(
      panel.offsetWidth || 380,
      window.innerWidth - VIEWPORT_PAD * 2,
    );
    const height = panel.offsetHeight;
    const anchorLeft = align === "start"
      ? rect.left
      : rect.left + rect.width / 2 - width / 2;
    const left = Math.min(
      Math.max(VIEWPORT_PAD, anchorLeft),
      window.innerWidth - width - VIEWPORT_PAD,
    );
    const above = rect.top - height - GAP;
    const below = rect.bottom + GAP;
    const fitsBelow = below + height <= window.innerHeight - VIEWPORT_PAD;
    let top = (options.placement === "below" && fitsBelow) || above < VIEWPORT_PAD ? below : above;
    if (top + height > window.innerHeight - VIEWPORT_PAD) {
      top = Math.max(VIEWPORT_PAD, window.innerHeight - height - VIEWPORT_PAD);
    }
    style.value = {
      left: `${Math.round(left)}px`,
      top: `${Math.round(top)}px`,
      width: `${Math.round(width)}px`,
      visibility: "visible",
    };
  }

  function scheduleSync(): void {
    if (disposed || !enabled() || !open() || frame !== null) return;
    frame = requestAnimationFrame(() => {
      frame = null;
      void sync();
    });
  }

  function onScroll(event: Event): void {
    // Internal panel scrolling does not move the trigger; only its ancestors do.
    if (event.target instanceof Element && !event.target.contains(anchor.value)) return;
    scheduleSync();
  }

  watch(() => enabled() && open(), (active, _previous, onCleanup) => {
    if (!active) return;
    style.value = { visibility: "hidden" };
    void sync();
    window.addEventListener("resize", scheduleSync);
    window.addEventListener("scroll", onScroll, true);
    onCleanup(() => {
      window.removeEventListener("resize", scheduleSync);
      window.removeEventListener("scroll", onScroll, true);
      if (frame !== null) cancelAnimationFrame(frame);
      frame = null;
    });
  }, { immediate: true });

  onBeforeUnmount(() => { disposed = true; });

  return { panelEl, style, sync };
}
