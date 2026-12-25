/**Product-side preference routes (GET/POST /api/settings — the preference surface is the PREFERENCES registry). */

import { Router } from "express";
import {
  BROWSER_SETTINGS_KEY,
  loadBrowserSettings,
  saveBrowserSettings,
} from "../services/browser-settings";

const router = Router();

// ===== Settings (product side) =====

type Preference = {
  /** Normalized read (a missing or corrupt value falls back to the factory default). */
  load: () => unknown;
  save: (value: unknown) => void;
};

/** Preference surface registry — what GET returns and what POST accepts are both decided by this one table
  *  (read surface = write surface, symmetric). Domain keys (model_policy / device_sandbox) have their own
  *  endpoints and are not listed here; internal credentials (engine_hook_token and friends) are not listed
    *  here either, which makes leaking them structurally impossible. Register a new preference key's load/save here and both sides stay in sync. */
const PREFERENCES: Record<string, Preference> = {
  [BROWSER_SETTINGS_KEY]: {
    load: loadBrowserSettings,
    save: (value) =>
      saveBrowserSettings({
        enabled: (value as { enabled?: unknown } | undefined)?.enabled !== false,
      }),
  },
};

/**GET /api/settings — read preferences (only keys declared in the registry, always as a normalized object). */
router.get("/settings", (_req, res) => {
  const settings: Record<string, unknown> = {};
  for (const [key, { load }] of Object.entries(PREFERENCES)) settings[key] = load();
  res.json(settings);
});

/**POST /api/settings — update preferences (every key must be registered; each goes through its own save). */
router.post("/settings", (req, res) => {
  try {
    const body: unknown = req.body;
    if (!body || typeof body !== "object" || Array.isArray(body)) throw new Error("Settings must be an object");
    const entries = Object.entries(body);
    // Validate the whole request before saving any public preference. Inherited object keys are not preferences.
    const invalid = entries.find(([key]) => !Object.hasOwn(PREFERENCES, key));
    if (invalid) throw new Error(`Unknown settings key: ${invalid[0]}`);
    for (const [key, value] of entries) PREFERENCES[key].save(value);
  } catch (err) {
    res.status(400).json({
      error: err instanceof Error ? err.message : String(err),
      code: "VALIDATION_FAILED",
      retryable: false,
    });
    return;
  }
  const current: Record<string, unknown> = {};
  for (const [key, { load }] of Object.entries(PREFERENCES)) current[key] = load();
  res.json({ updated: true, ...current });
});

export default router;
