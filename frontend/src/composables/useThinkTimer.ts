/**
 * Live timer for the thinking process — the nowTick refreshed every second for "thinking Ns" plus
 * elapsed-time formatting.
 *
 * Extracted from MessageTimeline: the nowTick ref, the nowTickTimer interval and the
 * formatThinkSeconds / thinkElapsed pure functions that were scattered inside the component. Follows
 * useAutoScroll's composable pattern: manages onMounted startup + onBeforeUnmount cleanup itself and
 * returns reactive state plus stateless helper functions.
 *
 * thinkElapsed reads nowTick.value to drive live refresh while streaming; stopped/finished states use
 * endedAt.
 */

import { ref, onMounted, onBeforeUnmount, type Ref } from "vue";
import { serverNow } from "../utils/serverClock";

export function formatThinkSeconds(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s}s`;
  return `${Math.floor(s / 60)}m${s % 60}s`;
}

/**Thinking elapsed time (ms): null when there is no start (startedAt missing); reading now while
 * streaming grows live, reading endedAt in the terminal state (falling back to now). */
export function computeThinkElapsedMs(
  entry: { streaming: boolean; startedAt: number; endedAt?: number },
  now: number,
): number | null {
  if (!entry.startedAt) return null;
  const end = entry.streaming ? now : entry.endedAt || now;
  return Math.max(0, end - entry.startedAt);
}

/**Terminal-state thinking elapsed time: prefer the event fact (model.completed's reasoning_ms
 * projected via the THINK card's content.duration_ms), falling back to timestamp inference — the
 * terminal display no longer passes a frontend-inferred value off as a model call fact. */
export function resolveThinkElapsedMs(
  entry: { streaming: boolean; startedAt: number; endedAt?: number; durationMs?: number },
  now: number,
): number | null {
  if (!entry.streaming && typeof entry.durationMs === "number" && entry.durationMs > 0) {
    return entry.durationMs;
  }
  return computeThinkElapsedMs(entry, now);
}

/**Timer text of a thinking card: shown on every state (brief and deep alike, streaming included),
 * floored at 1s — "0s" next to "Brief thinking" would read broken. null (no measurable start)
 * shows nothing. */
export function thinkTimerText(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return "";
  return formatThinkSeconds(Math.max(ms, 1000));
}

export function useThinkTimer(): {
  nowTick: Ref<number>;
  thinkElapsed: (
    entry: { streaming: boolean; startedAt: number; endedAt?: number; durationMs?: number },
  ) => string;
  thinkElapsedMs: (
    entry: { streaming: boolean; startedAt: number; endedAt?: number; durationMs?: number },
  ) => number | null;
  formatThinkSeconds: typeof formatThinkSeconds;
} {
  // Live timer (the "thinking Ns" of the thinking process)
  const nowTick = ref(serverNow());
  let nowTickTimer: ReturnType<typeof setInterval> | null = null;

  onMounted(() => {
    if (!nowTickTimer)
      nowTickTimer = setInterval(() => {
        nowTick.value = serverNow();
      }, 1000);
  });
  onBeforeUnmount(() => {
    if (nowTickTimer) {
      clearInterval(nowTickTimer);
      nowTickTimer = null;
    }
  });

  function thinkElapsedMs(entry: {
    streaming: boolean;
    startedAt: number;
    endedAt?: number;
    durationMs?: number;
  }): number | null {
    return resolveThinkElapsedMs(entry, nowTick.value);
  }

  function thinkElapsed(entry: {
    streaming: boolean;
    startedAt: number;
    endedAt?: number;
    durationMs?: number;
  }): string {
    return thinkTimerText(thinkElapsedMs(entry));
  }

  return { nowTick, thinkElapsed, thinkElapsedMs, formatThinkSeconds };
}
