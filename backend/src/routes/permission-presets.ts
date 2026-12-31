/** Product picker catalogue: exactly default permissions, AI approval and full access.
 * The engine expands real preset references; ai_review is a product choice that layers
 * explicit AI overrides on workspace_default. Historical engine presets remain valid
 * protocol inputs and are not added back to this selectable catalogue.
 *
 * The account's AI approval model is served beside the catalogue: it is chosen in the same picker. */

import { Router, Request, Response } from "express";

import {
  localizePermissionPresets,
  localizePermissionTagLabels,
} from "../services/engine-catalogs";
import {
  listAvailableAiReviewModels,
  readAiReviewModel,
  saveAiReviewModel,
} from "../services/ai-review-model";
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

/** The account's AI approval model, with the models that may be chosen. The saved `model_id` is returned as saved
  * even when it is no longer selectable, so the picker can show it as unavailable instead of silently showing the
  * default; `null` is the default (the session's selected model reviews). */
router.get("/permission/ai-review-model", (req: Request, res: Response) => {
  try {
    const owner = resolveRequestUserId(req);
    res.json({ ...readAiReviewModel(owner), available: listAvailableAiReviewModels(owner) });
  } catch {
    sendError(req, res, 500, { code: "INTERNAL_ERROR" });
  }
});

/** `model_id: null` restores the default. A model the account cannot select now is refused, not saved. */
router.put("/permission/ai-review-model", (req: Request, res: Response) => {
  try {
    const owner = resolveRequestUserId(req);
    const preference = saveAiReviewModel(owner, req.body);
    res.json({ ...preference, available: listAvailableAiReviewModels(owner) });
  } catch (err) {
    const error = err as { status?: number; code?: string };
    if (error.status === 400 && (error.code === "INVALID_ARGUMENT" || error.code === "MODEL_NOT_FOUND")) {
      sendError(req, res, 400, { code: error.code });
      return;
    }
    sendError(req, res, 500, { code: "INTERNAL_ERROR" });
  }
});

export default router;
