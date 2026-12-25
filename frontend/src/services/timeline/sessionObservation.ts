import { startSessionObservation as observe, InvalidObservationError, type ObservationCallbacks } from "@anywhere-x/conversation-data/observation";
import { t } from "../../composables/useLocale";
import { onUserScopeReset } from "../../utils/userScope";
import { createSessionObservation, streamFailure, TIMELINE_INVALID_RESPONSE } from "./gateway";
import type { TimelineReadError } from "./viewTypes";

interface SessionObservationOptions extends Omit<ObservationCallbacks, "onFailure"> {
  limit: number;
  expandRecent?: number;
  agentId?: string;
  onReady?(): void;
  onReconnect?(): void;
  onFailure(failure: TimelineReadError, source: "stream" | "history" | "run"): void;
}

/** Bind the current login, product gateway and localized error messages. */
export function startSessionObservation(sessionId: string, options: SessionObservationOptions) {
  const handle = observe({ sessionId, agentId: options.agentId }, (signal, onPreviewSnapshot) =>
    createSessionObservation(sessionId, options.limit, signal, {
      expandRecent: options.expandRecent, onReady: options.onReady, onReconnect: options.onReconnect, onPreviewSnapshot,
    }, options.agentId), {
      onHistoryReset: options.onHistoryReset,
      onState: options.onState,
      onFailure(error, source) {
        options.onFailure(error instanceof InvalidObservationError ? {
          code: TIMELINE_INVALID_RESPONSE,
          message: t(error.scope === "detail" ? "composables.sessionSync.runDetailMismatch" : "api.requestFailed"),
          status: 200, retryable: false,
        } : streamFailure(error), source);
      },
    });
  const unsubscribe = onUserScopeReset(handle.close);
  return { ...handle, done: handle.done.finally(unsubscribe), close() { unsubscribe(); handle.close(); } };
}
