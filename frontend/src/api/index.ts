import type { EnvironmentSubmission } from "../../../contracts/product-tools";
import type { SessionSearchResponse } from "../../../contracts/session-search";
import type { InheritedSubagentSourceDTO } from "../../../contracts/inherited-subagents";
import type { FileSearchRequest, FileSearchResult } from "../../../contracts/file-search";
import type { SideChatCapturedChoicesDTO, SideChatSourceDTO, SessionResourceCleanupDTO } from "../../../contracts/side-chat";
import type { SessionWithdrawalRequestDTO, SessionWithdrawalResponseDTO } from "../../../contracts/session-withdrawal";
import type { SubagentModelFields, SubagentModelReceipt, SubagentModelUpdate } from "../../../contracts/subagent-model";
import type { SubagentModelScope } from "../../../contracts/subagent-model-scope";
export type { SubagentModelMode, SubagentModelUpdate } from "../../../contracts/subagent-model";
export type { SubagentModelScope } from "../../../contracts/subagent-model-scope";
export type { RemoveSessionReferenceRequest } from "../../../contracts/session-catalog";
export type { SideChatSourceAnchorDTO } from "../../../contracts/side-chat";
export type SideChatCapturedChoices = SideChatCapturedChoicesDTO<PermissionInput>;
import type { ModelDefinition, ModelCatalogResult, ProviderModelsResult, ProviderModelsImportRequest, ProviderModelsImportResult, ProviderDraftModelsRequest, ProviderCreateWithModelsRequest, ProviderCreateWithModelsResult } from "../../../contracts/model-definition";
export type { ModelDefinition, ModelCatalogEntry, ModelCatalogResult } from "../../../contracts/model-definition";
/** API client — every request goes through the product backend under /api. */

import { connectProcessDirectory } from "@anywhere-x/engine-sdk/browser";
import type { MessageMetadata, BackgroundMessage, SessionStatusReadItem, SessionStatusSummary, ContextWireProjection, ContextTokenDistribution as ContextTokenDistributionData, PermissionInput, RewindSessionFromCheckpointResponse, DeviceFacts, ProcessDirectoryChanges, ProcessDirectoryOpening, ProcessDirectoryPage, ProcessDirectoryReset, StopProcessResponse, StopSessionRunResponse, RespondToSessionBlockRequest, RespondToSessionBlockResponse } from "@anywhere-x/engine-sdk";
import { userScopeVersion, assertUserScope } from "../utils/userScope";
import { locale, t } from "../composables/useLocale";

/** Debug event shapes are defined by the engine SDK, independently of session state. */
export type { JournalRow as EventJournalRow, JournalResponse as EventJournalData } from "@anywhere-x/engine-sdk";
import type { JournalResponse } from "@anywhere-x/engine-sdk";
import type { ObservationHistoryReset, ObservationSubagentPage } from "@anywhere-x/engine-sdk";
export const BASE = "/api";

/** Error type carrying an error code so the UI can differentiate its message. */
export class ApiError extends Error {
  code: string;
  retryable: boolean;
  status: number;
  /** Upstream body forwarded verbatim by failed auth responses (returnMsg/returnCode drive the error-surface mapping). */
  upstream?: unknown;
  /** What the far side said when it refused, in its own words. Shown beside the message, never branched on. */
  detail?: string;
  removalConfirmationId?: string;
  /** The engine's structured blockers of an `ARCHIVE_BLOCKED` refusal (SK-07), read with `archiveBlockedDetails`. */
  details?: unknown;
  constructor(message: string, code = "", retryable = false, status = 0) {
    super(message);
    this.code = code;
    this.retryable = retryable;
    this.status = status;
  }
}

/** Any 401 notifies this callback before ApiError conversion; the auth owner decides what a session expiry means. */
let unauthorizedHandler: (() => void) | null = null;
const responseScopes = new WeakMap<Response, number>();
function assertResponseScope(response: Response): void {
  assertUserScope(responseScopes.get(response)!);
}

export function setUnauthorizedHandler(handler: (() => void) | null): void {
  unauthorizedHandler = handler;
}

/** Notify the auth owner for both SSE and ordinary 401 responses; disabled auth keeps its local user and route. */
export function fireUnauthorizedHandler(): void {
  if (unauthorizedHandler) {
    try {
      unauthorizedHandler();
    } catch {
      /* A throwing callback must not break the caller */
    }
  }
}

/**
 * The request-establishment primitive — the single injection point for credentials and 401
 * semantics.
 *
 * Whatever the response shape (JSON / text stream / blob / FormData / SSE), requests are
 * established through this function: a 401 fires the global unauthenticated callback (the auth
 * owner decides whether that means a session expiry). Regular wrappers such as
 * post/get build on it, and so do the special shapes (files.read, file previews). A raw
 * fetch on /api outside this module is forbidden — the fetchGate architecture test whitelists
 * the allowed call sites.
 */
export async function authedFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const version = userScopeVersion();
  // Accept-Language follows the active UI locale so backend catalogs and error
  // messages render in the user's language. An explicit header in init wins.
  const headers: Record<string, string> = {
    ...((init.headers as Record<string, string> | undefined) ?? {}),
  };
  // Accept-Language follows the active UI locale so backend catalogs and error
  // messages render in the user's language. An explicit header in init wins.
  if (!("Accept-Language" in headers)) headers["Accept-Language"] = locale.value;
  const resp = await fetch(url, { ...init, headers });
  assertUserScope(version);
  if (resp.status === 401) fireUnauthorizedHandler();
  responseScopes.set(resp, userScopeVersion());
  return resp;
}

/** Uniform error conversion: bare status code → ApiError (the 401 callback is fired by authedFetch). */
function raiseApiError(resp: Response, data: unknown): never {
  const e = extractError(data);
  const upstream =
    data && typeof data === "object"
      ? (data as Record<string, unknown>).upstream
      : undefined;
  const error = new ApiError(
    e.message || t("api.requestFailedStatus", { status: resp.status }),
    e.code,
    e.retryable,
    resp.status,
  );
  if (upstream !== undefined) error.upstream = upstream;
  const confirmation = (data as Partial<OfflineRemovalOffer> | null)?.removal_confirmation_id;
  if (typeof confirmation === "string" && confirmation) error.removalConfirmationId = confirmation;
  const detail = data && typeof data === "object" ? (data as Record<string, unknown>).detail : undefined;
  if (typeof detail === "string" && detail) error.detail = detail;
  if (e.code === "ARCHIVE_BLOCKED" && data && typeof data === "object") error.details = (data as Record<string, unknown>).details;
  throw error;
}

/**
 * Extracts the error message from a response body. Two backend formats are supported:
 * - legacy: { error: "string message" }
 * - current: { error: { code, message, retryable } }
 */
function extractError(data: unknown): { message: string; code: string; retryable: boolean } {
  const rec = data && typeof data === "object" ? (data as Record<string, unknown>) : {};
  const err = rec.error;
  if (typeof err === "string") {
    return {
      message: err,
      code: typeof rec.code === "string" ? rec.code : "",
      retryable: !!rec.retryable,
    };
  }
  if (err && typeof err === "object") {
    const e = err as Record<string, unknown>;
    return {
      message: typeof e.message === "string" ? e.message : t("api.requestFailed"),
      code: typeof e.code === "string" ? e.code : "",
      retryable: !!e.retryable,
    };
  }
  return {
    message: typeof rec.message === "string" ? rec.message : t("api.requestFailed"),
    code: typeof rec.code === "string" ? rec.code : "",
    retryable: !!rec.retryable,
  };
}

/** Context usage offered by the current agent snapshot; the window may be known while usage is not supplied yet. */
export interface ContextWindowSnapshot {
  sessionUsage?: import("../services/timeline/usage").UsageTotalsView | null;
  used: number | null;
  total: number;
  /** Declared by the engine; usage includes estimated additions after calibration. */
  basis?: "usage" | "estimate";
  complete?: boolean;
  identity?: ContextDistributionIdentity;
}

export interface ContextDistributionIdentity {
  sessionId: string;
  agentId: string;
  revision: number;
}

async function post<T = unknown>(
  path: string,
  body?: unknown,
  headers?: Record<string, string>,
  signal?: AbortSignal,
  keepalive?: boolean,
): Promise<T> {
  const resp = await authedFetch(`${BASE}${path}`, {
    method: "POST",
    signal,
    keepalive,
    headers: { "Content-Type": "application/json", ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  // A non-JSON error response (a gateway 502 HTML page, say) must not bubble up as a SyntaxError: fall back to an empty object and let the generic error message handle it.
  const data = await resp.json().catch(() => ({}));
  assertResponseScope(resp);
  if (!resp.ok) {
    raiseApiError(resp, data);
  }
  return data as T;
}

async function get<T = unknown>(path: string, params?: Record<string, string>, signal?: AbortSignal): Promise<T> {
  const url = new URL(`${BASE}${path}`, window.location.origin);
  if (params) {
    for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  }
  const resp = await authedFetch(url.toString(), signal ? { signal } : undefined);
  const data = await resp.json().catch(() => ({}));
  assertResponseScope(resp);
  if (!resp.ok) {
    raiseApiError(resp, data);
  }
  return data as T;
}

async function patch<T = unknown>(path: string, body?: unknown): Promise<T> {
  const resp = await authedFetch(`${BASE}${path}`, {
    method: "PATCH",
    headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (resp.status === 204) {
    assertResponseScope(resp);
    return undefined as T;
  }
  const data = await resp.json().catch(() => ({}));
  assertResponseScope(resp);
  if (!resp.ok) {
    raiseApiError(resp, data);
  }
  return data as T;
}

async function del(path: string, body?: unknown): Promise<void> {
  const resp = await authedFetch(`${BASE}${path}`, {
    method: "DELETE",
    ...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
  });
  assertResponseScope(resp);
  if (resp.status !== 204 && !resp.ok) {
    const data = await resp.json().catch(() => ({}));
    raiseApiError(resp, data);
  }
}

/**
 * A multipart upload, which answers one JSON document. The body is the caller's FormData, sent as it
 * is: no Content-Type is set, so that fetch writes the multipart boundary itself.
 *
 * An upload is the one request a proxy is likely to refuse on its own - a gateway in front of the
 * product answers a body over its limit with an HTML page, not with the product's JSON envelope. A
 * reply that is not JSON therefore gets its own readable error, naming the status, instead of the
 * generic "request failed" that an unparsable body would otherwise become. A successful reply that is
 * not the JSON document is a protocol failure and is never passed on as if it were the resource.
 */
async function uploadJson<T>(path: string, form: FormData): Promise<T> {
  const resp = await authedFetch(`${BASE}${path}`, { method: "POST", body: form });
  const text = await resp.text();
  assertResponseScope(resp);
  // An empty body is "nothing to read": the status alone decides, exactly as for the other wrappers.
  const data: unknown = text.trim() ? parseJson(text) : {};
  const isJson = text.trim() ? data !== undefined : true;
  if (!isJson) {
    if (!resp.ok) {
      // The server refused, and said so in something other than the product's envelope, so there is
      // no code it named: the code stays empty, as it does for an envelope without one.
      throw new ApiError(t("api.uploadFailedStatus", { status: resp.status }), "", resp.status >= 500, resp.status);
    }
    // A success that is not the JSON document is a response of the wrong shape.
    throw new ApiError(t("api.uploadFailedStatus", { status: resp.status }), "INVALID_RESPONSE", false, resp.status);
  }
  if (!resp.ok) raiseApiError(resp, data);
  return data as T;
}

/** The parsed document, or undefined when the text is not JSON. */
function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// ===== Engine connection directory (public DTOs only) =====
export type { EngineConnectionDTO, EngineSessionBindingDTO, EngineConnectionTestDTO, CreateEngineConnectionInput, EditEngineConnectionInput } from "../../../contracts/engine-connections";
import type { EngineConnectionDTO, EngineConnectionTestDTO, EngineConnectionCandidateInput, CreateEngineConnectionInput, EditEngineConnectionInput, StoredEngineConnectionTestInput, EngineConnectionSelectionInput, EngineLocalDeviceInput, CreateProductEngineSessionSelection, ProductEngineSessionDTO } from "../../../contracts/engine-connections";
import type { OfflineRemovalOffer, RemoveSessionReferenceRequest, RemovedSessionReferences, SessionCatalogPageDTO, SessionCatalogVersionDTO, SessionMetadataResponseDTO, SessionCatalogCursorRequestDTO, SessionCatalogCursorPageDTO } from "../../../contracts/session-catalog";
import type { StandaloneWorkspaceSelectionDTO, SessionWorkspaceDTO, SessionWorkspaceBindingDTO } from "../../../contracts/session-workspaces";
export type { SessionWorkspaceBindingDTO } from "../../../contracts/session-workspaces";
export const engineConnections = {
  list: () => get<{ connections: EngineConnectionDTO[] }>("/engine-connections"),
  create: (input: CreateEngineConnectionInput) => post<EngineConnectionDTO>("/engine-connections", input),
  test: (input: EngineConnectionCandidateInput) => post<EngineConnectionTestDTO>("/engine-connections/test", input),
  testStored: (connectionId: string, input: StoredEngineConnectionTestInput) => post<EngineConnectionTestDTO>(`/engine-connections/${encodeURIComponent(connectionId)}/test`, input),
  select: (connectionId: string, input: EngineConnectionSelectionInput) => post<EngineConnectionDTO>(`/engine-connections/${encodeURIComponent(connectionId)}/select`, input),
  deactivate: (connectionId: string, expectedRevision: string) => post<EngineConnectionDTO>(`/engine-connections/${encodeURIComponent(connectionId)}/sharing`, { expected_revision: expectedRevision, allow_configuration_snapshot: false }),
  /** Lets this computer act as a device for one remote Engine, or stops that. Independent of configuration sharing. */
  setLocalDevice: (connectionId: string, input: EngineLocalDeviceInput) => post<EngineConnectionDTO>(`/engine-connections/${encodeURIComponent(connectionId)}/local-device`, input),
  edit: (connectionId: string, input: EditEngineConnectionInput) => patch<EngineConnectionDTO>(`/engine-connections/${encodeURIComponent(connectionId)}`, input),
  remove: (connectionId: string, expectedRevision: string) => del(`/engine-connections/${encodeURIComponent(connectionId)}`, { expected_revision: expectedRevision }),
};

type DeviceHostSelectionInput = import("../../../contracts/device-host-selection").DeviceHostSelectionInput;
type DeviceHostSelectionFrame = import("../../../contracts/device-host-selection").DeviceHostSelectionFrame;
type OnDeviceHostFrame = (frame: DeviceHostSelectionFrame) => void;

/** Read-only status for this computer on a specific connection. */
export async function openDeviceHostSelection(input: DeviceHostSelectionInput, signal: AbortSignal, onFrame: OnDeviceHostFrame): Promise<void> {
  const response = await authedFetch(`${BASE}/engine-connections/device-host/selection`, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/x-ndjson" }, body: JSON.stringify(input), signal });
  if (!response.ok) raiseApiError(response, await response.json().catch(() => ({})));
  if (!response.body || !response.headers.get("content-type")?.includes("application/x-ndjson")) throw Object.assign(new Error("Invalid device selection stream"), { code: "ENGINE_PROTOCOL", retryable: false });
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let buffer = "";
  try {
    while (!signal.aborted) {
      const result = await reader.read(); if (result.done) break;
      buffer += decoder.decode(result.value, { stream: true });
      if (buffer.length > 8192) throw Object.assign(new Error("Invalid device selection frame"), { code: "ENGINE_PROTOCOL", retryable: false });
      let end: number;
      while ((end = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, end).trim(); buffer = buffer.slice(end + 1); if (!line) continue;
        const frame = JSON.parse(line) as Record<string, unknown>;
        if (!frame || !["connecting", "ready", "error"].includes(String(frame.state))
          || Object.keys(frame).some(key => !["state", "code", "retryable"].includes(key))
          || frame.state === "error" && (typeof frame.code !== "string" || !/^[A-Z][A-Z0-9_]{0,80}$/.test(frame.code) || typeof frame.retryable !== "boolean")) throw Object.assign(new Error("Invalid device selection frame"), { code: "ENGINE_PROTOCOL", retryable: false });
        onFrame(frame as unknown as import("../../../contracts/device-host-selection").DeviceHostSelectionFrame);
      }
    }
  } finally { try { await reader.cancel(); } finally { reader.releaseLock(); } }
}

// ===== User authentication (auth family) =====

/** Current user (GET /api/auth/me; returns the server's local user while authentication is off). There is
 * no login: the login page is a reserved entry without login logic. */
export interface MeResponse {
  authEnabled: boolean;
  user: {
    userId: string;
    username: string;
    displayName: string;
    createTime?: number;
  };
}

export const userAuth = {
  me: () => get<MeResponse>("/auth/me"),
};

// ===== Sessions =====
export interface SessionItem extends Partial<Omit<ProductEngineSessionDTO, "id">> {
  id: string;
  agent_id: string;
  title: string | null;
  group_name: string | null;
  project_path: string | null;
  project_id?: string | null;
  pinned: number;
  archived: number;
  created_at: string;
  updated_at: string;
  /** ISO activity time; older metadata/fixtures fall back to updated_at. */
  last_activity_at?: string;
  /** Snapshot of the session workspaces (synced over SSE when the engine switches working directory). */
  workspaces?: WorkspaceEntry[];
  active_workspace_id?: string;
  /** Engine documents are a disposable display cache; product storage owns only the read cursor. */
  engine_status?: SessionStatusDocuments;
  last_read_completed_run_id?: string | null;
  last_read_completed_rev?: number;
  unread?: number;

}

export interface SessionStatusDocuments {
  availability: "available" | "unknown" | "unavailable" | "not_found" | "archived";
  summary?: SessionStatusSummary;
}
export type SessionStatusItem = (
  (SessionStatusReadItem & { result: "ok"; lifecycle: "active" })
  | { session_id: string; result: "not_found" | "archived" | "unavailable" }
) & {
  id: string;
  /** Product-persisted activity ISO, authoritative for catalog order (SDK time is Unix seconds). */
  updated_at?: string;
  last_read_completed_run_id?: string | null;
  last_read_completed_rev?: number;
};


/** Session creation input (`POST /api/sessions/create`).
 *
 * Creating a session on the engine produces no execution. Optional background messages initialize
 * the main-agent context without replaying input or executing tools. Other fields carry product-side
 * facts (title/group/project/device binding); body, images, model, thinking level and permission
 * travel with the first message via `sessions.chat` (see SessionChatInput). */
export interface SessionConfig extends Partial<CreateProductEngineSessionSelection>, StandaloneWorkspaceSelectionDTO {
  request_id?: string;
  /** One-time authorized source for the same main-agent identity; creates an independent Session. */
  side_chat_source?: SideChatSourceDTO;
  /** Optional opaque main-agent metadata; omission/null declares none and an empty object is retained. */
  metadata?: MessageMetadata | null;
  /** Engine-ready background from contextDetail; omission/null/[] declares no background.
   * Not accepted together with side_chat_source: the server copies the source at this moment. */
  background_messages?: BackgroundMessage[] | null;
  /** The Side Chat panel's current selections, consumed once by its first-message creation. */
  side_chat_captured?: SideChatCapturedChoices;
  title?: string;
  group_name?: string;
  project_path?: string;
  project_id?: string;
  /** Model chosen when creating the session (echoed back on the product side; the model actually in effect travels with the first message). */
  model_id?: string;
  /**
   * Workspaces (same shape as chat), persisted only as the session binding in the product store.
   *
   * The first message can omit overrides and reuse this persisted binding. Standalone creation
   * supplies standalone_device_id instead; the backend allocates and returns its concrete directory.
   */
  workspaces?: WorkspaceEntry[];
  active_workspace_id?: string;
}

export interface DeviceEntry {
  device_id: string;
  name: string;
  type: ProductDeviceType;
  ssh?: SshDeviceConfig;
  /** Optional: empty means "a new directory" (the engine creates a subdirectory from session_id); non-empty is the directory the user picked explicitly. */
  workspace?: string;
  endpoints?: { base_url: string; headers?: Record<string, string>; root_path?: string };
}

/**
 * A working directory (a first-class object of sessions and projects): one path on one device.
 *
 * Product interaction model: **a project consists of several working directories**, each with its
 * own device and path. A session references the project and sends the directory list to the engine
 * with each message (the engine-side `workspaces` section).
 */
export type WorkspaceEntry = Partial<SessionWorkspaceDTO>;

/** The display fields of one working directory; project rows and allocated standalone directories both fit. */
export interface WorkspaceDirectory {
  id: string;
  device_id: string;
  path: string;
  name: string;
}

/** Working directories already persisted under a project (backend project_workspaces rows). */
export interface ProjectWorkspace {
  id: string;
  project_id: string;
  device_id: string;
  path: string;
  name: string;
  sort_order: number;
  created_at: string;
  updated_at: string;
}

/** Project (one project, several working directories). */
export interface ProjectItem {
  id: string;
  owner_user_id: string;
  title: string;
  sort_order: number;
  created_at: string;
  updated_at: string;
  workspaces: ProjectWorkspace[];
}

export interface WorkspaceBinding {
  workspaces: WorkspaceEntry[];
  active_workspace_id: string;
}

export interface SessionRuntimeOverrides {
  /** model_config is not a legal input: the backend rebuilds it from the product store by
   * model_id (injection guard) and sessions/chat strips whatever the body carries — hence the
   * field is no longer declared in the frontend type. */
  /** The permission selector submits the engine's group name through the preset field. */
  permission?: PermissionInput;
  /** Workspace override (when absent, the snapshot persisted on the session is used). */
  workspaces?: WorkspaceEntry[];
  active_workspace_id?: string;
}

/** The model and its thinking tier are one choice and travel together: a request names both or neither, and the
 *  product refuses one without the other. Neither means the session keeps the pair it last ran on.
 *
 *  A caller that names one alone is a defect, and it is not patched over here by inventing the other half: the
 *  request goes out with neither, and the mismatch is reported: no half is supplied by a default (the most
 *  recently updated model, the lowest tier), so a session never runs on a pair nobody chose. */
function modelPair(modelId: string | undefined, thinking: string | undefined): { model_id?: string; thinking?: string } {
  const hasModel = Boolean(modelId), hasTier = Boolean(thinking);
  if (hasModel !== hasTier) console.error("[chat] model_id and thinking must be named together or not at all; the session keeps its current pair", { modelId, thinking });
  return hasModel && hasTier ? { model_id: modelId, thinking } : {};
}

export interface SessionChatOverrides {
  html_action?: import("../../../backend/src/services/html-action").HtmlAction;
  model_id?: string;
  thinking?: string;
  runtime_overrides?: SessionRuntimeOverrides;
  /** User instruction declaration (closed set): it travels the same chat acceptance path as the
   * message and the engine acts on it at the consumption point. Only compact exists today — its
   * instruction is the compaction preference appended to the default compaction prompt. */
  command?: { name: "compact"; instruction?: string };
}

export interface UserImageInput {
  id: string;
  name: string;
  media_type: string;
  data?: string;
  location?: FileLocation;
}

/** Image sent upward with a message (the top-level `images` of `POST /api/sessions/chat`).
 *
 * The engine only accepts `{media_type, data}`: `id`/`name` are product-side metadata for the
 * queued-image display, normalized by the backend against the engine contract before delivery
 * (images never enter `content`). */
export interface SessionImageInput {
  media_type: string;
  data: string;
  id?: string;
  name?: string;
}

/** Input of one user message (`POST /api/sessions/chat`).
 *
 * `content` **must be a string**: the engine message body is a string and a block array is
 * rejected with 400. The editor's atomic tokens (file links / `@skill[...]` / `@content[...]`)
 * are kept verbatim in the body. */
export interface SessionChatReceipt {
  status: "delivered" | "already_delivered";
  request_id?: string;
  recovered?: true;
}

export interface SessionChatInput {
  request_id: string;
  content: string;
  images?: SessionImageInput[];
  /** Opaque product-defined JSON; stored/projected by the engine, never model input. */
  metadata?: Record<string, unknown> | null;
}

export interface ActiveProcessItem {
  process_id: string;
  agent_id: string;
  /** Identity of the startup call, when supplied by the session lifecycle view. */
  call_id?: string;
  description: string;
  device_id: string;
  state: "running" | "exited" | "completed" | "failed" | "stopped" | "lost" | "unknown";
  /** Actual process start in ISO format. Registration alone is not a start time. */
  started_at: string | null;
  /** Actual device exit instant and monotonic execution duration, when recorded. */
  finished_at?: string | null;
  duration_ms?: number | null;
  /** Working directory the start command ran in (the Bash `cwd` argument); empty when unknown. */
  cwd?: string;
  /** Start command text (the Bash `command` argument); empty when unknown. */
  command?: string;
}

export interface ActiveSubagentItem {
  dispatch_id: string;
  child_agent_id: string;
  /** Parent tool-call id: the parent stream's dispatch card claims its own row by it (never by guessing from task text or mode). */
  tool_call_id: string;
  task: string;
  mode: "sync" | "async";
  state:
    | "created"
    | "scheduled"
    | "running"
    | "waiting_permission"
    | "waiting_external";
  /** Terminal state from the first round's point of view: null = this dispatch has not finished.
   * ``state`` is pushed back to active by follow-up rounds, so "has this dispatch ended" is
   * answered only by this field. */
  first_round_state: "completed" | "failed" | "cancelled" | null;
  /** Whether the engine supplied exact creating-delivery run identity (not the latest agent run). */
  first_round_known?: boolean;
  dispatch_run_id?: string | null;
  /** Exact snapshot phase; `created` alone also includes historical idle rows. */
  dispatch_phase?: "dispatched" | "running" | "idle";
  agent_kind: "custom" | "template" | "fork" | "builtin";
  agent_label: string;
  /** Subagent directory name (delivered by the engine with the activity frame's label; identical during execution and in the terminal state). */
  agent_name: string;
  /** The subagent's own name as dispatched (engine BL-30 `agent_name`), shown verbatim; null when the engine sent none. Not the definition identity — that is `agent_name` above. */
  own_name?: string | null;
  /** Creation instant: the engine's `docs.subagents` snapshot does not deliver it, so this is always null (never backfilled with the start instant). */
  created_at: string | null;
  /** Start instant of the most recent execution (engine `started_at`; the projection already
   * converted seconds into a millisecond ISO string). A re-dispatched subagent reports the
   * follow-up leg, which is what the list row shows as "most recent". Null if never started. */
  started_at: string | null;
  /** **First round** start instant: the first `run.started` in the subagent journal (engine
   * `first_round_started_at`, already converted to milliseconds ISO by the projection). The
   * dispatch card's elapsed time reads this, so a follow-up cannot push it later. */
  first_round_started_at: string | null;
  /** **First round** completion instant: the first `run.ended`; null while the first round is
   * still running or never ran. A different measure from `started_at` (most recent execution) —
   * do not mix them up. */
  first_round_finished_at: string | null;
  /** There is a pending approval, or a product tool is suspended waiting for the user;
   * **engine-internal waiting counts as false**. The "waiting for input" pill reads only this —
   * the engine's internal `waiting_*` machine states also include machine-side waits. */
  awaits_product: boolean;
  /** This subagent's todo list (delivered by the engine with the activity slice; an empty array
   * when there is nothing to do). List rows use it to show "what it is doing now" — the item
   * selection rule lives in runningActivityLine. */
  todos: SubagentTodoItem[];
}

/** Condensed subagent todo entry (list-display shape: the id/subject/state trio). */
export interface SubagentTodoItem {
  id: string;
  subject: string;
  state: "pending" | "in_progress" | "completed" | "cancelled" | "failed" | "abandoned";
}

/** System prompt section (the Context Detail section cards): the structured assembly product of
 * SystemPromptRefreshHook — concatenating the sections' content in order yields the full first
 * SystemMessage. */
export interface ContextPromptSection {
  id: string;
  title: string;
  content: string;
  /** Section size estimate (chars//4, declared by the engine). */
  tokens?: number;
  /** List-type marker ("skills" / "subagents", declared by the engine). */
  kind?: string;
  /** Structured items of a list-type section (declared from the same source as the XML wire text
   * in content): the frontend renders them structurally (name + description, two-line entries)
   * instead of showing XML. */
  items?: ContextPromptSectionItem[];
}

/** Item of a list-type section: the name and description of a skill or subagent. */
export interface ContextPromptSectionItem {
  name: string;
  description?: string;
}

/** Context Detail attachment (carried by user/tool messages — a device file reference). */
export interface ContextDetailAttachment {
  uri?: string;
  device_id: string;
  path: string;
  mime_type: string;
  filename: string;
  size: number;
}

/** Tool-call declaration of an assistant message (kernel dump shape — arguments is an object). */
export interface ContextDetailToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

/** Body of the six agent-state raw message types (the Context API does not translate them into provider roles). */
export interface ContextDetailItem {
  /** Stable source identity declared by the engine. */
  id?: string;
  role: string;
  content: string;
  timestamp?: number;
  metadata?: Record<string, unknown>;
  /** system/developer: source marker. */
  source?: string;
  /** user: origin of the input. */
  origin?: string;
  /** origin=agent: sender identity and relation category. */
  agent_id?: string;
  /** Reminder the engine declares separately; never extracted from content. */
  system_reminders?: ContextDetailItem[];
  by?: "user" | "parent";
  /** user/tool: attachments (device file references). */
  attachments?: ContextDetailAttachment[];
  /** assistant: thinking text (may accompany the body). */
  reasoning?: string;
  /** assistant: tool-call declarations made in this round. */
  tool_calls?: ContextDetailToolCall[];
  /** assistant: usage of this call (raw provider measure). */
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    total_tokens: number;
    cached_tokens: number;
    cache_creation_tokens: number;
  } | null;
  model?: string;
  finished_reason?: string;
  outcome?: string;
  latency_ms?: number;
  throughput_tps?: number;
  ttft_ms?: number;
  /** tool: related call id / tool name / execution marker / duration. */
  tool_call_id?: string;
  tool_name?: string;
  is_error?: boolean;
  execution_time_ms?: number;
  /** Relation category of an agent input, or the variant marker of a system-reminder. */
  kind?: string;
  /** system-reminder: title delivered by the machine (the wire envelope's title attribute). */
  title?: string;
  /** summary-info: how many lines the summary covers (the wire envelope's covered_until attribute). */
  covered_until?: number;
  /** Reminder entry: payload. */
  payload?: Record<string, unknown>;
  /** Coarse token estimate attached by the observation layer (bytes/4). */
  tokens?: number;
}
export interface ContextDetailData {
  rev: number;
  /** Engine-normalized reusable background from the same snapshot as rev; forwarded verbatim. */
  background_messages: BackgroundMessage[];
  session_id: string;
  agent_id: string;
  /** Always "ok" (zero calls are observable — no rows means items=[], the empty downgrade is gone). */
  status: "ok";
  /** Interruption marker of state (reported as-is — dangling tool_calls stay visible in items). */
  interrupted?: boolean;
  /** Context messages (**excluding system**, which the engine partitions out explicitly; ascending
   * order, the full current view rolled forward on read — messages already settled mid-reply are
   * visible immediately, with no change to the interface shape). Partitioning is decided on the
   * engine side; consumers must not re-derive exclusions from role. */
  items: ContextDetailItem[];
  /** The partitioned system-prompt messages themselves (the state's SystemMessage sequence,
   * usually one entry, leading; concatenating it with items in the original order yields the
   * complete message sequence). */
  system_messages?: ContextDetailItem[];
  /** Number of context messages (system-prompt messages excluded). */
  message_count: number;
  /** Full system prompt text (source in system_prompt_source; the data source for raw mode). */
  system_prompt?: string;
  /** Structured sections of the system prompt (a parallel projection of the same material; the
   * data source for card mode, present only for the assembled-source case). */
  system_prompt_sections?: ContextPromptSection[];
  /** Where the full system prompt text comes from (declared by the engine): derived at the
   * assembly surface / falling back to the state's system message / none — consumers never
   * infer it. */
  system_prompt_source?: "assembly" | "state" | "none";
  /** Wire projection (the request body the engine assembled for the current protocol — the
   * context the model actually received); null when configuration is missing, and the consumer
   * shows it as unavailable instead of simulating an assembly. */
  wire?: ContextWireProjection | null;
}

export type { ContextCard, ContextContentBlock, ContextMedia, ContextModelEntry, ContextWireProjection, ContextTokenDistribution } from "@anywhere-x/engine-sdk";

/** Tool definition inside the wire request body (shape per protocol, interpreted per provider). */
export interface ContextWireTool {
  /** openai-chat: function.name; anthropic: name; responses: name. */
  name?: string;
  description?: string;
  [key: string]: unknown;
}

/** System prompt section (one cut made by the product assembly: persona / global rules / project rules). */
export interface SystemPromptSection {
  id: string;
  title: string;
  content: string;
  chars: number;
  estimated_tokens: number;
}

/** System prompt read surface (`GET /sessions/system_prompt`).
 *
 * The copy delivered by the engine (`source: "engine"`): engine constraints, session prompt,
 * skill index and subagent list, in the order the model received them; the sections are those
 * passages verbatim. When the engine delivers none, the product assembly is returned instead
 * (`source: "product"`: persona + rule blocks). */
export interface SystemPromptData {
  session_id: string;
  agent_id: string;
  available: boolean;
  /** Why it is unavailable: subagent (the subagent's prompt lives on the engine side, so the fallback cannot reach it) / no_agent. */
  reason?: "subagent" | "no_agent";
  source?: "engine" | "product";
  /** Why it fell back to the product assembly: engine_error = the engine read failed; no_system_messages = the engine has none yet. */
  fallback_reason?: "engine_error" | "no_system_messages";
  text?: string;
  chars?: number;
  estimated_tokens?: number;
  sections?: SystemPromptSection[];
  global_rule_count?: number;
  project_rule_count?: number;
  project_path?: string | null;
  scan_root?: string | null;
}

/** Items whose product record could not be deleted; engine archival failures are reported by the separate engine_archive_failed list. */
export interface BatchDeleteFailure {
  id: string;
  code: string;
  message: string;
}
export const sessions = {
  search: (query: string, offset: number, signal?: AbortSignal) =>
    post<SessionSearchResponse>("/sessions/search", { query, offset }, undefined, signal),
  inheritedSubagentSource: (session_id: string, source_engine_session_id: string) =>
    post<InheritedSubagentSourceDTO>("/sessions/inherited-subagent-source", { session_id, source_engine_session_id }),
  metadata: (id: string) => get<SessionMetadataResponseDTO>("/sessions/metadata", { id }),
  catalogVersion: () => get<SessionCatalogVersionDTO>("/sessions/catalog-version"),
  list: (search?: string, archived?: boolean, connectionId?: string) =>
    get<{ items: Array<SessionItem & ProductEngineSessionDTO> }>("/sessions", { ...(search ? { search } : {}), ...(archived ? { archived: "1" } : {}), ...(connectionId ? { connection_id: connectionId } : {}) }),
  /** Lightweight status poll (the incremental source for the 5s sidebar status dot, unread badge and notifications; non-archived sessions only). */
  status: (session_ids: string[]) =>
    post<{ items: SessionStatusItem[]; server_time: string }>("/sessions/status", { session_ids }),
  /** Backend paging: passing limit enables paging and returns { items, total }. */
  listPaged: (params: { limit: number; offset: number; search?: string; archived?: boolean; project?: string; connection_id?: string; include_legacy?: boolean; unresolved_only?: boolean }) =>
    get<SessionCatalogPageDTO>("/sessions", {
      limit: String(params.limit),
      offset: String(params.offset),
      ...(params.search ? { search: params.search } : {}),
      ...(params.archived ? { archived: "1" } : {}),
      ...(params.project !== undefined ? { project: params.project } : {}),
      ...(params.connection_id ? { connection_id: params.connection_id } : {}),
      ...(params.include_legacy ? { include_legacy: "1" } : {}),
      ...(params.unresolved_only ? { unresolved_only: "1" } : {}),
    }),
  /** Sidebar keyset pages never request a total or revisit skipped offsets. */
  listCursor: (params: Omit<SessionCatalogCursorRequestDTO, "paging">) =>
    get<SessionCatalogCursorPageDTO>("/sessions", {
      paging: "cursor", limit: String(params.limit),
      ...(params.cursor !== undefined ? { cursor: params.cursor } : {}),
      ...(params.archived ? { archived: "1" } : {}),
      ...(params.connection_id ? { connection_id: params.connection_id } : {}),
      ...(params.include_legacy ? { include_legacy: "1" } : {}),
      ...(params.unresolved_only ? { unresolved_only: "1" } : {}),
    }),
  create: (config?: SessionConfig) =>
    post<ProductEngineSessionDTO & SessionWorkspaceBindingDTO & { agent_id: string }>("/sessions/create", { ...config }),
  /** Withdraw an unread user message from the main agent's inbox. */
  withdraw: (request: SessionWithdrawalRequestDTO) =>
    post<SessionWithdrawalResponseDTO>("/sessions/withdraw", request),
  /** Rewind to a checkpoint declared by the engine. */
  rollback: (session_id: string, checkpoint_id: string, request_id: string) =>
    post<RewindSessionFromCheckpointResponse>("/sessions/rollback", { session_id, checkpoint_id, request_id }),
  /** Fork from a checkpoint declared by the engine. */
  fork: (session_id: string, checkpoint_id: string, request_id: string) =>
    post<ProductEngineSessionDTO & { agent_id: string; status: string }>("/sessions/fork", { session_id, checkpoint_id, request_id }),
  update: (id: string, data: Partial<SessionItem> & { force?: boolean }) =>
    post("/sessions/update", { id, ...data }),
  /** Viewing a session marks it read (clears the server-side unread flag). */
  markRead: (id: string, completed_run_id: string, rev: number) =>
    post<{ last_read_completed_run_id: string | null; last_read_completed_rev: number }>("/sessions/mark-read", { id, completed_run_id, rev }),
  /** Permanently deletes archived engine data and then its product record. Device files remain.
   * Only deleted IDs confirm success; failures retain the product record. */
  batchDelete: (ids: string[]) =>
    post<{ deleted: string[]; missing: string[]; failed: BatchDeleteFailure[]; engine_archive_failed: Array<{ id: string; code: string }> }>(
      "/sessions/batch-delete",
      { ids },
    ),
  removeReference: (input: RemoveSessionReferenceRequest) =>
    post<RemovedSessionReferences>("/sessions/remove-reference", input),
  /** Bulk update of archived (archive/restore). */
  batchUpdate: (ids: string[], data: { archived: boolean | number; force?: boolean }) =>
    post<{ updated: string[]; archived: boolean; failed: Array<{ id: string; code: string; message?: string; details?: unknown } & Partial<OfflineRemovalOffer>>; resource_cleanup?: SessionResourceCleanupDTO }>("/sessions/batch-update", { ids, ...data }),
  /**
   * Sends one user message (the first message on the home page and later messages in a chat share
   * this single path).
   *
   * The input shape matches the current engine (the `/chat` route in `routes/sessions.ts`): the
   * body is a **string** `content`, images are a **top-level** `images` (`[{media_type, data}]`),
   * and the working directory is a **top-level** `workspaces` plus `active_workspace_id`.
   *
   * Omitted workspace overrides reuse the product-persisted session binding, including a
   * standalone directory allocated during creation.
   */
  chat: (session_id: string, input: SessionChatInput, overrides?: SessionChatOverrides) => {
    const runtime = overrides?.runtime_overrides;
    return post<SessionChatReceipt>("/sessions/chat", {
      session_id,
      request_id: input.request_id,
      content: input.content,
      ...(overrides?.html_action ? { html_action: overrides.html_action } : {}),
      ...(input.metadata != null ? { metadata: input.metadata } : {}),
      ...(input.images?.length ? { images: input.images } : {}),
      ...modelPair(overrides?.model_id, overrides?.thinking),
      ...(overrides?.command ? { command: overrides.command } : {}),
      ...(runtime?.workspaces?.length
        ? { workspaces: runtime.workspaces, active_workspace_id: runtime.active_workspace_id }
        : {}),
      ...(runtime?.permission ? { permission: runtime.permission } : {}),
    });
  },
  /** Lost-response recovery (observe only): the product reads the engine's opening screen and never resubmits.
   *  Resolves with the restored receipt when the input is confirmed queued/read; rejects with a structured 409
   *  (SUBMISSION_UNDETERMINED / SUBMISSION_REJECTED) otherwise. */
  recover: (session_id: string, request_id: string) =>
    post<SessionChatReceipt>("/sessions/chat", { session_id, recover: { request_id } }),
  /** Stop the Run identified by the current engine snapshot. */
  interrupt: (session_id: string, run_id: string) =>
    post<StopSessionRunResponse>("/sessions/interrupt", { session_id, run_id }),
  readSubagentPage: (session_id: string, after?: string, signal?: AbortSignal) =>
    post<ObservationSubagentPage | ObservationHistoryReset>("/sessions/subagents/read", { session_id, after }, undefined, signal),
  openProcessDirectory: (session_id: string, signal?: AbortSignal) =>
    post<ProcessDirectoryOpening>("/sessions/processes", { session_id }, undefined, signal),
  readProcessDirectoryPage: (session_id: string, before: string, signal?: AbortSignal) =>
    post<{ page: ProcessDirectoryPage } | ProcessDirectoryReset>("/sessions/processes", { session_id, before }, undefined, signal),
  readProcessDirectoryChanges: (session_id: string, observation_cursor: string, signal?: AbortSignal) =>
    post<ProcessDirectoryChanges | ProcessDirectoryReset>("/sessions/processes", { session_id, observation_cursor }, undefined, signal),
  streamProcessDirectory: (sessionId: string, cursor: string, signal?: AbortSignal) =>
    connectProcessDirectory({
      url: () => `${BASE}/sessions/processes/directory/updates`,
      authHeaders: {},
      fetchFn: (url, init) => authedFetch(String(url), init),
      parse: async response => {
        const data = await response.json().catch(() => ({}));
        assertResponseScope(response);
        return raiseApiError(response, data);
      },
    }, sessionId, cursor, signal),
  stopProcess: (
    session_id: string,
    process_id: string,
    agent_id?: string,
    call_id?: string,
  ) =>
    post<StopProcessResponse>("/sessions/processes/stop", {
      session_id,
      process_id,
      ...(agent_id ? { agent_id } : {}),
      ...(call_id !== undefined ? { call_id } : {}),
    }),
  /** Stops one subagent (the product forwarding of the engine's `POST /v1/sessions/subagents/stop`).
   *
   * It only reports that the stop request was accepted (returning `stopping`) and **does not mean
   * the subagent has stopped**: the real terminal state flows back from the engine's
   * `docs.subagents` snapshot (changes to `status` / `last_outcome`), so callers use this only to
   * disable controls in flight and always take the state from the snapshot instead of guessing
   * locally. */
  stopSubagent: (session_id: string, agent_id: string) =>
    post<{ status: "stopping" }>("/sessions/subagents/stop", {
      session_id,
      agent_id,
    }),
  /** Record an answer to a block identified by the session and block number. */
  confirmEnvironment: async (request: EnvironmentSubmission) => {
    const receipt = await post<RespondToSessionBlockResponse>("/sessions/confirm-environment", request);
    if (receipt?.status !== "recorded" || receipt.block_id !== request.block_id) throw new Error("Invalid environment receipt");
  },
  confirm: async (request: RespondToSessionBlockRequest) => {
    const receipt = await post<RespondToSessionBlockResponse>("/sessions/confirm", request);
    if (receipt?.status !== "recorded" || receipt.block_id !== request.block_id) {
      throw new Error("Invalid block response receipt");
    }
    return receipt;
  },
  /** Raw Debug events only; session state never consumes this endpoint. */
  eventJournal: (session_id: string, opts: { limit?: number; before_seq?: number } = {}, agent_id?: string) =>
    get<JournalResponse>("/sessions/event_journal", { session_id, ...(agent_id ? { agent_id } : {}),
      ...(opts.limit !== undefined ? { limit: String(opts.limit) } : {}),
      ...(opts.before_seq !== undefined ? { before_seq: String(opts.before_seq) } : {}) }),
  /** Model context (engine `client.context`). */
  contextDetail: (session_id: string, agent_id?: string) =>
    get<ContextDetailData>("/sessions/context_detail", { session_id, ...(agent_id ? { agent_id } : {}) }),
  contextOverview: (session_id: string, agent_id: string) =>
    get<import("../../../contracts/session-mounts").SessionOverview & { token_distribution: ContextTokenDistributionData | null }>(
      "/sessions/context_overview", { session_id, agent_id }),
  /** Token distribution only (no message content); the ordinary consumer for the ring. */
  contextDistribution: (session_id: string, agent_id?: string) =>
    get<{ session_id: string; agent_id: string; rev: number; token_distribution: ContextTokenDistributionData | null }>(
      "/sessions/context_distribution", { session_id, ...(agent_id ? { agent_id } : {}) }),
  /** System prompt (product-side assembly: persona + global rules + project rules). */
  systemPrompt: (session_id: string, agent_id?: string) =>
    get<SystemPromptData>("/sessions/system_prompt", { session_id, ...(agent_id ? { agent_id } : {}) }),
};

// ===== Stream (SSE) =====
// The event stream is no longer hand-written: the read path uses `AgentStreamController` from
// `@anywhere-x/engine-sdk/browser` (POST plus streaming fetch parsing, with `Last-Event-ID` maintained by
// the SDK), and every request goes through this module's `authedFetch`.
// Development goes through the Vite proxy, production uses same-origin relative paths.

// ===== Agents =====
export const agents = {
  list: () => post<{ items: AgentItem[] }>("/agents/list", {}),
  update: (data: Record<string, unknown>) => post("/agents/update", data),
};

// ===== Settings =====
export const settings = {
  get: () => get<Record<string, unknown>>("/settings"),
  update: (data: Record<string, unknown>) => post("/settings", data),
};

/** The account's AI approval model. `model_id: null` is the default: the session's selected model reviews.
 *  `available` lists the models the account may choose; a saved id missing from it can no longer be used. */
export interface AiReviewModelPreference {
  model_id: string | null;
  available: Array<{ id: string; model: string }>;
}
export const aiReviewModel = {
  get: (signal?: AbortSignal) => get<AiReviewModelPreference>("/permission/ai-review-model", undefined, signal),
  save: async (preference: { model_id: string | null }, signal?: AbortSignal): Promise<AiReviewModelPreference> => {
    const response = await authedFetch(`${BASE}/permission/ai-review-model`, {
      method: "PUT",
      signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(preference),
    });
    const data = await response.json().catch(() => ({}));
    assertResponseScope(response);
    if (!response.ok) raiseApiError(response, data);
    return data as AiReviewModelPreference;
  },
};

// ===== Product-side resource management (independent CRUD for models/tools/skills) =====

/** Model API protocol. */
export type ApiFormat = "chat" | "responses";

/** Provider — owns provider_type/base_url/api_key; models hang beneath a provider. */
export interface ProviderItem {
  id: string; name: string; provider_type: string;
  base_url?: string | null; api_key_configured: boolean;
  enabled: number;
  created_at: string; updated_at: string;
}

export interface ModelItem {
  id: string; model: string; api_format?: ApiFormat;
  definition?: ModelDefinition;
  provider_id?: string | null;
  /** Fields of the associated provider (returned by the JOIN; read-only in the frontend). */
  provider_name?: string; provider_type?: string; provider_base_url?: string | null;
  /** Whether the associated provider is enabled (1/0; 0 when the provider is missing or disabled), read-only in the frontend. */
  provider_enabled?: number;
  /** The model's own api_key/base_url (a snapshot inherited from the provider; the backend does not mask these because they are inherited values). */
  api_key?: string; base_url?: string;
  api_key_configured?: boolean;
  provider?: string;
  context_size?: number | null; multimodal?: boolean | number; responses_supported?: boolean; created_at: string;
}
export interface AvailableModelItem extends ModelItem {
  thinking_options: Array<{ value: string; label: string }>;
  input_types: string[];
  capabilities: ModelDefinition["capabilities"];
}
/** Model connectivity test result. When ok=false, error describes the failure. */
export interface ModelTestResult {
  id: string;
  model: string;
  ok: boolean;
  /** Request duration (milliseconds). */
  latency_ms: number;
  http_status?: number;
  error?: string;
}
/** Device-addressing form of a resource; the engine's generic file capability uses it for both delivery and echo. */
export interface ResourceLocation {
  deviceId: string;
  path: string;
}
export type McpSourceKind = "managed" | "discovered_global" | "discovered_project" | "claude_project" | "builtin";
export type McpScope = "global" | "project" | "session";
export interface McpOrigin {
  kind: McpSourceKind;
  scope: McpScope;
  provider?: string;
  builtin_kind?: string;
}
export interface McpServerConfig {
  source_uri?: string;
  version?: string | null;
  transport?: "stdio" | "http";
  command?: string;
  args?: string[];
  url?: string;
  env?: Record<string, { configured: boolean }>;
  headers?: Record<string, { configured: boolean }>;
}
export interface ToolItem {
  name: string;
  state_key: string;
  resource_key: string;
  source: "local" | "discovered";
  source_kind?: McpSourceKind;
  scope?: McpScope;
  origin?: McpOrigin;
  discovered_from: string | null;
  /** Source file path (product/mcp.json locally; discovered files such as .cursor/mcp.json or .claude.json). */
  source_path: string | null;
  config: McpServerConfig;
  editable: boolean;
  /** Whether it is enabled (a global-level resource controlled by resource-state.json; defaults to true). */
  enabled: boolean;
  /** Built-in browser mutual exclusion: true = a browser-type MCP currently locked (backend projection; enabled is already false). */
  browser_locked?: boolean;
}
/** One tool returned by an MCP probe (the mcp__<server>__ prefix already stripped). */
export interface McpProbeTool {
  name: string;
  title: string;
  description: string;
  input_schema: Record<string, unknown>;
  output_schema?: Record<string, unknown> | null;
}
/** MCP probe result. */
export interface McpProbeResult {
  name: string;
  transport: "stdio" | "http";
  healthy: boolean;
  tools: McpProbeTool[];
  error_code?: string;
  error_message?: string;
}
export interface SkillItem {
  name: string;
  state_key: string;
  description: string;
  version: string | null;
  source: "local" | "market" | "discovered" | "builtin";
  discovered_from: string | null;
  location: ResourceLocation;
  editable: boolean;
  /** Whether it is enabled (a global-level resource controlled by resource-state.json; defaults to true). */
  enabled: boolean;
}
export interface SkillCandidateItem {
  name: string;
  description: string;
  scope: "global" | "project";
  source: SkillItem["source"];
  discovered_from: string | null;
  location: ResourceLocation;
  editable: boolean;
}
export interface RuleItem {
  name: string;
  state_key: string;
  content: string;
  source: "local" | "discovered";
  discovered_from: string | null;
  location: ResourceLocation;
  enabled: boolean;
  editable: boolean;
}

export const providers = {
  list: () => get<{ items: ProviderItem[] }>("/providers"),
  previewModels: (data: ProviderDraftModelsRequest) => post<ProviderModelsResult>("/providers/models/preview", data),
  createWithModels: (data: ProviderCreateWithModelsRequest) => post<ProviderCreateWithModelsResult>("/providers/create-with-models", data),
  discoverModels: (id: string, api_format: ApiFormat) => get<ProviderModelsResult>(`/providers/${encodeURIComponent(id)}/models`, { api_format }),
  importModels: (id: string, data: ProviderModelsImportRequest) => post<ProviderModelsImportResult>(`/providers/${encodeURIComponent(id)}/models/import`, data),
  create: (data: Record<string, unknown>) => post("/providers/create", data),
  update: (data: Record<string, unknown>) => post("/providers/update", data),
  delete: (id: string) => post("/providers/delete", { id }),
  enable: (id: string, enabled: boolean) => post("/providers/enable", { id, enabled }),
};

export const models = {
  list: () => get<{ items: ModelItem[] }>("/models"),
  available: () => get<{ items: AvailableModelItem[] }>("/models/available"),
  create: (data: Record<string, unknown>) => post<{ id: string; created: boolean }>("/models/create", data),
  update: (data: Record<string, unknown>) => post("/models/update", data),
  delete: (id: string) => post("/models/delete", { id }),
  duplicate: (id: string) => post("/models/duplicate", { id }),
  /** Tests model connectivity: returns the result and the elapsed time. */
  testConnectivity: (id: string) => post<ModelTestResult>("/models/test-connectivity", { id }),
  catalog: (query = "", api_format: ApiFormat = "chat", provider_type = "openai", refresh = false, provider_id?: string) =>
    get<ModelCatalogResult>("/models/catalog", { query, api_format, provider_type, ...(refresh ? { refresh: "1" } : {}), ...(provider_id ? { provider_id } : {}) }),

};
export const tools = {
  list: () => get<{ items: ToolItem[] }>("/tools"),
  detail: (name: string, resourceKey?: string, sessionId?: string | null) =>
    get<ToolItem>("/tools/detail", {
      name,
      ...(resourceKey ? { resource_key: resourceKey } : {}),
      ...(sessionId ? { session_id: sessionId } : {}),
    }),
  create: (data: Record<string, unknown>) => post("/tools/create", data),
  update: (data: Record<string, unknown>) => post("/tools/update", data),
  delete: (name: string) => post("/tools/delete", { name }),
  enable: (key: string, enabled: boolean) => post("/tools/enable", { key, enabled }),
  /** Probe: connects to the MCP server and returns its tool list or a structured error. */
  probe: (name: string, resourceKey?: string, sessionId?: string | null) =>
    post<McpProbeResult>("/tools/probe", {
      name,
      ...(resourceKey ? { resource_key: resourceKey } : {}),
      ...(sessionId ? { session_id: sessionId } : {}),
    }),
};
/** Largest skill package the product accepts; the server refuses a larger one with 413 FILE_TOO_LARGE. */
export const SKILL_UPLOAD_LIMIT_BYTES = 100 * 1024 * 1024;
export const skillsApi = {
  list: () => get<{ items: SkillItem[] }>("/skills"),
  /** Returns the skill candidates available for a working directory (globally enabled plus project-level), for the slash panel. */
  listForProject: (path: string, deviceId = "local", signal?: AbortSignal) =>
    get<{ items: SkillCandidateItem[] }>(
      "/skills/project",
      { path, device_id: deviceId },
      signal,
    ),
  /** Creates or overwrites a skill by uploading a .md or .zip (multipart form: name + file). */
  upload: (name: string, file: File) => {
    const form = new FormData();
    form.append("name", name);
    form.append("file", file);
    return uploadJson("/skills/upload", form);
  },
  delete: (name: string) => post("/skills/delete", { name }),
  enable: (key: string, enabled: boolean) => post("/skills/enable", { key, enabled }),
};
export const rulesApi = {
  list: () => get<{ items: RuleItem[] }>("/rules"),
  create: (data: { name: string; content: string }) => post("/rules/create", data),
  delete: (name: string) => post("/rules/delete", { name }),
  enable: (key: string, enabled: boolean) => post("/rules/enable", { key, enabled }),
};

// ===== Subagents (file-managed subagents) =====
export interface SubagentSourceDiagnostic {
  code: string;
  field?: string;
  message: string;
  source_path?: string;
}

export interface SubagentItem extends SubagentModelFields {
  name: string;
  state_key: string;
  description: string;
  system_prompt: string;
  source: "local" | "discovered" | "builtin";
  discovered_from: string | null;
  enabled: boolean;
  editable: boolean;
  label?: string;
  permission_policy?: "inherit" | "custom";
  diagnostics?: SubagentSourceDiagnostic[];
  /** MCP service selection (engine TL-38): inherit the parent's services, or an exact service-name set. */
  mcp_mode?: "inherit" | "selected";
  mcp_services?: string[];
  definition: {
    name: string;
    label?: string;
    description?: string;
    system_prompt: string;
    presentation?: { kind: "builtin" | "template"; label: string };
    /** Built-in tool selection. A pure-exclusion array (every entry "!Tool") is the full set minus those tools. */
    tools?: string[];
    permission?: Record<string, unknown>;
    /** Safe Markdown model references. Null is an explicit inheritance declaration. */
    model?: string | null;
    thinking_level?: string | null;
    /** Safe model metadata; credentials and arbitrary parameter buckets stay server-side. */
    model_config?: { id?: string; provider?: string; model?: string; api_format?: string; thinking_level?: string; context_size?: number; input_types?: string[]; supports_custom_tools?: boolean };
    skills?: string[];
    /** MCP service names declared in the Markdown front matter. */
    mcps?: string[];
  };
}
export const subagentsApi = {
  list: () => get<{ items: SubagentItem[] }>("/subagents"),
  options: () => get<SubagentEditorOptions>("/subagents/options"),
  getModelScope: (signal?: AbortSignal) => get<SubagentModelScope>("/subagents/model-scope", undefined, signal),
  saveModelScope: async (scope: SubagentModelScope, signal?: AbortSignal): Promise<SubagentModelScope> => {
    const response = await authedFetch(`${BASE}/subagents/model-scope`, {
      method: "PUT",
      signal,
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(scope),
    });
    const data = await response.json().catch(() => ({}));
    assertResponseScope(response);
    if (!response.ok) raiseApiError(response, data);
    return data as SubagentModelScope;
  },
  upsert: (def: Record<string, unknown>) => post<SubagentItem>("/subagents/upsert", def),
  delete: (name: string) => post("/subagents/delete", { name }),
  enable: (key: string, enabled: boolean) => post("/subagents/enable", { key, enabled }),
  setModel: (update: SubagentModelUpdate) => post<SubagentModelReceipt>("/subagents/model", update),
};

export interface SubagentResourceOption {
  name: string;
  label: string;
  description?: string;
}
export interface SubagentPermissionOption extends SubagentResourceOption {
  permission: Record<string, unknown>;
}
export interface SubagentEditorOptions {
  errors?: string[];
  tools: SubagentResourceOption[];
  skills: SubagentResourceOption[];
  /** MCP services a subagent may select. The mains-only product service is never offered. */
  mcps: SubagentResourceOption[];
  permissions: SubagentPermissionOption[];
}

import type { ProductDeviceType, SshDeviceConfig, WsDeviceConfig, DeviceSettingsWrite, DeviceSettingsUpdate, HttpsDeviceHostCheckRequest, HttpsDeviceHostCheckResult, HttpsDeviceInstallRequest, HttpsDeviceStartHostCheckRequest, HttpsDeviceStartHostCheckResult, HttpsDeviceStartRequest, HttpsDeviceStartResult } from "../../../contracts/device-catalog";
import type { DeviceShareConfiguration, DeviceShareExportRequest, LocalDeviceShareExportRequest, DeviceShareImportRequest, DeviceShareImportResult } from "../../../contracts/device-catalog";
export type { DeviceShareConfiguration, DeviceShareImportResult } from "../../../contracts/device-catalog";
import type { HttpsDeviceInstallResult } from "../../../contracts/device-catalog";
import type { HttpsDeviceCreateAccountRequest, HttpsDeviceCreateAccountResult, HttpsRuntimeUpdate, SshPasswordForgetRequest,
  WsDeviceCheckRequest, WsDeviceCheckResult, WsDeviceCheckFailure } from "../../../contracts/device-catalog";
export type { ProductDeviceType, SshDeviceConfig, WsDeviceConfig, DeviceSettingsWrite, HttpsDeviceHostCheckRequest, HttpsDeviceHostCheckResult, HttpsDeviceInstallRequest, HttpsDeviceInstallResult, HttpsDeviceRuntimeAction, HttpsDeviceStartHostCheckRequest, HttpsDeviceStartHostCheckResult, HttpsDeviceStartRequest, HttpsDeviceStartResult, HttpsDeviceCreateAccountRequest, HttpsDeviceCreateAccountResult, SshPasswordForgetRequest, HttpsRuntimeUpdate, WsDeviceCheckRequest, WsDeviceCheckResult, WsDeviceCheckFailure } from "../../../contracts/device-catalog";

/** Product device catalogue. Credentials are write-only. */
export type DeviceDirectoryChoice = "desktop" | "downloads" | "documents";
export interface DeviceDirectoryPermissions {
  write: string[];
  deny: string[];
}

export interface ManagedDevice {
  id: string;
  device_id: string;
  name: string;
  description?: string;
  /** Unsupported stored device kinds remain visible for removal. */
  type: string;
  base_url?: string;
  /** Public CA certificate bundle for HTTPS device verification. */
  tls_ca_pem?: string | null;
  /** Anywhere has an SSH management record for this HTTPS Runtime. */
  https_installed?: true;
  /** Manual Runtime installations support independent boot and process controls. */
  https_runtime_mode?: "manual";
  /** The last saved boot setting. This field does not report live host state. */
  https_autostart?: boolean;
  /** SSH address for managing the installed Runtime. Credentials remain private. */
  ssh_management?: SshDeviceConfig;
  /** The protocol version the installation was last put on, as the product recorded it. Absent on a record
   * from before Runtimes were paired by protocol. A fact about the record: the version the device itself
   * reports is on the status item, under `capabilities.protocol_version`. */
  https_runtime_protocol_version?: number;
  ssh?: SshDeviceConfig;
  ssh_password_saved?: boolean;
  ws?: WsDeviceConfig;
  device_token_configured?: boolean;
  config?: { root_path?: string };
  managed_by?: "builtin" | "deployment";
  headers_configured: boolean;

  enabled: boolean;
  sandbox_enabled: boolean;
  directory_permissions?: DeviceDirectoryPermissions;
  created_at: string;
  updated_at: string;
}

export interface ManagedDeviceList {
  items: ManagedDevice[];
  default_device_id: string | null;
  ssh_devices_available: boolean;
}

/** Shared result of probing and explicitly installing/testing a device. */
export interface DeviceTestResult {
  ok: boolean;
  capabilities?: Record<string, unknown>;
  error?: string;
  error_code?: string;
}

/** Direct Device facts, independent of engine reachability. Directory values are device-declared native paths,
 * not the legacy engine API's {status,path} directory projection. */
export type ProductDeviceCapabilities = DeviceFacts & Record<string, unknown>;

/** Local capability facts come only from the authenticated engine declaration. */
export type { LocalDeviceCapability } from "../../../contracts/device-status";
import type { LocalDeviceCapability } from "../../../contracts/device-status";

/** Online-state entry. Local capability reads do not establish physical online status. */
export interface DeviceStatusItem {
  device_id: string;
  type?: string;
  online: boolean | null;
  local_capability?: LocalDeviceCapability;
  latency_ms?: number;
  error?: string;
  error_code?: string;
  root_path?: string;
  system_info?: Record<string, unknown>;
  capabilities?: ProductDeviceCapabilities;
  /** Whether the installed Runtime speaks the protocol this build requires. Declared by the server from the
   * version the device reported in this read; present only for a Runtime Anywhere installed. */
  https_runtime_update?: HttpsRuntimeUpdate;
}

/** Which Engine's view one device is read from. A WS device is answered only by the Engine that issued it. */
export type { DeviceStatusView, DeviceStatusViewsRequest } from "../../../contracts/device-status";
import type { DeviceStatusView } from "../../../contracts/device-status";

/** Remote probe and authenticated Local capability facts are independently observable. */
export interface DeviceStatusResponse {
  devices: DeviceStatusItem[];
  /** The device protocol version this product build requires — the one its Engine and SDK pair by, stated
   * once by the server. A device is current when the version IT reported (`devices[].capabilities.protocol_version`)
   * equals this. The client never holds a second copy of the number. */
  protocol_version?: number;
  engine_reachable: boolean | null;
  engine_error_code?: string;
  local_devices?: LocalDeviceCapability;
}

export const devices = {
  // Device CRUD reads the product catalogue, including the built-in device.
  managed: () => get<ManagedDeviceList>("/devices"),
  create: (data: DeviceSettingsWrite) => post<{ id: string; device_id: string; created: boolean }>("/devices/create", data),
  update: (data: DeviceSettingsUpdate) => post("/devices/update", data),
  saveDirectoryPermissions: (device_id: string, selection: DeviceDirectoryPermissions) =>
    post<{ device_id: string; directory_permissions: DeviceDirectoryPermissions; updated: boolean }>("/devices/directory-permissions", { device_id, ...selection }),
  remove: (id: string) => post("/devices/delete", { id }),
  test: (id: string, selection?: { connection_id: string }) =>
    post<DeviceTestResult>("/devices/test", { id, ...selection }),
  checkHttpsInstallHost: (input: HttpsDeviceHostCheckRequest) =>
    post<HttpsDeviceHostCheckResult>("/devices/https-install/check-host", input),
  installHttpsDevice: (input: HttpsDeviceInstallRequest) =>
    post<HttpsDeviceInstallResult>("/devices/https-install", input),
  checkHttpsStartHost: (input: HttpsDeviceStartHostCheckRequest) =>
    post<HttpsDeviceStartHostCheckResult>("/devices/https-start/check-host", input),
  startHttpsDevice: (input: HttpsDeviceStartRequest) =>
    post<HttpsDeviceStartResult>("/devices/https-start", input),
  createHttpsInstallAccount: (input: HttpsDeviceCreateAccountRequest) =>
    post<HttpsDeviceCreateAccountResult>("/devices/https-install/create-account", input),
  forgetSshPassword: (input: SshPasswordForgetRequest) =>
    post<{ forgotten: true }>("/devices/ssh-password/forget", input),
  /** Ask the chosen Engine whether this endpoint and token reach a live device. Saves nothing. */
  checkWsDevice: (input: WsDeviceCheckRequest) =>
    post<WsDeviceCheckResult | WsDeviceCheckFailure>("/devices/ws-check", input),
  exportShare: (input: DeviceShareExportRequest, signal: AbortSignal) =>
    post<DeviceShareConfiguration>("/devices/share/export", input, undefined, signal),
  exportLocalShare: (input: LocalDeviceShareExportRequest, signal: AbortSignal) =>
    post<DeviceShareConfiguration>("/devices/share/export-local", input, undefined, signal),
  importShare: (input: DeviceShareImportRequest, signal: AbortSignal) =>
    post<DeviceShareImportResult>("/devices/share/import", input, undefined, signal),
  // A device ID narrows the status read to that enabled device in the caller's catalogue.
  status: (connectionId?: string, sessionId?: string, deviceId?: string) =>
    post<DeviceStatusResponse>("/devices/status", {
      ...(sessionId ? { session_id: sessionId } : connectionId ? { connection_id: connectionId } : {}),
      ...(deviceId !== undefined ? { device_id: deviceId } : {}),
    }),
  /**
   * Read any number of Engines' devices in one request. Each entry names a device and the Engine connection it is
   * read through, so a page can learn every device's state — including WS devices issued by remote Engines —
   * without a request per Engine. The request has no Engine of its own; the server authorizes each view.
   */
  statusByViews: (views: readonly DeviceStatusView[]) =>
    post<DeviceStatusResponse>("/devices/status", { devices: views.map(({ device_id, connection_id }) => ({ device_id, connection_id })) }),
};

/** The authenticated account owns projects. An Engine is chosen only for execution. */
export const projects = {
  list: () => get<{ items: ProjectItem[] }>("/projects"),
  create: (data: { title?: string; workspaces: WorkspaceEntry[] }) => post<ProjectItem>("/projects", data),
  update: (id: string, data: { title?: string; sort_order?: number }) =>
    patch<ProjectItem>(`/projects/${encodeURIComponent(id)}`, data),
  remove: (id: string) => del(`/projects/${encodeURIComponent(id)}`),
  /** Adds one working directory (device + path) to a project. */
  addWorkspace: (id: string, data: WorkspaceEntry) =>
    post<ProjectItem>(`/projects/${encodeURIComponent(id)}/workspaces`, data),
  /** Changes a working directory's alias/path/order. */
  updateWorkspace: (id: string, workspaceId: string, data: { name?: string; path?: string; sort_order?: number }) =>
    patch<ProjectItem>(`/projects/${encodeURIComponent(id)}/workspaces/${encodeURIComponent(workspaceId)}`, data),
  /** Deletes a working directory; callers reconcile against the refreshed project list. */
  removeWorkspace: (id: string, workspaceId: string) =>
    del(`/projects/${encodeURIComponent(id)}/workspaces/${encodeURIComponent(workspaceId)}`),
};

// ===== Git (repository facts of the workspace, read by exec on the device side) =====
/**
 * Workspace git facts — the authoritative shape of `/api/git/status`.
 *
 * `state` reports three honest answers and is not an error code: `repo` has a repository,
 * `not_repo` means the directory is not inside a work tree, `unavailable` means this device or
 * directory could not be read (git missing, no shell capability, timeout). A null `changed`
 * means **the change count was not read** and must not be treated as 0 (clean).
 */
export interface WorkspaceGitStatus {
  device_id: string;
  path: string;
  state: "repo" | "not_repo" | "unavailable";
  repo_root: string;
  branch: string;
  commit: string;
  detached: boolean;
  upstream: string;
  ahead: number;
  behind: number;
  changed: number | null;
  reason: string;
}

export const git = {
  /** Repository facts for one directory on one device (the directory is resolved on the device via `cwd`; the product never builds commands). */
  status: (deviceId: string, path: string) =>
    get<WorkspaceGitStatus>("/git/status", { device_id: deviceId, path }),
};

// ===== Filesystem (desktop-side local file browsing) =====
/**
 * File entry — the local rendering form a caller adapts a device's DeviceFileEntry into.
 *
 * Historically returned by the product backend's /api/fs direct read; reads now go through the
 * engine's /api/files (device driver), and callers (FilePicker / ResourcePreviewDialog) adapt
 * DeviceFileEntry into this shape so the tree-rendering logic stays unchanged. File entries keep
 * only the fields the current device protocol provides.
 */
export interface FsEntry {
  name: string;
  path: string;
  is_dir: boolean;
  size: number;
  modified: string;
}

// ===== Files (device-driven file capability, proxying the agent engine's /v1/files/*) =====
/** Device file Location: uniform addressing as {deviceId, path}. */
export interface FileLocation {
  deviceId: string;
  path: string;
}

/** Device directory entry (the shape returned by the engine's list; unlike FsEntry, the path is a normalized absolute path). */
export interface DeviceFileEntry {
  name: string;
  type: "file" | "directory";
  size: number | null;
  modified_at: number;
}

/** Per-entry git status attached to a listing by the product backend (`withGit: true`). */
export interface GitListEntryStatus {
  name: string;
  /** Tracked and changed in the worktree or the index. */
  modified: boolean;
  /** Untracked (porcelain `??`). */
  untracked: boolean;
}

/** The `git` object of a listing response; omitted when the repository could not be read. */
export interface GitListStatus {
  state: "repo";
  repo_root: string;
  entries: GitListEntryStatus[];
}

export interface DeviceStat {
  path: string;
  size: number;
  type: "file" | "directory";
  modified_at: number;
  content_hash: string;
}

/** One item of a bulk stat: successful items carry stat, failed ones carry error (same order as the request). */
export interface BatchStatResult {
  location: FileLocation;
  stat?: DeviceStat;
  error?: { code: string; message: string };
}

export const files = {
  /** Metadata-only search on the caller's explicit device and working directory. */
  search: (input: FileSearchRequest, signal?: AbortSignal) => post<FileSearchResult>('/files/search', input, undefined, signal),
  /** Lists a directory (soft isolation: out-of-bounds children are filtered by the engine). `withGit` asks the product backend to attach per-entry git status. */
  list: (deviceId: string, path: string, withGit?: boolean) =>
    post<{ deviceId: string; path: string; entries: DeviceFileEntry[]; git?: GitListStatus }>("/files/list", {
      deviceId,
      path,
      ...(withGit ? { withGit: true } : {}),
    }),
  /** Starting points for the file picker plus common device directories; home is the original data root and user_home the real user home. */
  browserRoots: (deviceId: string) =>
    post<{
      deviceId: string;
      os: string;
      home: string;
      roots: Array<{ name: string; path: string }>;
      /** Obtained by querying the target device; independent from the device data root home. */
      user_home?: string;
      locations?: Array<{ id: string; name: string; path: string }>;
      locations_error?: string;
    }>("/files/browser-roots", { deviceId, includeLocations: true }),
  /** Lists several directories on the same device in one batch (a failing item does not block the batch; used by the periodic refresh of expanded tree nodes). `withGit` shares one repository snapshot across the batch. */
  batchList: (deviceId: string, paths: string[], withGit?: boolean) =>
    post<{
      results: Array<{
        path: string;
        entries?: DeviceFileEntry[];
        git?: GitListStatus;
        error?: { code: string; message: string };
      }>;
    }>("/files/batch-list", { deviceId, paths, ...(withGit ? { withGit: true } : {}) }),
  /** Reads live facts about a file or directory. */
  stat: (location: FileLocation) => post<DeviceStat>("/files/stat", { location }),
  /** Reads live facts for several Locations on a device in one batch (a failing item does not block the batch; used by files blocks that stat many paths quickly). */
  batchStat: (locations: FileLocation[]) =>
    post<{ results: BatchStatResult[] }>("/files/batch-stat", { locations }),
  /** Creates a directory recursively (idempotent). */
  mkdir: (deviceId: string, path: string) =>
    post<{ location: FileLocation; type: string }>("/files/mkdir", { deviceId, path }),
  /** Deletes a file or directory tree (idempotent). */
  remove: (location: FileLocation) => post<{ deleted: boolean }>("/files/delete", { location }),
  /** Moves or renames. */
  move: (location: FileLocation, dest: string) =>
    post<{ location: FileLocation }>("/files/move", { location, dest }),
  /** Reads a file's byte stream (returns text; consumed by frontend JS, e.g. handed to the
   * markdown renderer or editor). POST streaming (chunked); large files and binaries can be
   * extended as needed. Browser-native GET cases such as `<img src>` use get() (a direct URL
   * link relying on same-origin cookies). */
  async read(location: FileLocation): Promise<string> {
    const resp = await authedFetch(`${BASE}/files/read`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ location }),
    });
    if (!resp.ok) {
      // read goes through the product backend's engineStreamPost, which forwards the engine's
      // raw error body {error:{code,message}}; the flat form {error:string,code} is also accepted
      // (other endpoints shape their errors via sendEngineError).
      const data = await resp.json().catch(() => ({}));
      assertResponseScope(resp);
      const err = data?.error;
      const message = typeof err === "string" ? err : err?.message || t("api.readFailedStatus", { status: resp.status });
      const code = typeof err === "object" && err ? err.code : data?.code;
      const retryable = typeof err === "object" && err ? err.retryable : data?.retryable;
      throw new ApiError(message, code, retryable, resp.status);
    }
    const text = await resp.text();
    assertResponseScope(resp);
    return text;
  },
  /** Builds a GET URL for browser-native download/embedding (<a download>/<img src>/address bar).
   * It sends no request and only produces the URL, reusing the backend GET /files/get (which
   * forwards the engine's streaming read). Browser-native requests cannot carry the
   * Authorization header, so this path relies on same-origin cookies; JS-side consumers (reading
   * content, downloading) always use
   * read() and never fetch a get() URL directly. */
  get(location: FileLocation, opts?: { offset?: number; length?: number }): string {
    const params = new URLSearchParams({ deviceId: location.deviceId, path: location.path });
    if (opts?.offset != null) params.set("offset", String(opts.offset));
    if (opts?.length != null) params.set("length", String(opts.length));
    return `${BASE}/files/get?${params.toString()}`;
  },
  /** Raw-byte upload: the File/Blob is not text-decoded and the target name comes from location.path. */
  async upload(location: FileLocation, content: Blob, overwrite = true): Promise<unknown> {
    const form = new FormData();
    form.append("file", content, location.path.split("/").pop() || "file");
    form.append("deviceId", location.deviceId);
    form.append("path", location.path);
    form.append("overwrite", String(overwrite));
    const resp = await authedFetch(`${BASE}/files/upload`, { method: "POST", body: form });
    const data = await resp.json();
    assertResponseScope(resp);
    if (!resp.ok) {
      const error = extractError(data);
      throw new ApiError(error.message || t("api.saveFailedStatus", { status: resp.status }), error.code, error.retryable, resp.status);
    }
    return data;
  },
  /** Saving a text edit is still uploaded as a UTF-8 Blob. */
  async save(location: FileLocation, content: string, overwrite = true): Promise<unknown> {
    return files.upload(location, new Blob([content]), overwrite);
  },
};


// ===== User message component data (built by the current timeline renderer) =====
export interface TextBlock { type: "text"; text: string }
export interface MessageFileBlock {
  type: "file";
  /** Original attachment MIME, retained so editing can restore images as images. */
  mime_type?: string;
  path?: string;
  filename?: string;
  is_dir?: boolean;
  location?: { deviceId?: string; path?: string; filename?: string };
}
export interface MessageItem {
  /** Untrusted product-local display/recovery data, persisted with the user message. */
  metadata?: unknown;
  message_id: string;
  blocks: Array<TextBlock | MessageFileBlock>;
  /** Trusted engine declaration; never inferred from message text. */
  compactionIntent?: boolean;
}

export interface AgentItem {
  agent_id: string;
  name: string;
  description: string;
  system_prompt: string;
  /** A non-empty list restricts the available tools; absent, null or an empty list all mean the engine's available tools. */
  tool_ids: string[] | null;
  context_config: Record<string, unknown>;
  tool_result_limit_adjusted?: boolean;
  limit_config: Record<string, unknown>;
  is_default: number;
  created_at: string;
  updated_at: string;
}
