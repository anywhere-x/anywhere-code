/** The account's AI approval model: the model that reviews actions under the `ai_review` attitude.
 *
 * The model settings page chooses one reviewer across all conversations. Null follows each conversation's model.
 *
 * The thinking tier is not chosen here. The reviewer always runs on the first entry of the model's public tier list
 * (`buildReviewerModelConfig`), by product decision: one less choice, and the cheapest tier the model offers.
 */
import { getDb } from "../db";
import { buildReviewerModelConfig } from "./model-config";

import { listAvailableModels, readModelPreference, saveModelPreference } from "./model-preference";

export const readAiReviewModel = (owner: string) => readModelPreference(owner, "ai_review_model");
export const saveAiReviewModel = (owner: string, input: unknown) => saveModelPreference(owner, "ai_review_model", input);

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
  if (!listAvailableModels(owner).some(model => model.id === chosen)) {
    throw Object.assign(
      new Error("The model chosen for AI approval no longer exists or its provider is disabled; choose the AI approval model again"),
      { status: 409, code: "MODEL_NOT_FOUND", retryable: false },
    );
  }
  return buildReviewerModelConfig(chosen, db, owner);
}
