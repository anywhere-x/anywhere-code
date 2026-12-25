export interface TerminalDimensions { cols: number; rows: number }
function same(a: TerminalDimensions | undefined, b: TerminalDimensions): boolean {
  return a?.cols === b.cols && a.rows === b.rows;
}

/** Deduplicate PTY resizes and serialize them so a slow older request cannot overwrite the latest dimensions. */
export class TerminalSizeQueue {
  private readonly controller = new AbortController();
  private pending?: TerminalDimensions;
  private delivered?: TerminalDimensions;
  private running = false;
  constructor(private send: (dimensions: TerminalDimensions, signal: AbortSignal) => Promise<void>, private error: (error: unknown) => void) {}
  set(dimensions: TerminalDimensions): void {
    if (this.controller.signal.aborted || !Number.isInteger(dimensions.cols) || !Number.isInteger(dimensions.rows) || dimensions.cols < 2 || dimensions.rows < 1) return;
    if (same(this.pending, dimensions) || (!this.running && same(this.delivered, dimensions))) return;
    this.pending = { ...dimensions };
    void this.drain();
  }
  dispose(): void { this.pending = undefined; this.controller.abort(); }
  private async drain(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.pending && !this.controller.signal.aborted) {
        const dimensions = this.pending;
        this.pending = undefined;
        if (same(this.delivered, dimensions)) continue;
        try {
          await this.send(dimensions, this.controller.signal);
          if (!this.controller.signal.aborted) this.delivered = dimensions;
        } catch (error) { if (!this.controller.signal.aborted) this.error(error); }
      }
    } finally { this.running = false; }
  }
}
