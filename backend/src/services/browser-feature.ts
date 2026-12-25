/**
  * Built-in browser capability switch (deployment shape + product master switch).
 *
  * Why this is a separate module: it depends only on db, not on the resource-service facade.
  * The skill catalogue (skills-service) must not even list the manual when the capability is unavailable; if this
  * module imported browser-settings.ts directly it would go `browser-settings → resource-service (facade) → skills-service`
  * and create a circular dependency.
 *
  * The three consumers share one check so they cannot drift apart:
  *   1. chat's browser guidance (routes/sessions.ts);
  *   2. dynamic browser MCP injection (routes/_sessionHelpers.ts);
  *   3. visibility of the built-in browser manual skill in the resource list (services/skills-service.ts).
 */

import { getDb } from "../db";

export const BROWSER_SETTINGS_KEY = "browser_settings";

/** Desktop deployment marker: Electron injects the bridge env when it spawns the backend (no such variable in web deployments). */
export function isDesktopDeployment(): boolean {
  return Boolean(process.env.ANYWHERE_DESKTOP_BROWSER_BRIDGE);
}

export interface BrowserSettings {
  enabled: boolean;
}

export function loadBrowserSettings(): BrowserSettings {
  const db = getDb();
  const row = db
    .prepare("SELECT value FROM settings WHERE owner_user_id = 'local-user' AND key = ?")
    .get(BROWSER_SETTINGS_KEY) as { value?: string } | undefined;
  if (!row?.value) return { enabled: true };
  try {
    const parsed = JSON.parse(row.value) as { enabled?: unknown };
    return { enabled: parsed.enabled !== false };
  } catch {
    return { enabled: true };
  }
}

export function saveBrowserSettings(next: BrowserSettings): void {
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare(
    "INSERT INTO settings (owner_user_id, key, value, updated_at) VALUES ('local-user', ?, ?, ?) "
    + "ON CONFLICT(owner_user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  ).run(BROWSER_SETTINGS_KEY, JSON.stringify({ enabled: next.enabled }), now);
}

/** Actual callable availability; keep skill visibility and MCP injection on the same prerequisites.
 * Deployment detection stays separate so a missing bridge credential does not hide browser settings. */
export function browserFeatureActive(): boolean {
  return isDesktopDeployment() && Boolean(process.env.ANYWHERE_DESKTOP_BROWSER_TOKEN) && loadBrowserSettings().enabled;
}

/** Name of the built-in browser manual skill: it enters the resource list only while the capability is available. */
export const BROWSER_GUIDE_SKILL_NAME = "browser-guide";
