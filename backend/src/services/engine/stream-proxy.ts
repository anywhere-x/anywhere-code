/** Forward observation frames and acknowledge each frame after the client accepts it. */
import { Response } from "express";
import { AGENT_STREAM_LIMITS, EngineError, type SseConnection } from "@anywhere-x/engine-sdk";

import { getClient } from "./connection";
import { engineErrorHttpStatus } from "./http-timeout";
import { safeStreamWrite } from "./sse-write";

/** Bound the product socket as well as the engine socket; timeout closes without acknowledging. */
function waitForDownstream(res: Response): Promise<boolean> {
  return new Promise((resolve) => {
    const finish = (drained: boolean) => {
      clearTimeout(timer);
      res.off("drain", onDrain);
      res.off("close", onClose);
      resolve(drained);
    };
    const onDrain = () => finish(true);
    const onClose = () => finish(false);
    const timer = setTimeout(() => {
      finish(false);
      res.destroy();
    }, AGENT_STREAM_LIMITS.write_timeout_s * 1000);
    res.once("drain", onDrain);
    res.once("close", onClose);
  });
}

function frame(event: string, data: string, id?: string): string {
  return `${id ? `id: ${id}\n` : ""}event: ${event}\ndata: ${data}\n\n`;
}

interface StreamFailure {
  status: number;
  code: string;
  message: string;
  retryable: boolean;
}

/** Structured flags and codes decide recovery; display text never does. */
function describeEngineError(err: unknown): StreamFailure {
  const error = err as { code?: unknown; retryable?: unknown; status?: number } | null;
  const status = engineErrorHttpStatus(err);
  const protocolError = err instanceof Error && err.name === "ProtocolError";
  const code = typeof error?.code === "string" ? error.code : protocolError ? "STREAM_PROTOCOL_ERROR" : "STREAM_TRANSPORT_FAILED";
  const retryable = typeof error?.retryable === "boolean" ? error.retryable
    : protocolError ? false
    : err instanceof EngineError ? err.status >= 500 || [408, 425, 429].includes(err.status)
      : typeof error?.status === "number" ? status >= 500 || [408, 425, 429].includes(status) : true;
  return {
    status,
    code,
    message: err instanceof EngineError ? err.detail : err instanceof Error ? err.message : String(err),
    retryable,
  };
}

function isAccessRevoked(code: string, error: unknown): boolean {
  return [
    "UNAUTHORIZED", "FORBIDDEN", "SESSION_NOT_FOUND", "SESSION_ARCHIVED", "ENGINE_CONTEXT_STALE",
    "ENGINE_CONNECTION_NOT_FOUND", "ENGINE_CONNECTION_REMOVED", "ENGINE_CREDENTIAL_UNAVAILABLE",
  ].includes(code) || [401, 403].includes((error as { status?: number })?.status ?? 0);
}

function writeSseHead(res: Response): void {
  res.writeHead(200, {
    "Content-Type": "text/event-stream",
    "Cache-Control": "no-cache",
    Connection: "keep-alive",
    "X-Accel-Buffering": "no",
  });
}

export function proxySessionUpdates(res: Response, sessionId: string, cursor: string, userId: string, agentId?: string): Promise<void> {
  return proxyEvents(res, signal => getClient(userId).streamSessionUpdates(sessionId, cursor, { signal, ...(agentId === undefined ? {} : { agent_id: agentId }) }),
    event => frame(event.event, JSON.stringify(event.data), event.event === "update" ? event.id : undefined),
    (failure, error) => {
      if (isAccessRevoked(failure.code, error)) {
        safeStreamWrite(res, frame("closed", JSON.stringify({ reason: "access_revoked" })));
      }
    });
}

export function proxyProcessDirectoryUpdates(res: Response, sessionId: string, cursor: string, userId: string): Promise<void> {
  return proxyEvents(res, signal => getClient(userId).streamProcessDirectory(sessionId, cursor, signal),
    event => frame(event.event, JSON.stringify(event.data)),
    (failure, error) => {
      const reason = failure.code === "SESSION_ARCHIVED" || failure.code === "SESSION_NOT_FOUND"
        ? "session_unavailable"
        : isAccessRevoked(failure.code, error) ? "authorization_revoked" : "engine_unavailable";
      safeStreamWrite(res, frame("closed", JSON.stringify({ reason })));
    });
}

async function proxyEvents<Event>(
  res: Response,
  open: (signal: AbortSignal) => Promise<SseConnection<Event>>,
  encode: (event: Event) => string,
  writeFailure?: (failure: StreamFailure, error: unknown) => void,
): Promise<void> {
  const abortCtrl = new AbortController();
  let clientClosed = false;
  const onClose = () => {
    clientClosed = true;
    abortCtrl.abort();
  };
  res.on("close", onClose);

  let connection: SseConnection<Event> | undefined;
  try {
    connection = await open(abortCtrl.signal);
    if (clientClosed || res.destroyed || res.writableEnded) return;
    writeSseHead(res);
    for await (const event of connection.events) {
      if (clientClosed || res.destroyed || res.writableEnded || !res.writable) break;
      // Do not use safeStreamWrite here: its swallowed write failures must never count as consumption.
      const writable = res.write(encode(event));
      if (!writable && !clientClosed && !res.destroyed && !res.writableEnded && !await waitForDownstream(res)) break;
      if (clientClosed || res.destroyed || res.writableEnded || !res.writable) break;
      connection.acknowledge(event);
    }
  } catch (err) {
    if (!clientClosed && !res.destroyed && !res.writableEnded && !(err instanceof Error && err.name === "AbortError")) {
      const failure = describeEngineError(err);
      if (!res.headersSent) res.status(failure.status).json({ error: failure });
      else writeFailure?.(failure, err);
    }
  } finally {
    if (connection) {
      try {
        await connection.close();
      } catch {
        console.warn("[stream-proxy] failed to close the upstream event stream");
      }
    }
    res.off("close", onClose);
    if (!res.writableEnded && !res.destroyed) res.end();
  }
}
