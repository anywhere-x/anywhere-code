/** Collapsed preview: scroll to the far right when the content overflows horizontally, revealing the end of the last line. */
export function pinThinkPreviewEnd(el: unknown): void {
  if (!(el instanceof HTMLElement)) return;
  requestAnimationFrame(() => {
    el.scrollLeft = el.scrollWidth;
  });
}
