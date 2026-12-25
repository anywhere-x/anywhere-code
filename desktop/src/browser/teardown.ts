/**
 * Benign failures when closing / tearing down the browser.
 *
 * The page may already be destroyed while layout sync and navigation are still in flight. Those
 * errors are the normal end of this close, not an open failure the user should handle. The rules
 * use the same set of substrings as the frontend `browserTeardown.ts`.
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
