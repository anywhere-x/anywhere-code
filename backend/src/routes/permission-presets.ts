/** Product picker catalogue: exactly default permissions, AI approval and full access.
 * The engine expands real preset references; ai_review is a product choice that layers
 * explicit AI overrides on workspace_default. Historical engine presets remain valid
 * protocol inputs and are not added back to this selectable catalogue.
 *
 * The model settings page uses the separate AI approval model endpoint. */

import { Router, Request, Response } from "express";

import {
  localizePermissionPresets,
  localizePermissionTagLabels,
} from "../services/engine-catalogs";
import { listAvailableModels, readModelPreference, saveModelPreference } from "../services/model-preference";
import { requestLang, sendError } from "../i18n/errors";
import { resolveRequestUserId } from "../middleware/auth";

const router = Router();

/** The catalogue's display copy is bilingual product data: the field names are always label/description
  * and the values follow the request language (zh-CN keeps today's text verbatim). */
router.post("/permission/presets", (req: Request, res: Response) => {
  const lang = requestLang(req);
  res.json({
    presets: localizePermissionPresets(lang),
    tag_labels: localizePermissionTagLabels(lang),
  });
});

// Preserve stale selections so the model picker can show that a provider is unavailable.
for (const [path, key] of [
  ["/permission/ai-review-model", "ai_review_model"],
  ["/models/session-title-model", "session_title_model"],
] as const) {
  router.get(path, (req: Request, res: Response) => {
    try {
      const owner = resolveRequestUserId(req);
      res.json({ ...readModelPreference(owner, key), available: listAvailableModels(owner) });
    } catch {
      sendError(req, res, 500, { code: "INTERNAL_ERROR" });
    }
  });

  /** `model_id: null` restores the default. A model the account cannot select now is refused, not saved. */
  router.put(path, (req: Request, res: Response) => {
    try {
      const owner = resolveRequestUserId(req);
      const preference = saveModelPreference(owner, key, req.body);
      res.json({ ...preference, available: listAvailableModels(owner) });
    } catch (err) {
      const error = err as { status?: number; code?: string };
      if (error.status === 400 && (error.code === "INVALID_ARGUMENT" || error.code === "MODEL_NOT_FOUND")) {
        sendError(req, res, 400, { code: error.code });
        return;
      }
      sendError(req, res, 500, { code: "INTERNAL_ERROR" });
    }
  });
}

export default router;
