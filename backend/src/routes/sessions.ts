/**
  * Session routes — product-side session management plus the chat proxy (new engine: anywhere).
 *
  * The structural differences from the old engine shape this file:
  *   - **creating a session carries no config**: `POST /sessions/create` takes `main_agent_id` / `request_id`, optional `background_messages` and opaque `metadata`;
  *     sending `message` / `config` is an immediate 400 `INVALID_ARGUMENT`, and creating a session runs nothing;
  *   - **chat submits the whole config**: `submitSessionInput` receives the selected model, agent and resources
  *     assembled from the product settings;
  *   - **identifiers go in the body**: session/agent/process ids are always SDK method arguments (the SDK puts them in the body);
  *   - **errors are recognized by `code` only**: branches use the closed error codes, `detail` is body text;
  *   - **product session catalog**: listing and renaming are product metadata; archive/unarchive and permanent
  *     deletion commit only after the engine confirms the corresponding lifecycle operation.
 *
  * The timeline/agent view/subagent view live in `routes/timeline.ts`, and the event stream is forwarded by
  * `services/engine/stream-proxy.ts`.
 */

import { Router } from "express";
import { htmlActionText, readHtmlAction } from "../services/html-action";
import { escapeXmlText, USER_TEXT_FORMAT_KEY, USER_XML_TEXT_FORMAT, wrapAppMessage } from "../services/app-message";
import type { AnywhereMessageSource } from "../../../contracts/product-tools";
import { type BackgroundMessage, type ImageInput, type RespondToSessionBlockRequest, type SubmitSessionInputRequest } from "@anywhere-x/engine-sdk";

import { getDb } from "../db";
import {buildModelConfigFromModelId, listModelInCatalogue} from "../services/model-config";
import {resolveReviewerModelConfig} from "../services/ai-review-model";
import { availableSubagentModelIds } from "../services/subagent-models";
import {
  defaultAgentSystemPrompt,
  ensureOwnerDefaultAgent,
  ownerDefaultAgentId as productOwnerDefaultAgentId,
  readAgentRunSettings,
  readProductAgent,
} from "../services/agent-service";
import { scanProjectResources } from "../services/project-resources";
import { ArchiveBlockedError, deleteArchivedSession, mergeSessionResourceCleanup, OfflineArchiveError, removeSessionReference, updateSessionArchive, type SessionResourceCleanup } from "../services/session-lifecycle";
import { pendingEnvironmentRequest } from "../services/product-tools";
import { engineErrorHttpStatus } from "../services/engine/http-timeout";
import { prepareEnvironmentEdit, sealAgentDeviceEnvironments } from "../services/agent-device-env";
import { getProject, normalizeProjectPath, resolveSessionProject } from "../services/projects-service";
import { engineFailure } from "../services/engine/context";
import { sideChatCreation } from "../services/side-chat-creation";
import { SIDE_CHAT_PERMISSION_RULES, sideChatSourceAgentId, sideChatSourceSessionId } from "../services/side-chat";
import { assertSideChatHost, isDeletedSideChat, isSideChatSession, registerHostedSideChat } from "../services/side-chat-registry";
import { withSessionTerminalLock } from "../services/session-terminals";
import type { SessionWorkspaceDTO, StandaloneWorkspaceSelectionDTO } from "../../../contracts/session-workspaces";
import {
  allocateStandaloneWorkspace,
  assertStandaloneWorkspaceAvailable,
  assertStandaloneWorkspaceBinding,
  createdSessionWorkspaceBinding,
  hasStandaloneWorkspaceReceipt,
  materializeStandaloneWorkspace,
  recordStandaloneWorkspaceReceipt,
  resolveStandaloneWorkspaceSelection,
} from "../services/standalone-workspace";
import { resolveRequestUserId } from "../middleware/auth";
import { sendError } from "../i18n/errors";
import { getClient } from "../services/engine/connection";
import { sessionMounts } from "../services/session-mounts";
import type { SessionOverview } from "../../../contracts/session-mounts";
import { commitEngineSessionBinding, committedNewSessionId, assertEngineConfigurationSharing, currentEngineRequest, capturedMainAgentId, toNextInputConfig } from "../services/engine/request-context";
import { publicSessionEngineBinding } from "../db/engine-connections";
import {
  SESSION_METADATA_COLUMNS, SESSION_METADATA_FROM, SESSION_PROJECT_ID, SESSION_PROJECT_PATH,
  sessionCatalogConnectionFilter, sessionCatalogVersion, decodeSessionCatalogCursor, readSessionCatalogCursorPage,
} from "../db/session-catalog";
import { searchSessions } from "../services/session-search";
import { permissionForGroup } from "../services/permission-selection";
import { syncSessionActivity } from "../services/session-activity";
import { scheduleSessionTitle, titlePending } from "../services/session-title-generation";
import type { SessionMetadataResponseDTO } from "../../../contracts/session-catalog";
import { safeStreamWrite, waitForDrainOrClose } from "../services/engine/sse-write";
import { proxyProcessDirectoryUpdates } from "../services/engine/stream-proxy";
import { sendEngineError } from "../services/engine-errors";
import { withdrawUserMessage } from "../services/inbox-withdrawal";
import {
  buildEngineWorkspaces,
  buildEngineRequestConfig,
  includeResourceDevices,
  cleanSessionTitle,
  collectChatResources,
  errorResponse,
  globalRulesAll,
  composeSystemPromptSections,
  assertSessionOwner,
  resolveAgentId as productResolveAgentId,
  resolveChatScanRoot,
  resolveChatScanDevice,
  prepareRequestWorkspaces,
  resolveRequestWorkspaces,
  resolveRequestId,
  type EngineDevicesResult,
  type EngineDevicesSection,
} from "./_sessionHelpers";

const router = Router();
function ownerDefaultAgentId(userId: string): string { return capturedMainAgentId(productOwnerDefaultAgentId(userId)); }
function resolveAgentId(req: Parameters<typeof productResolveAgentId>[0]): string {
  const body = (req.body || {}) as Record<string, unknown>, query = (req.query || {}) as Record<string, unknown>;
  return body.agent_id || query.agent_id ? productResolveAgentId(req) : capturedMainAgentId(productResolveAgentId(req));
}

/** Withdraw only the owning session's main-agent user message. Runtime state is irrelevant. */
router.post("/withdraw", async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const sessionId = typeof body.session_id === "string" ? body.session_id : "";
  if (!assertSessionOwner(req, res, sessionId)) return;
  try {
    res.json(await withdrawUserMessage({
      sessionId,
      userId: resolveRequestUserId(req),
      requestId: body.request_id,
      expectedArrival: body.expected_arrival,
      agentId: body.agent_id,
      targetAgentId: body.targetAgentId,
    }));
  } catch (err) {
    sendEngineError(res, err);
  }
});

/** Cheap owner-local change probe; no engine request or session-directory scan. */
router.get("/catalog-version", (req, res) => {
  res.json(sessionCatalogVersion(getDb(), resolveRequestUserId(req)));
});

/** History URLs resolve directly, including archived and unavailable-engine sessions.
 * The `id` is a product metadata key; execution middleware must not resolve an engine here.
 */
router.get("/metadata", (req, res) => {
  const id = req.query.id;
  if (typeof id !== "string" || !id) {
    res.status(400).json({ error: "id is required", code: "INVALID_ARGUMENT", retryable: false });
    return;
  }
  const item = getDb().prepare("SELECT " + SESSION_METADATA_COLUMNS + ", s.workspaces" + SESSION_METADATA_FROM + " WHERE s.id=? AND s.owner_user_id=?")
    .get(id, resolveRequestUserId(req)) as (Omit<SessionMetadataResponseDTO["item"], "workspaces"> & { workspaces: string }) | undefined;
  if (!item) { sendError(req, res, 404, { code: "SESSION_NOT_FOUND" }); return; }
  // Metadata remains readable for archived sessions. Execution checks live in the tool directory.
  const side = getDb().prepare(`SELECT sc.host_session_id FROM session_side_chats sc
    JOIN sessions h ON h.id=sc.host_session_id AND h.owner_user_id=sc.owner_user_id
    WHERE sc.owner_user_id=? AND sc.side_session_id=? AND sc.state='active'`)
    .get(resolveRequestUserId(req), id) as { host_session_id: string } | undefined;
  if (side) item.side_chat_host_id = side.host_session_id;
  let workspaces: NonNullable<SessionMetadataResponseDTO["item"]["workspaces"]> = [];
  try { const parsed: unknown = JSON.parse(item.workspaces); if (Array.isArray(parsed)) workspaces = parsed; } catch { /* Invalid historical snapshots restore as empty. */ }
  const reply: SessionMetadataResponseDTO = { item: { ...item, active_workspace_id: item.active_workspace_id ?? undefined, workspaces } };
  if (titlePending(resolveRequestUserId(req), id)) reply.title_pending = true;
  res.json(reply);
});

/** The session-row fields this file consumes (working-directory snapshot / project path / title metadata). */
interface SessionRow {
  id: string;
  archived: number;
  agent_id: string;
  title: string | null;
  group_name: string | null;
  project_path: string | null;
  project_id: string | null;
  workspaces: string | null;
  active_workspace_id: string | null;
  has_saved_project: number;
}

function readSessionRow(sessionId: string, userId: string): SessionRow | undefined {
  return getDb().prepare(`SELECT s.id, s.archived, s.agent_id, s.title, s.group_name, s.workspaces, s.active_workspace_id,
    ${SESSION_PROJECT_ID} AS project_id, ${SESSION_PROJECT_PATH} AS project_path,
    (s.project_id IS NOT NULL OR COALESCE(s.project_path, '') <> '') AS has_saved_project
    ${SESSION_METADATA_FROM} WHERE s.id = ? AND s.owner_user_id = ?`).get(sessionId, userId) as SessionRow | undefined;
}

function sessionProjectInput(input: { project_id?: unknown; project_path?: unknown }) {
  if (input.project_id != null && (typeof input.project_id !== "string" || !input.project_id.trim())) {
    engineFailure("INVALID_ARGUMENT", "project_id must be a nonempty string or null", 400);
  }
  if (input.project_path != null && typeof input.project_path !== "string") {
    engineFailure("INVALID_ARGUMENT", "project_path must be a string or null", 400);
  }
  return { project_id: input.project_id ?? null, project_path: input.project_path ?? null };
}

/** Project ownership is account-local. Session changes still require their captured Engine authorization. */
function capturedSessionAuthorization(userId: string, sessionId?: string): () => void {
  const scope = currentEngineRequest();
  const context = sessionId === undefined ? scope?.context : scope?.sessions.get(sessionId);
  if (!scope || !context || context.target.scope !== (sessionId === undefined ? "new_session" : "agent_session")) {
    engineFailure("ENGINE_BINDING_REQUIRED", "Project attachment requires the captured session connection");
  }
  if (context.principal.owner_user_id !== userId || context.connection.owner_user_id !== userId) {
    engineFailure("ENGINE_OWNER_MISMATCH", "Project attachment does not match the authenticated owner", 403);
  }
  return () => scope.clients.assert(context);
}


/** Product tool whitelist (JSON column): NULL or unparsable both mean "not declared" (inherit all engine tools). */
function parseToolIds(raw: string | null): string[] | null {
  if (raw === null) return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map(String) : null;
  } catch {
    return null;
  }
}

/**
  * Which model this request uses: the frontend's declaration wins, otherwise the user's most recently updated enabled model.
 *
  * The new engine needs a complete config per message (the model is part of it), so "not declared" cannot fall back to an old
  * model remembered on the agent as the old engine did. The product side does not store "the session's current model" (zero config
  * identity ledger), so the default is "the most recently used enabled model" — the frontend's normal path always declares model_id,
  * and this fallback only serves API-direct and compaction calls that pass no model.
 */
function resolveModelId(userId: string, requested: unknown): string {
  if (typeof requested === "string" && requested.trim()) return requested.trim();
  const row = getDb().prepare(
    "SELECT m.id AS id FROM models m JOIN providers p ON m.provider_id = p.id "
      + "WHERE m.owner_user_id = ? AND p.enabled = 1 ORDER BY m.updated_at DESC LIMIT 1",
  ).get(userId) as { id?: string } | undefined;
  if (!row?.id) {
    throw Object.assign(new Error("No model configured yet: add and enable a model in settings first"), {
      status: 409, code: "MODEL_CONFIG_REQUIRED", retryable: false,
    });
  }
  return row.id;
}

/**
  * Break down why model resolution failed (the model row is gone / the provider is disabled) and answer with an actionable 409.
 *
  * `buildModelConfigFromModelId` returns null for both cases; without splitting them here the frontend only
  * sees one vague failure — the user cannot tell whether to "pick another model" or "enable the provider".
 */
export function describeModelFailure(modelId: string, userId: string): Error {
  const ref = getDb().prepare(
    `SELECT m.id AS model_id, p.enabled AS p_enabled
     FROM models m LEFT JOIN providers p ON m.provider_id = p.id
     WHERE m.id = ? AND m.owner_user_id = ?`,
  ).get(modelId, userId) as { model_id?: string; p_enabled?: number | null } | undefined;
  if (!ref) {
    return Object.assign(new Error("This model has been deleted: pick a model again and resend"), {
      status: 409, code: "MODEL_NOT_FOUND", retryable: false,
    });
  }
  return Object.assign(new Error("The provider of this model is disabled: enable the provider or choose another model"), {
    status: 409, code: "PROVIDER_DISABLED", retryable: false,
  });
}

/** The complete config to deliver for one request plus the working-directory bindings (shared with chat). */
interface AssembledRequest {
  config: Record<string, unknown>;
  bindings: Array<Record<string, unknown>>;
  devices: EngineDevicesSection;
}

async function requestDeviceResources(userId: string, sessionRow: SessionRow, prepared: ReturnType<typeof prepareRequestWorkspaces>) {
  const { bindings, active } = prepared;
  const workspaceSection = prepared.project().then(section => {
    // A remote Engine may use a product local device only through its authenticated WS projection.
    if (currentEngineRequest()?.context?.connection.kind === "manual_remote" && bindings.some(binding => binding?.type === "local"
      && section.devices.list.find(device => device.id === binding.device_id)?.type !== "ws")) {
      throw Object.assign(new Error("Product local devices require an authorized reverse connector on this engine"), { code: "ENGINE_REMOTE_LOCAL_DEVICE_FORBIDDEN", status: 403, retryable: false });
    }
    return section;
  });
  const scanRoot = resolveChatScanRoot(sessionRow.project_path, bindings, active);
  const scanDeviceId = resolveChatScanDevice(bindings, active);
  const [section, resources] = await Promise.all([
    workspaceSection,
    // STDIO execution follows the workspace, including later agent-initiated switches.
    collectChatResources(scanRoot, userId, scanDeviceId, {
      managedStdioOnly: bindings.some(binding => binding.type === "ssh"),
      workspaceSection,
    }),
  ]);
  return { section, resources };
}

async function assembleRequest(params: {
  userId: string;
  modelId: string;
  /** The tier this run is on. Always present: a turn either names it or keeps the session's. */
  thinking: string;
  sessionRow: SessionRow;
  permission?: unknown;
  sideChat: boolean;
  preparedWorkspaces: ReturnType<typeof prepareRequestWorkspaces>;
}): Promise<AssembledRequest> {
  assertEngineConfigurationSharing();
  const { userId, modelId } = params;
  const agentId = ownerDefaultAgentId(userId);
  const agent = readProductAgent(agentId, userId) ?? ensureOwnerDefaultAgent(userId);
  if (!agent) {
    throw Object.assign(new Error("The default main agent is not initialized; restart the backend"), {
      status: 404, code: "AGENT_NOT_FOUND", retryable: false,
    });
  }
    // The run-parameter column stores JSON text: parse it once here so the assembly layer only sees objects (otherwise the whole block is silently lost).
  const runSettings = readAgentRunSettings(agent);
  const modelConfig = buildModelConfigFromModelId(
    modelId,
    params.thinking,
    getDb(),
    userId,
  );
  if (!modelConfig) throw describeModelFailure(modelId, userId);
  // The models a subagent may choose from are listed, not run: none of them is given a tier here, and the
  // dispatch that selects one writes the tier.
  const subagentModelConfigs = availableSubagentModelIds(userId)
    .map(id => listModelInCatalogue(id, getDb(), userId))
    .filter(model => model !== null);

  const { bindings, deviceIds } = params.preparedWorkspaces;
  const [{ section, resources }, environments, globalRules] = await Promise.all([
    requestDeviceResources(userId, params.sessionRow, params.preparedWorkspaces),
    sealAgentDeviceEnvironments(userId, deviceIds),
    Promise.resolve().then(globalRulesAll),
  ]);
  // Execution values are scoped to the chosen workspace devices, not resources-only references.
  for (const device of section.devices.list) {
    const execution = environments[device.id];
    if (execution) device.exec = execution;
  }
  const config = await buildEngineRequestConfig({
    userId,
    agentName: agentId,
    agentLabel: agent.name,
    systemPrompt: defaultAgentSystemPrompt(),
    modelConfig,
    subagentModelConfigs,
    contextConfig: runSettings.contextConfig,
    limitConfig: runSettings.limitConfig,
    toolIds: parseToolIds(agent.tool_ids),
    resources,
    permission: params.permission,
    requiredPermissionRules: params.sideChat ? SIDE_CHAT_PERMISSION_RULES : undefined,
    // The reviewer is the account's chosen AI approval model, or the session's model when none is chosen.
    reviewerModelConfig: params.permission && typeof params.permission === "object"
      && (params.permission as Record<string, unknown>).attitude === "ai_review"
      ? resolveReviewerModelConfig(modelId, userId, getDb()) : undefined,
    devices: section,
    globalRules,
    projectRules: resources.projectRules,
  });
  return { config, bindings, devices: section };
}

/** The working-directory snapshot persisted on the session row (the product DB stores the user's full choice, which may be out of sync with the engine list). */
function persistSessionWorkspaces(
  sessionId: string,
  userId: string,
  activeWorkspaceId: string,
  bindings: Array<Record<string, unknown>>,
): void {
  getDb().prepare(
    "UPDATE sessions SET active_workspace_id = ?, workspaces = ? WHERE id = ? AND owner_user_id = ?",
  ).run(activeWorkspaceId, JSON.stringify(bindings), sessionId, userId);
}


/**GET /api/sessions — the product-side session list (grouping/sorting/search/paging).
  * Only unarchived sessions are returned by default (archived=0); ?archived=1 queries archived ones.
  * Paging is optional: passing limit enables it and returns total; without limit everything is returned (backward compatible). */
router.get("/", (req, res) => {
  const db = getDb();
  const { search, group, archived, limit, offset, project } = req.query;
  // Side Chats are ordinary engine Sessions, but their product UI owner is the right-side
  // workbench. Keep them out of every left session catalog (including paging and archived views)
  // while metadata/direct routing can still address the bound Session explicitly.
  const conditions: string[] = [
    "s.owner_user_id = ?",
    "s.archived = ?",
    "NOT EXISTS (SELECT 1 FROM session_side_chats sc WHERE sc.side_session_id = s.id)",
  ];
  const owner = resolveRequestUserId(req);
  const params: unknown[] = [owner, archived === "1" || archived === "true" ? 1 : 0];
  try {
    const filter = sessionCatalogConnectionFilter(db, owner, req.query);
    conditions.push(filter.condition);
    params.push(...filter.params);
  } catch (error) { errorResponse(res, error); return; }
  if (search) { conditions.push("s.title LIKE ?"); params.push(`%${search}%`); }
  if (group) { conditions.push("s.group_name = ?"); params.push(group); }
  if (project !== undefined) {
    conditions.push(`COALESCE(${SESSION_PROJECT_PATH}, '') = ?`);
    params.push(String(project));
  }
  const where = " WHERE " + conditions.join(" AND ");
  if (req.query.paging === "cursor") {
    const pageSize = limit === undefined ? 200 : typeof limit === "string" && /^\d+$/.test(limit) ? Number(limit) : Number.NaN;
    if (!Number.isSafeInteger(pageSize) || pageSize < 1 || pageSize > 500 || offset !== undefined) {
      res.status(400).json({ error: "Cursor paging requires limit 1..500 and no offset", code: "INVALID_ARGUMENT", retryable: false }); return;
    }
    try {
      const raw = req.query.cursor;
      if (raw !== undefined && (typeof raw !== "string" || !raw)) throw new Error("INVALID_SESSION_CURSOR");
      const cursor = typeof raw === "string" ? decodeSessionCatalogCursor(raw) : undefined;
      res.json(readSessionCatalogCursorPage(db, resolveRequestUserId(req), where, params, pageSize, cursor));
    } catch (error) {
      if ((error as Error).message !== "INVALID_SESSION_CURSOR") throw error;
      res.status(400).json({ error: "Invalid session cursor", code: "INVALID_ARGUMENT", retryable: false });
    }
    return;
  }

    // Paging: enabled only when limit is passed explicitly. Without limit → return everything (the main list is unchanged).
    // Use an explicit /^\d+$/ instead of parseInt — parseInt silently truncates ("5x"→5,
    // "1.5"→1, "abc"→NaN meaning everything), and shrinking the page to a partial value is the same kind of silent mutation.
    // Malformed values follow this file's /stream cursor precedent (hand-typed URLs/bookmarks must not hard-400 and kill the stream):
    // a malformed limit counts as "not passed" (the server default of everything) and a malformed offset counts as 0
    // (the same first page as passing no offset). This layers against files.ts parseRangeParam, which 400s malformed
    // ranges explicitly — there every URL is program-built and a silent value change sends
    // wrong bytes, whereas these list URLs can be typed or bookmarked by users, so normalizing hurts no legal case.
  const limitRaw = limit ? String(limit) : "";
  const offsetRaw = offset ? String(offset) : "";
    // A very long digit string passes /^\d+$/: over 309 digits Number() gives Infinity, and 19~308 digits are
    // finite but beyond the safe integer range, also outside SQLite's 64-bit integer domain — sent straight to better-sqlite3
    // it 500s with "datatype mismatch". Normalized the same way as malformed: an out-of-range limit counts as "not passed"
    // (everything) and an out-of-range offset as 0 (the first page).
  const limitNum = /^\d+$/.test(limitRaw) && Number.isSafeInteger(Number(limitRaw))
    ? Number(limitRaw)
    : Number.NaN;
  const offsetNum = /^\d+$/.test(offsetRaw) && Number.isSafeInteger(Number(offsetRaw))
    ? Number(offsetRaw)
    : 0;
  const paged = Number.isFinite(limitNum) && limitNum > 0;

  let sql = "SELECT " + SESSION_METADATA_COLUMNS + SESSION_METADATA_FROM + where;
  const queryParams: unknown[] = [...params];
  sql += " ORDER BY s.pinned DESC, s.updated_at DESC, s.id DESC";
  if (paged) {
    sql += " LIMIT ? OFFSET ?";
    queryParams.push(limitNum, Math.max(0, offsetNum));
  }
  const rows = db.prepare(sql).all(...queryParams);
  const version = sessionCatalogVersion(db, resolveRequestUserId(req));
  if (paged) {
    const total = (db.prepare("SELECT COUNT(*) AS n" + SESSION_METADATA_FROM + where).get(...params) as { n: number }).n;
    res.json({ items: rows, total, ...version });
  } else {
    res.json({ items: rows, ...version });
  }
});

router.post("/search", async (req, res) => {
  const scope = currentEngineRequest();
  if (!scope || scope.principal.owner_user_id !== resolveRequestUserId(req)) {
    res.status(403).json({ code: "UNAUTHORIZED", error: "Session search requires an authenticated owner" });
    return;
  }
  const controller = new AbortController();
  res.once("close", () => controller.abort());
  try {
    const result = await searchSessions(scope.principal, req.body?.query, req.body?.offset ?? 0, controller.signal);
    await scope.assertPrincipalCurrent?.();
    if (!res.destroyed) res.json(result);
  } catch (error) { if (!res.destroyed) sendEngineError(res, error); }
});

/** Read only the requested, user-owned session statuses from the engine. */
router.post("/status", async (req, res) => {
  const ids = (req.body as { session_ids?: unknown })?.session_ids;
  if (!Array.isArray(ids) || ids.length > 200 || ids.some(id => typeof id !== "string" || !id)) {
    res.status(400).json({ error: "session_ids must contain at most 200 non-empty strings", code: "INVALID_ARGUMENT", retryable: false });
    return;
  }
  const unique = [...new Set(ids as string[])];
  if (!unique.length) { res.json({ items: [], server_time: new Date().toISOString() }); return; }
  const userId = resolveRequestUserId(req);
  const rows = getDb().prepare(
    `SELECT id, archived, last_read_completed_run_id, last_read_completed_rev FROM sessions WHERE owner_user_id = ? AND id IN (${unique.map(() => "?").join(",")})`,
  ).all(userId, ...unique) as Array<{ id: string; archived: number; last_read_completed_run_id: string | null; last_read_completed_rev: number }>;
  const owned = new Map(rows.map(row => [row.id, row]));
  try {
    const allowed = unique.filter(id => owned.has(id) && !owned.get(id)!.archived);
    const reply = allowed.length ? await getClient(userId).readSessionStatuses(allowed) : { items: [] };
    if (!Array.isArray(reply.items)) throw Object.assign(new Error("invalid engine status response"), { status: 502, code: "ENGINE_PROTOCOL" });
    // Engine reads can finish after archive/deletion or an ownership change; only the final product facts may authorize the response.
    const currentRows = getDb().prepare(
      `SELECT id, archived, last_read_completed_run_id, last_read_completed_rev FROM sessions WHERE owner_user_id = ? AND id IN (${unique.map(() => "?").join(",")})`,
    ).all(userId, ...unique) as typeof rows;
    const currentOwned = new Map(currentRows.map(row => [row.id, row]));
    const byId = new Map(reply.items.map(item => [item.session_id, item]));
    const observedActivity = reply.items.flatMap(item => item.result === "ok" && item.lifecycle === "active"
      ? [{ session_id: item.session_id, result: item.result, last_activity_at: item.summary.last_activity_at }]
      : []);
    const currentAllowed = allowed.filter(id => currentOwned.has(id) && !currentOwned.get(id)!.archived);
    const activity = syncSessionActivity(getDb(), userId, observedActivity, currentAllowed);
    const items = unique.map(id => {
      const row = currentOwned.get(id);
      if (row?.archived) return { id, session_id: id, result: "archived" };
      if (!row || !activity.has(id)) return { id, session_id: id, result: "not_found" };
      const item = byId.get(id) ?? { session_id: id, result: "unavailable" };
      if (item.result === "ok" && item.lifecycle === "archived") return { id, session_id: id, result: "archived" };
      return { ...item, id, updated_at: activity.get(id), last_read_completed_run_id: row.last_read_completed_run_id,
        last_read_completed_rev: row.last_read_completed_rev };
    });
    res.json({ items, server_time: new Date().toISOString() });
  } catch (error) { errorResponse(res, error); }
});

/** Legacy project-path filter options use the same visibility rules as the session list. */
router.get("/projects", (req, res) => {
  const db = getDb();
  const owner = resolveRequestUserId(req);
  const archived = req.query.archived === "1" || req.query.archived === "true" ? 1 : 0;
  try {
    const filter = sessionCatalogConnectionFilter(db, owner, req.query);
    const rows = db.prepare(`SELECT DISTINCT COALESCE(${SESSION_PROJECT_PATH}, '') AS visible_path
      ${SESSION_METADATA_FROM} WHERE s.owner_user_id = ? AND s.archived = ? AND ${filter.condition}
      AND NOT EXISTS (SELECT 1 FROM session_side_chats sc WHERE sc.side_session_id = s.id)
      ORDER BY visible_path`).all(owner, archived, ...filter.params) as Array<{ visible_path: string }>;
    res.json({ items: rows.map(row => row.visible_path) });
  } catch (error) { errorResponse(res, error); }
});

/**
  * POST /api/sessions/create — create a session (engine session plus a product-side record).
 *
  * The engine's `POST /sessions/create` **only creates the session**: it takes `main_agent_id` / `request_id` and optional
  * `background_messages` and `metadata`; `message` / `config` are rejected with 400 INVALID_ARGUMENT. Creating a session **runs nothing**;
  * background messages initialize the main-agent context without replaying messages or executing tools. The first
  * message (content, images, full config) must follow through `POST /api/sessions/chat`.
  * This stores product-side facts (title/group/project/device bindings) and forwards background and opaque main-agent metadata to the engine.
 *
  * Model: `model_id` wins, defaulting to the user's most recently used enabled model. It does not enter the engine request
  * (config travels with the message); it is only echoed to the frontend as "the model this creation settled on".
 */
type CreateBody = StandaloneWorkspaceSelectionDTO & {
    /** Client-owned product session id (Home draft activation); omitted for server-derived identities. */
    id?: string;
    model_id?: string;
    title?: string;
    generate_title?: boolean;
    group_name?: string;
    project_path?: string;
    project_id?: string;
    request_id?: string;
    metadata?: unknown;
    background_messages?: BackgroundMessage[] | null;
    /** Authorized copy identity and product panel resource ownership; no engine parent/fork. */
    side_chat_source?: unknown;
    /** The Side Chat's first-message UI selections, captured by the client at send time. */
    side_chat_captured?: unknown;
    workspaces?: unknown;
    active_workspace_id?: string;
  };
router.post("/create", async (req, res) => {
  const body = req.body as CreateBody;
  const userId = resolveRequestUserId(req);
  if (body.metadata != null && (typeof body.metadata !== "object" || Array.isArray(body.metadata))) {
    res.status(400).json({ error: "metadata must be a JSON object", code: "INVALID_ARGUMENT", retryable: false });
    return;
  }
  try {
    const sourceSessionId = sideChatSourceSessionId(body.side_chat_source);
    // Side Chat copies never accept a client-sent plaintext background; the server builds it at this moment.
    if (sourceSessionId && body.background_messages != null) {
      res.status(400).json({ error: "Side Chat creation copies the source server-side; do not send background_messages", code: "INVALID_ARGUMENT", retryable: false });
      return;
    }
    // The copy's metadata is server-computed: a client-declared object is not a copy identity.
    if (sourceSessionId && body.metadata != null) {
      res.status(400).json({ error: "Side Chat creation computes its metadata server-side; do not send metadata", code: "INVALID_ARGUMENT", retryable: false });
      return;
    }
    res.json(await createProductSession(userId, body, sourceSessionId));
  } catch (err) {
    if (err instanceof WorkspaceMaterializationError) sendEngineError(res, err.cause);
    else errorResponse(res, err);
  }
});

class WorkspaceMaterializationError extends Error {}

export async function createProductSession(userId: string, body: CreateBody, sourceSessionId?: string | null) {
    const scope = currentEngineRequest();
    const draftId = scope?.declaredNewSessionId;
    const create = async () => {
      if (sourceSessionId) assertSideChatHost(userId, sourceSessionId);
      const db = getDb();
      const standalone = resolveStandaloneWorkspaceSelection(userId, body);
      const project = sessionProjectInput(body);
      // A Side Chat inherits the source session's saved project when the client declares none.
      const sourceRow = sourceSessionId ? readSessionRow(sourceSessionId, userId) : undefined;
      const project0 = sourceSessionId && project.project_id === null && project.project_path === null
        ? { project_id: sourceRow?.project_id ?? null, project_path: sourceRow?.project_path ?? null }
        : project;
      const hasProject = project0.project_id !== null || Boolean(project0.project_path?.trim());
      const assertSessionCurrent = hasProject ? capturedSessionAuthorization(userId) : undefined;
      // Authorize the account's project and capture its path before making the engine request.
      const capturedProject = project0.project_id !== null ? resolveSessionProject(db, userId, project0) : null;
      const agentId = sourceSessionId ? sideChatSourceAgentId(sourceSessionId) : ownerDefaultAgentId(userId);
      const agent = readProductAgent(agentId, userId) ?? ensureOwnerDefaultAgent(userId);
      if (!agent) engineFailure("AGENT_NOT_FOUND", "Agent not found", 404);
      const modelId = resolveModelId(userId, body.model_id);
      const requestId = resolveRequestId(body.request_id);
      const respond = (sessionId: string, saved: SessionRow, status: string) => {
        return { id: sessionId, ...publicSessionEngineBinding(db, userId, sessionId), agent_id: agentId,
          title: saved.title ?? "", group_name: body.group_name,
          project_path: saved.project_path, project_id: saved.project_id, ...createdSessionWorkspaceBinding(saved), status, model_id: modelId };
      };
      // Home can restore a project draft after /create committed but before /chat succeeded.
      // Its id survives a restart; the new HTTP request id does not identify a new session.
      if (draftId && hasProject && !sourceSessionId && body.background_messages == null && body.metadata == null) {
        await scope?.assertPrincipalCurrent?.();
        const previous = readSessionRow(draftId, userId);
        if (previous) {
          if (committedNewSessionId(requestId) !== draftId || previous.agent_id !== agentId || isSideChatSession(userId, draftId)) {
            engineFailure("ENGINE_BINDING_MISMATCH", "Existing session binding cannot be changed");
          }
          if (previous.archived) engineFailure("SESSION_ARCHIVED", "The draft session is archived");
          const sameProject = capturedProject ? previous.project_id === capturedProject.project_id
            : previous.project_path === normalizeProjectPath(project0.project_path ?? "");
          if (!sameProject) engineFailure("WORKSPACE_SELECTION_MISMATCH", "The draft belongs to another project");
          return respond(draftId, previous, "already_exists");
        }
      }
      if (standalone) {
        await scope?.assertPrincipalCurrent?.();
        const committedId = committedNewSessionId(requestId);
        const previous = committedId ? readSessionRow(committedId, userId) : undefined;
        if (committedId && previous && !previous.has_saved_project) {
          const binding = createdSessionWorkspaceBinding(previous);
          if (hasStandaloneWorkspaceReceipt(db, userId, committedId, binding)) {
            assertStandaloneWorkspaceBinding(standalone, binding);
            if (sourceSessionId) registerHostedSideChat(userId, sourceSessionId, committedId);
            return respond(committedId, previous, "already_exists");
          }
        }
        await assertStandaloneWorkspaceAvailable(userId, standalone, true);
      }
      // Side Chat creation copies the source server-side at this moment: no preparation
      // existed before the first message, so nothing is sealed, stored or replayed here.
      let sideBackground: BackgroundMessage[] | undefined;
      let sideMetadata: Record<string, unknown> | undefined;
      let sideWorkspaces: SessionWorkspaceDTO[] | undefined;
      let sideActiveWorkspaceId: string | undefined;
      if (sourceSessionId) {
        const side = await sideChatCreation({
          userId, sessionId: sourceSessionId, captured: body.side_chat_captured,
          sessionRow: readSessionRow(sourceSessionId, userId)!,
          resolveModelId: requested => resolveModelId(userId, requested),
        });
        sideBackground = side.background;
        sideMetadata = side.metadata;
        // The copy's own workspace binding is the captured choice (or the source's), never the client's raw body.
        sideWorkspaces = side.workspaces;
        sideActiveWorkspaceId = side.activeWorkspaceId;
      }
      const resolvedDevices = standalone ? null : await resolveRequestWorkspaces({
        userId, workspaces: sideWorkspaces ?? body.workspaces, activeWorkspaceId: sideActiveWorkspaceId ?? body.active_workspace_id,
      });
      const created = await getClient(userId).createSessionNext({
        main_agent_id: agentId, request_id: requestId,
        ...(sideBackground !== undefined ? { background_messages: sideBackground }
          : body.background_messages != null ? { background_messages: body.background_messages } : {}),
        ...((sideMetadata ?? (body.metadata != null ? body.metadata : undefined)) !== undefined
          ? { metadata: (sideMetadata ?? body.metadata) as Record<string, unknown> } : {}),
      });
      const sessionId = created.session_id, now = new Date().toISOString();
      let inserted = false;
      const saved = db.transaction(() => {
        if (sourceSessionId) assertSideChatHost(userId, sourceSessionId);
        const existing = readSessionRow(sessionId, userId);
        if (!existing) {
          inserted = true;
          let resolvedProject = capturedProject;
          assertSessionCurrent?.();
          if (capturedProject?.project_id) {
            const projectId = capturedProject.project_id;
            if (!getProject(db, userId, projectId)) {
              // Deletion permits a detached commit. An ownership mismatch still fails.
              if (db.prepare("SELECT 1 FROM projects WHERE id = ?").get(projectId)) {
                engineFailure("NOT_FOUND", "Project does not exist", 404);
              }
              resolvedProject = { ...capturedProject, project_id: null };
            }
          } else if (assertSessionCurrent) {
            resolvedProject = resolveSessionProject(db, userId, project0);
          }
          const binding = standalone ? allocateStandaloneWorkspace(db, standalone) : {
            workspaces: resolvedDevices!.bindings, active_workspace_id: resolvedDevices!.section.workspaces.active,
          };
          db.prepare(`INSERT INTO sessions (
            id, agent_id, owner_user_id, title, group_name, project_path, project_id,
            pinned, created_at, updated_at, workspaces, active_workspace_id
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?)`).run(
            sessionId, agentId, userId, cleanSessionTitle(body.title) || `New session ${new Date().toLocaleString("zh-CN")}`,
            body.group_name || null, resolvedProject?.project_path ?? null, resolvedProject?.project_id ?? null,
            now, now, JSON.stringify(binding.workspaces), binding.active_workspace_id,
          );
        }
        commitEngineSessionBinding(sessionId);
        if (sourceSessionId) registerHostedSideChat(userId, sourceSessionId, sessionId);
        return readSessionRow(sessionId, userId)!;
      }).immediate();
      if (standalone) {
        if (saved.has_saved_project) throw Object.assign(new Error("This creation request already belongs to a project"), { status: 409, code: "WORKSPACE_SELECTION_MISMATCH", retryable: false });
        const binding = createdSessionWorkspaceBinding(saved);
        try { await materializeStandaloneWorkspace(userId, sessionId, standalone, binding); }
        catch (cause) { throw new WorkspaceMaterializationError("Workspace creation failed", { cause }); }
        recordStandaloneWorkspaceReceipt(db, userId, sessionId, binding);
      }
      if (inserted && body.generate_title === true && body.title?.trim() && saved.title) {
        scheduleSessionTitle({ owner: userId, id: sessionId, original: saved.title, message: body.title, modelId });
      }
      return respond(sessionId, saved, created.status);
    };
    // Side creation shares the host lock with terminal creation and archive/cleanup. A late
    // create can never publish an unregistered resource after the host archive has succeeded.
    // Two windows activating one draft must see the same committed binding.
    const lockId = sourceSessionId ?? draftId;
    if (lockId) return withSessionTerminalLock(lockId, userId, create);
    return create();
}

/**
  * POST /api/sessions/chat — send one user message (delivery returns `delivered`; it does not wait for the run).
 *
  * Inputs:
  *   - `content` is a string and becomes `input.text`. Approval and tool-wait answers go through `/confirm`.
  *   - `images` contains base64 images and becomes `input.images`. The engine materializes their attachments on Device.
 *   - `metadata`: optional product-defined JSON object; null/omission declares none. The engine stores/projects it without adding it to model input.
 *   - `model_id` / `thinking` / `permission` / `workspaces` / `active_workspace_id`：
  *     the config identity of this turn, delivered as one whole with the message (config does not live on the agent).
  *   - `command: {name:"compact", instruction}`: submits an explicit context compaction.
 */
type ChatBody = {
    session_id?: string;
    /** Lost-response recovery: re-observe a prior logical send by its request_id instead of submitting again. */
    recover?: { request_id?: unknown };
    html_action?: unknown;
    content?: unknown;
    metadata?: unknown;
    images?: unknown;
    model_id?: string;
    thinking?: string;
    permission?: unknown;
    workspaces?: unknown;
    active_workspace_id?: string;
    request_id?: string;
    command?: { name?: string; instruction?: string };
  };
router.post("/chat", async (req, res) => {
  const body = req.body as ChatBody;
  const sessionId = typeof body.session_id === "string" ? body.session_id : "";
  if (!assertSessionOwner(req, res, sessionId)) return;
  const userId = resolveRequestUserId(req);
  if (body.metadata != null && (typeof body.metadata !== "object" || Array.isArray(body.metadata))) {
    res.status(400).json({ error: "metadata must be a JSON object", code: "INVALID_ARGUMENT", retryable: false });
    return;
  }
  try {
    // An attempted submission is confirmed by reading the result for its original request ID.
    if (body.recover !== undefined) {
      if (!body.recover || typeof body.recover !== "object" || Array.isArray(body.recover)
        || Object.keys(body.recover).some(key => key !== "request_id")
        || typeof body.recover.request_id !== "string" || resolveRequestId(body.recover.request_id) !== body.recover.request_id) {
        sendError(req, res, 400, { code: "INVALID_ARGUMENT", params: { recover: "requires only a valid request_id" } });
        return;
      }
      const recoverRequestId = body.recover.request_id;
      const receipt = await getClient(userId).readSessionInput(sessionId, recoverRequestId).catch(() => null);
      if (receipt?.status === "queued" || receipt?.status === "read") {
        res.json({ status: "delivered", request_id: recoverRequestId, recovered: true });
        return;
      }
      if (receipt?.status === "rejected") {
        res.status(409).json({ error: "The engine rejected this input when it was read", code: "SUBMISSION_REJECTED", retryable: false,
          request_id: recoverRequestId, reason: "rejected", engine_code: receipt.error_code });
        return;
      }
      res.status(409).json({ error: "Whether the engine received this input is not determined; it was not sent again", code: "SUBMISSION_UNDETERMINED", retryable: false,
        request_id: recoverRequestId, reason: receipt ? "no_match" : "read_failed" });
      return;
    }
    const message = extractUserMessage(body);
    if (!message.ok) {
      res.status(400).json({ error: message.error, code: "INVALID_ARGUMENT", retryable: false });
      return;
    }
    const sessionRow = readSessionRow(sessionId, userId);
    if (!sessionRow) {
      sendError(req, res, 404, { code: "SESSION_NOT_FOUND" });
      return;
    }
    // A manual send (including an edited resend) cannot claim the original app sender.
    const metadata = body.metadata == null ? undefined : { ...body.metadata as Record<string, unknown> };
    if (metadata) {
      delete metadata.anywhere_source;
      delete metadata.anywhere_html;
      delete metadata[USER_TEXT_FORMAT_KEY];
    }
    const action = readHtmlAction(body.html_action);
    if (body.html_action !== undefined && (!action || body.command || body.images || body.metadata != null
      || htmlActionText(action) !== message.content)) {
      sendError(req, res, 400, { code: "INVALID_ARGUMENT" });
      return;
    }
    body.metadata = action ? { anywhere_html: action } : metadata;
    if (body.command?.name !== "compact") {
      const escaped = escapeXmlText(message.content);
      if (escaped !== message.content) {
        message.title = [...message.content].slice(0, 50).join("");
        message.content = escaped;
        body.metadata = { ...body.metadata as Record<string, unknown>, [USER_TEXT_FORMAT_KEY]: USER_XML_TEXT_FORMAT };
      }
    }
    res.json(await withSessionTerminalLock(sessionId, userId, async () => {
      if (action) {
        // Serialize with ordinary sends, including other windows. The opening covers both queued and consumed input.
        const { items, snapshot } = await getClient(userId).readSessionTimeline(sessionId, { limit: 20, expand_recent: 1 });
        const answer = items.find(item => item.kind === "assistant_message" && item.item_id === action.answer_id);
        const seq = answer?.seq;
        if (seq == null || snapshot.queued_inputs.some(row => row.kind === "user_message")
          || items.some(item => item.kind === "input" && (item.seq == null || item.seq > seq))) {
          engineFailure("HTML_ACTION_CLOSED", "This card no longer accepts replies", 409);
        }
      }
      return submitProductMessage(userId, sessionId, sessionRow, body, message);
    }));
  } catch (err) { errorResponse(res, err); }
});

export async function sendProductMessage(
  userId: string, sessionId: string, content: string, requestId: string, source: AnywhereMessageSource,
  modelId: string | undefined, thinking: string | undefined, permission: { kind: "initial"; choice?: string } | { kind: "preserve" },
) {
  const row = readSessionRow(sessionId, userId);
  if (!row) engineFailure("SESSION_NOT_FOUND", "Session not found", 404);
  const body: ChatBody = { request_id: requestId, model_id: modelId, thinking, metadata: { anywhere_source: source } };
  if (permission.kind === "initial" && permission.choice) body.permission = permissionForGroup(permission.choice);
  return submitProductMessage(userId, sessionId, row, body,
    { ok: true, content: wrapAppMessage(content, source) }, permission.kind === "preserve");
}

/** The model and thinking tier the session's main agent last ran on, exactly as the engine holds them. The two
 *  are read from one line of the same snapshot, so they are a pair that was really in effect. */
async function currentModelPair(userId: string, sessionId: string): Promise<{ model_id: string; thinking_level: string } | null> {
  let snapshot;
  try {
    ({ snapshot } = await getClient(userId).readSessionTimeline(sessionId, { limit: 1 }));
  } catch (error) {
    // The session's own facts could not be read, so nothing can be kept. Reported as what it is — the engine
    // was not reachable for this read — and not as a request that named no model.
    const code = (error as { code?: string } | null)?.code;
    if (code) throw error;
    engineFailure("ENGINE_UNAVAILABLE", "The session's current model and thinking tier could not be read, so they cannot be kept. Try again, or send model_id and thinking together.", 503);
  }
  const main = snapshot.agents.find(agent => agent.agent_id === snapshot.main_agent_id);
  if (!main || typeof main.model_id !== "string" || !main.model_id.trim()) return null;
  if (typeof main.thinking_level !== "string" || !main.thinking_level.trim()) return null;
  return { model_id: main.model_id, thinking_level: main.thinking_level };
}

/** The model and its thinking tier are one choice and travel together: a request names both or neither.
 *  Naming one alone used to be completed by a default — the most recently updated model, and the lowest tier —
 *  so a run could start on a model and a tier nobody chose. One without the other is refused, and the refusal
 *  says which half is missing. Returns whether the request names the pair. */
function declaredModelPair(modelId: unknown, thinking: unknown): boolean {
  const hasModel = typeof modelId === "string" && Boolean(modelId.trim());
  const hasTier = typeof thinking === "string" && Boolean(thinking.trim());
  if (hasModel && hasTier) return true;
  if (!hasModel && !hasTier) return false;
  engineFailure("INVALID_ARGUMENT", hasModel
    ? "A model was named without its thinking tier. Send model_id and thinking together, or neither."
    : "A thinking tier was named without its model. Send model_id and thinking together, or neither.", 400);
}

async function submitProductMessage(
  userId: string, sessionId: string, sessionRow: SessionRow, body: ChatBody,
  message: Extract<UserMessageResult, { ok: true }>, preservePermission = false,
) {
    const namesModelPair = declaredModelPair(body.model_id, body.thinking);
    // Neither is named: the session keeps the model and tier it last ran on, as the engine holds them. The engine
    // resolves a policy without a tier to the model entry's default, so the entry sent with this turn declares
    // that same tier; nothing is chosen here. A session that has not run yet has nothing to keep, and is told so.
    const pair: { modelId: string; thinking: string } = namesModelPair
      ? { modelId: resolveModelId(userId, body.model_id), thinking: body.thinking as string }
      : await (async () => {
          const kept = await currentModelPair(userId, sessionId);
          if (!kept) {
            engineFailure("MODEL_CONFIG_REQUIRED", "This session has not run yet, so it has no model and thinking tier to keep. Send model_id and thinking together.", 409);
          }
          return { modelId: kept.model_id, thinking: kept.thinking_level };
        })();
    const { modelId, thinking } = pair;
        // Working directories are validated here (device exists, path required): a missing working directory still lets the turn go out,
        // and the engine fails it at run time with the reason coming back on the run card (the user sees "this turn failed
        // + why" instead of "the message never went out") — but a misconfigured directory (a nonexistent device) is rejected immediately.
    const preparedWorkspaces = prepareRequestWorkspaces({
      userId,
      workspaces: body.workspaces,
      activeWorkspaceId: body.active_workspace_id,
      sessionRow,
    });
    const requestId = resolveRequestId(body.request_id);
    const assembled = await assembleRequest({
      userId,
      modelId,
      thinking,
      sessionRow,
      permission: body.permission,
      sideChat: isSideChatSession(userId, sessionId),
      preparedWorkspaces,
    });
    // Optional workspace discovery is not a separate liveness requirement for text delivery.
    const compaction = body.command?.name === "compact";
    const instruction = typeof body.command?.instruction === "string"
      ? body.command.instruction
      : message.content || undefined;
    const input: SubmitSessionInputRequest["input"] = compaction
      ? { kind: "compact" as const, ...(instruction !== undefined ? { instruction } : {}) }
      : {
        kind: "message",
        text: message.content,
        ...(message.title !== undefined ? { title: message.title } : {}),
        ...(message.images !== undefined ? { images: message.images } : {}),
        ...(body.metadata != null ? { metadata: body.metadata as Record<string, unknown> } : {}),
      };
    const config = toNextInputConfig(assembled.config, sessionId);
    const { permission: _permission, ...configPatch } = config;
    const receipt = await getClient(userId).submitSessionInput({
      session_id: sessionId,
      request_id: requestId,
      input,
      ...(preservePermission ? { config_patch: configPatch } : { config }),
    });
        // The product DB stores the user's full working-directory choice (offline ones included) — the binding resolved from the same source as the engine's two legs.
    persistSessionWorkspaces(
      sessionId,
      userId,
      assembled.devices.workspaces.active,
      assembled.bindings,
    );
    return { status: "delivered" as const, request_id: receipt.request_id };
}

type UserMessageResult =
  | { ok: true; content: string; title?: string; images?: ImageInput[] }
  | { ok: false; error: string };

/** Image MIME types the engine accepts (a closed set, SK-11). */
const IMAGE_MEDIA_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);

/** data URL prefix (`data:image/png;base64,`): the frontend's queue/preview shape, which the engine does not recognize. */
const DATA_URL_PREFIX_RE = /^data:[^;,]+;base64,([\s\S]*)$/;

/**
  * Image input normalization: only types in the engine's closed vocabulary are kept (the rest are dropped, leaving it to the engine's own validation).
 *
  * `data` is normalized to **bare base64**: the engine's `images[].data` accepts pure base64 only (a prefix is rejected with
  * 400 `INVALID_ARGUMENT: images[0].data is not valid base64`), while the frontend's queued/
  * preview shape is a data URL (the product of `FileReader.readAsDataURL`, and restoring a withdrawn message rebuilds the prefix)
  * — so the prefix is stripped here. media_type follows the entry's field (the frontend already aligned it with the data URL
  * prefix before sending); bare base64 passes through as is, and entries that end up empty are dropped.
 */
function toImageInputs(raw: unknown): ImageInput[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const images: ImageInput[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const mediaType = (item as { media_type?: unknown }).media_type;
    const rawData = (item as { data?: unknown }).data;
    if (typeof mediaType !== "string" || !IMAGE_MEDIA_TYPES.has(mediaType)) continue;
    if (typeof rawData !== "string" || !rawData) continue;
    const data = DATA_URL_PREFIX_RE.exec(rawData)?.[1] ?? rawData;
    if (!data) continue;
    images.push({ media_type: mediaType as ImageInput["media_type"], data });
  }
  return images.length ? images : undefined;
}

/**
  * Validate the user message body and its optional images.
 *
  * Message text is a string. Images travel in their own field.
 */
function extractUserMessage(body: {
  content?: unknown;
  images?: unknown;
}): UserMessageResult {
  const content = body.content;
  if (content !== undefined && typeof content !== "string") {
    return { ok: false, error: "content must be a string; images go in the images field" };
  }
  const images = toImageInputs(body.images);
  if (typeof content === "string") {
    return { ok: true, content, images };
  }
  return { ok: false, error: "content is required" };
}

function blockResponse(raw: unknown): RespondToSessionBlockRequest["response"] | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return;
  const { kind, decision, reason, outcome, content } = raw as Record<string, unknown>;
  const keys = Object.keys(raw);
  if (kind === "approval" && (decision === "approved" || decision === "rejected")
      && (reason === undefined || typeof reason === "string")
      && keys.every(key => ["kind", "decision", "reason"].includes(key))) {
    return { kind, decision, ...(reason !== undefined ? { reason } : {}) };
  }
  if (kind === "tool_result" && outcome === "resolved" && typeof content === "string"
      && keys.every(key => ["kind", "outcome", "content"].includes(key))) {
    return { kind, outcome, content };
  }
  if (kind === "tool_result" && outcome === "cancelled" && keys.length === 2) {
    return { kind, outcome };
  }
}

/** Values are accepted only here. Never serialize them as a question answer. */
router.post("/confirm-environment", async (req, res) => {
  const body = req.body ?? {};
  const { session_id: sessionId, block_id: blockId, values } = body;
  if (typeof sessionId !== "string" || !sessionId || typeof blockId !== "string" || !blockId
    || Object.keys(body).some(key => !["session_id", "block_id", "values"].includes(key))) {
    res.status(400).json({ code: "INVALID_ARGUMENT", error: "Invalid environment response" }); return;
  }
  if (!assertSessionOwner(req, res, sessionId)) return;
  const userId = resolveRequestUserId(req);
  let saved = false;
  try {
    const receipt = await withSessionTerminalLock(sessionId, userId, async () => {
      assertEngineConfigurationSharing();
      const client = getClient(userId);
      const pending = async () => {
        const { snapshot } = await client.readSessionTimeline(sessionId, { limit: 1 });
        const item = snapshot.pending_blocks.find(row => row.block_id === blockId && row.agent_id === snapshot.main_agent_id);
        if (!item) engineFailure("BLOCK_NOT_FOUND", "Environment request is no longer pending", 400);
        const request = pendingEnvironmentRequest(userId, item);
        if (!request) engineFailure("INVALID_ARGUMENT", "Not a product environment request", 400);
        return request;
      };
      const request = await pending();
      const sessionRow = readSessionRow(sessionId, userId);
      if (!sessionRow) engineFailure("SESSION_NOT_FOUND", "Session unavailable", 404);
      const prepared = prepareRequestWorkspaces({ userId, sessionRow });
      const { section, resources } = await requestDeviceResources(userId, sessionRow, prepared);
      const projected = await includeResourceDevices({ userId, devices: section, resources });
      if (!projected) engineFailure("INVALID_CONFIG", "Missing device projection", 400);
      const edit = await prepareEnvironmentEdit(userId, request, values, prepared.deviceIds);
      for (const device of projected.devices.list) {
        const execution = edit.environments[device.id];
        if (execution) device.exec = execution;
      }
      await currentEngineRequest()?.assertPrincipalCurrent?.();
      await pending();
      edit.save();
      saved = true;
      return client.respondToSessionBlock({ session_id: sessionId, block_id: blockId,
        config_patch: { devices: projected.devices },
        response: { kind: "tool_result", outcome: "resolved", content: JSON.stringify({ status: "saved", ...request }) } });
    });
    res.json(receipt);
  } catch (error) {
    const status = engineErrorHttpStatus(error, 500);
    res.status(status).json({ error: "Environment confirmation failed", code: saved ? "ENV_SAVED_RESUME_UNCONFIRMED" : "ENV_CONFIRM_FAILED", retryable: status >= 500 });
  }
});

/** POST /api/sessions/confirm records an answer to an open block in the bound session. */
router.post("/confirm", async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const sessionId = body.session_id;
  if (typeof sessionId !== "string" || !sessionId.trim()) {
    sendError(req, res, 400, { code: "SESSION_ID_REQUIRED" });
    return;
  }
  if (!assertSessionOwner(req, res, sessionId)) return;
  const blockId = body.block_id;
  const response = blockResponse(body.response);
  if (typeof blockId !== "string" || !blockId.trim() || !response
      || Object.keys(body).some(key => !["session_id", "block_id", "response"].includes(key))) {
    res.status(400).json({ error: "Invalid block response", code: "INVALID_ARGUMENT", retryable: false });
    return;
  }
  try {
    const userId = resolveRequestUserId(req);
    const client = getClient(userId);
    const answer = () => client.respondToSessionBlock({ session_id: sessionId, block_id: blockId, response });
    if (response.kind === "approval") { res.json(await answer()); return; }
    res.json(await withSessionTerminalLock(sessionId, userId, async () => {
      if (response.outcome === "resolved") {
        const { snapshot } = await client.readSessionTimeline(sessionId, { limit: 1 });
        const item = snapshot.pending_blocks.find(row => row.block_id === blockId);
        const block = item?.block as { kind?: string; payload?: { form?: string } } | undefined;
        if (block?.kind === "question" && block.payload?.form === "environment") {
          engineFailure("INVALID_ARGUMENT", "Use the encrypted environment form", 400);
        }
      }
      return answer();
    }));
  } catch (err) {
    errorResponse(res, err);
  }
});

/** POST /api/sessions/interrupt — stop the main Run identified by the caller's observation. */
router.post("/interrupt", async (req, res) => {
  const body = (req.body ?? {}) as { session_id?: string; run_id?: unknown };
  if (!assertSessionOwner(req, res, body.session_id)) return;
  const runId = body.run_id;
  if (typeof runId !== "string" || !runId.trim()
    || Array.from(runId).some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)
    || Object.keys(body).some(key => key !== "session_id" && key !== "run_id")) {
    res.status(400).json({ error: "A valid run_id is required", code: "INVALID_ARGUMENT", retryable: false });
    return;
  }
  const userId = resolveRequestUserId(req);
  try {
    const result = await getClient(userId).stopSessionRun({ session_id: String(body.session_id), run_id: runId });
    res.json(result);
  } catch (err) {
    errorResponse(res, err);
  }
});

/**
  * POST /api/sessions/subagents/stop — stop one subagent in the session (the main agent is not affected).
 *
  * Division of labor with `/interrupt`: `interrupt` stops the specified main Run,
  * while this route stops only the named child identity. **agent_id is required** — stopping a subagent must name which one
  * and never falls back to the default main agent (a fallback would turn "stop the child" into "stop the parent").
 *
  * It only expresses "accepted": the engine answers `stopping`, the real terminal state flows back through the `docs.subagents`
  * snapshot, and callers use this only to disable in-flight controls, never to infer the result locally.
 */
router.post("/subagents/stop", async (req, res) => {
  const body = req.body as {
    session_id?: unknown;
    agent_id?: unknown;
  };
  if (!assertSessionOwner(req, res, body.session_id)) return;
  const agentId = typeof body.agent_id === "string" ? body.agent_id.trim() : "";
  if (!agentId) {
    sendError(req, res, 400, { code: "AGENT_ID_REQUIRED" });
    return;
  }
    // The engine route for stopping a subagent exists (POST /sessions/create/subagents/stop), but the @anywhere-x/engine-sdk the product
    // depends on does not yet have a release with stopSubagent. So the capability is probed: once the SDK is
    // upgraded this code works unchanged; today it tells the caller plainly that the capability has not shipped,
    // instead of letting them hit a route that does not exist.
  try {
    const client = getClient(resolveRequestUserId(req));
    const stopSubagent = (client as unknown as {
      stopSubagent?: (sid: string, aid: string) => Promise<{ status: string; agent_id: string }>;
    }).stopSubagent;
    if (typeof stopSubagent !== "function") {
      sendError(req, res, 501, { code: "NOT_IMPLEMENTED" });
      return;
    }
    res.json(await stopSubagent.call(client, String(body.session_id), agentId));
  } catch (err) {
    errorResponse(res, err);
  }
});

/** Read the session's process directory through its bound engine. */
router.post("/processes", async (req, res) => {
  const body = (req.body || {}) as Record<string, unknown>;
  if (!assertSessionOwner(req, res, body.session_id)) return;
  const { before, observation_cursor } = body;
  if (Object.keys(body).some(key => !["session_id", "before", "observation_cursor"].includes(key))
    || (before !== undefined && (typeof before !== "string" || !before.trim()))
    || (observation_cursor !== undefined && (typeof observation_cursor !== "string" || !observation_cursor.trim()))
    || (before !== undefined && observation_cursor !== undefined)) {
    sendError(req, res, 400, { code: "INVALID_ARGUMENT" });
    return;
  }
  try {
    const client = getClient(resolveRequestUserId(req));
    const sessionId = String(body.session_id);
    const result = typeof before === "string"
      ? await client.readProcessDirectory(sessionId, { before })
      : typeof observation_cursor === "string"
        ? await client.readProcessDirectory(sessionId, { observation_cursor })
        : await client.readProcessDirectory(sessionId);
    if (assertSessionOwner(req, res, sessionId)) res.json(result);
  } catch (err) {
    sendEngineError(res, err);
  }
});

router.post("/processes/directory/updates", async (req, res) => {
  const body = (req.body || {}) as Record<string, unknown>;
  if (!assertSessionOwner(req, res, body.session_id)) return;
  const cursor = body.observation_cursor;
  if (typeof cursor !== "string" || !cursor.trim()
    || Object.keys(body).some(key => key !== "session_id" && key !== "observation_cursor")) {
    sendError(req, res, 400, { code: "INVALID_ARGUMENT" });
    return;
  }
  await proxyProcessDirectoryUpdates(res, String(body.session_id), cursor, resolveRequestUserId(req));
});

/**
  * POST /api/sessions/processes/stop — stop a session's managed process on a given device.
 *
  * Managed processes belong to (session_id, agent_id): the main agent and each subagent hold their own, so stopping must
  * address the real owner — the explicit agent_id wins (the subagent dialog passes the child agent id), otherwise it falls back to
  * the default main agent.
 */
router.post("/processes/log", async (req, res) => {
  const body = (req.body || {}) as Record<string, unknown>;
  if (!assertSessionOwner(req, res, body.session_id)) return;
  const sessionId = String(body.session_id);
  const agentId = typeof body.agent_id === "string" ? body.agent_id : "";
  const processId = typeof body.process_id === "string" ? body.process_id : "";
  const callId = typeof body.call_id === "string" ? body.call_id : undefined;
  if (body.call_id !== undefined && (!callId || !callId.trim())) {
    res.status(400).json({ error: "call_id must be a non-empty string", code: "INVALID_ARGUMENT", retryable: false }); return;
  }
  const offset = typeof body.offset === "number" && Number.isSafeInteger(body.offset) && body.offset >= 0 ? body.offset : 0;
  if (!agentId || !processId) { res.status(400).json({ error: "agent_id and process_id are required", code: "INVALID_ARGUMENT", retryable: false }); return; }
  const abort = new AbortController();
  const onClose = () => { if (!res.writableEnded) abort.abort(); };
  res.on("close", onClose);
  let connection: Awaited<ReturnType<ReturnType<typeof getClient>["processLog"]>> | undefined;
  try {
    connection = await getClient(resolveRequestUserId(req)).processLog(sessionId, agentId, processId, offset,
      { signal: abort.signal, ...(callId ? { callId } : {}) });
    if (abort.signal.aborted || res.destroyed) return;
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "X-Accel-Buffering": "no" });
    for await (const event of connection.events) {
      if (abort.signal.aborted || res.destroyed) break;
      const writable = safeStreamWrite(res, `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
      if (!writable && !res.destroyed) await waitForDrainOrClose(res);
    }
  } catch (error) {
    if (!abort.signal.aborted && !res.destroyed && !res.headersSent) sendEngineError(res, error);
  } finally {
    res.off("close", onClose);
    if (connection) {
      try { await connection.close(); } catch { /* observation cleanup must not affect the managed process */ }
    }
    if (!res.writableEnded && !res.destroyed) res.end();
  }
});

router.post("/processes/stop", async (req, res) => {
  const body = req.body as {
    session_id?: unknown;
    agent_id?: unknown;
    process_id?: unknown;
    call_id?: unknown;
  };
  if (!assertSessionOwner(req, res, body.session_id)) return;
  const processId = typeof body.process_id === "string" ? body.process_id.trim() : "";
  if (!processId) {
    sendError(req, res, 400, { code: "PROCESS_ID_REQUIRED" });
    return;
  }
  if ("call_id" in body && (typeof body.call_id !== "string" || !body.call_id.trim())) {
    sendError(req, res, 400, { code: "INVALID_ARGUMENT" });
    return;
  }
  const userId = resolveRequestUserId(req);
  const agentId = typeof body.agent_id === "string" && body.agent_id
    ? body.agent_id
    : ownerDefaultAgentId(userId);
  try {
    const client = getClient(userId);
    res.json(await (typeof body.call_id === "string"
      ? client.stopProcess(String(body.session_id), agentId, processId, body.call_id)
      : client.stopProcess(String(body.session_id), agentId, processId)));
  } catch (err) {
    errorResponse(res, err);
  }
});

/** Rewind to a checkpoint published by this session's engine. */
router.post("/rollback", async (req, res) => {
  const body = req.body as { session_id?: unknown; checkpoint_id?: unknown; request_id?: unknown };
  if (!assertSessionOwner(req, res, body.session_id)) return;
  const checkpointId = body.checkpoint_id;
  if (typeof checkpointId !== "string" || !checkpointId.trim()
    || Object.keys(body).some(key => !["session_id", "checkpoint_id", "request_id"].includes(key))) {
    sendError(req, res, 400, { code: "INVALID_ARGUMENT" });
    return;
  }
  const requestId = body.request_id;
  if (typeof requestId !== "string" || !/^[ -~]{1,128}$/.test(requestId) || !requestId.trim()) {
    sendError(req, res, 400, { code: "INVALID_REQUEST_ID" });
    return;
  }
  try {
    const client = getClient(resolveRequestUserId(req));
    res.json(await client.rewindSessionFromCheckpoint({
      session_id: String(body.session_id),
      checkpoint_id: checkpointId,
      request_id: requestId,
    }));
  } catch (err) {
    sendEngineError(res, err);
  }
});

/** Fork from a checkpoint published by the source session's engine. */
router.post("/fork", async (req, res) => {
  const body = req.body as { session_id?: unknown; checkpoint_id?: unknown; request_id?: unknown };
  if (!assertSessionOwner(req, res, body.session_id)) return;
  const sessionId = String(body.session_id);
  const userId = resolveRequestUserId(req);
  const checkpointId = body.checkpoint_id;
  if (typeof checkpointId !== "string" || !checkpointId.trim()
    || Object.keys(body).some(key => !["session_id", "checkpoint_id", "request_id"].includes(key))) {
    sendError(req, res, 400, { code: "INVALID_ARGUMENT" });
    return;
  }
  const requestId = body.request_id;
  if (typeof requestId !== "string" || !/^[ -~]{1,128}$/.test(requestId) || !requestId.trim()) {
    sendError(req, res, 400, { code: "INVALID_REQUEST_ID" });
    return;
  }
  const source = readSessionRow(sessionId, userId);
  if (!source) {
    sendError(req, res, 404, { code: "SESSION_NOT_FOUND" });
    return;
  }
  try {
    const client = getClient(userId);
    const forked = await client.forkSessionFromCheckpoint({
      session_id: sessionId,
      checkpoint_id: checkpointId,
      request_id: requestId,
    });
    const forkTitle = `[Fork] ${cleanSessionTitle(source.title || undefined) || "New session"}`;
    const now = new Date().toISOString();
    const db = getDb();
    const saved = db.transaction(() => {
      // The stored binding is immutable. Recheck project visibility after the engine operation,
      // retaining the captured workspace snapshot even if the source project was since changed.
      const latest = readSessionRow(sessionId, userId);
      const inherited = latest?.project_id === source.project_id ? latest : undefined;
      db.prepare(
        `INSERT OR IGNORE INTO sessions (
          id, agent_id, owner_user_id, title, group_name, project_path, project_id,
          pinned, archived, created_at, updated_at,
          forked_from_session_id, forked_from_reply_id, workspaces, active_workspace_id
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, ?, ?, ?, NULL, ?, ?)`,
      ).run(
        forked.session_id,
        forked.main_agent_id,
        userId,
        forkTitle,
        source.group_name,
        inherited?.project_path ?? null,
        inherited?.project_id ?? null,
        now,
        now,
        sessionId,
        source.workspaces || "[]",
        source.active_workspace_id,
      );
      commitEngineSessionBinding(forked.session_id);
      return readSessionRow(forked.session_id, userId)!;
    }).immediate();
    res.json({
      id: forked.session_id,
      ...publicSessionEngineBinding(db, userId, forked.session_id),
      agent_id: forked.main_agent_id,
      request_id: forked.request_id,
      title: saved.title,
      project_path: saved.project_path,
      project_id: saved.project_id,
      forked_from_session_id: sessionId,
      forked_from_reply_id: null,
      status: forked.status,
    });
  } catch (err) {
    errorResponse(res, err);
  }
});

/**POST /api/sessions/update — project/workspace edits require a separate request from archive/restore. */
router.post("/update", async (req, res) => {
  const { id, title, group_name, pinned, archived, force, active_workspace_id, workspaces, project_id, project_path } = req.body as {
    id: string;
    title?: string | null;
    group_name?: string | null;
    pinned?: boolean;
    archived?: boolean | number;
    /** The user's explicit confirmation to stop the session's execution and archive it (AR-15).
     * Without it the product only checks the archive preconditions and reports what blocks them. */
    force?: unknown;
    active_workspace_id?: string;
    workspaces?: Array<Record<string, unknown>>;
    project_id?: unknown;
    project_path?: unknown;
  };

  if (!id) {
    sendError(req, res, 400, { code: "ID_REQUIRED" });
    return;
  }
  if (title !== undefined && title !== null && typeof title !== "string") {
    sendError(req, res, 400, { code: "TITLE_INVALID" });
    return;
  }

  if (archived !== undefined && ![true, false, 0, 1].includes(archived)) {
    res.status(400).json({ error: "archived must be a boolean or 0/1", code: "INVALID_ARGUMENT", retryable: false });
    return;
  }
  const editsProject = project_id !== undefined || project_path !== undefined;
  const editsWorkspace = workspaces !== undefined || active_workspace_id !== undefined;
  if (force !== undefined && (typeof force !== "boolean" || archived === undefined || !archived)) {
    res.status(400).json({ error: "force must be a boolean and may only accompany archiving", code: "INVALID_ARGUMENT", retryable: false });
    return;
  }
  if (force !== undefined && (editsProject || editsWorkspace)) {
    res.status(400).json({ error: "Archive or restore the session separately from project and workspace changes", code: "SESSION_ARCHIVE_LOCATION_CONFLICT", retryable: false });
    return;
  }
  if (archived !== undefined && (editsProject || editsWorkspace)) {
    // Location edits can fail independently after the engine would have confirmed a lifecycle change.
    res.status(400).json({
      error: "Archive or restore the session separately from project and workspace changes",
      code: "SESSION_ARCHIVE_LOCATION_CONFLICT",
      retryable: false,
    });
    return;
  }
  if (!assertSessionOwner(req, res, id, { allowArchived: true })) return;
  const userId = resolveRequestUserId(req);
  const db = getDb();
  try {
    const project = editsProject
      ? sessionProjectInput({ project_id, project_path: project_id === null ? null : project_path }) : undefined;
    const assertSessionCurrent = project && capturedSessionAuthorization(userId, id);
    if (project && project.project_id !== null) resolveSessionProject(db, userId, project);

    const updates: string[] = [];
    const params: unknown[] = [];
    if (title !== undefined) {
      updates.push("title = ?");
      params.push(title === null ? null : cleanSessionTitle(title) || null);
    }
    if (group_name !== undefined) { updates.push("group_name = ?"); params.push(group_name); }
    if (pinned !== undefined) { updates.push("pinned = ?"); params.push(pinned ? 1 : 0); }
    if (archived !== undefined) { updates.push("archived = ?"); params.push(archived ? 1 : 0); }
    if (workspaces !== undefined) {
      let resolved: EngineDevicesResult;
      try { resolved = await buildEngineWorkspaces(workspaces, active_workspace_id || "", userId, { refuseUnavailable: true }); }
      catch (err) { errorResponse(res, err, 400); return; }
      updates.push("active_workspace_id = ?", "workspaces = ?");
      params.push(resolved.section.workspaces.active, JSON.stringify(resolved.bindings));
    } else if (active_workspace_id !== undefined) {
      updates.push("active_workspace_id = ?");
      params.push(String(active_workspace_id || ""));
    }
    // Metadata edits change the catalog revision, not the last-activity watermark.
    if (!updates.length && !project) { res.json({ id, updated: false }); return; }
    const commit = db.transaction(() => {
      const assignments = [...updates], values = [...params];
      if (project) {
        assertSessionCurrent?.();
        const resolved = resolveSessionProject(db, userId, project);
        assignments.push("project_id = ?", "project_path = ?");
        values.push(resolved.project_id, resolved.project_path);
      }
      const result = db.prepare(`UPDATE sessions SET ${assignments.join(", ")} WHERE id = ? AND owner_user_id = ?`)
        .run(...values, id, userId);
      if (!result.changes) engineFailure("SESSION_NOT_FOUND", "Session not found", 404);
    }).immediate;
    let cleanup: SessionResourceCleanup | undefined;
    if (archived === undefined) commit();
    else cleanup = await updateSessionArchive(id, userId, Boolean(archived), commit, force === true);
    res.json({ id, updated: true, ...(archived === undefined ? {} : { archived: Boolean(archived), engine_archived: true }),
      ...(cleanup ? { resource_cleanup: cleanup } : {}) });
  } catch (error) {
    if (error instanceof OfflineArchiveError) {
      res.status(engineErrorHttpStatus(error)).json({ error: error.message, code: error.code, retryable: error.retryable,
        removal_confirmation_id: error.removal_confirmation_id });
      return;
    }
    if (error instanceof ArchiveBlockedError) {
      // The engine's own blockers, so the user can decide whether to stop the session and archive it.
      res.status(error.status).json({ error: error.message, code: error.code, retryable: false, details: error.details });
      return;
    }
    errorResponse(res, error);
  }
});

router.post("/remove-reference", async (req, res) => {
  const { id, removal_confirmation_id } = req.body ?? {};
  if (typeof id !== "string" || !id || typeof removal_confirmation_id !== "string" || !removal_confirmation_id
    || Object.keys(req.body).some(key => key !== "id" && key !== "removal_confirmation_id")) {
    res.status(400).json({ error: "Expected session and confirmation IDs", code: "INVALID_ARGUMENT", retryable: false });
    return;
  }
  try {
    res.json(await removeSessionReference(resolveRequestUserId(req), { id, removal_confirmation_id }));
  } catch (error) { errorResponse(res, error); }
});

/** POST /api/sessions/delete — permanently delete an archived session after engine confirmation. */
router.post("/delete", async (req, res) => {
  const id = typeof req.body?.id === "string" ? req.body.id : "";
  if (!id) { sendError(req, res, 400, { code: "ID_REQUIRED" }); return; }
  const userId = resolveRequestUserId(req);
  // This receipt is committed only after confirmed engine deletion and product removal.
  // It is scoped through the still-owned host, never inferred from a missing session alone.
  if (isDeletedSideChat(userId, id)) { res.json({ id, deleted: true, engine_archived: true }); return; }
  if (!assertSessionOwner(req, res, id, { allowArchived: true })) return;
  try {
    await deleteArchivedSession(id, userId);
    res.json({ id, deleted: true, engine_archived: true });
  } catch (error) { errorResponse(res, error); }
});

/** POST /api/sessions/batch-delete — per-item confirmed deletion; failed items retain their product rows. */
router.post("/batch-delete", async (req, res) => {
  const ids = Array.isArray((req.body as { ids?: unknown }).ids)
    ? ([...(req.body as { ids: unknown[] }).ids]
        .map((x) => String(x || "").trim())
        .filter(Boolean))
    : [];
  const unique = [...new Set(ids)];
  if (unique.length === 0) {
    sendError(req, res, 400, { code: "IDS_REQUIRED" });
    return;
  }

  const db = getDb();
  const userId = resolveRequestUserId(req);
    // SQLite allows at most 32766 bound parameters per statement: query IN clauses in chunks of 500 so a
    // huge id list cannot make prepare throw RangeError and hang the request.
  const ownedIds: string[] = [];
  const OWN_CHUNK = 500;
  for (let i = 0; i < unique.length; i += OWN_CHUNK) {
    const part = unique.slice(i, i + OWN_CHUNK);
    const rows = db.prepare(
      `SELECT id FROM sessions WHERE owner_user_id = ? AND id IN (${part.map(() => "?").join(",")})`,
    ).all(userId, ...part) as Array<{ id: string }>;
    ownedIds.push(...rows.map((r) => r.id));
  }
  const owned = new Set(ownedIds);
  const alreadyDeleted = unique.filter(id => !owned.has(id) && isDeletedSideChat(userId, id));
  const receipts = new Set(alreadyDeleted);
  const missing = unique.filter(id => !owned.has(id) && !receipts.has(id));

  // Replayed side deletions retain a positive, owner-scoped confirmation even after
  // their session row/binding is gone. Foreign and arbitrary missing IDs stay missing.
  const deleted: string[] = [...alreadyDeleted];
  const failed: Array<{ id: string; code: string; message: string }> = [];
  const publicMessages: Record<string, string> = {
    SESSION_NOT_ARCHIVED: "Archive the session before permanently deleting it",
    SESSION_NOT_FOUND: "Session not found",
    ARCHIVE_DELETE_DISABLED: "Permanent archive deletion is disabled on this engine",
    ENGINE_LEGACY_UNRESOLVED: "Session engine ownership requires confirmation",
    ENGINE_CONNECTION_REMOVED: "The session engine connection has been removed",
    ENGINE_CREDENTIAL_UNAVAILABLE: "The session engine credential is unavailable",
    BROWSER_CLEANUP_FAILED: "Desktop browser cleanup failed; retry deletion",
    DEVICE_UNAVAILABLE: "A session terminal device is unavailable; retry deletion",
  };
  const DELETE_CHUNK = 8;
  for (let i = 0; i < ownedIds.length; i += DELETE_CHUNK) {
    await Promise.all(ownedIds.slice(i, i + DELETE_CHUNK).map(async id => {
      try {
        await deleteArchivedSession(id, userId);
        deleted.push(id);
      } catch (error) {
        const rawCode = (error as { code?: unknown } | null)?.code;
        const code = typeof rawCode === "string" && /^[A-Z][A-Z0-9_]{0,127}$/.test(rawCode) ? rawCode : "SESSION_DELETE_FAILED";
        failed.push({ id, code, message: publicMessages[code] || "Session could not be permanently deleted; retry or check the engine connection" });
      }
    }));
  }
  res.json({ deleted, missing, failed, engine_archive_failed: [] });
});

/** POST /api/sessions/batch-update — commit only archive states explicitly confirmed by the engine. */
router.post("/batch-update", async (req, res) => {
  const body = req.body as {
    ids?: unknown[];
    archived?: boolean | number;
    /** The user's explicit confirmation to stop each session's execution and archive it (AR-15). */
    force?: unknown;
  };
  const ids = Array.isArray(body.ids)
    ? [...body.ids].map((x) => String(x || "").trim()).filter(Boolean)
    : [];
  const unique = [...new Set(ids)];
  if (unique.length === 0) {
    sendError(req, res, 400, { code: "IDS_REQUIRED" });
    return;
  }
  if (body.archived === undefined) {
    sendError(req, res, 400, { code: "MISSING_FIELD", params: { field: "archived" } });
    return;
  }

  if (![true, false, 0, 1].includes(body.archived)) {
    res.status(400).json({ error: "archived must be a boolean or 0/1", code: "INVALID_ARGUMENT", retryable: false });
    return;
  }
  if (body.force !== undefined && (typeof body.force !== "boolean" || !body.archived)) {
    res.status(400).json({ error: "force must be a boolean and may only accompany archiving", code: "INVALID_ARGUMENT", retryable: false });
    return;
  }
  const userId = resolveRequestUserId(req);
  const archived = Boolean(body.archived);
  const force = body.force === true;
  const updated: string[] = [];
  const failed: Array<{ id: string; code: string; removal_confirmation_id?: string }> = [];
  const cleanup: SessionResourceCleanup[] = [];
  for (const id of unique) {
    try {
      const receipt = await updateSessionArchive(id, userId, archived, undefined, force);
      if (receipt) cleanup.push(receipt);
      updated.push(id);
    } catch (error) {
      failed.push({ id, code: (error as { code?: string }).code || "SESSION_ARCHIVE_FAILED",
        ...(error instanceof OfflineArchiveError ? { removal_confirmation_id: error.removal_confirmation_id } : {}),
        ...(error instanceof ArchiveBlockedError ? { details: error.details } : {}) });
    }
  }
  res.json({ updated, archived, failed, ...(archived ? { resource_cleanup: mergeSessionResourceCleanup(cleanup) } : {}) });
});

/** Persist the completion identity the user actually observed; never clear a newer completion. */
router.post("/mark-read", (req, res) => {
  const { id, completed_run_id, rev } = req.body as { id?: string; completed_run_id?: unknown; rev?: unknown };
  if (!assertSessionOwner(req, res, id, { allowArchived: true })) return;
  if (typeof completed_run_id !== "string" || !completed_run_id || completed_run_id.length > 512
    || typeof rev !== "number" || !Number.isSafeInteger(rev) || rev < 0) {
    res.status(400).json({ error: "completed_run_id and a non-negative revision are required", code: "INVALID_ARGUMENT", retryable: false });
    return;
  }
  const db = getDb();
  db.prepare("UPDATE sessions SET last_read_completed_run_id = ?, last_read_completed_rev = ? "
    + "WHERE id = ? AND owner_user_id = ? AND (last_read_completed_rev < ? OR "
    + "(last_read_completed_rev = ? AND (last_read_completed_run_id IS NULL OR last_read_completed_run_id = ?)))")
    .run(completed_run_id, rev, id, resolveRequestUserId(req), rev, rev, completed_run_id);
  const cursor = db.prepare("SELECT last_read_completed_run_id, last_read_completed_rev FROM sessions WHERE id = ? AND owner_user_id = ?")
    .get(id, resolveRequestUserId(req));
  res.json({ status: "ok", id, ...cursor as object });
});

/** Raw event pagination for the ContextPanel Debug tab; never consumed by session state. */
router.get("/event_journal", async (req, res) => {
  const sessionId = typeof req.query.session_id === "string" ? req.query.session_id : "";
  if (!assertSessionOwner(req, res, sessionId)) return;
  const values = [req.query.limit, req.query.before_seq];
  if (values.some(value => value !== undefined && (typeof value !== "string"
    || !/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0))) {
    res.status(400).json({ error: "limit and before_seq must be positive integers", code: "INVALID_ARGUMENT", retryable: false });
    return;
  }
  try {
    const data = await getClient(resolveRequestUserId(req)).journal(sessionId, resolveAgentId(req), {
      ...(req.query.limit !== undefined ? { limit: Number(req.query.limit) } : {}),
      ...(req.query.before_seq !== undefined ? { before_seq: Number(req.query.before_seq) } : {}),
    });
    res.json(data);
  } catch (error) { errorResponse(res, error); }
});

/**
  * GET /api/sessions/system_prompt — the system prompt (the verbatim system slots the model receives).
 *
  * The source is the engine's context view (`system_messages` of `client.context`): the very text the engine assembles
  * from the effective config when preparing each step, in the order the model receives it — engine constraints, session
  * prompt, skill index, subagent list. The sections are those verbatim pieces (concatenated they equal the whole system
  * block the model saw), and the product does no re-assembly.
 *
  * When the engine does not deliver it, fall back to the product's own assembly (`source: "product"`) and use
  * `fallback_reason` to say whether "the engine has no system slot" or "the engine cannot be read" — the two mean
  * completely different things when diagnosing and must not be merged into one "not delivered".
 *
  * A subagent's prompt is assembled by the engine from its definition; the fallback cannot get that definition, so it truthfully answers
  * `available: false` instead of substituting the main agent's persona.
 */
router.get("/system_prompt", async (req, res) => {
  const sessionId = String((req.query as Record<string, string>).session_id || "");
  if (!assertSessionOwner(req, res, sessionId)) return;
  const userId = resolveRequestUserId(req);
  const agentId = resolveAgentId(req);
  const estimate = (value: string): number => Math.ceil(Buffer.byteLength(value, "utf8") / 4);
  const pack = (
    sections: Array<{ id: string; title: string; content: string }>,
  ): {
    sections: Array<{ id: string; title: string; content: string; chars: number; estimated_tokens: number }>;
    text: string;
  } => {
    const text = sections.map((section) => section.content).join("\n\n");
    return {
      text,
      sections: sections.map((section) => ({
        ...section,
        chars: section.content.length,
        estimated_tokens: estimate(section.content),
      })),
    };
  };

  const canRespond = (): boolean => {
    if (!assertSessionOwner(req, res, sessionId)) return false;
    const scope = currentEngineRequest();
    if (scope?.context) scope.clients.assert(scope.context);
    return true;
  };
    /** Fallback: product-side assembly (persona + rule blocks). Only meaningful for the main agent. */
  const respondProduct = async (fallbackReason: "engine_error" | "no_system_messages"): Promise<void> => {
    try {
      if (!canRespond()) return;
      const defaultAgentId = ownerDefaultAgentId(userId);
      if (agentId && agentId !== defaultAgentId) {
        res.json({
          session_id: sessionId,
          agent_id: agentId,
          available: false,
          reason: "subagent",
          fallback_reason: fallbackReason,
        });
        return;
      }
            // Read path: no row is created on GET (cloning is a write, left to the session assembly path).
      const agent = readProductAgent(defaultAgentId, userId);
      if (!agent) {
        res.json({
          session_id: sessionId,
          agent_id: agentId,
          available: false,
          reason: "no_agent",
          fallback_reason: fallbackReason,
        });
        return;
      }
      const row = readSessionRow(sessionId, userId);
      let devices: unknown = [];
      try {
        devices = JSON.parse(row?.workspaces || "[]");
      } catch {
        devices = [];
      }
            // The scan root shares its source with chat injection: the session's active working directory first, otherwise the project path.
      const scanRoot = resolveChatScanRoot(
        row?.project_path ?? null,
        devices,
        row?.active_workspace_id ?? null,
      );
      const projectRules = (await scanProjectResources(scanRoot, resolveChatScanDevice(devices, row?.active_workspace_id), userId)).rules;
      const globalRules = globalRulesAll();
      const sections = composeSystemPromptSections(
        defaultAgentSystemPrompt(), globalRules, projectRules);
      const packed = pack(sections);
      if (!canRespond()) return;
      res.json({
        session_id: sessionId,
        agent_id: agentId,
        available: true,
        source: "product",
        fallback_reason: fallbackReason,
        text: packed.text,
        chars: packed.text.length,
        estimated_tokens: estimate(packed.text),
        sections: packed.sections,
        global_rule_count: globalRules.length,
        project_rule_count: projectRules.length,
        project_path: row?.project_path ?? null,
        scan_root: scanRoot,
      });
    } catch (err) {
      errorResponse(res, err);
    }
  };

  try {
    const client = getClient(userId);
    const data = await client.context(sessionId, agentId);
    const messages = ((data as { system_messages?: Array<Record<string, unknown>> }).system_messages ?? [])
      .map((message) => ({
        source: String(message.source ?? ""),
        content: typeof message.content === "string" ? message.content : "",
      }))
      .filter((message) => message.content.trim());
    if (!messages.length) {
            // The engine is up but this session has no system slots yet (no message sent yet / an old engine).
      await respondProduct("no_system_messages");
      return;
    }
    const TITLES: Record<string, string> = {
      engine: "Engine constraints",
      persona: "Custom prompt",
      skills: "Available skills",
      product: "Available subagents",
    };
    const sections = messages.map((message, index) => ({
            // source may repeat (two system slots from one source): the sequence number in the id keeps it unique.
      id: `${message.source || "system"}#${index}`,
      title: TITLES[message.source] || message.source || "System slot",
      content: message.content,
    }));
    const packed = pack(sections);
    if (!canRespond()) return;
    res.json({
      session_id: sessionId,
      agent_id: agentId,
      available: true,
      source: "engine",
      text: packed.text,
      chars: packed.text.length,
      estimated_tokens: estimate(packed.text),
      sections: packed.sections,
    });
  } catch (err) {
    const code = (err as { code?: string } | null)?.code;
    if (code && ["SESSION_ARCHIVED", "SESSION_NOT_FOUND", "UNAUTHORIZED", "FORBIDDEN", "ENGINE_OWNER_MISMATCH", "ENGINE_BINDING_REQUIRED", "ENGINE_BINDING_MISMATCH", "ENGINE_CONTEXT_STALE", "ENGINE_CONNECTION_NOT_FOUND", "ENGINE_CONNECTION_REMOVED", "ENGINE_CREDENTIAL_UNAVAILABLE", "ENGINE_LEGACY_UNRESOLVED"].includes(code)) {
      errorResponse(res, err);
      return;
    }
    // Only a still-authorized session may use the product fallback after an engine read failure.
    console.warn("[system_prompt] failed to read engine system slots; falling back to product assembly");
    await respondProduct("engine_error");
  }
});

/** Lightweight token distribution only — same engine read, projects out all message content.
 * Ordinary consumers (ring/overview) never receive background/wire/entries; the full diagnostic
 * surface stays at /context_detail behind its own authorization. */
router.get("/context_distribution", async (req, res) => {
  const sessionId = String((req.query as Record<string, string>).session_id || "");
  if (!assertSessionOwner(req, res, sessionId)) return;
  try {
    const client = getClient(resolveRequestUserId(req));
    const data = await client.context(sessionId, resolveAgentId(req));
    res.json({
      session_id: data.session_id,
      agent_id: data.agent_id,
      rev: data.rev,
      token_distribution: data.wire?.token_distribution ?? null,
    });
  } catch (err) {
    errorResponse(res, err);
  }
});

/** The drawer gets declarations and distribution from a single authorized read.
 * No history, connection details, probe or global catalogue is needed. */
router.get("/context_overview", async (req, res) => {
  const sessionId = String(req.query.session_id || "");
  if (!assertSessionOwner(req, res, sessionId)) return;
  try {
    const owner = resolveRequestUserId(req);
    const agentId = resolveAgentId(req);
    const data = await getClient(owner).context(sessionId, agentId);
    if (!assertSessionOwner(req, res, sessionId)) return;
    const row = readSessionRow(sessionId, owner);
    if (!row || data.session_id !== sessionId || data.agent_id !== agentId) {
      engineFailure("ENGINE_BINDING_MISMATCH", "Context identity mismatch", 409);
    }
    const status = "projection_status" in data ? data.projection_status : undefined;
    const mounts = status === "available" && "mounts" in data ? sessionMounts(data.mounts, data.system_messages) : null;
    const overview: SessionOverview = {
      session_id: sessionId, agent_id: agentId, rev: data.rev, main_agent_id: row.agent_id,
      main_agent_label: (mounts?.is_main ? mounts.agent_label : null) || readProductAgent(row.agent_id, owner)?.name || null,
      projection_status: mounts ? "available" : status === "no_effective_config" || status === "projection_unavailable" ? status : "unsupported",
      mounts,
    };
    res.set("Cache-Control", "no-store").json({ ...overview, token_distribution: data.wire?.token_distribution ?? null });
  } catch (err) { errorResponse(res, err); }
});

router.get("/context_detail", async (req, res) => {
  const sessionId = String((req.query as Record<string, string>).session_id || "");
  if (!assertSessionOwner(req, res, sessionId)) return;
  try {
    const client = getClient(resolveRequestUserId(req));
    const data = await client.context(sessionId, resolveAgentId(req));
    res.json({
      session_id: data.session_id,
      agent_id: data.agent_id,
      rev: data.rev,
      status: "ok",
      items: data.entries,
      background_messages: data.background_messages,
      system_messages: data.system_messages,
      message_count: data.entries.length,
      wire: data.wire ?? null,
    });
  } catch (err) {
    errorResponse(res, err);
  }
});

export default router;
