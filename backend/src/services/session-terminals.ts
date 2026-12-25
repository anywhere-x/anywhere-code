import { getDb } from "../db";
import { connectTerminalDevice } from "./device-runtime-client";

const sessionLocks = new Map<string, Promise<void>>();

/** Serialize session resource mutations and input submissions that need to observe the configuration before sending. */
export async function withSessionTerminalLock<T>(sessionId: string, userId: string, action: () => Promise<T>): Promise<T> {
  const key = JSON.stringify([userId, sessionId]);
  const previous = sessionLocks.get(key) || Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const tail = previous.then(() => gate);
  sessionLocks.set(key, tail);
  await previous;
  try {
    return await action();
  } finally {
    release();
    if (sessionLocks.get(key) === tail) sessionLocks.delete(key);
  }
}

/** A session cannot be removed while its interactive shells become inaccessible running resources.
 * A missing PTY is already cleaned; an offline device is not proof of closure and must remain retryable.
 */
export async function closeSessionTerminals(sessionId: string, userId: string): Promise<void> {
  const rows = getDb().prepare("SELECT id, owner_user_id, device_id, stable_device_id, runtime_instance_id, runtime_terminal_id, root FROM terminals WHERE owner_user_id = ? AND session_id = ? AND state = 'running'")
    .all(userId, sessionId) as Array<{ id: string; owner_user_id: string; device_id: string; stable_device_id: string | null; runtime_instance_id: string | null; runtime_terminal_id: string; root: string }>;
  for (const row of rows) {
    let state: string;
    try {
      // Archive must be able to prove that a previous Runtime instance is
      // gone even if an interactive client still has its binding cached.
      const device = await connectTerminalDevice(row, 30_000);
      const result = await device.terminalClose(row.runtime_terminal_id);
      state = result.state;
      if (!["closed", "exited", "lost"].includes(state)) {
        throw Object.assign(new Error("Terminal Runtime did not confirm closure"), { status: 502, code: "TERMINAL_CLOSE_UNCONFIRMED", retryable: true });
      }
    } catch (error) {
      if ((error as { code?: string } | null)?.code !== "TERMINAL_NOT_FOUND") throw error;
      state = "lost";
    }
    getDb().prepare("UPDATE terminals SET state = ?, updated_at = ? WHERE id = ? AND owner_user_id = ?")
      .run(state, new Date().toISOString(), row.id, userId);
  }
}
