import { getDb } from "../db";

export type ModelPreferenceKey = "ai_review_model" | "session_title_model";

/** `model_id: null` is the account default: follow the session model. */
export interface ModelPreference {
  model_id: string | null;
}

export interface ModelOption {
  id: string;
  model: string;
}

/** The models the account may pick for a background task, in catalogue order: only models on an enabled provider. */
export function listAvailableModels(owner: string): ModelOption[] {
  const rows = getDb().prepare(
    `SELECT m.id, m.model FROM models m
     JOIN providers p ON p.id = m.provider_id AND p.owner_user_id = m.owner_user_id
     WHERE m.owner_user_id = ? AND p.enabled = 1
     ORDER BY m.created_at DESC, m.id`,
  ).all(owner) as ModelOption[];
  return rows;
}

/** The saved preference, normalised: an unreadable row reads as the account default. */
export function readModelPreference(owner: string, key: ModelPreferenceKey): ModelPreference {
  const row = getDb().prepare(
    "SELECT value FROM settings WHERE owner_user_id = ? AND key = ?",
  ).get(owner, key) as { value: string } | undefined;
  if (!row) return { model_id: null };
  try {
    const saved = JSON.parse(row.value) as { model_id?: unknown } | null;
    const modelId = saved?.model_id;
    return typeof modelId === "string" && modelId.trim() ? { model_id: modelId } : { model_id: null };
  } catch {
    return { model_id: null };
  }
}

/** Validate and persist. A named model must be one the account can select now; a stale id is refused, not saved. */
export function saveModelPreference(owner: string, key: ModelPreferenceKey, input: unknown): ModelPreference {
  const preference = parsePreference(input);
  const db = getDb();
  if (preference.model_id !== null
    && !listAvailableModels(owner).some(model => model.id === preference.model_id)) {
    throw Object.assign(new Error("Model not found"), { status: 400, code: "MODEL_NOT_FOUND" });
  }
  db.prepare(
    "INSERT INTO settings (owner_user_id, key, value, updated_at) VALUES (?, ?, ?, ?) "
      + "ON CONFLICT(owner_user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  ).run(owner, key, JSON.stringify(preference), new Date().toISOString());
  return preference;
}

function parsePreference(input: unknown): ModelPreference {
  const invalid = () => Object.assign(new Error("Invalid model preference"), { status: 400, code: "INVALID_ARGUMENT" });
  if (!input || typeof input !== "object" || Array.isArray(input)) throw invalid();
  const { model_id: modelId } = input as Record<string, unknown>;
  if (Object.keys(input).length !== 1) throw invalid();
  if (modelId === null) return { model_id: null };
  if (typeof modelId === "string" && modelId.trim()) return { model_id: modelId };
  throw invalid();
}
