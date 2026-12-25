import type Database from 'better-sqlite3';

/** Persisted identity from the already-authorized product terminal row and the
 * current device binding. Never construct this object from an HTTP body alone. */
export interface TerminalResizeBinding {
  deviceRef: string;
  stableDeviceId: string;
  runtimeInstanceId: string;
  runtimeTerminalId: string;
}
function failure(code: string, message: string, status = 409): never {
  throw Object.assign(new Error(message), { code, status, retryable: false });
}

/** Allocate before network dispatch, after the user/terminal authorization gate.
 * A rejected or lost resize still consumes its number: sequence gaps are safe,
 * reusing a number or resetting it across HTTP requests is not. */
export function allocateTerminalResizeSequence(db: Database.Database, ownerUserId: string,
  terminalId: string, binding: Readonly<TerminalResizeBinding>): string {
  if (![ownerUserId, terminalId, binding.deviceRef, binding.stableDeviceId, binding.runtimeInstanceId, binding.runtimeTerminalId]
    .every(value => typeof value === 'string' && value.length > 0)) {
    return failure('INVALID_ARGUMENT', 'Complete authorized terminal identity is required', 400);
  }
  return db.transaction(() => {
    const row = db.prepare(`SELECT device_id, stable_device_id, runtime_instance_id, runtime_terminal_id,
      state, next_resize_seq FROM terminals WHERE id = ? AND owner_user_id = ?`).get(terminalId, ownerUserId) as {
      device_id: string; stable_device_id: string; runtime_instance_id: string; runtime_terminal_id: string;
      state: string; next_resize_seq: number;
    } | undefined;
    if (!row) return failure('TERMINAL_NOT_FOUND', 'Terminal was not found', 404);
    // Existing product device_id is a catalogue reference, not the stable ID.
    if (row.device_id !== binding.deviceRef || row.stable_device_id !== binding.stableDeviceId
      || row.runtime_instance_id !== binding.runtimeInstanceId || row.runtime_terminal_id !== binding.runtimeTerminalId) {
      return failure('TERMINAL_STATE_INVALID', 'Terminal device or Runtime identity changed');
    }
    if (row.state !== 'running') return failure('TERMINAL_STATE_INVALID', 'Terminal is not running');
    const previous = row.next_resize_seq;
    if (!Number.isSafeInteger(previous) || previous < 0) return failure('TERMINAL_STATE_INVALID', 'Persisted resize sequence is invalid');
    if (previous === Number.MAX_SAFE_INTEGER) return failure('RESOURCE_EXHAUSTED', 'Terminal resize sequence has reached its storage limit');
    const next = previous + 1;
    const result = db.prepare(`UPDATE terminals SET next_resize_seq = ? WHERE id = ? AND owner_user_id = ?
      AND device_id = ? AND stable_device_id = ? AND runtime_instance_id = ? AND runtime_terminal_id = ?
      AND state = 'running' AND next_resize_seq = ?`).run(next, terminalId, ownerUserId, binding.deviceRef,
      binding.stableDeviceId, binding.runtimeInstanceId, binding.runtimeTerminalId, previous);
    if (result.changes !== 1) return failure('TERMINAL_STATE_INVALID', 'Terminal changed while allocating resize sequence');
    return String(next);
  }).immediate();
}
