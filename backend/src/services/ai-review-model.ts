/** The account's AI approval model: the model that reviews actions under the `ai_review` attitude.
 *
 * One account-level preference, chosen in the permission picker next to "AI approval". It is an account setting and
 * not a session selection: the reviewer is one judge for every session of the account, and a per-session reviewer
 * would let one session's choice silently change what approves another's actions.
 *
 * The thinking tier is not chosen here. The reviewer always runs on the first entry of the model's public tier list
 * (`buildReviewerModelConfig`), by product decision: one less choice, and the cheapest tier the model offers.
 */
import { getDb } from "../db";
import { buildReviewerModelConfig } from "./model-config";

export const AI_REVIEW_MODEL_KEY = "ai_review_model";

/** `model_id: null` is the account default: the reviewer is the session's selected model. */
export interface AiReviewModelPreference {
  model_id: string | null;
}

export interface AiReviewModelOption {
  id: string;
  model: string;
}

/** The models the account may pick as its reviewer, in catalogue order: only models on an enabled provider. */
export function listAvailableAiReviewModels(owner: string): AiReviewModelOption[] {
  const rows = getDb().prepare(
    `SELECT m.id, m.model FROM models m
     JOIN providers p ON p.id = m.provider_id AND p.owner_user_id = m.owner_user_id
     WHERE m.owner_user_id = ? AND p.enabled = 1
     ORDER BY m.created_at DESC, m.id`,
  ).all(owner) as AiReviewModelOption[];
  return rows;
}

/** The saved preference, normalised: an unreadable row reads as the account default. */
export function readAiReviewModel(owner: string): AiReviewModelPreference {
  const row = getDb().prepare(
    "SELECT value FROM settings WHERE owner_user_id = ? AND key = ?",
  ).get(owner, AI_REVIEW_MODEL_KEY) as { value: string } | undefined;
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
export function saveAiReviewModel(owner: string, input: unknown): AiReviewModelPreference {
  const preference = parsePreference(input);
  const db = getDb();
  if (preference.model_id !== null
    && !listAvailableAiReviewModels(owner).some(model => model.id === preference.model_id)) {
    throw Object.assign(new Error("Model not found"), { status: 400, code: "MODEL_NOT_FOUND" });
  }
  db.prepare(
    "INSERT INTO settings (owner_user_id, key, value, updated_at) VALUES (?, ?, ?, ?) "
      + "ON CONFLICT(owner_user_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at",
  ).run(owner, AI_REVIEW_MODEL_KEY, JSON.stringify(preference), new Date().toISOString());
  return preference;
}

function parsePreference(input: unknown): AiReviewModelPreference {
  const invalid = () => Object.assign(new Error("Invalid AI review model preference"), { status: 400, code: "INVALID_ARGUMENT" });
  if (!input || typeof input !== "object" || Array.isArray(input)) throw invalid();
  const { model_id: modelId } = input as Record<string, unknown>;
  if (Object.keys(input).length !== 1) throw invalid();
  if (modelId === null) return { model_id: null };
  if (typeof modelId === "string" && modelId.trim()) return { model_id: modelId };
  throw invalid();
}

/** The model configuration the engine's reviewer runs on for one request.
 *
 * Resolution order: the account's chosen reviewer model, else the session's selected model. A chosen model that has
 * since been deleted or whose provider was disabled does not silently fall back: the person chose it, and quietly
 * reviewing on a different model would approve actions with a judge they did not pick. The request is refused with
 * the cause named so the choice can be fixed; clearing the preference restores the default.
 */
export function resolveReviewerModelConfig(
  sessionModelId: string,
  owner: string,
  db: ReturnType<typeof getDb>,
): Record<string, unknown> | null {
  const chosen = readAiReviewModel(owner).model_id;
  if (chosen === null) return buildReviewerModelConfig(sessionModelId, db, owner);
  if (!listAvailableAiReviewModels(owner).some(model => model.id === chosen)) {
    throw Object.assign(
      new Error("The model chosen for AI approval no longer exists or its provider is disabled; choose the AI approval model again"),
      { status: 409, code: "MODEL_NOT_FOUND", retryable: false },
    );
  }
  return buildReviewerModelConfig(chosen, db, owner);
}
