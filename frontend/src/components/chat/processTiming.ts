/** Display inputs only; lifecycle and timestamps always come from process records. */
export interface ProcessTimingInput {
  active: boolean;
  state: string;
  started_at?: string | null;
  finished_at?: string | null;
  duration_ms?: number | null;
}

export interface ProcessTiming {
  kind: "running" | "duration";
  durationMs: number;
}

function timestamp(value: string | null | undefined): number | null {
  if (!value?.trim()) return null;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

/** `nowMs` must use the server clock. It never supplies an inferred finish time. */
export function processTiming(process: ProcessTimingInput, nowMs: number): ProcessTiming | null {
  const startedAt = timestamp(process.started_at);
  if (process.active && process.state === "running") {
    if (startedAt === null || !Number.isFinite(nowMs)) return null;
    // Small clock corrections must not produce negative elapsed time.
    return { kind: "running", durationMs: Math.max(0, nowMs - startedAt) };
  }

  if (typeof process.duration_ms === "number" && Number.isFinite(process.duration_ms)
    && process.duration_ms >= 0) {
    return { kind: "duration", durationMs: process.duration_ms };
  }
  const finishedAt = timestamp(process.finished_at);
  if (startedAt === null || finishedAt === null || finishedAt < startedAt) return null;
  return { kind: "duration", durationMs: finishedAt - startedAt };
}

/** Live processes stay first; history uses the recorded finish, falling back to its start. */
export function compareProcessOrder(left: ProcessTimingInput, right: ProcessTimingInput): number {
  const live = (process: ProcessTimingInput) => process.active && process.state === "running";
  const runningFirst = Number(live(right)) - Number(live(left));
  if (runningFirst) return runningFirst;
  const orderTime = (process: ProcessTimingInput) =>
    (!live(process) ? timestamp(process.finished_at) : null) ?? timestamp(process.started_at) ?? 0;
  return orderTime(right) - orderTime(left)
    || (timestamp(right.started_at) ?? 0) - (timestamp(left.started_at) ?? 0);
}

/** Whole elapsed seconds, with hours retained for long-lived processes. */
export function formatProcessDuration(durationMs: number): string {
  if (!Number.isFinite(durationMs) || durationMs < 0) return "";
  const totalSeconds = Math.floor(durationMs / 1000);
  const seconds = String(totalSeconds % 60).padStart(2, "0");
  const totalMinutes = Math.floor(totalSeconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}:${seconds}`;
  return `${Math.floor(totalMinutes / 60)}:${String(totalMinutes % 60).padStart(2, "0")}:${seconds}`;
}
