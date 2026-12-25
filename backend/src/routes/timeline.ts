/** Authorized forwarding for session observation and agent views. */

import { Router } from "express";
import { assertSessionOwner } from "./_sessionHelpers";

import { getClient } from "../services/engine/connection";
import { engineErrorHttpStatus } from "../services/engine/http-timeout";
import { resolveInheritedSubagentSource } from "../services/engine/request-context";
import { resolveRequestUserId } from "../middleware/auth";
import { errorMessage, sendError } from "../i18n/errors";
import { proxySessionUpdates } from "../services/engine/stream-proxy";

const router = Router();
const sessionTimelineFields = new Set(["session_id", "agent_id", "limit", "expand_recent", "before", "run_id"]);
const sessionUpdateFields = new Set(["session_id", "agent_id", "observation_cursor"]);
const subagentPageFields = new Set(["session_id", "after", "limit"]);

router.post("/updates/subscribe", async (req, res) => {
  const body: unknown = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    sendError(req, res, 400, { code: "INVALID_ARGUMENT" });
    return;
  }
  const { session_id: sessionId, observation_cursor: cursor, agent_id: agentId } = body as Record<string, unknown>;
  if (typeof sessionId !== "string" || !sessionId.trim()) {
    sendError(req, res, 400, { code: "SESSION_ID_REQUIRED" });
    return;
  }
  if (typeof cursor !== "string" || !cursor.trim()
    || (agentId !== undefined && (typeof agentId !== "string" || !agentId.trim()))
    || Object.keys(body).some(key => !sessionUpdateFields.has(key))) {
    sendError(req, res, 400, { code: "INVALID_ARGUMENT" });
    return;
  }
  if (!assertSessionOwner(req, res, sessionId)) return;
  await proxySessionUpdates(res, sessionId, cursor, resolveRequestUserId(req), typeof agentId === "string" ? agentId : undefined);
});

router.post("/timeline/read", async (req, res) => {
  const body: unknown = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    sendError(req, res, 400, { code: "INVALID_ARGUMENT" });
    return;
  }
  const { session_id: sessionId, limit, expand_recent: expandRecent, before, run_id: runId, agent_id: agentId } = body as Record<string, unknown>;
  if (typeof sessionId !== "string" || !sessionId.trim()) {
    sendError(req, res, 400, { code: "SESSION_ID_REQUIRED" });
    return;
  }
  if (Object.keys(body).some(key => !sessionTimelineFields.has(key))
    || (agentId !== undefined && (typeof agentId !== "string" || !agentId.trim()))
    || (limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100))
    || (expandRecent !== undefined && (typeof expandRecent !== "number" || !Number.isInteger(expandRecent)
      || expandRecent < 0 || expandRecent > 100 || before !== undefined || runId !== undefined))
    || (before !== undefined && (typeof before !== "string" || !before.trim()))
    || (runId !== undefined && (typeof runId !== "string" || !runId.trim() || limit !== undefined || before !== undefined))) {
    sendError(req, res, 400, { code: "INVALID_ARGUMENT" });
    return;
  }
  if (!assertSessionOwner(req, res, sessionId)) return;

  try {
    const userId = resolveRequestUserId(req);
    const client = getClient(userId);
    const target = typeof agentId === "string" ? { agent_id: agentId } : {};
    const options = typeof limit === "number" ? { ...target, limit } : target;
    const page = typeof runId === "string"
      ? await client.readSessionTimeline(sessionId, { ...target, run_id: runId })
      : typeof before === "string"
        ? await client.readSessionTimeline(sessionId, { ...options, before })
        : await client.readSessionTimeline(sessionId, { ...options, ...(typeof expandRecent === "number" ? { expand_recent: expandRecent } : {}) });
    res.json(page);
  } catch (err) {
    sendEngineError(req, res, err);
  }
});

router.post("/subagents/read", async (req, res) => {
  const body: unknown = req.body;
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    sendError(req, res, 400, { code: "INVALID_ARGUMENT" });
    return;
  }
  const { session_id: sessionId, after, limit } = body as Record<string, unknown>;
  if (typeof sessionId !== "string" || !sessionId.trim()) {
    sendError(req, res, 400, { code: "SESSION_ID_REQUIRED" });
    return;
  }
  if (Object.keys(body).some(key => !subagentPageFields.has(key))
    || (after !== undefined && (typeof after !== "string" || !after.trim()))
    || (limit !== undefined && (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > 100))) {
    sendError(req, res, 400, { code: "INVALID_ARGUMENT" });
    return;
  }
  if (!assertSessionOwner(req, res, sessionId)) return;
  try {
    const client = getClient(resolveRequestUserId(req));
    res.json(await client.readSessionSubagents(sessionId, {
      after: typeof after === "string" ? after : undefined,
      limit: typeof limit === "number" ? limit : undefined,
    }));
  } catch (err) {
    sendEngineError(req, res, err);
  }
});

/** Product-only, click-triggered lookup. Engine references are never themselves product route ids. */
router.post("/inherited-subagent-source", (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const sessionId = typeof body.session_id === "string" ? body.session_id : "";
  const sourceId = typeof body.source_engine_session_id === "string" ? body.source_engine_session_id : "";
  if (!sessionId || !sourceId) {
    res.status(400).json({ code: "INVALID_ARGUMENT", error: "Session and source identities are required" });
    return;
  }
  if (!assertSessionOwner(req, res, sessionId)) return;
  res.json(resolveInheritedSubagentSource(sessionId, sourceId));
});

/**
  * Engine error → HTTP response.
 *
  * Only the closed error code (`code`) and the status code are trusted; `detail` is just human-facing body text,
  * since wording drifts. Truthful shapes (`already_*` and other 200 return values) are not handled here: they are
 */
function sendEngineError(req: import("express").Request, res: import("express").Response, err: unknown): void {
  const e = err as { status?: number; code?: string; detail?: string; message?: string; retryable?: boolean };
  const status = engineErrorHttpStatus(err);
  res.status(status).json({
    error: e.detail || e.message || errorMessage(req, "ENGINE_REQUEST_FAILED"),
    code: e.code || "ENGINE_ERROR",
    retryable: e.retryable ?? status >= 500,
  });
}

export default router;
