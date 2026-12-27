/**
  * Engine timeout constants and error classification shared by the engine services.
  *
  * The SDK's free functions (`fetchTransportKey` / `registerProduct`) carry no default timeout, so every call
  * site injects one through their `fetch` parameter: `identityFetch()` (./identity) wraps `fetch` with a 15 s
  * `AbortSignal.timeout`. It is what `builtin-connection.ts` passes to `registerProduct`, and what
  * `EngineIdentityVerifier` and `ScopedTransportKeyCache` pass to `discover`. `AnywhereClient` instances take
  * `timeoutMs: ENGINE_SDK_TIMEOUT_MS` directly. No helper here wraps `fetch`.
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
