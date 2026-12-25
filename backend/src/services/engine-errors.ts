/**
  * The HTTP outbound shape for engine exceptions: turns the three `@anywhere-x/engine-sdk` exception kinds into the route layer's
  * `{error, code, retryable}` response.
 *
  * Why a separate file: the device domain (files/devices) and resource publishing share one error surface, and two
  * copies would inevitably drift; this surface does not depend on which engine is used, only on the SDK's closed code catalogue.
 *
  * Two discipline rules:
  *   1. Branch only on `code`. `detail` is human-facing text that drifts whenever the engine rewords it; the
  *      `error` field in the response is display only and must never be a caller's criterion.
  *   2. Truthful shapes (`reachable: false` / `exists: false` / `timed_out: true` / `not_found`) are 200 return
  *      values and never reach here — this handles real exceptions only.
 */

import type { Response } from "express";
import { EngineError, ProtocolError, TransportError, DeviceV11HttpError } from "@anywhere-x/engine-sdk";

import { EngineNotRegisteredError } from "./engine/errors";
import { engineErrorHttpStatus } from "./engine/http-timeout";

/** The route layer's unified response body (field-for-field identical to the old `sendEngineError` shape; no frontend change). */
export interface EngineErrorBody {
  error: string;
  code: string;
  retryable: boolean;
}

/**
  * Turn any exception into `{status, body}`.
 *
  * Status-code choices:
  *   - `EngineError`: preserve the engine status except upstream 401, which becomes 502;
  *     only product user authentication may challenge the browser with 401.
  *   - Unclassified `TransportError`: 502 (the product-to-engine hop broke) + `retryable: true`.
  *     The caller must still respect each operation's retry and side-effect contract.
  *   - `ProtocolError`: 502 without retry (the response broke the contract; retrying rarely helps).
  *   - unregistered: 503 without retry (a product config problem; retrying will not help).
  *   - anything else: fall back to 500 (or the caller-provided `status`).
 */
export function engineErrorResponse(err: unknown): { status: number; body: EngineErrorBody } {
  if ((err as { code?: unknown } | null)?.code === 'PERMISSION_DENIED') {
    const error = err instanceof EngineError ? err.detail : err instanceof Error ? err.message : 'Device permission denied';
    return { status: 403, body: { error, code: 'PERMISSION_DENIED', retryable: false } };
  }
  if (err instanceof EngineError) {
    return {
      status: engineErrorHttpStatus(err),
      body: { error: err.detail || err.code, code: err.code, retryable: err.retryable },
    };
  }
  if ((err as { status?: number } | null)?.status === 401 && err instanceof DeviceV11HttpError) {
    return { status: 502, body: { error: "Device rejected its connection credential", code: "CREDENTIAL_INVALID", retryable: false } };
  }
  if (err instanceof TransportError) {
    const deviceOperation = 'code' in err && err.code === 'ENGINE_UNAVAILABLE';
    return {
      status: 502,
      body: { error: deviceOperation ? err.message : `Engine unreachable: ${err.message}`,
        code: "ENGINE_UNAVAILABLE", retryable: deviceOperation ? err.retryable : true },
    };
  }
  if (err instanceof ProtocolError) {
    return { status: 502, body: { error: err.message, code: "ENGINE_PROTOCOL", retryable: false } };
  }
  if (err instanceof EngineNotRegisteredError) {
    return { status: 503, body: { error: err.message, code: "ENGINE_NOT_REGISTERED", retryable: false } };
  }
  const shaped = err as { status?: number; code?: string; retryable?: boolean } | null;
  const deviceStatus: Record<string, number> = {
    DEVICE_UNAVAILABLE: 502,
    DEVICE_TLS_VERIFICATION_FAILED: 502,
    CREDENTIAL_INVALID: 502,
    CREDENTIAL_ROTATED: 502,
    AUTHORIZATION_REVOKED: 403,
    DEVICE_UNSUPPORTED: 400,
    FILE_CONFLICT: 409,
    PATH_EXISTS: 409,
    PATH_NOT_FOUND: 404,
    TERMINAL_NOT_FOUND: 404,
    INVALID_ARGUMENT: 400,
    DEVICE_PROTOCOL_INCOMPATIBLE: 409,
    DEVICE_PROTOCOL_TOO_OLD: 409,
    DEVICE_PROTOCOL_VIOLATION: 502,
    TERMINAL_STATE_INVALID: 409,
    TERMINAL_LOST: 410,
    TERMINAL_OUTPUT_LOST: 409,
  };
  const deviceCode = shaped?.code || "";
  return {
    status: ["CREDENTIAL_INVALID", "CREDENTIAL_ROTATED", "AUTHORIZATION_REVOKED"].includes(deviceCode) && shaped?.status === 401 ? deviceStatus[deviceCode]! : shaped?.status ?? deviceStatus[deviceCode] ?? 500,
    body: {
      error: err instanceof Error ? err.message : String(err),
      code: deviceCode,
      retryable: shaped?.retryable ?? deviceCode === "DEVICE_UNAVAILABLE",
    },
  };
}

/** Write the response body following {@link engineErrorResponse}. */
export function sendEngineError(res: Response, err: unknown): void {
  const { status, body } = engineErrorResponse(err);
  res.status(status).json(body);
}

/** The unified device/file argument error (never reaches the engine; stopped at the product boundary). */
export function invalidArgument(message: string, code = "VALIDATION_FAILED"): Error {
  return Object.assign(new Error(message), { status: 400, code, retryable: false });
}
