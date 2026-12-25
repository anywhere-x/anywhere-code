/**
 * Pure decision logic for MarkdownRenderer's streaming content updates.
 *
 * Extracted verbatim from the component watch (behaviour unchanged) so the typewriter
 * queue's key decisions can be tested without the Vue render pipeline
 * (tests/streamUpdate.test.mjs, run directly by node --test, no Vue compile needed):
 * - divergence: target must be a prefix extension of current, otherwise it is a
 *   replace full-frame jump;
 * - flush decision: once the waitContent backlog exceeds the threshold, drop
 *   interpolation and append the whole block;
 * - waitContent drain: on the flush/diverged paths the queue must drop to empty
 *   (otherwise leftover content is emitted again by the next typewriter round).
 */

/** Typewriter frame interval: shared by the body Markdown and the collapsed thinking preview. */
export const SMOOTH_RENDER_INTERVAL_MS = 16;

/** waitContent backlog cap: the typewriter effect is dropped and everything is appended at once when streaming outruns it. */
export const WAIT_CONTENT_FLUSH_THRESHOLD = 50000;

export type StreamUpdatePlan =
  /** Prefix delta: append chunk; a non-null flushNow means the backlog exceeded the cap, so append all of it at once and clear the queue. */
  | { kind: "append"; chunk: string; waitContent: string; flushNow: string | null }
  /** Non-prefix jump (replace full-frame convergence, error-recovery window, ...): set the whole block without animation. */
  | { kind: "diverged"; content: string };

/**
 * Computes the next render decision from what is already painted (currentContent),
 * the typewriter queue (waitContent) and the target content (targetContent).
 *
 * Caller contract:
 * - kind=append and flushNow=null: currentContent += chunk; take waitContent from the return value; keep interpolating through render() as usual.
 * - kind=append and flushNow!=null: stop the timer, call appendContent(flushNow) once, set waitContent to "" (no further render()).
 * - kind=diverged: stop the timer, clear() then appendContent(content), set currentContent to content and waitContent to "".
 */
export function planStreamUpdate(
  currentContent: string,
  waitContent: string,
  targetContent: string,
  flushThreshold: number = WAIT_CONTENT_FLUSH_THRESHOLD,
): StreamUpdatePlan {
  if (targetContent.startsWith(currentContent)) {
    const chunk = targetContent.substring(currentContent.length);
    const nextWait = waitContent + chunk;
    // Too much content backed up: append everything at once (dropping the typewriter effect) and clear the queue.
    if (nextWait.length > flushThreshold) {
      return { kind: "append", chunk, waitContent: "", flushNow: nextWait };
    }
    return { kind: "append", chunk, waitContent: nextWait, flushNow: null };
  }
  // Non-prefix jump: the engine's replace full frame is the authoritative final state —
  // concatenated deltas are not guaranteed to equal it, so the frontend must not assume
  // "concatenation == authority" and has to set the whole block.
  return { kind: "diverged", content: targetContent };
}
