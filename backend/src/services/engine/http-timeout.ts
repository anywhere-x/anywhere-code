/**
  * Injecting a timeout into the SDK's free functions.
 *
  * Why this exists: the `AnywhereClient` constructor in `@anywhere-x/engine-sdk` takes `timeoutMs`, but the three free
  * functions `fetchTransportKey` / `registerProduct` / `rotateProductKey` **take no `signal` and carry no timeout
  * of their own**. When the engine accepts the TCP connection but never answers (restarting, busy with another
  * request, a front proxy is down) they never resolve, which surfaces as "sending a message spins forever" or
  * "startup hangs without an error".
 *
  * They all take a `fetch` parameter, so the timeout is injected from here instead of at every call site.
  * It is a separate file to avoid a `connection.ts` ↔ `seal.ts` circular dependency.
 */

import { EngineError } from "@anywhere-x/engine-sdk";

/** Default timeout for engine calls (ms); same unit as `ENGINE_SDK_TIMEOUT_MS`. */
export const ENGINE_SDK_TIMEOUT_MS = 60_000;

/** An engine's product credential failure is not the browser user's login failure. */
export function engineErrorHttpStatus(error: unknown, fallback = 502): number {
  const e = error as { status?: number; code?: string; retryable?: boolean } | null;
  const status = e?.status;
  const upstreamAuth = status === 401 && error instanceof EngineError;
  const responseStatus = upstreamAuth ? 502 : typeof status === "number" && status >= 400 && status <= 599 ? status : fallback;
  if (responseStatus >= 500) {
    // Fixed diagnostic fields only: upstream messages, URLs, request bodies and
    // credentials are untrusted and never enter the desktop log.
    const code = upstreamAuth ? "ENGINE_AUTH_REJECTED" : e?.code === "ENGINE_TIMEOUT" ? "ENGINE_TIMEOUT" : e?.code === "ENGINE_UNAVAILABLE" ? "ENGINE_UNAVAILABLE" : "ENGINE_ROUTE_FAILED";
    console.warn("[engine-route-failed]", JSON.stringify({ code, http_status: responseStatus, upstream_http_status: upstreamAuth ? 401 : null, retryable: e?.retryable === true }));
  }
  return responseStatus;
}

/** Build a `fetch` that times out (rejecting with `TimeoutError`/`AbortError` so callers can classify it). */
export function fetchWithTimeout(timeoutMs: number = ENGINE_SDK_TIMEOUT_MS): typeof fetch {
  return ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) =>
    fetch(input, { ...init, signal: AbortSignal.timeout(timeoutMs) })) as typeof fetch;
}

/**
  * Turn a transport failure into an error with a status code and a closed code (routes then answer 503/504, not a bare 500).
 *
  * Only the error kind is inspected: timeout → 504 `ENGINE_TIMEOUT`; cannot connect / aborted → 503
  * `ENGINE_UNAVAILABLE`. Both are `retryable: true` — the engine is a hard dependency, but this is a transient
  * failure and must stay distinguishable from "the request is invalid", or the frontend would treat a retryable
 */
export function transportError(err: unknown, what: string): Error {
  const name = err instanceof Error ? err.name : "";
  const timeout = name === "TimeoutError" || name === "AbortError";
  const detail = err instanceof Error ? err.message : String(err);
  return Object.assign(
    new Error(
      timeout
        ? `${what} timed out (no response within ${ENGINE_SDK_TIMEOUT_MS}ms): the engine may be busy or hung`
        : `${what} failed: ${detail}`,
    ),
    {
      status: timeout ? 504 : 503,
      code: timeout ? "ENGINE_TIMEOUT" : "ENGINE_UNAVAILABLE",
      retryable: true,
      cause: err,
    },
  );
}
