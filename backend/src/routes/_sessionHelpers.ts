/**
  * Shared helpers for session routes: resource injection, agent resolution, permission normalization, error responses.
 *
  * Split out of routes/sessions.ts: pure logic shared by several session route handlers.
  * This module only assembles and normalizes data; it holds no router instance.
 */

import { RESOURCE_SOURCE_DEVICE_ID } from "../services/resource-paths";
import { buildModelConfigFromModelId, registerNextLevels } from "../services/model-config";
import {
  SubagentModelReferenceError,
  formatSubagentModelReference,
  readModelDeclaration,
  resolveSubagentModelName,
  resolveSubagentModelReference,
} from "../services/subagent-model-reference";
import type { SubagentModelSelection } from "../../../contracts/subagent-model";
import type { Response } from "express";
import { browserOwnerCredential } from "../services/browser-owner-token";
import { assertDeviceDefinitionCurrent, currentEngineRequest } from "../services/engine/request-context";
import { captureProductToolsScope } from "../services/product-tools-scope";
import { buildProductToolsMcp } from "../services/product-tools";
import { PRODUCT_TOOLS_MCP_NAME } from "../services/subagents/contracts";
import { newRequestId, type DeviceDefinition, type PermissionInput } from "@anywhere-x/engine-sdk";
import { effectiveRuntimeLimits, runtimeMaxRunningSubagents } from "../services/runtime-policy";
import { effectiveRuntimeContext, effectiveRuntimeContextFragment } from "../services/runtime-context-policy";
import { ownerDefaultAgentId, runtimeMaxRetries, runtimeModelTimeout, runtimeModelOutputIdleTimeout } from "../services/agent-service";
import { defaultUserId } from "../services/default-user";
import { resolveRequestUserId } from "../middleware/auth";
import { getDb } from "../db";
import { sendError } from "../i18n/errors";
import { normalizeSubagentPermission } from "../services/subagents/permission";
import { scanProjectResources } from "../services/project-resources";
import { deviceNotAvailable, requireDeviceForEngine, type DeviceDetail } from "../services/device-resolver";
import { deviceAvailability, type AvailabilityConnection } from "../services/device-availability";
import { normalizeDeviceRoot } from "../services/device-data-root";
import { EngineNotRegisteredError } from "../services/engine/connection";
import { sessionResourceClosurePending } from "../services/side-chat-registry";
import { engineErrorHttpStatus } from "../services/engine/http-timeout";
import { sealSecret } from "../services/engine/seal";
import { prepareHttpDeviceDefinition, toDeviceDefinition } from "../services/device-definition";
import {
  browserFeatureActive,
  browserMcpLocked,
  isBrowserMcpItem,
} from "../services/browser-settings";
import {
  buildGlobalMcps,
  buildGlobalNamedSkills,
  buildGlobalRules,
  buildGlobalSubagents,
  createSubagentResourceResolver,
  type EngineMcpConfig,
} from "../services/resource-service";
import { toEnginePayload, type EngineSubagentPayload } from "../services/subagents/adapters";
import { loadDeviceDirectoryPermissions, isPresetDirectory, type DeviceDirectoryPermissions } from "../services/device-directory-permissions";

/**
  * The unified ownership guard for session-scoped routes: X-User-Id isolation must cover the content read surface
  * (stream/processes log/interrupt/context) with the same criterion as the chat route;
  * otherwise LAN multi-user mode would allow reading any session's stream and messages across users.
 */
export function assertSessionOwner(
  req: import('express').Request,
  res: import('express').Response,
  sessionId: unknown,
  options: { allowArchived?: boolean } = {},
): boolean {
  if (typeof sessionId !== "string" || !sessionId) {
    sendError(req, res, 400, { code: "SESSION_ID_REQUIRED" });
    return false;
  }
  const userId = resolveRequestUserId(req);
  const owned = getDb()
    .prepare("SELECT archived FROM sessions WHERE id = ? AND owner_user_id = ?")
    .get(sessionId, userId) as { archived: number } | undefined;
  if (!owned) {
    sendError(req, res, 404, { code: "SESSION_NOT_FOUND" });
    return false;
  }
  if (owned.archived && !options.allowArchived) {
    res.status(409).json({ error: "Archived session content is unavailable", code: "SESSION_ARCHIVED", retryable: false });
    return false;
  }
  if (!options.allowArchived && sessionResourceClosurePending(userId, sessionId)) {
    res.status(409).json({ error: "Session resource cleanup is pending; retry archive or restore", code: "SESSION_ARCHIVE_PENDING", retryable: false });
    return false;
  }
  return true;
}


/** Merge global-level rules: self-managed (product/rules) plus discovered global rules (all already filtered by enabled). */
export function globalRulesAll(): string[] {
  return buildGlobalRules();
}

export { cleanSessionTitle, SESSION_TITLE_MAX_LEN } from "../services/session-title";

/**
  * The error response envelope `{error, code, retryable}` — the frontend uses all three for differentiated hints.
 *
  * An engine error (the SDK's `EngineError`) carries `status`/`code`/`retryable` and is passed through as is;
  * `detail` is only human-facing body text, and branches always go by `code` (error codes are a closed catalogue).
  * `EngineNotRegisteredError` (this process has no engine credentials yet) has no status/code, so it answers
  * 503 + `ENGINE_NOT_REGISTERED`, avoiding a degeneration into a 500 with an empty code.
 */
export function errorResponse(res: Response, err: unknown, defaultStatus = 500) {
  if (err instanceof EngineNotRegisteredError) {
    res.status(503).json({ error: err.message, code: "ENGINE_NOT_REGISTERED", retryable: true });
    return;
  }
  const status = engineErrorHttpStatus(err, defaultStatus);
  const code = (err as { code?: string }).code || "";
  const retryable = (err as { retryable?: boolean }).retryable ?? false;
  const message = err instanceof Error ? err.message : String(err);
  res.status(status).json({ error: message, code, retryable });
}

/**
  * Legal domain of the write idempotency key (`request_id`): 1-128 visible ASCII characters.
 *
  * The new engine splices it into the source key (`rq-{request_id}`) for dedupe, so the key must be stable and in range:
  * a legal key from the frontend is used as is (retrying with the same key = a safe resend); a missing or out-of-range one gets a
  * **freshly generated** key on the spot — never `undefined`. The SDK's write interfaces are shaped as
  * `{request_id: newRequestId(), ...request}` ("default fill-in"): explicitly passing `undefined` overrides its default with
  * `undefined`, the field vanishes in JSON serialization, and the engine rejects it with `INVALID_ARGUMENT: request_id is required`
  * (measured). Nor is a derived fallback acceptable: two requests with different intents deriving the same key would
  * only be treated by the engine as the same replay.
 */
const REQUEST_ID_RE = /^[\x20-\x7e]{1,128}$/;

export function resolveRequestId(raw: unknown): string {
  if (typeof raw === "string" && REQUEST_ID_RE.test(raw)) return raw;
  return newRequestId();
}

/** The active workspace path belongs to its device; existence is checked through Device.files during scanning. */
export function resolveChatScanRoot(
  projectPath: string | null | undefined,
  workspaces: unknown,
  activeWorkspaceId: string | null | undefined,
): string | null {
  const active = (Array.isArray(workspaces) ? workspaces : []).find(item => item && typeof item === "object" && String(item.id || "") === String(activeWorkspaceId || ""));
  return typeof active?.path === "string" && active.path.trim() ? active.path.trim() : projectPath ?? null;
}

/** Resolve the matching device identity alongside the scan path, never a host-platform heuristic. */
export function resolveChatScanDevice(workspaces: unknown, activeWorkspaceId: string | null | undefined): string {
  const active = (Array.isArray(workspaces) ? workspaces : []).find(item => item && typeof item === "object" && String(item.id || "") === String(activeWorkspaceId || ""));
  return typeof active?.device_id === "string" ? active.device_id : typeof active?.device === "string" ? active.device : RESOURCE_SOURCE_DEVICE_ID;
}

/**
  * The scan root for session-level read paths is computed live.
 *
  * Same source as chat injection's resolveChatScanRoot: computed from the persisted working-directory snapshot plus the active directory,
  * removing the mismatch between the read surface and the injection surface. The input is the sessions row projection (workspaces is a JSON
  * string; corrupt values count as no working directories); during create, with no snapshot yet, it falls back to project_path.
 */
export function resolveSessionScanRoot(
  sessionRow: {
    project_path?: string | null;
    workspaces?: string | null;
    active_workspace_id?: string | null;
  } | null | undefined,
): string | null {
  if (!sessionRow) return null;
  let workspaces: unknown = null;
  if (typeof sessionRow.workspaces === "string" && sessionRow.workspaces) {
    try {
      workspaces = JSON.parse(sessionRow.workspaces);
    } catch {
      workspaces = null;
    }
  }
  return resolveChatScanRoot(
    sessionRow.project_path ?? null,
    workspaces,
    sessionRow.active_workspace_id ?? null,
  );
}

/**
  * Resolve agent_id: a non-empty value from the frontend is used (subagent observation/control),
  * otherwise the default main agent.
 *
  * The engine's session model is the (namespace, session_id, agent_id) triple — a subagent and its parent session
  * share session_id and are distinguished by agent_id. Main-session flows that pass no agent_id fall back to the default main agent.
 */
export function resolveAgentId(req: {
  body?: unknown;
  query?: unknown;
  get?: (name: string) => string | undefined;
}): string {
  const body = (req.body || {}) as Record<string, unknown>;
  const query = (req.query || {}) as Record<string, unknown>;
  const explicit = (body.agent_id || query.agent_id) as string | undefined;
  if (explicit && typeof explicit === "string") return explicit;
    // The main-agent fallback uses the request's account domain (the engine session triple includes agent_id, and without a domain suffix
    // the session would not be found); calls with no header fall back to the default user domain.
  const owner = req.get
    ? resolveRequestUserId(req as Parameters<typeof resolveRequestUserId>[0])
    : defaultUserId();
  return ownerDefaultAgentId(owner);
}

/** Dedupe by name (first wins), used to merge the global pool with same-named resources from the project scan. */
export function dedupByName<T extends { name: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (const it of items) {
    if (seen.has(it.name)) continue;
    seen.add(it.name);
    result.push(it);
  }
  return result;
}

/** A skill's location on a device: the intermediate shape of a new-engine skill list item (`{name, device, path}`). */
export interface ChatSkillItem {
  name: string;
  description: string;
  deviceId: string;
  path: string;
}

function toEngineSkillItem({ name, description, deviceId, path }: ChatSkillItem) {
  return { name, description, device: deviceId, path };
}

/** The product-side resource list: the intermediate shape before assembling the engine request config (deduped by name).
  * Subagents are already translated into the new engine's definition shape (`{name,label,description,system_prompt,tools,skills,budget,permission}`). */
export interface ChatResourceBundle {
  skills: ChatSkillItem[];
  mcps: EngineMcpConfig[];
  subagents: Array<Record<string, unknown>>;
}

function usesOnlyDirectHttpsWorkspaces(section?: EngineDevicesSection): boolean {
  if (!section?.workspaces.list.length) return false;
  return section.workspaces.list.every(({ device: id }) => {
    const device = section.devices.list.find(item => item.id === id);
    return id !== RESOURCE_SOURCE_DEVICE_ID && device?.type === "http" && /^https:\/\//i.test(device.base_url ?? "");
  });
}

/** Read globals on the product host and take one snapshot of the selected workspace for this send. */
export async function collectChatResources(
  projectPath: string | null | undefined,
  owner: string,
  deviceId = RESOURCE_SOURCE_DEVICE_ID,
  options?: { managedStdioOnly?: boolean; workspaceSection?: Promise<EngineDevicesSection> },
): Promise<ChatResourceBundle & { projectRules: string[] }> {
  const [project, globals] = await Promise.all([
    scanProjectResources(projectPath, deviceId, owner),
    Promise.resolve().then(() => ({ skills: buildGlobalNamedSkills(), mcps: buildGlobalMcps(options) })),
  ]);
  const namedProjectSkills = project.skills.flatMap((skill): ChatSkillItem[] => {
    if (typeof skill.description !== "string" || !skill.description.trim()) {
      console.warn(`[skills] skill '${skill.name}' has no usable description; skipped`);
      return [];
    }
    return [{ name: skill.name, description: skill.description, deviceId: skill.location.deviceId, path: skill.location.path }];
  });
  const skills = dedupByName([
    ...globals.skills.map(({ name, description, config }) => ({ name, description, deviceId: config.location.deviceId, path: config.location.path })),
    ...namedProjectSkills,
  ]);

  const browserLocked = browserMcpLocked();
  const projectMcps = (project.mcps as Array<Partial<EngineMcpConfig> & { name: string; config?: { command?: string; url?: string } }>)
    .map(({ config, ...m }): EngineMcpConfig => {
      const command = m.command || config?.command, url = m.url || config?.url;
      return { ...m, transport: m.transport || (url ? "http" : "stdio"), ...(command ? { command } : {}), ...(url ? { url } : {}) };
    })
    .filter(m => m.transport === "http" && Boolean(m.url) || m.transport === "stdio" && !options?.managedStdioOnly && Boolean(m.command))
    .filter(() => {
      if (currentEngineRequest()?.context?.connection.kind !== "manual_remote") return true;
      throw Object.assign(new Error("Project MCP execution is unavailable on the selected connection because it cannot bind to the workspace Device"), { status: 409, code: "DEVICE_MCP_EXECUTION_UNSUPPORTED", retryable: false });
    });
  const includeDesktopBuiltins = currentEngineRequest()?.context?.connection.kind !== "manual_remote"
    || !usesOnlyDirectHttpsWorkspaces(await options?.workspaceSection);
  const productTools = owner && includeDesktopBuiltins ? buildProductToolsMcp(owner) : undefined;
  const mcps = dedupByName([
    ...(productTools ? [productTools] : []),
    ...[...globals.mcps, ...projectMcps].filter(mcp => !browserLocked || !isBrowserMcpItem(mcp)),
  ]);
  const browserMcp = includeDesktopBuiltins ? buildDesktopBrowserMcp(owner) : null;
  if (browserMcp && !mcps.some(m => m.name === browserMcp.name)) mcps.push(browserMcp);

  const subagentResolver = createSubagentResourceResolver({
    skills: skills.map(s => ({ name: s.name, description: s.description, config: { location: { deviceId: s.deviceId, path: s.path } } })),
  });
  const subagents = dedupByName([
    ...buildGlobalSubagents(subagentResolver, owner),
    ...project.subagents.map(definition => toEnginePayload(definition, subagentResolver)),
  ]);
  return {
    skills, mcps, projectRules: project.rules,
    subagents: subagents.map(payload => ({
      ...toEngineSubagentItem(payload, skills),
      ...(payload.model_config ? { modelConfig: payload.model_config } : {}),
      ...(payload.model ? { modelId: payload.model } : {}),
      ...(payload.thinking_level !== undefined ? { thinkingLevel: payload.thinking_level } : {}),
    })),
  };
}

/**
  * Product subagent definition → a current-engine `subagents[]` item.
 *
  * Keys of the new engine definition: `{name, label, description, model, tools, system_prompt,
  * skills, budget, permission}`. `description` is required by the engine (CF-11: a purpose note for the
  * model, entering the definition list in the system slots) — all three product sources require it, so it is
  * passed through verbatim. Every remaining legacy key without a slot is simply not delivered:
  *   - The engine derives the child MCP list from the main agent's sources. A declared `mcps` selection (TL-38) is carried
  *     to request assembly, which narrows it against the session's final service list. Per-tool masking no longer exists
  *     (`disabled_tools` is removed, TL-37).
  * Both permission's preset reference and its name display name must be preserved for echo; the former is fully expanded by the engine
  * and the latter takes no part in permission computation. The engine checks the parent permission ceiling against the expanded and explicitly merged result, so preset cannot be forbidden by field name.
 */
function toEngineSubagentItem(
  payload: EngineSubagentPayload,
  skills: ChatSkillItem[],
): Record<string, unknown> {
  const name = String(payload.name || "");
  const item: Record<string, unknown> = {
    name,
    model_selection: payload.model_selection,
    label: String(payload.label || name),
    description: String(payload.description || name),
    system_prompt: String(payload.system_prompt || ""),
  };
  if (Array.isArray(payload.tools) && payload.tools.length) {
    item.tools = payload.tools.map(String);
  }
  if (payload.mcps !== undefined) item.mcps = payload.mcps.map(String);
  // Keep omitted skills distinct from an explicit selection until request assembly
  // knows the effective device list. An explicit [] stays empty.
  if (payload.skills !== undefined) {
    const byLocation = new Map(
      skills.map((skill) => [`${skill.deviceId}\u0000${skill.path}`, skill]),
    );
    const selectedSkills = payload.skills.flatMap((skill) => {
      const location = (skill as { location?: { deviceId?: string; path?: string } }).location;
      const selected = byLocation.get(`${location?.deviceId || ""}\u0000${location?.path || ""}`);
      return selected ? [selected] : [];
    });
    item.skills = selectedSkills.map(toEngineSkillItem);
  }

    // Budget keys the definition declares explicitly (same key names/units as the run config). Keys not written are
    // left empty here: assembly fills them in from the run config (see the subagent merge in buildEngineRequestConfig).
  const declared = declaredBudgetKeys(payload.limit_config);
  if (Object.keys(declared).length) item.budget = declared;

  if (payload.permission) item.permission = normalizeSubagentPermission(payload.permission);
  return item;
}

/** One stateless endpoint; callable credentials capture a persisted product/engine binding.
 * Catalogue/new-session assembly can discover schemas but cannot call tools. Engine-owned
 * flat _meta.session_id remains unchanged and is checked by desktop against the signed binding. */
function buildDesktopBrowserMcp(owner: string | undefined): EngineMcpConfig | null {
  if (!browserFeatureActive()) return null;
  const base = (process.env.ANYWHERE_DESKTOP_BROWSER_BRIDGE || "").replace(/\/+$/, "");
  if (!base || !process.env.ANYWHERE_DESKTOP_BROWSER_TOKEN) return null;
  const context = currentEngineRequest()?.context;
  const binding = context?.target.scope === "new_session" ? undefined : captureProductToolsScope(owner ?? "", context);
  return {
    name: "anywhere-browser",
    transport: "http",
    ...(context?.connection.kind === "manual_remote" ? { device: "local" } : {}),
    // Let the script's own 120s maximum settle before the transport budget expires.
    timeout_s: 150,
    url: `${base}/mcp`,
    // The credential text is stable for this account and binding. Assembly seals it once with `$enc`,
    // so the journal holds no plaintext while a restored Run still carries exactly this value.
    headers: { Authorization: browserOwnerCredential(owner ?? "", binding) },
  };
}


// ---------------------------------------------------------------------------
// Permission: product permission group → the new engine's permission section
// ---------------------------------------------------------------------------

/** The write-path baseline of the eight built-in permission groups. The authoritative full definition remains the engine preset table.
 *
  * An explicit paths.write.allow replaces rather than appends. This path table is not the complete preset and must not be used to
  * expand subagent permissions or as another authority for permission defaults; doing so would lose the ask/deny rules the preset carries.
  * The roles of the preset reference and the name display name follow engine PM-25/26/28. */
const BUILTIN_PRESET_WRITE_ALLOW: Record<string, string[]> = {
  readonly: ["{tmp}"],
  readonly_deny: ["{tmp}"],
  workspace_default: ["{workspace}", "{tmp}"],
  workspace_auto: ["{workspace}", "{tmp}"],
  full_ask: ["*"],
  full_auto: ["*"],
  full_access: ["*"],
  full_access_auto: ["*"],
};

/** The new engine's rule decision vocabulary (a closed set of three). */
const ENGINE_RULE_DECISIONS = new Set(["allow", "ask", "deny"]);

/** Current request rules use exactly tools/decision/agents/match/reason, preserving the match surface verbatim. */
function normalizeIncomingRules(raw: unknown): Array<Record<string, unknown>> {
  if (raw === undefined) return [];
  const invalid = (): never => { throw Object.assign(new Error("permission.rules accepts only the current tools/decision/agents/match/reason rules"), { status: 400, code: "INVALID_CONFIG", retryable: false }); };
  if (!Array.isArray(raw)) return invalid();
  return raw.map((item) => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return invalid();
    const rule = item as Record<string, unknown>;
    if (Object.keys(rule).some((key) => !["tools", "decision", "agents", "match", "reason"].includes(key))) invalid();
    if (typeof rule.tools !== "string" || !rule.tools || rule.tools !== "*" && rule.tools.includes("*")) invalid();
    if (typeof rule.decision !== "string" || !ENGINE_RULE_DECISIONS.has(rule.decision)) invalid();
    if (rule.agents !== undefined && (typeof rule.agents !== "string" || !rule.agents || rule.agents !== "*" && rule.agents.includes("*"))) invalid();
    if (rule.reason !== undefined && typeof rule.reason !== "string") invalid();
    if (rule.match !== undefined && (!rule.match || typeof rule.match !== "object" || Array.isArray(rule.match) || Object.entries(rule.match).some(([key, value]) => !key || typeof value !== "string"))) invalid();
    return structuredClone(rule);
  });
}

/** Current path schema only; legacy sandbox paths are not request inputs. */
function currentPermissionPaths(raw: unknown): { write?: { allow?: string[]; deny?: string[] }; read?: { deny?: string[] } } {
  const invalid = (): never => { throw Object.assign(new Error("permission.paths accepts only write.allow/write.deny/read.deny string arrays"), { status: 400, code: "INVALID_CONFIG", retryable: false }); };
  if (raw === undefined) return {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return invalid();
  for (const [axis, value] of Object.entries(raw)) {
    if (!["write", "read"].includes(axis) || !value || typeof value !== "object" || Array.isArray(value)) return invalid();
    for (const [side, paths] of Object.entries(value)) {
      if (!(axis === "write" ? ["allow", "deny"] : ["deny"]).includes(side) || !Array.isArray(paths) || paths.some((path) => typeof path !== "string")) invalid();
    }
  }
  return structuredClone(raw);
}

/**
  * Permission wiring contract (PM-25/26/28): the root permission supports a preset reference and a name display name.
 *
  * Groups the engine already defines use a preset reference; product custom-group mode uses name plus a complete
  * concrete permission, never an unknown preset standing in for a label. name is echoed verbatim and takes no part in permission computation; the two fields cannot substitute for each other.
  * Expanding the preset fully is the engine's job; explicit paths and rules keep their existing merge semantics; network capability is decided by the device.
 */
export function resolveEnginePermission(
  permission: unknown,
  directoryPermissions: Record<string, DeviceDirectoryPermissions> = {},
  requiredRules: Readonly<NonNullable<PermissionInput["rules"]>> = [],
): Record<string, unknown> {
  let presetName: string | null = null;
  let incoming: Record<string, unknown> | null = null;
  if (typeof permission === "string") {
    presetName = permission || null;
  } else if (permission && typeof permission === "object" && !Array.isArray(permission)) {
    incoming = permission as Record<string, unknown>;
    const preset = incoming.preset;
    if (typeof preset === "string" && preset.trim()) {
      presetName = preset;
    }
  }
  const invalid = (message: string): never => { throw Object.assign(new Error(`permission: ${message}`), { status: 400, code: "INVALID_CONFIG", retryable: false }); };
  if (permission !== undefined && permission !== null && typeof permission !== "string" && !incoming) invalid("must be a preset group name or the current permission object");
  if (incoming) {
    for (const key of Object.keys(incoming)) if (!["preset", "name", "paths", "device_paths", "rules", "description", "presence", "attitude", "reviewer"].includes(key)) invalid(`unsupported field ${key}`);
    if (incoming.name !== undefined && typeof incoming.name !== "string") invalid("name must be a string");
    if (incoming.preset !== undefined && (typeof incoming.preset !== "string" || !incoming.preset.trim())) invalid("preset must be a non-empty string");
    if (incoming.description !== undefined && (typeof incoming.description !== "string" || !incoming.description.trim())) invalid("description must be a non-empty string");
    if (incoming.presence !== undefined && !["attended", "unattended"].includes(String(incoming.presence))) invalid("presence is not a valid value");
    if (incoming.attitude !== undefined && !["cautious", "proceed", "ai_review"].includes(String(incoming.attitude))) invalid("attitude is not a valid value");
    if (incoming.reviewer !== undefined && incoming.reviewer !== null && (typeof incoming.reviewer !== "object" || Array.isArray(incoming.reviewer))) invalid("reviewer must be an object");
  }
  if (presetName && !Object.hasOwn(BUILTIN_PRESET_WRITE_ALLOW, presetName)) invalid(`preset is not defined: ${presetName}; use name plus a full permission structure for the product display name`);
  const paths = currentPermissionPaths(incoming?.paths);
    // Nothing written at all → the engine default is the same value (workspace_default); delivering it explicitly gives a clear
    // baseline when layering rules and path customization on top (rather than relying on the engine's implicit default).
  if (!presetName && !incoming) presetName = "workspace_default";

  const rules = [...normalizeIncomingRules(incoming?.rules), ...requiredRules];
  const writeDeny = [...new Set(paths.write?.deny ?? [])];
  const readDeny = [...new Set(paths.read?.deny ?? [])];
  const payload: Record<string, unknown> = {};
  const builtinAllow = presetName ? BUILTIN_PRESET_WRITE_ALLOW[presetName] : undefined;
  if (presetName && builtinAllow) {
    payload.preset = presetName;
    const writeAllow = paths.write?.allow;
    if (writeAllow || writeDeny.length || readDeny.length) {
      payload.paths = {
        ...(writeAllow
          ? { write: { allow: writeAllow, deny: writeDeny } }
          : { write: { deny: writeDeny } }),
        read: { deny: readDeny },
      };
            // Changing the baseline paths requires a description per the engine (otherwise INVALID_CONFIG).
      payload.description = `product permission group ${presetName} (with custom path extensions)`;
    }
  } else {
        // A structural config without a preset must be declared fully by the caller; the product does not guess default permissions.
    for (const field of ["presence", "attitude", "description"]) if (incoming?.[field] === undefined) invalid(`${field} is required when no preset is referenced`);
    if (!paths.write?.allow) invalid("paths.write.allow is required when no preset is referenced");
    payload.presence = incoming!.presence;
    payload.attitude = incoming!.attitude;
    payload.description = incoming!.description;
    payload.paths = {
      write: { allow: paths.write!.allow, deny: writeDeny },
      read: { deny: readDeny },
    };
  }
  if (incoming?.description !== undefined) payload.description = incoming.description;
  for (const key of ["name", "presence", "attitude", "reviewer"]) if (incoming && Object.hasOwn(incoming, key)) payload[key] = incoming[key];
  if (rules.length) payload.rules = rules;
  const devicePaths: Record<string, unknown> = Object.create(null);
  if (incoming?.device_paths !== undefined) {
    if (!incoming.device_paths || typeof incoming.device_paths !== "object" || Array.isArray(incoming.device_paths)) invalid("device_paths must be an object keyed by device id");
    for (const [deviceId, raw] of Object.entries(incoming.device_paths as Record<string, unknown>)) {
      const scope = currentPermissionPaths(raw);
      if (!deviceId || !scope.write?.allow || !scope.write.deny || !scope.read?.deny) invalid("device_paths requires complete write.allow, write.deny and read.deny for each device");
      devicePaths[deviceId] = scope;
    }
  }
  const choicePath = (choice: string): string => isPresetDirectory(choice) ? `{${choice}}` : choice;
  for (const [deviceId, selection] of Object.entries(directoryPermissions)) {
    if (!selection.write.length && !selection.deny.length) continue;
    const denied = selection.deny.map(choicePath);
    // Explicit request scopes keep their write ceiling; saved denials still tighten both axes.
    if (Object.hasOwn(devicePaths, deviceId)) {
      const scope = devicePaths[deviceId] as { write: { deny: string[] }; read: { deny: string[] } };
      scope.write.deny = [...new Set([...scope.write.deny, ...denied])];
      scope.read.deny = [...new Set([...scope.read.deny, ...denied])];
      continue;
    }
    devicePaths[deviceId] = {
      write: {
        allow: [...new Set([...(paths.write?.allow ?? builtinAllow ?? []), ...(paths.write?.allow ? [] : selection.write.map(choicePath))])],
        deny: [...new Set([...writeDeny, ...denied])],
      },
      read: { deny: [...new Set([...readDeny, ...denied])] },
    };
  }
  if (Object.keys(devicePaths).length) {
    payload.device_paths = devicePaths;
    payload.description = incoming?.description ?? `Product permission ${presetName ?? "custom"} with directory choices for each device`;
  }
  return payload;
}

// ---------------------------------------------------------------------------
// Working directories: the project/session working directories → the new engine's two legs (devices + workspaces)
// ---------------------------------------------------------------------------

/** A new-engine device entry (engine runtime info: connection and data root, DV-20). */
export interface EngineDeviceEntry {
  id: string;
  type: "local" | "http" | "ws";
  root?: string;
  base_url?: string;
  tls_ca_pem?: string;
  /** Expected Runtime identity for devices enrolled by the HTTPS installer. */
  device_id?: string;
  endpoint?: string;
  token?: { $enc: string };
  /** Conversation-scoped Agent script environment; never copied into workspace bindings or global device clients. */
  exec?: DeviceDefinition["exec"];
  name?: string;
  description?: string;
  /** `shell` and `shell_syntax` are deliberately absent here. The Shell is a fact of the Device that will run
    * the command, and its only authority is the paired Rust Device Ready (`shell` / `shell_syntax`, omitted by
    * the Device itself when it has no command host). The Engine reads them from that Ready and from the Device's
    * own capabilities receipt, never from this declaration — its device declaration carries only id, root and the
    * transport fields. The accept path does not start or wait for a Device to learn them, so it has no fact to
    * deliver and omits both rather than guessing from the product host (`$SHELL`, `process.platform`). */
}

/** A new-engine workspace entry (agent-facing: the object the model sees and switches, referencing a device). */
export interface EngineWorkspaceEntry {
  id: string;
  name?: string;
  path: string;
  device: string;
}

export interface EngineDevicesSection {
  devices: { list: EngineDeviceEntry[] };
  workspaces: { active: string; list: EngineWorkspaceEntry[] };
}

/** The two projections of working directories: the engine's two legs plus the bindings the product persists (one resolution, no duplicate DB reads). */
export interface EngineDevicesResult {
  section: EngineDevicesSection;
    /** The binding shared by the product DB and the scan root: id/device_id/type/name/path. */
  bindings: Array<Record<string, unknown>>;
}

/** Input shape of a working directory (from a project's project_workspaces or this request's override). */
export interface WorkspaceSpec {
  id?: string;
  name?: string;
  device_id?: string;
  path?: string;
}

function validationError(message: string, code = "VALIDATION_FAILED"): Error {
  return Object.assign(new Error(message), { status: 400, code, retryable: false });
}

/**
  * Working-directory list → the new engine's two legs (devices + workspaces).
 *
  * The engine-side model: a working directory is what the model faces, and the device is the implementation detail it references (one device
  * referenced by several directories is delivered once). Only **product-side** validation happens here (the device exists/is enabled/is
  * owned, the path is absolute on the device). It does not probe capabilities. The shared transport projection
  * carries HTTP(S) trust settings, sealed credentials and the imported WebSocket endpoint as appropriate.
  * Legacy SSH uses the connected product tunnel and retains its SSH type in the product binding.
  * Unsupported device types are rejected as `DEVICE_UNSUPPORTED`.
 */
function prepareEngineWorkspaces(
  specs: unknown,
  activeWorkspaceId: string,
  userId: string,
  options: { refuseUnavailable?: boolean } = {},
) {
  const items = Array.isArray(specs) ? specs : [];
  const workspaces: EngineWorkspaceEntry[] = [];
  const bindings: Array<Record<string, unknown>> = [];
  const selectedDevices = new Map<string, DeviceDetail>();
  const seenWorkspaces = new Set<string>();
  // Working directories are projected for one Engine connection. When the caller is writing a
  // selection (create, update), a device the session's Engine cannot reach is refused here, before
  // any transport work. A stored snapshot is projected as recorded so an existing session stays
  // usable; the Engine reports an unreachable device truthfully at run time.
  const connection = options.refuseUnavailable === true ? availabilityConnection() : undefined;
  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const spec = raw as WorkspaceSpec;
    const deviceId = String(spec.device_id || "").trim();
    if (!deviceId) continue;
    const workspacePath = String(spec.path || "").trim();
    if (!workspacePath) throw validationError("Working directory is missing its path");
    normalizeDeviceRoot(workspacePath);
    const name = typeof spec.name === "string" ? spec.name.trim() : "";
    const detail = selectedDevices.get(deviceId) ?? requireDeviceForEngine(deviceId, userId);
    selectedDevices.set(deviceId, detail);
    assertDeviceUsable(detail, connection);
    let workspaceId = String(spec.id || "").trim();
    if (!workspaceId) {
      workspaceId = `ws-${deviceId}`;
      let suffix = 2;
      while (seenWorkspaces.has(workspaceId)) workspaceId = `ws-${deviceId}-${suffix++}`;
    }
    if (seenWorkspaces.has(workspaceId)) throw validationError("Duplicate working directory ID");
    seenWorkspaces.add(workspaceId);
    workspaces.push({
      id: workspaceId,
      path: workspacePath,
      device: deviceId,
      ...(name ? { name } : {}),
    });
    bindings.push({
      id: workspaceId,
      name,
      device_id: deviceId,
      type: detail.type,
      path: workspacePath,
    });
  }
  if (activeWorkspaceId && !workspaces.some((item) => item.id === activeWorkspaceId)) {
    throw validationError(`The current working directory '${activeWorkspaceId}' is not in the working directory list`);
  }
  const active = activeWorkspaceId || workspaces[0]?.id || "";
  // Check all HTTP settings before an invalid later workspace can trigger any transport work.
  const projections = [...selectedDevices.values()].map(detail => {
    if (detail.type === "http") return { detail, project: prepareHttpDeviceDefinition(detail, true) };
    if (detail.type === "local" || detail.type === "ssh" || detail.type === "ws") {
      return { detail, project: () => toDeviceDefinition(detail) };
    }
    throw validationError(`Device '${detail.device_id}' has type '${detail.type}', which has no engine counterpart`, "DEVICE_UNSUPPORTED");
  });
  return {
    active,
    bindings,
    deviceIds: [...selectedDevices.keys()],
    async project(): Promise<EngineDevicesSection> {
      const devices = await Promise.all(projections.map(async ({ detail, project }) => Object.assign(await project(), {
        ...(detail.name ? { name: detail.name } : {}),
        ...(detail.description ? { description: detail.description } : {}),
      })));
      for (const device of devices) assertDeviceDefinitionCurrent(device);
      return { devices: { list: devices }, workspaces: { active, list: workspaces } };
    },
  };
}

export async function buildEngineWorkspaces(
  specs: unknown, activeWorkspaceId: string, userId: string, options: { refuseUnavailable?: boolean } = {},
): Promise<EngineDevicesResult> {
  const prepared = prepareEngineWorkspaces(specs, activeWorkspaceId, userId, options);
  return { section: await prepared.project(), bindings: prepared.bindings };
}

/** The Engine connection this request projects devices for; absent only outside a request scope (tests, startup). */
function availabilityConnection(): AvailabilityConnection | undefined {
  const connection = currentEngineRequest()?.context?.connection;
  if (!connection) return undefined;
  return {
    connection_id: connection.connection_id, kind: connection.kind, endpoint: connection.endpoint, product_id: connection.product_id,
    local_device_allowed: connection.local_device_allowed,
  };
}

/**
 * Refuse a working directory whose device does not exist for the session's Engine.
 *
 * An Engine only knows a host device (the local machine) through the channel the product opens for it. When the
 * user has not connected this computer to that Engine, no channel exists and the Engine never registered the
 * device: it has no address there. The same holds for a WebSocket device issued by another Engine's product.
 * Such a device is therefore reported exactly like a deleted one, not as a permission problem.
 */
function assertDeviceUsable(detail: DeviceDetail, connection: AvailabilityConnection | undefined): void {
  if (!connection || deviceAvailability(detail, connection).available) return;
  throw deviceNotAvailable();
}

/** The working-directory snapshot persisted on the session row (JSON column): a corrupt or non-array value counts as "no working directories". */
function parseSessionWorkspaces(raw: string | null | undefined): Array<Record<string, unknown>> {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed as Array<Record<string, unknown>> : [];
  } catch {
    return [];
  }
}

/**
  * Resolve this turn's working directories: the request body's override wins, otherwise fall back to the session's persisted snapshot
  * (the user's choice persisted by the last create / chat).
 *
  * Why this is a separate step rather than part of assembly: assembling the config needs the engine transport public key (a network round trip), scans
  * resources and seals secrets — steps with external dependencies that are slow and can fail; whereas "does this turn have usable working
  * directories" is a pure product-side fact. Putting that check after assembly would make a request that is **bound to be rejected** run the whole
  * assembly first: once assembly stalls, this check that should have returned at once never comes back, the HTTP request hangs,
  * and the user sees "clicking send does nothing".
 */
export function prepareRequestWorkspaces(params: {
  userId: string;
  workspaces?: unknown;
  activeWorkspaceId?: unknown;
  sessionRow?: { workspaces?: string | null; active_workspace_id?: string | null } | null;
}) {
  const fromSnapshot = !Array.isArray(params.workspaces);
  const specs = fromSnapshot
    ? parseSessionWorkspaces(params.sessionRow?.workspaces)
    : params.workspaces;
  const active = typeof params.activeWorkspaceId === "string"
    ? params.activeWorkspaceId
    : params.sessionRow?.active_workspace_id ?? "";
  // Only an explicit selection is validated. A stored snapshot keeps working so the session remains openable.
  return prepareEngineWorkspaces(specs, active, params.userId, { refuseUnavailable: !fromSnapshot });
}

export async function resolveRequestWorkspaces(params: Parameters<typeof prepareRequestWorkspaces>[0]): Promise<EngineDevicesResult> {
  const prepared = prepareRequestWorkspaces(params);
  return { section: await prepared.project(), bindings: prepared.bindings };
}

// ---------------------------------------------------------------------------
// Request config assembly: product-side config → the new engine's 13 top-level keys
// ---------------------------------------------------------------------------

/** Model request-body fields the engine writes itself (extra_body must not override them). */
const ENGINE_BODY_KEYS = new Set([
  "model", "messages", "input", "system", "instructions", "stream", "stream_options",
  "tools", "temperature", "max_tokens", "max_completion_tokens", "max_output_tokens", "client_metadata", "prompt_cache_key",
]);

/** Product provider type + API shape → the new engine's protocol name (a closed set of three). */
function modelProtocol(providerType: string, apiFormat: string): string {
  if (apiFormat === "responses") return "openai-responses";
  return providerType === "anthropic" ? "anthropic-messages" : "openai-chat";
}

export interface EngineConfigInput {
    /** Product main agent id (goes into `agent_name`: the agent definition name). */
  agentName: string;
    /** Product main agent display name (goes into `agent_label`). */
  agentLabel: string;
    /** Product main agent system prompt. */
  systemPrompt: string;
    /** Product DB model config (the buildModelConfigFromModelId output) — the new engine needs a model on every message. */
  modelConfig: Record<string, unknown> | null;
  subagentModelConfigs?: readonly Record<string, unknown>[];
    /** Product main agent context_config (trigger_ratio and other context tiers).
      * The type is already an object: callers must have parsed the DB's JSON text (readAgentRunSettings). */
  contextConfig?: Record<string, unknown> | null;
    /** Product main agent limit_config (max_iters → budget.max_steps, max_wall_s → budget.max_wall_s).
      * Same as above: an object, not the DB's JSON text. */
  limitConfig?: Record<string, unknown> | null;
    /** Product tool whitelist (NULL = inherit everything). */
  toolIds?: string[] | null;
    /** The product-side resource list (the collectChatResources output). */
  resources?: ChatResourceBundle;
    /** Product hook config (the buildEngineHookConfig output). */
  hooks?: unknown;
    /** Product-side permission input (a group name / the full shape). */
  permission?: unknown;
  /** Server-owned rules to layer over the caller's permission choice. */
  requiredPermissionRules?: Readonly<NonNullable<PermissionInput["rules"]>>;
    /** AI approval uses this turn's selected model with tier array index 0, assembled at the product data boundary. */
  reviewerModelConfig?: Record<string, unknown> | null;
  /** Identity owning the device directory selections (never inferred from a global default). */
  userId?: string;
  devices?: EngineDevicesSection;
  projectRules?: string[];
  globalRules?: string[];
}

export async function includeResourceDevices(input: Pick<EngineConfigInput, "devices" | "resources" | "userId">) {
  let workspaceSection = input.devices;
  // A skill source needs a Device, not a second workspace. A remote Engine can
  // only reach this computer through its independently authorized WS channel.
  const connection = availabilityConnection();
  if (connection
    && workspaceSection?.workspaces.list.length && input.userId
    && input.resources?.skills.some(skill => skill.deviceId === RESOURCE_SOURCE_DEVICE_ID)
    && !workspaceSection.devices.list.some(device => device.id === RESOURCE_SOURCE_DEVICE_ID)) {
    const detail = requireDeviceForEngine(RESOURCE_SOURCE_DEVICE_ID, input.userId);
    if (deviceAvailability(detail, connection).available) {
      const source = await toDeviceDefinition(detail);
      workspaceSection = { ...workspaceSection, devices: { list: [...workspaceSection.devices.list, source] } };
    }
  }
  // MCP placement is a fixed producer declaration. Never infer it from a URL or active workspace.
  for (const mcp of input.resources?.mcps ?? []) {
    if (mcp.device === undefined) continue;
    if (mcp.transport !== "http" || typeof mcp.device !== "string" || !mcp.device.trim()) {
      throw validationError("MCP device must be a non-empty HTTP device reference", "INVALID_CONFIG");
    }
    if (workspaceSection?.devices.list.some(device => device.id === mcp.device)) continue;
    if (!input.userId) throw validationError("MCP device requires an authorized product owner", "INVALID_CONFIG");
    const definition = await toDeviceDefinition(requireDeviceForEngine(mcp.device, input.userId));
    workspaceSection = { devices: { list: [...(workspaceSection?.devices.list ?? []), definition] },
      workspaces: workspaceSection?.workspaces ?? { active: "", list: [] } };
  }
  return workspaceSection;
}

/**
  * Assemble the complete configuration from product settings and resources.
 *
  * Three hard constraints, each with exactly one landing point in the implementation:
  *   1. `submitSessionInput` receives the complete configuration assembled here (CF-01).
  *   2. a model key can only be `$enc` (CF-17): `model.api_key` is sealed through `sealSecret`, and so are
  *      device tokens;
  *   3. the system prompt is the only landing point for product instructions (there is no separate "product instruction" section): global rules,
  *      Project rules and runtime notes are spliced into `system_prompt` here.
 */
export async function buildEngineRequestConfig(
  input: EngineConfigInput,
): Promise<Record<string, unknown>> {
  const workspaceSection = await includeResourceDevices(input);
  const deviceIds = new Set((workspaceSection?.devices.list ?? []).map((device) => device.id));
  const directoryPermissions = input.userId
    ? Object.fromEntries([...deviceIds].map(id => [id, loadDeviceDirectoryPermissions(input.userId!, id)]))
    : {};
  const resources = input.resources;
  const permission = resolveEnginePermission(input.permission, directoryPermissions, input.requiredPermissionRules);
  for (const deviceId of Object.keys(permission.device_paths ?? {})) {
    if (!deviceIds.has(deviceId)) throw Object.assign(new Error(`permission.device_paths.${deviceId} must reference a configured device`), { status: 400, code: "INVALID_CONFIG", retryable: false });
  }
  const maxRetries = runtimeMaxRetries(input.limitConfig?.max_retries);
  const modelTimeout = runtimeModelTimeout(input.limitConfig?.model_timeout_s);
  const modelOutputIdleTimeout = runtimeModelOutputIdleTimeout(input.limitConfig?.model_output_idle_timeout_s);
  if (permission.attitude === "ai_review") {
    permission.reviewer = {
      model: toEngineReviewerModel(
        await toEngineModel(input.reviewerModelConfig ?? null, maxRetries, modelTimeout, modelOutputIdleTimeout),
      ),
      timeout_s: 120,
    };
  }
  const config: Record<string, unknown> = {
    agent_name: input.agentName,
    agent_label: input.agentLabel,
    system_prompt: composeSystemPrompt(input.systemPrompt, input.globalRules, input.projectRules),
    model: await toEngineModel(input.modelConfig, maxRetries, modelTimeout, modelOutputIdleTimeout),
    context: toEngineContext(input.modelConfig, input.contextConfig),
    max_running_subagents: runtimeMaxRunningSubagents(input.limitConfig?.max_running_subagents),
    permission,
  };
  if (input.subagentModelConfigs) {
    config.subagent_catalogue = await Promise.all(input.subagentModelConfigs.map(async (candidate) => {
      const model = await toEngineModel(candidate, maxRetries, modelTimeout, modelOutputIdleTimeout);
      if (typeof candidate.context_size === "number") model.context_window_tokens = candidate.context_size;
      if (typeof candidate.usage_notes === "string") model.description = candidate.usage_notes;
      return model;
    }));
  }
    // The budget section is always present: `max_wall_s` falls back on the product side (24h by default), see toEngineBudget.
    // It is also the source of the subagent run config — "run limits" are system-level and do not only govern the main agent.
  const runLimits = toEngineBudget(input.limitConfig);
  config.budget = runLimits;
    // Tool whitelist: NULL (unconfigured) = inherit every engine tool, so the key is not delivered.
    // An explicit empty array meant "clear every tool" in the old engine, while in the new engine `[]` means "all" — opposite
    // semantics, so an explicit empty also counts as "not delivered" (better to grant more tools than the reverse).
  const toolIds = (input.toolIds ?? []).map(String).filter(Boolean);
  if (toolIds.length) config.tools = toolIds;
  if (resources) {
    const skills = resources.skills.filter(skill => {
      if (deviceIds.has(skill.deviceId)) return true;
      if (deviceIds.size > 0) {
        console.warn(`[config] skill '${skill.name}' lives on device '${skill.deviceId}', which is not in this device list; skipped`);
      }
      return false;
    }).map(toEngineSkillItem);
    if (skills.length) config.skills = skills;
    const mcps = await toEngineMcps(resources.mcps);
    if (mcps.length) config.mcps = mcps;
    // The names the engine actually holds for this session; a subagent may only select among these (TL-38).
    const sessionMcpNames: string[] = mcps.map((mcp) => String(mcp.name));
    // CF-11: explicitly declared subagent limits win over the parent turn's limits.
    if (resources.subagents.length) {
      config.subagents = await Promise.all(resources.subagents.map(async ({ modelConfig, modelId, thinkingLevel, skills: childSkills, mcps: declaredMcps, ...item }) => {
        let selectedModel = modelConfig as Record<string, unknown> | undefined;
        // The Markdown `model` reference is `型号:档位`; it names a model the way a person reads it and is resolved
        // against the owner's catalogue here, at request assembly. Only the resolved identity reaches the engine (CF-23).
        const declaration = readModelDeclaration(modelId, thinkingLevel);
        if (declaration.kind !== "inheritModel" || declaration.tier) {
          if (!input.userId) {
            throw validationError(`Subagent "${String(item.name)}" requires a model from the owner's catalogue`, "INVALID_CONFIG");
          }
          const owner = input.userId;
          // An older tier-less spelling takes the tier from the main agent, so the pair can only be checked once
          // that tier is known: an unusable pair is a configuration problem, not an unknown model.
          const inheritTier = declaration.kind === "inheritTier" || (declaration.kind === "inheritModel" && !!declaration.tier);
          const modelHalf = declaration.kind === "inheritModel" ? String(input.modelConfig?.model ?? "") : declaration.reference;
          const parentTier = declaration.kind === "inheritModel" ? declaration.tier
            : typeof thinkingLevel === "string" && thinkingLevel !== "$inherit" ? thinkingLevel : input.modelConfig?.thinking_level;
          try {
            let resolved: SubagentModelSelection;
            if (declaration.kind === "fixed") {
              resolved = resolveSubagentModelReference(declaration.reference, owner);
            } else if (declaration.kind === "inheritTier") {
              if (typeof parentTier !== "string" || !parentTier) {
                throw validationError(`Subagent "${String(item.name)}" requires an effective parent thinking tier to inherit`, "MODEL_CONFIG_INVALID");
              }
              const named = resolveSubagentModelName(declaration.reference, owner);
              resolved = resolveSubagentModelReference(formatSubagentModelReference(named.model_id, parentTier), owner);
            } else if (declaration.kind === "inheritModel") {
              // A tier alone (the retired field's other spelling): the main agent's model at that tier. The main model
              // is named by its model name, the one spelling a definition may use.
              resolved = resolveSubagentModelReference(formatSubagentModelReference(modelHalf, parentTier as string), owner);
            } else {
              throw Object.assign(
                new Error(`Subagent "${String(item.name)}": model "${declaration.reference}" must be written as 型号:档位; there is no default thinking tier`),
                { status: 400, code: "INVALID_ARGUMENT", retryable: false },
              );
            }
            selectedModel = buildModelConfigFromModelId(resolved.model_id, resolved.thinking, getDb(), owner) ?? undefined;
          } catch (error) {
            if (error instanceof SubagentModelReferenceError) {
              // The model is named in the definition, so "no such model" is the author's mistake (MODEL_NOT_FOUND);
              // a tier that came from elsewhere (the main agent's) and does not fit is a configuration problem.
              throw Object.assign(new Error(`Subagent "${String(item.name)}": ${(error as Error).message}`), {
                status: error.status, code: inheritTier ? "MODEL_CONFIG_INVALID" : error.code, retryable: false,
              });
            }
            throw error;
          }
          if (!selectedModel) {
            throw Object.assign(new Error(`The model configured for subagent "${String(item.name)}" is missing or its provider is disabled`), {
              status: 409, code: "MODEL_NOT_FOUND", retryable: false,
            });
          }
        }
        return {
          ...item,
          ...subagentMcpSelection(declaredMcps, sessionMcpNames),
          ...(item.context && typeof item.context === "object" && !Array.isArray(item.context)
            ? { context: effectiveRuntimeContextFragment(item.context as Record<string, unknown>) } : {}),
          // The engine reads only the child definition's skill list (SW-06).
          skills: Array.isArray(childSkills)
            ? childSkills.filter(skill => deviceIds.has(String((skill as { device?: unknown }).device)))
            : skills,
          ...(selectedModel ? { model: await toEngineModel(selectedModel, maxRetries, modelTimeout, modelOutputIdleTimeout) } : {}),
          budget: { ...runLimits, ...(item.budget as Record<string, number> | undefined) },
        };
      }));
    }
  }
  if (input.hooks) config.hooks = input.hooks;
    // The device and working-directory legs are **delivered together**, even when both lists are empty.
  //
    // The distinction lives on the engine side: "no legs" = this runtime needs no devices (the generic case);
    // "legs present but the list is empty" = the product requires this turn to work inside working directories yet has no usable
    // location → file and command tools are rejected outright. Previously an empty list was simply not delivered, which disguised
    // "working directory missing" as "no devices needed" and the run completed as usual.
  if (workspaceSection) {
    for (const device of workspaceSection.devices.list) assertDeviceDefinitionCurrent(device);
    config.devices = workspaceSection.devices;
    config.workspaces = workspaceSection.workspaces;
  }
  return config;
}

/**
  * A subagent's MCP service selection (TL-38), computed against the services the engine holds for this session.
  *
  * The engine has no exclusion syntax: a service enters an agent whole or not at all, and every name a subagent
  * selects must exist in the session's `mcps`. So "inherit everything except the product service" is an explicit
  * array the product computes here:
  *   - undeclared selection → every session service except the product MCP;
  *   - declared selection   → exactly the declared services that exist in this session, minus the product MCP.
  *
  * The product MCP belongs to session mains only (its server refuses non-main callers), so it is never handed to a
  * subagent — not even when a definition names it, which would only yield a service whose every call fails.
  */
function subagentMcpSelection(declared: unknown, sessionMcpNames: readonly string[]): { mcps: string[] } {
  const available = sessionMcpNames.filter((name) => name !== PRODUCT_TOOLS_MCP_NAME);
  if (!Array.isArray(declared)) return { mcps: available };
  const existing = new Set(available);
  return { mcps: [...new Set(declared.map(String))].filter((name) => existing.has(name)) };
}

/** Sections of the session system prompt: the persona plus rule blocks (rules are delimited with XML so the model can mechanically tell
  *  whose rule each block is; the engine then wraps the whole thing in `<\user-defined-system-prompt>`).
 *
  * Sections joined in order with blank lines == the `system_prompt` delivered to the engine — the read surface uses the same split and
  * does not keep a second assembly. The new engine's request config has no separate `rules` section: rules are spliced in here.
 */
export function composeSystemPromptSections(
  systemPrompt: string,
  globalRules?: string[],
  projectRules?: string[],
): Array<{ id: string; title: string; content: string }> {
  const sections: Array<{ id: string; title: string; content: string }> = [];
  const base = systemPrompt.trim();
  if (base) sections.push({ id: "persona", title: "Custom prompt", content: base });
  const render = (id: string, title: string, rules?: string[]): void => {
    const items = (rules ?? []).map((rule) => String(rule).trim()).filter(Boolean);
    if (!items.length) return;
    const body = items.map((rule) => `- ${rule}`).join("\n");
        // The tag shape matches the engine's own envelope: a literal backslash (the injection-safe escape form).
    sections.push({ id, title, content: `<\\${id}>\n${body}\n<\\/${id}>` });
  };
  render("global-rules", "Global rules (apply to every session)", globalRules);
  render("project-rules", "Project rules (current working directory)", projectRules);
  return sections;
}

/** The full session system prompt text (sections joined in order with blank lines). */
export function composeSystemPrompt(
  systemPrompt: string,
  globalRules?: string[],
  projectRules?: string[],
): string {
  return composeSystemPromptSections(systemPrompt, globalRules, projectRules)
    .map((section) => section.content)
    .join("\n\n");
}

/** Product DB model config → the new engine's `model` section. */
async function toEngineModel(
  modelConfig: Record<string, unknown> | null,
  maxRetries?: number,
  modelTimeout?: number,
  modelOutputIdleTimeout?: number,
): Promise<Record<string, unknown>> {
  const name = typeof modelConfig?.model === "string" ? modelConfig.model.trim() : "";
  if (!modelConfig || !name) {
    throw Object.assign(new Error("No usable model configuration: pick a model before sending"), {
      status: 409,
      code: "MODEL_CONFIG_REQUIRED",
      retryable: false,
    });
  }
  const apiKey = typeof modelConfig.api_key === "string" ? modelConfig.api_key.trim() : "";
  if (!apiKey) {
    throw Object.assign(new Error("The model has no API key: fill one in on the provider settings"), {
      status: 409,
      code: "MODEL_CONFIG_REQUIRED",
      retryable: false,
    });
  }
  const model: Record<string, unknown> = {
    name,
    ...(typeof modelConfig.id === "string" ? { id: modelConfig.id } : {}),
    provider: modelProtocol(
      String(modelConfig.provider || "openai"),
      modelConfig.api_format === "responses" ? "responses" : "chat",
    ),
    api_key: await sealSecret(apiKey),
    // Product runtime policy supplies every model; resource-level values are never used.
    ...(maxRetries !== undefined ? { max_retries: maxRetries } : {}),
    ...(modelTimeout !== undefined ? { timeout_s: modelTimeout } : {}),
    ...(modelOutputIdleTimeout !== undefined ? { output_idle_timeout_s: modelOutputIdleTimeout } : {}),
        // The raw thinking-tier name: the engine does not interpret it and the snapshot passes it back for the frontend to echo the tier
    ...(typeof modelConfig.thinking_level === "string" && modelConfig.thinking_level
      ? { thinking_level: modelConfig.thinking_level }
      : {}),
  };
  if (typeof modelConfig.base_url === "string" && modelConfig.base_url) {
    model.base_url = modelConfig.base_url;
  }
  if (model.provider === "openai-responses" && typeof modelConfig.supports_custom_tools === "boolean") {
    model.supports_custom_tools = modelConfig.supports_custom_tools;
  }
  if (Array.isArray(modelConfig.input_types)) {
    model.input_types = modelConfig.input_types.map(String);
  }
    // Sampling parameters: the old `parameters` section maps onto only temperature / max_tokens in the new engine,
    // and everything else (thinking tier and the like) goes into extra_body — the only passthrough — without overriding fields the engine writes itself.
  const parameters = modelConfig.parameters && typeof modelConfig.parameters === "object"
    ? modelConfig.parameters as Record<string, unknown>
    : {};
  const extraBody = modelConfig.extra_body && typeof modelConfig.extra_body === "object"
    ? { ...(modelConfig.extra_body as Record<string, unknown>) }
    : {};
  for (const [key, value] of Object.entries(parameters)) {
    if (value === undefined || value === null) continue;
    if (key === "temperature" && typeof value === "number") {
      model.temperature = value;
    } else if (key === "max_tokens" && typeof value === "number") {
      model.max_tokens = value;
    } else if (ENGINE_BODY_KEYS.has(key)) {
      console.warn(`[config] model parameter '${key}' is a request-body field the engine writes itself; skipped`);
    } else if (value !== undefined && value !== null) {
      extraBody[key] = value;
    }
  }
  if (Object.keys(extraBody).length) model.extra_body = extraBody;
  if (modelConfig.extra_headers && typeof modelConfig.extra_headers === "object") {
    const headers: Record<string, unknown> = {};
    for (const [name, value] of Object.entries(modelConfig.extra_headers as Record<string, unknown>)) {
      headers[name] = typeof value === "object" && value !== null && "secret" in value
        ? await sealSecret(String((value as { secret: string }).secret)) : value;
    }
    model.extra_headers = headers;
  }
  if (modelConfig.response_header_forwarding && typeof modelConfig.response_header_forwarding === "object") {
    model.response_header_forwarding = { ...(modelConfig.response_header_forwarding as Record<string, string>) };
  }
  // Same-generation adapter side channel (NON-wire): carry the authoritative level declaration from the product
  // config onto this legacy model object, keyed by identity in a WeakMap. `model` gains no property, so the legacy
  // wire the engine receives and every toEqual/snapshot on it are unchanged; only toNextInputConfig reads it.
  registerNextLevels(model, modelConfig);
  return model;
}

/** `extra_body` keys the engine's reviewer parser accepts (RV-01/RV-04: passive sampling options only). Anything else rejects the whole model. */
const REVIEWER_PASSIVE_KEYS = ["top_p", "top_k", "seed", "reasoning_effort"] as const;

/** Thinking-effort keys a product thinking tier may write into `extra_body`, and the value shape each one carries. */
const REVIEWER_EFFORT_KEYS = ["reasoning_effort", "reasoning.effort", "reasoning", "thinking"] as const;

/** The reasoning-effort levels the engine's reviewer whitelist accepts. */
const REVIEWER_EFFORT_LEVELS = new Set(["minimal", "low", "medium", "high"]);

/**
 * Whether one `extra_body` entry survives the engine's reviewer parser. Mirrors `EffectiveModel::parse_reviewer`
 * exactly (the whitelist is typed, not merely named): `top_p` / `top_k` / `seed` must be numbers and `reasoning_effort`
 * one of four strings — any other key or value makes the engine reject the whole reviewer model.
 */
function reviewerPassiveEntry(key: string, value: unknown): boolean {
  if (key === "reasoning_effort") return typeof value === "string" && REVIEWER_EFFORT_LEVELS.has(value);
  return (REVIEWER_PASSIVE_KEYS as readonly string[]).includes(key) && typeof value === "number" && Number.isFinite(value);
}

/**
 * Narrow one already-assembled engine model to what the engine accepts for the AI reviewer.
 *
 * RV-01 says `permission.reviewer.model` is "shaped like `model`", but the engine's reviewer parser is strictly narrower than
 * the main model's: it rejects the **whole model** unless every `extra_body` entry is one of `top_p` / `top_k` / `seed` (a
 * number) or `reasoning_effort` (one of four strings), and `thinking_level` has no reviewer slot either. Nothing validates
 * this at intake — it fails only when the first approval is reviewed, long after the config was accepted.
 *
 * The main model legitimately carries both: a thinking tier transcribes its effort into something like `reasoning.effort`
 * (or `thinking`), and definitions often carry provider extras. Reusing that object verbatim as the reviewer therefore made
 * every AI approval end "审查模型不可用" while the chat itself worked.
 *
 * Only the reviewer's copy is narrowed; the main model keeps its `thinking_level` and full `extra_body` untouched.
 * - a thinking effort the whitelist can express (`minimal|low|medium|high`) is carried over as `reasoning_effort`, so the
 *   reviewer still runs at the tier the product selected (tier index 0, the cheapest);
 * - every other `extra_body` entry is dropped, thinking-related or not: a reviewer that runs without an extra beats one the
 *   engine refuses. The reviewer is a single bounded judgement, so provider-specific knobs buy nothing here.
 */
export function toEngineReviewerModel(
  model: Record<string, unknown>,
): Record<string, unknown> {
  const { thinking_level: _thinkingLevel, supports_custom_tools: _customTools, extra_body: extraBody, ...rest } = model;
  const source = extraBody && typeof extraBody === "object" && !Array.isArray(extraBody)
    ? extraBody as Record<string, unknown> : {};
  const passive = Object.fromEntries(Object.entries(source)
    .filter(([key, value]) => reviewerPassiveEntry(key, value)));
  const effort = REVIEWER_EFFORT_KEYS.flatMap((key) => {
    const value = source[key];
    const level = typeof value === "string" ? value
      : value && typeof value === "object" && !Array.isArray(value)
        && typeof (value as Record<string, unknown>).effort === "string" ? (value as { effort: string }).effort : null;
    return REVIEWER_EFFORT_LEVELS.has(level ?? "") ? [level] : [];
  }).find((level) => level !== null);
  if (effort) passive.reasoning_effort = effort;
  return { ...rest, ...(Object.keys(passive).length ? { extra_body: passive } : {}) };
}

/** Product model config + main agent context_config → the new engine's `context` section. */
function toEngineContext(
  modelConfig: Record<string, unknown> | null,
  contextConfig: Record<string, unknown> | null | undefined,
): Record<string, unknown> {
  const context: Record<string, unknown> = {};
  const window = Number(modelConfig?.context_size);
  if (Number.isFinite(window) && window > 0) context.window = Math.trunc(window);
    // The parameter type is already an object: the column's JSON text must be parsed at the assembly entry point (readAgentRunSettings);
    // passing a string here counts as "not configured" and the whole block is silently lost.
  const source = effectiveRuntimeContext(contextConfig);
  for (const key of ["trigger_ratio", "reserve_ratio", "tool_result_limit", "user_message_limit"]) {
    const value = source[key];
    if (value !== undefined && value !== null) context[key] = value;
  }
  return context;
}

/** Product runtime defaults and explicit disabled budgets are resolved before wire translation. */

/** The budget terms the engine recognizes inside the product's `limit_config`; only keys with an explicit legal value are translated.
 *
  * Key names follow the engine contract: the old `max_iters` is `max_steps`; `max_wall_s` has the same name and unit
  * (seconds, total wall-clock from each run's start). Main agent and subagents share this parsing —
  * run limits have exactly one definition in the product, and the only difference is who declared it (see toEngineBudget /
  * the subagent merge in buildEngineRequestConfig).
 */
/** Budget sources: the main agent's `agents.limit_config` (the parsed object) or a subagent definition's
  * `limit_config`. It declares only the two keys actually read — both `Record<string, unknown>` and
  * `EngineLimitConfig` satisfy it, while JSON text (a string) fails at compile time. */
type BudgetSource = { max_iters?: unknown; max_wall_s?: unknown } | null | undefined;

function declaredBudgetKeys(
  limitConfig: BudgetSource,
): { max_steps?: number; max_wall_s?: number } {
  const source = limitConfig ?? {};
  const declared: { max_steps?: number; max_wall_s?: number } = {};
  const maxSteps = Number(source.max_iters);
  if (Number.isFinite(maxSteps) && maxSteps > 0) declared.max_steps = Math.trunc(maxSteps);
  const maxWall = Number(source.max_wall_s);
  if (Number.isFinite(maxWall) && maxWall > 0) declared.max_wall_s = Math.trunc(maxWall);
  return declared;
}

/** Translate effective product limits; explicit null is preserved as disabled. */
function toEngineBudget(limitConfig: BudgetSource): Record<string, number | null> {
  const effective = effectiveRuntimeLimits(limitConfig ?? {});
  return { max_steps: effective.max_iters, max_wall_s: effective.max_wall_s };
}

/** Product MCP list → the new engine's `mcps` section (`{name, transport, url|command, auth?, env?}`). */
async function toEngineMcps(
  mcps: EngineMcpConfig[],
): Promise<Array<Record<string, unknown>>> {
  const result: Array<Record<string, unknown>> = [];
  for (const mcp of dedupByName(mcps)) {
    const entry: Record<string, unknown> = { name: mcp.name, transport: mcp.transport };
    if (mcp.transport === "http") {
      if (!mcp.url) continue;
      entry.url = mcp.url;
      if (mcp.device !== undefined) entry.device = mcp.device;
      if (mcp.timeout_s !== undefined) {
        if (!Number.isFinite(mcp.timeout_s) || mcp.timeout_s <= 0 || mcp.timeout_s > 300) throw new Error("MCP HTTP timeout_s 必须为 (0, 300] 内的有限秒数");
        entry.timeout_s = mcp.timeout_s;
      }
    } else {
      if (!mcp.command) continue;
            // The new engine's stdio command is an array (command plus arguments); the old shape had separate command and args.
      entry.command = [mcp.command, ...(Array.isArray(mcp.args) ? mcp.args.map(String) : [])];
      if (mcp.source_uri !== undefined) {
        entry.source_uri = mcp.source_uri;
        if (mcp.version !== undefined) entry.version = mcp.version;
      }
            // env (child process environment): stdio MCP secrets travel here — without it an
            // npx-launched server has no API key and exits right after starting (initialize fails).
            // Every value is sealed into `$enc` (the engine opens it and reseals as `$secret`, so no plaintext hits the journal):
            // there is no reliable way to tell "which key is a secret", and guessing by key name (KEY/TOKEN... would leak — one named MY_CRED
            // or AUTH would be persisted as ordinary plaintext config. Ordinary config becoming ciphertext costs only
            // a decrypt during diagnosis, which beats leaking one real secret.
      if (mcp.env && Object.keys(mcp.env).length) {
        const out: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(mcp.env)) {
          out[key] = await sealSecret(String(value ?? ""));
        }
        entry.env = out;
      }
    }
    if (mcp.headers && Object.keys(mcp.headers).length) {
      entry.headers = Object.fromEntries(await Promise.all(Object.entries(mcp.headers)
        .map(async ([key, value]) => [key, await sealSecret(String(value))])));
    }
    if (mcp.meta) entry.meta = structuredClone(mcp.meta);
    result.push(entry);
  }
  return result;
}
