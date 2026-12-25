/**
 * Which embedded browser IPC failures should not raise a top-level error.
 *
 * The same substrings as the desktop side `app/desktop/src/browser/teardown.ts`: the object was
 * already destroyed on close, and the navigation was aborted. A URL that cannot be opened and a
 * sandbox rejection still need to be reported.
 */

const BENIGN_TEARDOWN_MARKERS = [
  "ERR_ABORTED",
  "has been destroyed",
  "is destroyed",
  "Render frame was disposed",
] as const;

export function isBenignBrowserTeardownError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  return BENIGN_TEARDOWN_MARKERS.some((marker) => message.includes(marker));
}

/** Whether `call` shows this failure as a top-level error bar. */
export function browserCallShouldToast(error: unknown): boolean {
  return !isBenignBrowserTeardownError(error);
}
