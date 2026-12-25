import { appStorage } from "./appStorage";

/**
 * Local persistence for model / thinking tier / permission mode / device
 * (appStorage: desktop userData / browser localStorage).
 *
 * Semantics: what is cached is "the preference the user last chose actively", used as the
 * **default for a new session**.
 * - Read: only when taking the default for a new session (home page).
 * - Write: only when the user switches actively (handleModelSwitch / handleThinkingChange /
 *   handlePermissionChange).
 * - Session restore (resolveModelName / restoreThinkingFromParams / sessionData echo) **neither
 *   reads nor writes** — that is the session's historical value, not the user's current
 *   preference, and must not pollute the global default.
 *
 * The result: a new session on the home page carries the last preference; opening an existing
 * session on the detail page uses that session's own values, without interference.
 */

const KEYS = {
  modelId: "anywhere.selection.modelId",
  thinking: "anywhere.selection.thinking",
  permission: "anywhere.selection.permission",
  deviceId: "anywhere.selection.deviceId",
} as const;

/** Safe read: silently falls back to undefined when localStorage is unavailable (private mode and so on) or parsing fails. */
function read(key: string): string | undefined {
  try {
    const v = appStorage.getItem(key);
    return v ?? undefined;
  } catch {
    return undefined;
  }
}

/** Safe write: failures stay silent (functionality is unaffected, only persistence is lost). */
function write(key: string, value: string): void {
  try {
    appStorage.setItem(key, value);
  } catch {
    /* ignore */
  }
}

/** Read all persisted preferences (used as the defaults for a new session). */
export function loadPersistedSelection(): {
  modelId?: string;
  thinking?: string;
  permission?: string;
  deviceId?: string;
} {
  return {
    modelId: read(KEYS.modelId),
    thinking: read(KEYS.thinking),
    permission: read(KEYS.permission),
    deviceId: read(KEYS.deviceId),
  };
}

/** Write persisted preferences (called only on an active user switch; partial writes allowed). */
export function savePersistedSelection(sel: Partial<{
  modelId: string;
  thinking: string;
  permission: string;
  deviceId: string;
}>): void {
  if (sel.modelId !== undefined) write(KEYS.modelId, sel.modelId);
  if (sel.thinking !== undefined) write(KEYS.thinking, sel.thinking);
  if (sel.permission !== undefined) write(KEYS.permission, sel.permission);
  if (sel.deviceId !== undefined) write(KEYS.deviceId, sel.deviceId);
}
