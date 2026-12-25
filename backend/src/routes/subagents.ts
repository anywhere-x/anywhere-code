/**Subagent routes — product built-ins + self-managed + externally discovered, all based on Markdown files (no database tables).

Self-managed subagents (source: local) live in product/subagents/<name>.md and support CRUD plus enable/disable;
discovered subagents are read-only scans that can be toggled but not edited;
product built-ins (source: builtin) are materialized at startup, read-only and always enabled.
*/

import type { SubagentModelReceipt } from "../../../contracts/subagent-model";
import { Router } from "express";
import { resolveRequestUserId } from "../middleware/auth";
import { normalizeSubagentModelPreference, readSubagentModelScope, saveSubagentModelScope } from "../services/subagent-models";
import { BUILTIN_SUBAGENT_TOOLS, localizeBuiltinTools } from "../services/engine-catalogs";
import { PRODUCT_TOOLS_MCP_NAME } from "../services/subagents/contracts";
import { errorMessage, requestLang, sendError } from "../i18n/errors";
import {
  listSubagentsForUi,
  upsertSubagent,
  deleteSubagent,
  setSubagentEnabled,
  listSkills,
  listMcp,
  builtinBrowserMcpItem,
} from "../services/resource-service";

import { READONLY_CHILD_PERMISSION } from "../services/subagents/permission";

const router = Router();

/**
  * GET /options — the candidate catalogue for the subagent editor.
 *
  * The tool catalogue and the read-only path shortcuts come from the product side; subagent approval inherits the
  * main agent, so the main agent's eight approval presets are not offered. The new engine has no catalogue endpoints,
  * so the product side provides them (`services/engine-catalogs.ts`): subagents stay editable while the engine is offline.
  * Skills were always product-side resources (stored in the product DB/data root) and are read locally.
 *
  * There is no `errors` anymore: the catalogue is local, so "catalogue unavailable" is not a state.
 */
router.get("/options", (req, res) => {
  try {
    res.json({
      // Tool display copy is bilingual product data: label/description follow the request language, `name` stays the protocol name.
      tools: localizeBuiltinTools(BUILTIN_SUBAGENT_TOOLS, requestLang(req)),
      permissions: [{ name: "readonly_paths", label: "Read-only paths", description: "Only temporary directories are writable; approval behavior inherits the main agent", permission: READONLY_CHILD_PERMISSION }],
      skills: listSkills().filter((item) => item.enabled !== false)
        .map((item) => ({ name: item.name, label: item.name, description: item.description })),
      // MCP service choices for a subagent's `mcps` selection (TL-38). A service enters whole or not at all, so the
      // unit offered here is the service name. The product MCP is mains-only and is never a subagent choice.
      mcps: [
        ...listMcp().filter((item) => item.enabled !== false),
        // Injected dynamically rather than persisted, so it is absent from listMcp but still selectable.
        builtinBrowserMcpItem(),
      ].filter((item) => item.name !== PRODUCT_TOOLS_MCP_NAME)
        .map((item) => ({ name: item.name, label: item.name })),
    });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

/**GET /api/subagents — list product built-in + self-managed + discovered subagents. */
router.get("/", (req, res) => {
  try {
    res.json({ items: listSubagentsForUi(resolveRequestUserId(req)) });
  } catch (err) {
    res.status(500).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

router.get("/model-scope", (req, res) => {
  try {
    res.json(readSubagentModelScope(resolveRequestUserId(req)));
  } catch {
    sendError(req, res, 500, { code: "INTERNAL_ERROR" });
  }
});

router.put("/model-scope", (req, res) => {
  try {
    res.json(saveSubagentModelScope(resolveRequestUserId(req), req.body));
  } catch (err) {
    const error = err as { status?: number; code?: string };
    if (error.status === 400 && (error.code === "INVALID_ARGUMENT" || error.code === "MODEL_NOT_FOUND")) {
      sendError(req, res, 400, { code: error.code });
      return;
    }
    sendError(req, res, 500, { code: "SUBAGENT_SAVE_FAILED" });
  }
});

router.post("/model", (req, res) => {
  try {
    const owner = resolveRequestUserId(req);
    const { key, mode, selection } = req.body || {};
    const item = typeof key === "string" ? listSubagentsForUi(owner).find((candidate) => candidate.state_key === key) : undefined;
    if (!item) {
      sendError(req, res, 404, { code: "SUBAGENT_NOT_FOUND" });
      return;
    }
    if (item.source !== "local" || !item.editable) {
      sendError(req, res, 403, { code: "SUBAGENT_NOT_EDITABLE" });
      return;
    }
    const preference = normalizeSubagentModelPreference(mode, selection, owner);
    // Model identity and thinking tier are serialized into the Markdown definition. Never persist
    // the selected provider credentials or a parallel per-account model override.
    const { model_config: _modelConfig, ...safeDefinition } = item.definition;
    const saved = upsertSubagent({
      ...safeDefinition,
      name: item.name,
      description: item.description,
      system_prompt: item.system_prompt,
      model_mode: preference.mode,
      model_selection: preference.selection,
    }, owner);
    const receipt: SubagentModelReceipt = { key, mode: saved.model_mode, selection: saved.model_selection };
    res.json(receipt);
  } catch (err) {
    const error = err as { status?: number; code?: string; message?: string };
    res.status(error.status || 500).json({ error: error.message || errorMessage(req, "SUBAGENT_SAVE_FAILED"), code: error.code });
  }
});

/**POST /api/subagents/upsert — create/update a self-managed subagent (writes product/subagents/<name>.md). */
router.post("/upsert", (req, res) => {
  try {
    const def = req.body;
    if (!def || typeof def !== "object") {
      sendError(req, res, 400, { code: "INVALID_SUBAGENT_DEFINITION" });
      return;
    }
    const item = upsertSubagent(def, resolveRequestUserId(req));
    res.json(item);
  } catch (err) {
    const status = (err as { status?: number }).status || 500;
    res.status(status).json({ error: err instanceof Error ? err.message : String(err), code: (err as { code?: string }).code });
  }
});

/**POST /api/subagents/delete — delete a product self-managed subagent (only local ones are deletable). */
router.post("/delete", (req, res) => {
  try {
    const { name } = req.body as { name?: string };
    if (!name) {
      sendError(req, res, 400, { code: "MISSING_FIELD", params: { field: "name" } });
      return;
    }
    deleteSubagent(name);
    res.json({ name, deleted: true });
  } catch (err) {
    const status = (err as { status?: number }).status || 500;
    res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

/**POST /api/subagents/enable — toggle a subagent. Product built-ins (builtin/*) cannot be toggled. */
router.post("/enable", (req, res) => {
  try {
    const { key, enabled } = req.body as { key?: string; enabled?: boolean };
    if (!key || typeof key !== "string") {
      sendError(req, res, 400, { code: "MISSING_FIELD", params: { field: "key" } });
      return;
    }
    if (key.startsWith("builtin/")) {
      sendError(req, res, 400, { code: "BUILTIN_SUBAGENT_NOT_TOGGLEABLE" });
      return;
    }
    if (typeof enabled !== "boolean") {
      sendError(req, res, 400, { code: "BOOLEAN_FIELD_REQUIRED", params: { field: "enabled" } });
      return;
    }
    setSubagentEnabled(key, enabled);
    res.json({ key, enabled });
  } catch (err) {
    const status = (err as { status?: number }).status || 500;
    res.status(status).json({ error: err instanceof Error ? err.message : String(err) });
  }
});

export default router;
