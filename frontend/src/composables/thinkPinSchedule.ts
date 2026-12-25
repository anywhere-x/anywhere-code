/** Throttle: the minimum interval between two real scrolls. */
export const THINK_PIN_THROTTLE_MS = 48;
/** Debounce: wait one more beat after the last change to catch the final interpolated frame. */
export const THINK_PIN_DEBOUNCE_MS = 64;
/** When the throttle has already elapsed, still defer the scroll by one frame so the DOM has landed. */
export const THINK_PIN_FRAME_MS = 16;

export function createThinkPinScheduler(
  pin: () => void,
  now: () => number = () => Date.now(),
) {
  let throttleTimer: ReturnType<typeof setTimeout> | null = null;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let lastPinAt = Number.NEGATIVE_INFINITY;
  let dead = false;

  function flush(): void {
    if (dead) return;
    lastPinAt = now();
    pin();
  }

  function schedule(): void {
    if (dead) return;
    const elapsed = now() - lastPinAt;
    if (throttleTimer === null) {
      const wait = elapsed >= THINK_PIN_THROTTLE_MS ? THINK_PIN_FRAME_MS : THINK_PIN_THROTTLE_MS - elapsed;
      throttleTimer = setTimeout(() => {
        throttleTimer = null;
        flush();
      }, wait);
    }
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(() => {
      debounceTimer = null;
      flush();
    }, THINK_PIN_DEBOUNCE_MS);
  }

  function clear(): void {
    if (throttleTimer !== null) clearTimeout(throttleTimer);
    if (debounceTimer !== null) clearTimeout(debounceTimer);
    throttleTimer = null;
    debounceTimer = null;
  }

  function destroy(): void {
    dead = true;
    clear();
  }

  return { schedule, clear, destroy };
}
