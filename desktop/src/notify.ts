import { ipcMain, Notification, type BrowserWindow } from "electron";

/**
 * Desktop system notifications — the renderer asks over IPC to pop an OS notification
 * (task finished / user decision needed, etc.). Desktop mode only; in a web deployment
 * the renderer has no bridge, so it is a natural no-op.
 *
 * Both the interruption gate and the anti-flood limits live in the main process:
 * - Window visible and focused means the user is already looking at the app, so drop it
 *   (the app itself shows status dots / cards);
 * - Same key (session + event) is deduplicated for 20s (SSE and the 5s poll both deliver
 *   the same event, one after the other);
 * - At most 5 notifications per 30s sliding window (several sessions finishing together
 *   must not flood).
 *
 * Clicking a notification → restore the window and send sessionId back; the renderer uses
 * it to navigate to that session.
 */

interface NotifyPayload {
  identity?: string;
  sessionId?: string;
  kind: "done" | "paused";
  title: string;
  body: string;
}

const DEDUPE_MS = 20_000;
const BURST_WINDOW_MS = 30_000;
const BURST_MAX = 5;

export function setupDesktopNotify(getWindow: () => BrowserWindow | null): void {
  const recentKeys = new Map<string, number>();
  const shownAt: number[] = [];

  ipcMain.on("anywhere:notify", (_e, raw: unknown) => {
    const payload = normalize(raw);
    if (!payload) return;
    const win = getWindow();
    if (!win || win.isDestroyed()) return;
    if (!Notification.isSupported()) return;
    // Interruption gate: don't pop while the user is looking at the app (it already shows live feedback).
    if (win.isVisible() && win.isFocused()) return;

    const now = Date.now();
    const key = `${payload.sessionId ?? "-"}:${payload.kind}:${payload.identity ?? "legacy"}`;
    const last = recentKeys.get(key) ?? 0;
    if (now - last < DEDUPE_MS) return;
    recentKeys.set(key, now);
    if (recentKeys.size > 64) {
      for (const [k, t] of recentKeys) {
        if (now - t > DEDUPE_MS) recentKeys.delete(k);
      }
    }
    // Sliding-window rate limit: drop the excess (no queueing for later — a stale notification is meaningless).
    while (shownAt.length && now - shownAt[0] > BURST_WINDOW_MS) shownAt.shift();
    if (shownAt.length >= BURST_MAX) return;
    shownAt.push(now);

    const notification = new Notification({
      title: payload.title.slice(0, 80),
      body: payload.body.slice(0, 200),
    });
    notification.on("click", () => {
      if (win.isDestroyed()) return;
      if (win.isMinimized()) win.restore();
      win.show();
      win.focus();
      // Send the session id back: the renderer navigates to that session (notification lands in context).
      if (payload.sessionId) {
        win.webContents.send("anywhere:notify:clicked", payload.sessionId);
      }
    });
    notification.show();
  });
}

function normalize(raw: unknown): NotifyPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const body = raw as Record<string, unknown>;
  const title = typeof body.title === "string" ? body.title.trim() : "";
  const text = typeof body.body === "string" ? body.body.trim() : "";
  if (!title || !text) return null;
  if (body.kind !== "done" && body.kind !== "paused") return null;
  return {
    identity: typeof body.identity === "string" ? body.identity.slice(0, 512) : undefined,
    sessionId: typeof body.sessionId === "string" ? body.sessionId.slice(0, 128) : undefined,
    kind: body.kind,
    title,
    body: text,
  };
}
