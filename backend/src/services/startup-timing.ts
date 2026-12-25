import { performance } from "node:perf_hooks";

/** Log fixed phase names and durations only; operation results and failures can contain secrets. */
export async function measureStartupPhase<T>(phase: string, work: () => T | Promise<T>): Promise<T> {
  const started = performance.now();
  console.log(`[startup] ${JSON.stringify({ phase, status: "started" })}`);
  let status = "failed";
  try {
    const value = await work();
    status = "completed";
    return value;
  } finally {
    console.log(`[startup] ${JSON.stringify({ phase, status, duration_ms: Math.round(performance.now() - started) })}`);
  }
}
