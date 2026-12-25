/**Rules routes — global rule management (self-managed + discovered), based on file metadata plus scan discovery (no database tables).

Self-managed rules (source: local) live in product/rules/*.md and support CRUD plus enable/disable;
discovered global rules (~/.agents/rules, ~/.claude/rules, ...) are read-only scans that can be toggled but not edited.
*/

import { Router } from "express";
import { sendError } from "../i18n/errors";
import {
  listAllRules,
  upsertRule,
  deleteRule,
  setRuleEnabled,
} from "../services/resource-service";

const router = Router();

/**GET /api/rules — list every global rule (self-managed + discovered). */
router.get("/", (_req, res) => {
  try {
    res.json({ items: listAllRules() });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

/**POST /api/rules/create — create/update a self-managed rule (writes product/rules/<name>.md). */
router.post("/create", (req, res) => {
  try {
    const { name, content } = req.body as { name?: string; content?: string };
    if (!name || typeof name !== "string") {
      sendError(req, res, 400, { code: "MISSING_FIELD", params: { field: "name" } });
      return;
    }
    if (typeof content !== "string" || !content.trim()) {
      sendError(req, res, 400, { code: "MISSING_FIELD", params: { field: "content" } });
      return;
    }
    const item = upsertRule(name, content);
    res.json(item);
  } catch (err) {
    const status = (err as { status?: number }).status || 500;
    res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

/**POST /api/rules/delete — delete a self-managed rule (only local rules are deletable). */
router.post("/delete", (req, res) => {
  try {
    const { name } = req.body as { name?: string };
    if (!name) {
      sendError(req, res, 400, { code: "MISSING_FIELD", params: { field: "name" } });
      return;
    }
    deleteRule(name);
    res.json({ name, deleted: true });
  } catch (err) {
    const status = (err as { status?: number }).status || 500;
    res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

/**POST /api/rules/enable — toggle a global rule. key looks like product/<name> or discovered:<rel>. */
router.post("/enable", (req, res) => {
  try {
    const { key, enabled } = req.body as { key?: string; enabled?: boolean };
    if (!key || typeof key !== "string") {
      sendError(req, res, 400, { code: "MISSING_FIELD", params: { field: "key" } });
      return;
    }
    if (typeof enabled !== "boolean") {
      sendError(req, res, 400, { code: "BOOLEAN_FIELD_REQUIRED", params: { field: "enabled" } });
      return;
    }
    if (!listAllRules().some((item) => item.state_key === key)) {
      sendError(req, res, 404, { code: "UNKNOWN_RULE_STATE_KEY", params: { key } });
      return;
    }
    setRuleEnabled(key, enabled);
    res.json({ key, enabled });
  } catch (err) {
    const status = (err as { status?: number }).status || 500;
    res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
