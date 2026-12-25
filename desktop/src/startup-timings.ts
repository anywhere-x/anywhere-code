import { performance } from "node:perf_hooks";

/** Fixed phase names only: never attach environment, URLs, credentials or error messages. */
export class StartupTimings {
  private readonly started: number;
  constructor(
    private readonly now: () => number = () => performance.now(),
    private readonly log: (line: string) => void = (line) => console.log(line),
  ) { this.started = now(); }

  async measure<T>(phase: string, work: () => T | Promise<T>): Promise<T> {
    const started = this.now();
    this.log(`[startup] ${JSON.stringify({ phase, status: "started", elapsed_ms: Math.round(started - this.started) })}`);
    let status = "failed";
    try {
      const result = await work();
      status = "completed";
      return result;
    } finally {
      const ended = this.now();
      this.log(`[startup] ${JSON.stringify({ phase, status, duration_ms: Math.round(ended - started), elapsed_ms: Math.round(ended - this.started) })}`);
    }
  }
}
