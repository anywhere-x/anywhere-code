/**
 * Local cache of the files opened on the right — bucketed by session.
 *
 * Semantics: open files are view state "of this session" (session A has a.md open, session B has
 * b.md, and they do not interfere). Early on it was bucketed by "device + workspace", so any
 * binding change inside a session (manually switching device or picking a project, or the binding
 * sync after an agent SwitchDevice) replaced the whole tab group, which showed up as "I did open
 * it, but it got reset at some point"; with a session key, binding changes inside the session
 * leave the tabs alone.
 *
 * Only path metadata is stored and the disk is re-read after a refresh; file bodies are never
 * persisted (so large content does not land in the KV store).
 */

import type { FileLocation } from "../api";
import { appStorage } from "./appStorage";
import { sessionScopedKey } from "./sessionState";

export const OPEN_TABS_PREFIX = "anywhere.workspace.open-tabs";
export const MAX_CACHED_OPEN_TABS = 40;

export type CachedOpenTab = FileLocation;

export interface CachedOpenTabsState {
  files: CachedOpenTab[];
  activeLocation: CachedOpenTab | null;
}

/** A file identity fully contains device and path; the device is never filled in from the current directory tree. */
export function fileTabKey(location: CachedOpenTab): string {
  return JSON.stringify([location.deviceId, location.path]);
}
function validLocation(value: unknown): value is CachedOpenTab {
  if (!value || typeof value !== "object") return false;
  const row = value as Record<string, unknown>;
  return typeof row.deviceId === "string" && !!row.deviceId && typeof row.path === "string" && !!row.path;
}

/** Session-level key: `workspace.open-tabs.<sessionId>`. */
export function openTabsSessionKey(sessionId: string): string {
  return sessionScopedKey(OPEN_TABS_PREFIX, sessionId);
}

/**
 * Normalize to the "archive payload": no open files means no archive (empty string).
 * An empty list and "never saved" mean the same thing — reading either yields no tabs — so there
 * is no need to keep a separate empty payload for "closed everything".
 */
export function openTabsPayload(files: CachedOpenTab[], activeLocation: CachedOpenTab | null): string {
  const rows = files.filter((f) => f?.deviceId && f?.path);
  if (!rows.length) return "";
  return serializeOpenTabs(rows, activeLocation);
}

export function serializeOpenTabs(files: CachedOpenTab[], activeLocation: CachedOpenTab | null): string {
  const uniq: CachedOpenTab[] = [];
  const seen = new Set<string>();
  for (const f of files) {
    if (!f?.deviceId || !f?.path) continue;
    const k = fileTabKey(f);
    if (seen.has(k)) continue;
    seen.add(k);
    uniq.push({ deviceId: f.deviceId, path: f.path });
    if (uniq.length >= MAX_CACHED_OPEN_TABS) break;
  }
  return JSON.stringify({
    files: uniq,
    activeLocation: activeLocation && uniq.some((f) => fileTabKey(f) === fileTabKey(activeLocation))
      ? { deviceId: activeLocation.deviceId, path: activeLocation.path } : null,
  });
}

export function parseOpenTabs(raw: string | null): CachedOpenTabsState | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as unknown;
    if (!v || typeof v !== "object" || Array.isArray(v)) return null;
    const rec = v as Record<string, unknown>;
    if (!Array.isArray(rec.files)) return null;
    const files: CachedOpenTab[] = [];
    for (const item of rec.files) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const row = item as Record<string, unknown>;
      if (typeof row.deviceId !== "string" || typeof row.path !== "string") continue;
      if (!row.deviceId || !row.path) continue;
      files.push({ deviceId: row.deviceId, path: row.path });
    }
    const active = rec.activeLocation;
    return {
      files,
      activeLocation: validLocation(active) && files.some((f) => fileTabKey(f) === fileTabKey(active))
        ? { deviceId: active.deviceId, path: active.path } : null,
    };
  } catch {
    return null;
  }
}

/** Read the session's archive payload (null = never saved). */
export function readOpenTabsPayload(sessionId: string): string | null {
  if (!sessionId) return null;
  try {
    return appStorage.getItem(openTabsSessionKey(sessionId));
  } catch {
    return null;
  }
}

/** Write the session's archive payload; an empty payload clears that session's archive. */
export function writeOpenTabsPayload(sessionId: string, payload: string): void {
  if (!sessionId) return;
  try {
    if (!payload) {
      appStorage.removeItem(openTabsSessionKey(sessionId));
      return;
    }
    appStorage.setItem(openTabsSessionKey(sessionId), payload);
  } catch {
    /* A persistence failure does not affect this use */
  }
}
