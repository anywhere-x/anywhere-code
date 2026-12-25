import type { ChildProcess } from "node:child_process";

/**
 * Runtime child-process supervision: the engine/backend exits unexpectedly after becoming ready -> a bounded
 * number of backoff restarts; past the limit it gives up and reports through a callback (the desktop shell then
 * tells the user "the engine has stopped").
 *
 * Immediate startup exits are not handled here (lifecycle.rejectOnEarlyExit fails fast with the real log); this
 * module only supervises exits during the runtime of a process that was ready at some point.
 *
 * Policy:
 * - Backoff restart: 3 attempts by default, with 2s/4s/8s intervals;
 * - Stable-run reset: if the child exits after surviving >= stableUptimeMs (60s by default), that is treated as
 *   an independent fault rather than a crash loop and the restart counter resets — an occasional crash during
 *   long operation always recovers, while only rapid consecutive crashes exhaust the budget and reach "stopped";
 * - A manual exit (stop() before app quit) never triggers a restart; an already scheduled restart wait is cancelled.
 *
 * Pure Node logic (no Electron dependency) with injectable sleep/now, so unit tests can drive it.
 */

export const DEFAULT_RESTART_DELAYS: readonly number[] = [2_000, 4_000, 8_000];
export const DEFAULT_STABLE_UPTIME_MS = 60_000;

export interface ExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface SupervisorOptions {
  /**Log label ("engine" / "backend"). */
  label: string;
  /**Start the child process again on restart (returns the new handle). */
  respawn: () => ChildProcess;
  /**Backoff interval sequence; its length is the maximum number of restarts. Default [2s, 4s, 8s]. */
  delays?: readonly number[];
  /**Stable-run threshold: an exit after surviving longer than this resets the restart counter. 60s by default. */
  stableUptimeMs?: number;
  /**Wait injection (for tests); production uses a cancellable internal setTimeout. */
  sleep?: (ms: number) => Promise<void>;
  /**Clock injection (for tests). */
  now?: () => number;
  onRestart?: (info: ExitInfo & { attempt: number; delayMs: number }) => void;
  onGiveUp?: (info: ExitInfo & { restarts: number }) => void;
}

interface PendingDelay {
  cancel: () => void;
}

export class ChildSupervisor {
  private readonly label: string;
  private readonly respawnFn: () => ChildProcess;
  private readonly delays: readonly number[];
  private readonly stableUptimeMs: number;
  private readonly sleepFn?: (ms: number) => Promise<void>;
  private readonly nowFn: () => number;
  private readonly onRestart?: SupervisorOptions["onRestart"];
  private readonly onGiveUp?: SupervisorOptions["onGiveUp"];

  private child: ChildProcess | null = null;
  private childStartedAt = 0;
  private attempts = 0;
  private stopped = false;
  private exitHandled = false;
  private pendingDelay: PendingDelay | null = null;

  constructor(opts: SupervisorOptions) {
    this.label = opts.label;
    this.respawnFn = opts.respawn;
    this.delays = opts.delays ?? DEFAULT_RESTART_DELAYS;
    this.stableUptimeMs = opts.stableUptimeMs ?? DEFAULT_STABLE_UPTIME_MS;
    this.sleepFn = opts.sleep;
    this.nowFn = opts.now ?? (() => Date.now());
    this.onRestart = opts.onRestart;
    this.onGiveUp = opts.onGiveUp;
  }

  /**Start supervising a child process (called once; later restarts take over the new handle automatically). */
  watch(child: ChildProcess): void {
    this.detach();
    this.child = child;
    this.exitHandled = false;
    this.childStartedAt = this.nowFn();
    child.once("exit", this.handleExit);
    // An asynchronous spawn failure (e.g. the binary was deleted, ENOENT) emits error+close but no exit —
    // listening only to exit would leave supervision parked on a dead handle. close and exit are deduplicated;
    // error (the rare form not followed by close) is treated as an exit.
    child.once("close", this.handleExit);
    child.once("error", this.handleError);
  }

  private handleError = (err: Error): void => {
    if (this.stopped) return;
    console.error(`[${this.label}] 子进程 error 事件（${err.message}），按意外退出处理`);
    this.handleExit(null, null);
  }

  /**Stop supervising (called by the manual-exit path): no more restarts and any scheduled wait is cancelled. */
  stop(): void {
    this.stopped = true;
    this.pendingDelay?.cancel();
    this.pendingDelay = null;
    this.detach();
  }

  /**Number of restarts used so far (for tests/diagnostics). */
  get restartCount(): number {
    return this.attempts;
  }

  private detach(): void {
    if (this.child) {
      // A child has three terminal/error listeners. Remove all of them before
      // handing ownership to a replacement; late events from the old process
      // must never be routed through the current handleExit closure.
      this.child.removeListener("exit", this.handleExit);
      this.child.removeListener("close", this.handleExit);
      this.child.removeListener("error", this.handleError);
      this.child = null;
    }
  }

  private handleExit = (code: number | null, signal: NodeJS.Signals | null): void => {
    if (this.stopped) return;
    if (this.exitHandled) return; // dedupe the exit and close events
    this.exitHandled = true;
    const uptime = this.nowFn() - this.childStartedAt;
    if (uptime >= this.stableUptimeMs) {
      // Exit after a stable run: an independent fault, so the counter resets (only a crash loop exhausts the budget).
      this.attempts = 0;
    }
    const info: ExitInfo = { code, signal };
    if (this.attempts >= this.delays.length) {
      console.error(
        `[${this.label}] 运行期退出且重启次数已耗尽（code=${code} signal=${signal}），停止自动重启`,
      );
      this.onGiveUp?.({ ...info, restarts: this.delays.length });
      return;
    }
    const delayMs = this.delays[this.attempts];
    this.attempts += 1;
    console.warn(
      `[${this.label}] 运行期意外退出（code=${code} signal=${signal}），` +
        `${delayMs / 1000}s 后第 ${this.attempts}/${this.delays.length} 次重启`,
    );
    this.onRestart?.({ ...info, attempt: this.attempts, delayMs });
    void (async () => {
      await this.wait(delayMs);
      if (this.stopped) return; // stop() happened during the wait (app quit) -> abandon the restart
      try {
        this.watch(this.respawnFn());
        console.log(`[${this.label}] 已重启（第 ${this.attempts} 次）`);
      } catch (err) {
        console.error(`[${this.label}] 重启拉起失败，停止自动重启:`, err);
        this.onGiveUp?.({ ...info, restarts: this.attempts });
      }
    })();
  };

  /**Backoff wait: tests inject sleep; production uses a cancellable setTimeout (so stop() leaves no dangling timer). */
  private wait(ms: number): Promise<void> {
    if (this.sleepFn) return this.sleepFn(ms);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pendingDelay = null;
        resolve();
      }, ms);
      this.pendingDelay = {
        cancel: () => {
          clearTimeout(timer);
          this.pendingDelay = null;
          resolve();
        },
      };
    });
  }
}
