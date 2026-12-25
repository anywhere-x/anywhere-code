import { lastThinkLine } from "./messageView";
import { WAIT_CONTENT_FLUSH_THRESHOLD } from "./streamUpdate";

export type ThinkPreviewPlan =
  | { kind: "append"; waitContent: string; flushNow: string | null }
  | { kind: "restart"; waitContent: string };

/**
 * Interpolation decision for the last line of the collapsed title.
 * current is the text already painted on the title; target is the newest last line.
 * Same-line prefix extension: queue only the delta.
 * Switch to a new last line: re-queue from the empty string so the whole line is
 * not replaced in one frame.
 */
export function planThinkPreviewUpdate(
  current: string,
  targetLine: string,
  flushThreshold: number = WAIT_CONTENT_FLUSH_THRESHOLD,
): ThinkPreviewPlan {
  if (targetLine.startsWith(current)) {
    const waitContent = targetLine.slice(current.length);
    if (waitContent.length > flushThreshold) {
      return { kind: "append", waitContent: "", flushNow: waitContent };
    }
    return { kind: "append", waitContent, flushNow: null };
  }
  return { kind: "restart", waitContent: targetLine };
}

export function thinkPreviewTarget(text: string): string {
  return lastThinkLine(text);
}
