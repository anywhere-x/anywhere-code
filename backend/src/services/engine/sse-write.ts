/**
  * Safe SSE frame writes into an Express response, plus backpressure waiting.
 *
  * Why a separate file: the streaming proxies (event stream, process logs, file download) share these two guards,
  * so safe writing during connection close and backpressure lives in one place.
 */

import { Response as ExpressResponse } from "express";

/**
  * Safe stream write — stops res.write from throwing when the connection is gone or already ended.
 *
  * The streaming proxies (download, SSE) share this guard: an upstream disconnect throws while iterating and lands in
  * catch; if the downstream is gone too, a res.write inside catch throws ERR_STREAM_WRITE_AFTER_END /
  * ERR_STREAM_DESTROYED and escapes as an unhandled rejection. So check the connection state first and try/catch the write.
 *
  * @returns whether writing may continue: false means the downstream buffer is full (res.write returned false) and the
  *          caller should wait for "drain" before reading upstream again (backpressure); returns true when the write was
  *          skipped or failed (the connection is gone, so drain will never come).
 */
export function safeStreamWrite(res: ExpressResponse, chunk: string | Buffer): boolean {
  if (res.writableEnded || res.destroyed || !res.writable) return true;
  try {
    return res.write(typeof chunk === "string" ? chunk : Buffer.from(chunk));
  } catch (err) {
    console.warn("[sse-write] res.write failed (client probably disconnected):", err);
    return true;
  }
}

/**
  * Backpressure wait: called after the downstream buffer filled up (res.write returned false); it resolves on drain
  * (buffer emptied) or close (client disconnected), whichever comes first. The listener on the side that did not fire is
  * removed explicitly so repeated backpressure on a large file cannot pile up close listeners (MaxListeners warnings/leaks).
 *
  * Callers should have checked clientClosed / res.destroyed synchronously: events only fire on an event-loop turn, so no
  * close can slip in between the check and registering the listener and leave the wait hanging.
 */
export function waitForDrainOrClose(res: ExpressResponse): Promise<void> {
  return new Promise((resolve) => {
    const onDrain = () => {
      res.off("close", onClose);
      resolve();
    };
    const onClose = () => {
      res.off("drain", onDrain);
      resolve();
    };
    res.once("drain", onDrain);
    res.once("close", onClose);
  });
}
