import type { DeviceResultsByOperation, ProcessLogEvent } from "@anywhere-x/engine-sdk";
import { captureTerminalInputRecovery } from "./terminalInputRecovery";

// Device v11 limits the full JSON frame to 32 MiB, with no smaller terminal.input field limit.
// Keep requests small and leave room for multi-MiB pastes within the per-tab backlog limit.
const INPUT_BATCH_BYTES = 64 * 1024;
const INPUT_BUFFER_BYTES = 8 * 1024 * 1024;
const inputEncoder = new TextEncoder();

type InputBatch = {
  buffer: Uint8Array;
  length: number;
  done: Promise<void>;
  settle: () => void;
};

function inputBase64(bytes: Uint8Array): string {
  let binary = "";
  // Bound the number of arguments on browsers with smaller stack limits.
  for (let i = 0; i < bytes.length; i += 8192) binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  return btoa(binary);
}

export type TerminalFetch = (url: string, init?: RequestInit) => Promise<Response>;
export class TerminalRequestError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly detail?: string) { super(message); }
}

export interface TerminalInputBlock {
  error?: TerminalRequestError;
  canResume: boolean;
}

/** Retire a persisted gate only after the product confirms this specific PTY is gone. */
export function clearTerminalInputBlock(sessionId: string, terminalId: string): void {
  captureTerminalInputRecovery(sessionId, terminalId)?.clear();
}

function isMissing(error: unknown): boolean {
  return error instanceof TerminalRequestError && (error.code === "TERMINAL_NOT_FOUND" || error.code === "PROCESS_NOT_FOUND");
}

export async function terminalRequest(fetcher: TerminalFetch, path: string, body?: unknown, signal?: AbortSignal): Promise<Response> {
  const response = await fetcher(path, body === undefined ? { signal } : {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal,
  });
  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new TerminalRequestError(response.status, data.code || "", data.error || response.statusText,
      typeof data.detail === "string" ? data.detail : undefined);
  }
  return response;
}

/** Incremental SSE reader: each chunk is scanned once, including large history frames split across the network. */
export async function readTerminalFrames(response: Response, receive: (event: Record<string, unknown>) => void): Promise<void> {
  if (!response.body) throw new Error("Terminal response has no body");
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let fragments: string[] = [];
  let data: string[] = [];
  const consume = (text: string) => {
    let start = 0;
    for (let end = text.indexOf("\n", start); end !== -1; end = text.indexOf("\n", start)) {
      fragments.push(text.slice(start, end));
      let line = fragments.join("");
      fragments = [];
      if (line.endsWith("\r")) line = line.slice(0, -1);
      if (!line) {
        if (data.length) { const payload = data.join("\n"); data = []; receive(JSON.parse(payload)); }
      } else if (line.startsWith("data:")) {
        const value = line.slice(5);
        data.push(value.startsWith(" ") ? value.slice(1) : value);
      }
      start = end + 1;
    }
    if (start < text.length) fragments.push(text.slice(start));
  };
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      consume(decoder.decode(chunk.value, { stream: true }));
    }
    consume(decoder.decode());
  } catch (error) {
    // A terminal error frame can stop consumption before the server closes its response.
    await reader.cancel().catch(() => {});
    throw error;
  } finally { reader.releaseLock(); }
}

export interface TerminalChannelOptions {
  fetcher: TerminalFetch;
  terminalId?: string;
  /** Confirmed product session that owns terminalId. Process observations leave this unset. */
  inputSessionId?: string;
  process?: { sessionId: string; agentId: string; processId: string; callId?: string };
  write: (data: string | Uint8Array) => void;
  /** Missing UTF-8 bytes in [from, to); the original stream remains usable at next_offset. */
  truncated?: (gap: { from: number; to: number }) => void;
  /** This observation now uses physical file coordinates and cannot be resumed by a new request. */
  snapshot?: () => void;
  missing: () => void;
  ended: () => void;
  error: (error: Error) => void;
  /** Reports input failures independently of output. canResume changes once the in-flight write settles. */
  inputBlocked?: (block: TerminalInputBlock) => void;
}

/** One owner per tab: one output loop, ordered input queue, and one abortable lifetime. */
export class TerminalChannel {
  private controller = new AbortController();
  private observing = false;
  private observation?: AbortController;
  private observationVersion = 0;
  private finished = false;
  private inputQueue: InputBatch[] = [];
  private inputInFlight?: InputBatch;
  private inputBytes = 0;
  private readonly inputRecovery: ReturnType<typeof captureTerminalInputRecovery>;
  private inputFailure?: { error?: TerminalRequestError };
  private restoredPendingInput?: Promise<void>;
  private settleBlockedInput?: () => void;
  private offset = 0;
  private fileSnapshot = false;
  private waitTimer?: ReturnType<typeof setTimeout>;
  private wake?: () => void;
  constructor(private options: TerminalChannelOptions) {
    this.inputRecovery = options.process ? undefined : captureTerminalInputRecovery(options.inputSessionId, options.terminalId);
    const saved = this.inputRecovery?.read();
    if (!saved) return;
    const code = saved.reason === "overflow" ? "TERMINAL_INPUT_OVERFLOW" : "TERMINAL_INPUT_UNCONFIRMED";
    this.inputFailure = saved.reason === "blocked" ? {} : { error: new TerminalRequestError(0, code, code) };
    if (saved.pending) {
      this.restoredPendingInput = saved.pending;
      void saved.pending.then(() => {
        this.restoredPendingInput = undefined;
        this.publishInputBlock();
      });
    }
  }
  get disposed(): boolean { return this.controller.signal.aborted; }
  dispose(): void {
    this.controller.abort();
    this.discardQueuedInput();
    this.inputInFlight?.settle();
    this.pause();
  }
  /** Stop observing without closing the device PTY, clearing scrollback, or discarding its absolute cursor. */
  pause(): void {
    this.observing = false;
    this.observationVersion++;
    this.observation?.abort();
    this.observation = undefined;
    if (this.waitTimer) clearTimeout(this.waitTimer);
    this.waitTimer = undefined;
    this.wake?.();
    this.wake = undefined;
  }
  private wait(ms: number): Promise<void> {
    if (this.disposed) return Promise.resolve();
    return new Promise(resolve => {
      this.wake = resolve;
      this.waitTimer = setTimeout(() => { this.wake = undefined; resolve(); }, ms);
    });
  }
  private handleError(error: unknown): boolean {
    if (this.disposed) return false;
    if (isMissing(error)) {
      this.options.missing(); this.dispose(); return false;
    }
    this.options.error(error instanceof Error ? error : new Error(String(error)));
    return true;
  }
  get inputBlock(): TerminalInputBlock | undefined {
    if (this.disposed || !this.inputFailure || this.inputRecovery?.current() === false) return;
    return { error: this.inputFailure.error, canResume: !this.inputInFlight && !this.restoredPendingInput };
  }
  /** Only an explicit recovery action opens the input gate. Discarded input stays discarded. */
  resumeInput(): boolean {
    if (!this.inputBlock?.canResume) return false;
    this.inputRecovery?.clear();
    this.inputFailure = undefined;
    return true;
  }
  private publishInputBlock(): void {
    const block = this.inputBlock;
    if (block) this.options.inputBlocked?.(block);
  }
  private blockInput(error: TerminalRequestError): void {
    if (this.disposed || this.inputRecovery?.current() === false) return;
    if (isMissing(error)) { this.handleError(error); return; }
    if (this.inputFailure) return;
    this.inputFailure = { error };
    this.discardQueuedInput();
    if (this.inputRecovery) {
      const pending = this.inputInFlight ? new Promise<void>(resolve => { this.settleBlockedInput = resolve; }) : undefined;
      const reason = error.status === 0 && error.code === "TERMINAL_INPUT_OVERFLOW" ? "overflow"
        : error.status === 0 && error.code === "TERMINAL_INPUT_UNCONFIRMED" ? "unconfirmed" : "blocked";
      this.inputRecovery.save({ reason, pending });
    }
    if (this.options.inputBlocked) this.publishInputBlock();
    else this.options.error(error);
  }
  /** Settles when the batch containing this input's last byte is confirmed or discarded. */
  send(data: string): Promise<void> {
    const terminalId = this.options.terminalId;
    if (this.disposed || !terminalId || !data || this.inputFailure || this.inputRecovery?.current() === false) return Promise.resolve();
    const available = INPUT_BUFFER_BYTES - this.inputBytes;
    // UTF-8 uses at least as many bytes as JS uses UTF-16 code units. Avoid encoding
    // arbitrarily large clipboard values, and admit the whole event or none of it.
    const bytes = data.length <= available ? inputEncoder.encode(data) : undefined;
    if (!bytes || bytes.length > available) {
      this.blockInput(new TerminalRequestError(0, "TERMINAL_INPUT_OVERFLOW",
        "Terminal input exceeded the buffer limit. Unsent input was discarded. Check the current line before resuming input."));
      return Promise.resolve();
    }
    const done = this.enqueueInput(bytes);
    if (!this.inputInFlight) void this.drainInput(terminalId);
    return done;
  }
  private enqueueInput(bytes: Uint8Array): Promise<void> {
    let tail = this.inputQueue.at(-1);
    for (let start = 0; start < bytes.length; tail = undefined) {
      let end = Math.min(bytes.length, start + INPUT_BATCH_BYTES - (tail?.length ?? 0));
      // Keep each batch valid UTF-8 even if a PTY adapter decodes each write separately.
      while (end > start && end < bytes.length && (bytes[end] & 0xc0) === 0x80) end--;
      if (end === start) continue;
      const chunk = bytes.subarray(start, end);
      if (tail) {
        const length = tail.length + chunk.length;
        if (length > tail.buffer.length) {
          const grown = new Uint8Array(Math.min(INPUT_BATCH_BYTES, Math.max(length, tail.buffer.length * 2)));
          grown.set(tail.buffer.subarray(0, tail.length));
          tail.buffer = grown;
        }
        tail.buffer.set(chunk, tail.length);
        tail.length = length;
      } else {
        let settle!: () => void;
        const done = new Promise<void>(resolve => { settle = resolve; });
        // Split pastes should release their sent prefix as batches are confirmed.
        const buffer = chunk.length === bytes.length ? bytes : chunk.slice();
        this.inputQueue.push({ buffer, length: chunk.length, done, settle });
      }
      start = end;
    }
    this.inputBytes += bytes.length;
    return this.inputQueue.at(-1)!.done;
  }
  private discardQueuedInput(): void {
    for (const batch of this.inputQueue) {
      this.inputBytes -= batch.length;
      batch.settle();
    }
    this.inputQueue.length = 0;
  }
  private async drainInput(terminalId: string): Promise<void> {
    while (!this.disposed && !this.inputFailure) {
      const batch = this.inputQueue.shift();
      if (!batch) return;
      this.inputInFlight = batch;
      let failure: TerminalRequestError | undefined;
      try {
        const inputId = crypto.randomUUID();
        const response = await terminalRequest(this.options.fetcher, "/api/terminals/input", {
          terminal_id: terminalId, input_id: inputId, data_base64: inputBase64(batch.buffer.subarray(0, batch.length)),
        }, this.controller.signal);
        if (this.disposed) {
          await response.body?.cancel().catch(() => {});
          return;
        }
        // Read to EOF for connection reuse. HTTP 2xx is not the Runtime's input receipt.
        const ack: Partial<DeviceResultsByOperation["terminal.input"]> | null = await response.json();
        // The Runtime's terminal_id differs from the product's. The input_id is echoed unchanged.
        if (ack?.accepted !== true || ack.input_id !== inputId || !ack.terminal_id
          || typeof ack.terminal_id !== "string" || typeof ack.duplicate !== "boolean") {
          throw new Error("Invalid terminal input receipt");
        }
      } catch (error) {
        failure = error instanceof TerminalRequestError ? error : new TerminalRequestError(0, "TERMINAL_INPUT_UNCONFIRMED",
          "Terminal input could not be confirmed. Unsent input was discarded. Check the current line before resuming input.",
          error instanceof Error ? error.message : String(error));
      } finally {
        this.inputInFlight = undefined;
        this.inputBytes -= batch.length;
        this.settleBlockedInput?.();
        this.settleBlockedInput = undefined;
        batch.settle();
      }
      if (this.inputRecovery?.current() === false) { this.discardQueuedInput(); return; }
      const wasBlocked = !!this.inputFailure;
      // Keep the gate closed after clearing the queue: Enter can arrive in a later event.
      if (failure) this.blockInput(failure);
      if (wasBlocked) this.publishInputBlock();
      if (failure || wasBlocked) return;
    }
  }
  /** Resume original-stream cursors only; a new file observation requires a fresh channel at zero. */
  async start(): Promise<void> {
    if (this.observing || this.disposed || this.finished) return;
    if (this.fileSnapshot) {
      this.handleError(new TerminalRequestError(0, "PROCESS_LOG_UNAVAILABLE", "PROCESS_LOG_UNAVAILABLE"));
      return;
    }
    this.observing = true;
    const version = ++this.observationVersion;
    const observation = new AbortController();
    this.observation = observation;
    const current = () => !this.disposed && this.observing && version === this.observationVersion;
    let failures = 0;
    try {
      while (current()) {
        try {
          const process = this.options.process;
          const response = await terminalRequest(this.options.fetcher,
            process ? "/api/sessions/processes/log" : "/api/terminals/output",
            process ? { session_id: process.sessionId, agent_id: process.agentId, process_id: process.processId,
              ...(process.callId ? { call_id: process.callId } : {}), offset: this.offset }
              : { terminal_id: this.options.terminalId, offset: this.offset, follow: true }, observation.signal);
          if (!current()) {
            // A response can arrive after pause/dispose even if its fetcher ignored abort.
            await response.body?.cancel().catch(() => {});
            break;
          }
          let ended = false;
          await readTerminalFrames(response, event => {
            if (!current()) return;
            if (process) {
              const log = event as unknown as ProcessLogEvent;
              if (log.type === "log") {
                if (log.mode === "file_snapshot" && !this.fileSnapshot) {
                  // Physical file bytes cannot be appended to an existing logical-stream cursor.
                  if (this.offset !== 0) throw new TerminalRequestError(0, "PROCESS_LOG_UNAVAILABLE", "PROCESS_LOG_UNAVAILABLE");
                  this.fileSnapshot = true;
                  this.options.snapshot?.();
                }
                if (typeof log.base_offset === "number" && Number.isSafeInteger(log.base_offset) && log.base_offset > this.offset) {
                  this.options.truncated?.({ from: this.offset, to: log.base_offset });
                }
                this.options.write(log.data);
                this.offset = log.next_offset;
              }
              else if (log.type === "error") throw new TerminalRequestError(0, log.code, log.detail || log.code, log.detail);
              else if (log.type === "end") {
                if (log.reason === "device_unreachable") throw new TerminalRequestError(0, "DEVICE_UNREACHABLE", "DEVICE_UNREACHABLE");
                ended = true;
              }
            } else if (event.event === "output" && typeof event.data_base64 === "string") {
              // Both cursors are absolute, including when older bytes were evicted by the bounded device buffer.
              if (typeof event.base_offset === "number" && Number.isSafeInteger(event.base_offset) && event.base_offset > this.offset) this.options.truncated?.({ from: this.offset, to: event.base_offset });
              this.options.write(Uint8Array.from(atob(event.data_base64), ch => ch.charCodeAt(0)));
              if (typeof event.next_offset === "number") this.offset = event.next_offset;
            } else if (event.event === "exit" || event.event === "closed" || event.event === "end") ended = true;
          });
          if (!current()) break;
          if (ended) { this.finished = true; this.options.ended(); break; }
          if (this.fileSnapshot) throw new TerminalRequestError(0, "PROCESS_LOG_UNAVAILABLE", "PROCESS_LOG_UNAVAILABLE");
          failures = 0;
          // Interactive output stays open while the PTY runs. This delay is only a reconnect guard after
          // an unexpectedly closed stream; it is never on the normal input → echo path.
          await this.wait(process ? 1000 : 100);
        } catch (error) {
          if (!current()) break;
          if (this.fileSnapshot && !(error instanceof TerminalRequestError)) {
            const detail = error instanceof Error ? error.message : String(error);
            this.handleError(new TerminalRequestError(0, "PROCESS_LOG_UNAVAILABLE", detail, detail));
            break;
          }
          if (error instanceof TerminalRequestError || ++failures >= 3) { this.handleError(error); break; }
          await this.wait(500 * failures);
        }
      }
    } finally {
      if (version === this.observationVersion) {
        this.observing = false;
        this.observation = undefined;
      }
    }
  }
}
