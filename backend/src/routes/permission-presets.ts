/** Product picker catalogue: exactly default permissions, AI approval and full access.
 * The engine expands real preset references; ai_review is a product choice that layers
 * explicit AI overrides on workspace_default. Historical engine presets remain valid
 * protocol inputs and are not added back to this selectable catalogue. */

import { Router, Request, Response } from "express";

import {
  localizePermissionPresets,
  localizePermissionTagLabels,
} from "../services/engine-catalogs";
import { requestLang } from "../i18n/errors";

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

export default router;
