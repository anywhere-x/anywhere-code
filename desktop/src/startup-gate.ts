export class StartupCancelledError extends Error {
  constructor() { super("Application startup cancelled"); }
}

/** One cancellation and first-failure authority for concurrent startup phases. */
export class StartupGate {
  private readonly controller = new AbortController();
  readonly signal = this.controller.signal;

  stop(reason: unknown = new StartupCancelledError()): void {
    if (!this.signal.aborted) this.controller.abort(reason);
  }

  assertActive(): void {
    if (this.signal.aborted) throw this.signal.reason;
  }

  /** Only for waits, not resource acquisition: acquired resources must be recorded before cancellation. */
  wait<T>(pending: Promise<T>): Promise<T> {
    return new Promise((resolve, reject) => {
      const aborted = () => reject(this.signal.reason);
      if (this.signal.aborted) aborted();
      else this.signal.addEventListener("abort", aborted, { once: true });
      pending.then((value) => {
        this.signal.removeEventListener("abort", aborted);
        if (this.signal.aborted) reject(this.signal.reason);
        else resolve(value);
      }, (error: unknown) => {
        this.signal.removeEventListener("abort", aborted);
        this.stop(error);
        reject(this.signal.reason);
      });
    });
  }
}
