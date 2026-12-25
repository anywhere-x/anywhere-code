/**Product-side management of the default main agent. The product DB is the single config authority.

Since the product collapsed to a single default agent, users no longer add or remove agents. This route offers only:
- /list  : list (the frontend picks the default main agent where is_default=1)
- /update: update system run config (context config / run limits).

Note: name / description / system_prompt are built into the product and maintained in code (agent-service.ts);
users cannot change them — startup logic upgrades a drifted built-in prompt. This route only accepts run tuning.
*/

import { Router } from "express";
import { getDb } from "../db";
import { resolveRequestUserId } from "../middleware/auth";
import { sendError } from "../i18n/errors";
import {
  ensureOwnerDefaultAgent,
  ownerDefaultAgentId,
  readProductAgent,
  serializeProductAgent,
  runtimeMaxRetries,
  runtimeModelTimeout,
  type ProductAgentRow,
} from "../services/agent-service";

import { effectiveRuntimeLimits, runtimeMaxRunningSubagents, runtimeModelOutputIdleTimeout, validateRuntimeBudgets } from "../services/runtime-policy";
import { effectiveRuntimeContext, validateRuntimeContextInput } from "../services/runtime-context-policy";
const router = Router();
const now = () => new Date().toISOString();

function json(value: unknown, fallback: unknown): string {
  return JSON.stringify(value ?? fallback);
}

function validateAgentInput(body: Record<string, unknown>): string | null {
  // Session-scoped settings must not be baked into the agent.
  for (const field of ["model_id", "model_config", "permission"]) {
    if (Object.hasOwn(body, field)) {
      return `${field} is a session-scoped setting and cannot be saved on the agent`;
    }
  }
  // name / description / system_prompt are built in and not user-editable.
  for (const field of ["name", "description", "system_prompt"]) {
    if (Object.hasOwn(body, field)) {
      return `${field} is built into the product and cannot be changed`;
    }
  }
  // tool_ids has three states: undefined = unchanged; null = explicitly restore "inherit all engine tools" (SQL NULL);
  // a string array = whitelist (including [] to clear). Never flatten null into [] — the engine reads them oppositely.
  {
    const value = body.tool_ids;
    if (
      value !== undefined && value !== null &&
      (!Array.isArray(value) || value.some((item) => typeof item !== "string"))
    ) {
      return "tool_ids must be a string array or null";
    }
  }
  if (Object.hasOwn(body, "skill_ids")) return "skill_ids is retired; skills come from the active resource list";
  for (const field of ["context_config", "limit_config"]) {
    const value = body[field];
    if (value !== undefined && (!value || typeof value !== "object" || Array.isArray(value))) {
      return `${field} must be an object`;
    }
  }
  try {
    validateRuntimeContextInput((body.context_config as Record<string, unknown> | undefined) ?? {});
    validateRuntimeBudgets((body.limit_config as Record<string, unknown> | undefined) ?? {});
    runtimeMaxRetries((body.limit_config as Record<string, unknown> | undefined)?.max_retries);
    runtimeModelTimeout((body.limit_config as Record<string, unknown> | undefined)?.model_timeout_s);
    runtimeModelOutputIdleTimeout((body.limit_config as Record<string, unknown> | undefined)?.model_output_idle_timeout_s);
    runtimeMaxRunningSubagents((body.limit_config as Record<string, unknown> | undefined)?.max_running_subagents);
  } catch (error) {
    return (error as Error).message;
  }
  return null;
}

/**POST /api/agents/list — reads only the product DB (this account's domain), no engine dependency.
  * The default main agent is a per-user necessity: reads guarantee it exists (lazily cloned from the template if
  * absent), otherwise the settings page's first visit would wrongly report "the system is not initialized". */
router.post("/list", (req, res) => {
  const owner = resolveRequestUserId(req);
  ensureOwnerDefaultAgent(owner);
  const rows = getDb().prepare(
    "SELECT * FROM agents WHERE owner_user_id = ? ORDER BY is_default DESC, updated_at DESC",
  ).all(owner) as ProductAgentRow[];
  res.json({ items: rows.map(serializeProductAgent) });
});

/**POST /api/agents/update — updates only the default main agent's system run config.
  * name/description/system_prompt are built in and immutable; only context_config/limit_config (and the tool list) are accepted.
  * Any agent_id in the request is ignored (it is always this account's default main agent). */
router.post("/update", async (req, res) => {
  const validationError = validateAgentInput(req.body);
  if (validationError) {
    res.status(400).json({ error: validationError, code: "INVALID_ARGUMENT", retryable: false });
    return;
  }
  const owner = resolveRequestUserId(req);
  const agentId = ownerDefaultAgentId(owner);
  const existing = ensureOwnerDefaultAgent(owner);
  if (!existing) {
    sendError(req, res, 404, { code: "DEFAULT_AGENT_UNINITIALIZED" });
    return;
  }
  // Three-state write of the JSON column: undefined = keep; null = write SQL NULL (tool_ids inherits everything again);
  // an array = write the JSON text.
  const jsonField = (name: string, oldValue: string | null): string | null => {
    const value = req.body[name];
    if (value === undefined) return oldValue;
    if (value === null) return null;
    return JSON.stringify(value);
  };

  getDb().prepare(
    `UPDATE agents SET
      tool_ids = ?,
      context_config = ?, limit_config = ?,
      updated_at = ?
     WHERE id = ? AND owner_user_id = ?`,
  ).run(
    jsonField("tool_ids", existing.tool_ids),
    req.body.context_config === undefined ? existing.context_config : json(effectiveRuntimeContext(req.body.context_config), {}),
    req.body.limit_config === undefined ? existing.limit_config : json(effectiveRuntimeLimits(req.body.limit_config), {}),
    now(), agentId, owner,
  );

  res.json(serializeProductAgent(readProductAgent(agentId, owner)!));
});

export default router;
