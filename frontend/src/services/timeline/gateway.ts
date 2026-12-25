import {
  connectSessionUpdates,
  observeSession,
  historyResetShape,
  openingShape,
  pageShape,
  runDetailShape,
  SessionObservationClosedError,
  TransportError,
  type ObservationHistoryPage,
  type ObservationHistoryReset,
  type ObservationOpening,
  type ObservationRunDetail,
} from "@anywhere-x/engine-sdk/browser";

import { authedFetch, BASE } from "../../api";
import { t } from "../../composables/useLocale";
import { assertUserScope, userScopeVersion } from "../../utils/userScope";
import { asNumber, asObject, asString } from "./json";
import type { TimelineReadError } from "./viewTypes";

/** Error codes owned by the read path (not mixed with the engine's 28 closed codes; distinguished by prefix). */
export const TIMELINE_INVALID_RESPONSE = "TIMELINE_INVALID_RESPONSE";
export const TIMELINE_STREAM_REJECTED = "TIMELINE_STREAM_REJECTED";

const SESSION_TIMELINE_ENDPOINT = `${BASE}/sessions/timeline/read`;
const SESSION_UPDATES_ENDPOINT = `${BASE}/sessions/updates/subscribe`;

/** The two retryable kinds among 4xx (rate limit / timeout); every other 4xx is permanent, so stop connecting and wait for a user action. */
const RETRYABLE_CLIENT_STATUS = new Set([408, 425, 429]);

function readErrorBody(body: unknown): { code: string; message: string; retryable?: boolean } {
  const record = asObject(body);
  if (!record) return { code: "", message: "" };
  // Product backend error shapes: {error: {code, message, retryable}} or {error: "text", code}
  const nested = asObject(record.error);
  if (nested) {
    return {
      code: asString(nested.code) ?? asString(record.code) ?? "",
      message: asString(nested.message) ?? "",
      retryable: typeof nested.retryable === "boolean" ? nested.retryable : undefined,
    };
  }
  return {
    code: asString(record.code) ?? "",
    message: asString(record.error) ?? asString(record.message) ?? "",
    retryable: typeof record.retryable === "boolean" ? record.retryable : undefined,
  };
}

async function readJsonBody(response: Response): Promise<unknown> {
  const text = await response.text();
  if (!text) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

interface SessionObservationLifecycle {
  onReady?(): void;
  onPreviewSnapshot?(): void;
  onReconnect?(): void;
  expandRecent?: number;
}

export function createSessionObservation(
  sessionId: string, limit: number, signal: AbortSignal, lifecycle: SessionObservationLifecycle = {}, agentId?: string,
) {
  const ownerVersion = userScopeVersion();
  const checkCurrent = () => {
    signal.throwIfAborted();
    assertUserScope(ownerVersion);
  };
  async function read(selection: { before?: string; expand_recent?: number; run_id?: never } | { run_id: string; before?: never } = {}): Promise<unknown> {
    checkCurrent();
    let response: Response;
    try {
      response = await authedFetch(SESSION_TIMELINE_ENDPOINT, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session_id: sessionId, agent_id: agentId, ...("run_id" in selection ? selection : { limit, ...selection }) }),
        signal,
      });
    } catch (error) {
      checkCurrent();
      throw new TransportError("Session timeline request failed", error, "safe");
    }
    if (!response.ok) return rejectResponse(response, "TIMELINE_REQUEST_FAILED");
    const data = await readJsonBody(response);
    checkCurrent();
    return data;
  }
  async function rejectResponse(response: Response, fallbackCode: string): Promise<never> {
    // The HTTP rejection still holds if the error body is incomplete.
    const data = await readJsonBody(response).catch(() => null);
    checkCurrent();
    throw readErrorFromResponse(response, data, fallbackCode);
  }

  function invalidPage(): never {
    throw {
      code: TIMELINE_INVALID_RESPONSE,
      message: t("services.timeline.unexpectedShape"),
      status: 200,
      retryable: false,
    } satisfies TimelineReadError;
  }
  async function readOpening(): Promise<ObservationOpening> {
    const data = await read({ expand_recent: lifecycle.expandRecent });
    return openingShape(data) && data.snapshot.session_id === sessionId
      && (agentId === undefined || data.snapshot.agent_id === agentId) ? data : invalidPage();
  }
  return {
    states: observeSession({
      readOpening,
      onPreviewSnapshot: lifecycle.onPreviewSnapshot,
      connect: cursor => {
        checkCurrent();
        return connectSessionUpdates({
          url: path => path,
          authHeaders: {},
          fetchFn: (url, init) => authedFetch(String(url), init),
          parse: response => rejectResponse(response, TIMELINE_STREAM_REJECTED),
        }, SESSION_UPDATES_ENDPOINT, sessionId, cursor, signal, agentId);
      },
    }, sessionId, signal, lifecycle.onReady, lifecycle.onReconnect),
    async readOlder(before: string): Promise<ObservationHistoryPage | ObservationHistoryReset> {
      const data = await read({ before });
      if (historyResetShape(data)) return data;
      return pageShape(data) && !("snapshot" in data) && !("observation_cursor" in data) ? data : invalidPage();
    },
    async readRun(runId: string): Promise<ObservationRunDetail> {
      const data = await read({ run_id: runId });
      return runDetailShape(data, runId) ? data : invalidPage();
    },
  };
}

/** HTTP failure → read-path error (graded by closed code and status, never by copy). */
export function readErrorFromResponse(
  response: Response,
  body: unknown,
  fallbackCode: string,
): TimelineReadError {
  const parsed = readErrorBody(body);
  const status = response.status;
  return {
    code: parsed.code || (status === 401 ? "UNAUTHORIZED" : status === 403 ? "FORBIDDEN" : fallbackCode),
    message: parsed.message || t("services.timeline.requestFailed", { status }),
    status,
    retryable: parsed.retryable ?? (status >= 500 || RETRYABLE_CLIENT_STATUS.has(status)),
  };
}

/** Stream errors preserve structured recovery flags; protocol violations stop rather than loop. */
export function streamFailure(error: unknown): TimelineReadError {
  if (error instanceof SessionObservationClosedError) {
    const reason = error.reason;
    return {
      code: `STREAM_${reason.toUpperCase()}`,
      message: t(reason === "access_revoked"
        ? "composables.sessionSync.accessRevoked"
        : reason === "storage_corrupted" || reason === "journal_format_unsupported"
          ? "composables.sessionSync.storageUnreadable"
          : "composables.sessionSync.streamClosed"),
      status: 0,
      retryable: error.retryable,
    };
  }
  const record = error !== null && typeof error === "object" ? error as Record<string, unknown> : {};
  const status = asNumber(record.status) ?? 0;
  const code = asString(record.code) ?? (record.name === "ProtocolError" ? "STREAM_PROTOCOL_ERROR" : "STREAM_TRANSPORT_FAILED");
  const transientCodes = new Set(["STREAM_TRANSPORT_FAILED", "ENGINE_TIMEOUT", "ENGINE_UNAVAILABLE", "DEVICE_UNAVAILABLE", "DEVICE_UNREACHABLE"]);
  return {
    code,
    message: asString(record.message) ?? asString(record.detail) ?? t("composables.sessionSync.streamInterrupted"),
    status,
    retryable: typeof record.retryable === "boolean" ? record.retryable
      : record.name === "ProtocolError" ? false
        : status > 0 ? status >= 500 || RETRYABLE_CLIENT_STATUS.has(status) : transientCodes.has(code),
  };
}
