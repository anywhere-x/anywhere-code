/**
 * Desktop notification dispatcher (desktop mode only; every call is a no-op on web deployment, where
 * the bridge does not exist).
 *
 * Two event sources feed in: the current session's SSE (useSessionSync, precise) and the full polling
 * projection (useSessionStatus, covering background sessions). Same-key 20s dedupe is the safety net
 * at this layer (the main process has a second one), guaranteeing one popup no matter how many
 * sources deliver. external_execution is not notified — that is a machine wait (a subagent running
 * synchronously / waiting on a tool) and the task is still progressing (consistent with the sidebar
 * status dot semantics).
 */
import { userScopeOwner } from "../utils/userScope";
import { appStorage } from "../utils/appStorage";
import { t } from "./useLocale";

export type DesktopNotifyKind = "done" | "paused";

export interface DesktopNotifyPayload {
  identity?: string;
  sessionId?: string;
  kind: DesktopNotifyKind;
  title: string;
  body: string;
}

type NotifySender = (payload: DesktopNotifyPayload) => void;

/** Desktop notification switch (an app preference, on by default; the main process also has the system-level notification permission). */
export const DESKTOP_NOTIFY_KEY = "anywhere.desktop.notify";

export function desktopNotifyEnabled(): boolean {
  try {
    return appStorage.getItem(DESKTOP_NOTIFY_KEY) !== "0";
  } catch {
    return true;
  }
}

export function setDesktopNotifyEnabled(value: boolean): void {
  try {
    appStorage.setItem(DESKTOP_NOTIFY_KEY, value ? "1" : "0");
  } catch {
    /* losing persistence does not affect this session */
  }
}

// ── send channel (injectable, for unit tests) ──
let sender: NotifySender = (payload) => {
  try {
    window.anywhereDesktop?.notify(payload);
  } catch {
    /* silent: a notification failure does not affect functionality */
  }
};

/** @internal unit-test injection only; production code must not call this. */
export function _setDesktopNotifySenderForTest(s: NotifySender | null): void {
  sender = s ?? ((payload) => window.anywhereDesktop?.notify(payload));
}

/** @internal resets the dedupe state for unit tests; production code must not call this. */
export function _resetDesktopNotifyForTest(): void {
  recentKeys.clear();
}

const DEDUPE_MS = 20_000;
const recentKeys = new Map<string, number>();

function fire(payload: DesktopNotifyPayload): void {
  if (!desktopNotifyEnabled()) return;
  const now = Date.now();
  const key = `${payload.sessionId ?? "-"}:${payload.kind}:${payload.identity ?? "legacy"}`;
  if (payload.identity) {
    const storageKey = `anywhere.notified:${encodeURIComponent(userScopeOwner() ?? "local")}`;
    let identities: string[] = [];
    try { const parsed: unknown = JSON.parse(appStorage.getItem(storageKey) ?? "[]"); if (Array.isArray(parsed)) identities = parsed.filter((id): id is string => typeof id === "string"); } catch { /* malformed preference is discarded */ }
    if (identities.includes(key)) return;
    appStorage.setItem(storageKey, JSON.stringify([...identities, key].slice(-512)));
  }
  const last = recentKeys.get(key) ?? 0;
  if (now - last < DEDUPE_MS) return;
  recentKeys.set(key, now);
  if (recentKeys.size > 128) {
    for (const [k, t] of recentKeys) {
      if (now - t > DEDUPE_MS) recentKeys.delete(k);
    }
  }
  sender(payload);
}

function sessionLabel(title: string | undefined | null): string {
  const trimmed = (title || "").trim();
  return trimmed.length > 40 ? `${trimmed.slice(0, 40)}…` : trimmed || t("composables.desktopNotify.untitledSession");
}

/** Task finished (one reply ran to the end and went back to idle). */
export function notifySessionDone(sessionId: string, title?: string | null, identity?: string, outcome = "completed"): void {
  fire({
    sessionId,
    kind: "done",
    identity,
    title: t(outcome === "completed" ? "composables.desktopNotify.doneTitle" : "composables.desktopNotify.endedTitle"),
    body: t(outcome === "completed" ? "composables.desktopNotify.doneBody" : "composables.desktopNotify.endedBody", { session: sessionLabel(title) }),
  });
}

/**
 * The session is paused waiting for the user (HITL).
 * reason semantics match the sidebar status dot: user_confirm=permission confirmation;
 * user_input=AskUserQuestion Q&A; external_execution is not notified (a machine wait — a subagent is
 * running / waiting on a tool via WaitMailbox, and the task is still progressing).
 */
export function notifySessionPaused(
  sessionId: string,
  reason: string | null | undefined,
  title?: string | null,
  identity?: string,
): void {
  if (reason === "user_confirm") {
    fire({
      sessionId,
      kind: "paused",
      identity,
      title: t("composables.desktopNotify.confirmTitle"),
      body: t("composables.desktopNotify.confirmBody", { session: sessionLabel(title) }),
    });
  } else if (reason === "user_input") {
    fire({
      sessionId,
      kind: "paused",
      identity,
      title: t("composables.desktopNotify.inputTitle"),
      body: t("composables.desktopNotify.inputBody", { session: sessionLabel(title) }),
    });
  }
}
