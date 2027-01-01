import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { deviceFileUri, ProtocolError, TransportError, type CreateSessionNextRequest, type CreateSessionNextResponse, type ForkSessionFromCheckpointRequest, type AnywhereClient, type RespondToSessionBlockRequest, type RewindSessionFromCheckpointRequest, type SessionArchiveRequest, type StopSessionRunRequest, type SubmitSessionInputRequest, type WithdrawSessionInputRequest } from "@anywhere-x/engine-sdk";
import type { EngineSessionBindingDTO } from "../../../../contracts/engine-connections";
import type { InheritedSubagentSourceDTO } from "../../../../contracts/inherited-subagents";
import { engineContextKey, engineFailure, type EngineContext, type TrustedEnginePrincipal } from "./context";
import type { EngineConnectionStore } from "../../db/engine-connections";
import { mapWithConcurrency } from "../concurrency";
import { registeredNextLevels } from "../model-config";
import { engineErrorResponse } from "../engine-errors";
import type { ScopedEngineClients } from "./scoped-clients";
import type { ScopedTransportKeyCache } from "./scoped-seal";
import type { ReverseDeviceHost, ReverseDeviceWindow } from "./reverse-device-host";
import type { EngineCredentialVault } from "./credential-vault";

export interface EngineRequestScope {
  readonly principal: TrustedEnginePrincipal;
  readonly context?: EngineContext;
  readonly sessions: ReadonlyMap<string, EngineContext>;
  readonly clients: ScopedEngineClients;
  readonly keys: ScopedTransportKeyCache;
  readonly store: EngineConnectionStore;
  /** Managed sealing key owner; available on every request scope for server-side copy snapshots. */
  readonly vault?: EngineCredentialVault;
  readonly reverseDevices?: Pick<ReverseDeviceHost, "lookupSelected"> & Partial<Pick<ReverseDeviceHost, "readSelectedLocalShare">>;
  readonly reverseDeviceWindow?: ReverseDeviceWindow;
  /** Rechecks the captured product login against the current identity authority; never an engine JWT. */
  readonly assertPrincipalCurrent?: () => Promise<void>;
  readonly pendingBindings: Map<string, EngineSessionBindingDTO>;
  readonly unavailableSessions?: ReadonlyMap<string, string>;
  /** Only the polling route accepts partial replies when a deployment is unavailable. */
  readonly sessionStatusBatch?: boolean;
  /** Trusted registry-backed resolver supplied by middleware; never accepts HTTP engine identities. */
  readonly captureHostedSideSession?: (hostSessionId: string, sideSessionId: string) => void;
  /** The product session id a client declared for this creation (Home draft activation); the hash formula stays the fallback. */
  readonly declaredNewSessionId?: string;
}
const storage = new AsyncLocalStorage<EngineRequestScope>();
const deviceProjectionGuards = new WeakMap<object, (context?: EngineContext) => void>();
/** Keep connection fences in process, not in the serialized engine definition. */
export function guardDeviceProjection(device: object, guard: (context?: EngineContext) => void): void {
  guard(currentEngineRequest()?.context);
  deviceProjectionGuards.set(device, guard);
}
export function assertDeviceDefinitionCurrent(device: object, destination = currentEngineRequest()?.context): void {
  deviceProjectionGuards.get(device)?.(destination);
}
export function currentEngineRequest(): EngineRequestScope | undefined { return storage.getStore(); }
export function capturedMainAgentId(fallback: string): string {
  const target = storage.getStore()?.context?.target;
  return target?.scope === "agent_session" ? target.main_agent_id : fallback;
}
/** A new remote directory entry never implicitly receives this user's configured secrets or workspace contents. */
export function assertEngineConfigurationSharing(): void {
  const context = storage.getStore()?.context;
  if (context?.connection.kind === "manual_remote" && !context.connection.configuration_sharing_allowed) engineFailure("ENGINE_RESOURCE_SHARING_REQUIRED", "Explicit deployment sharing authorization is required before delivering product configuration", 403);
}
/**
 * The user lets this Engine use this computer as a device. Independent of configuration sharing: one is consent
 * to send data, the other is consent to open an execution environment.
 */
export function assertLocalDeviceAllowed(): void {
  const context = storage.getStore()?.context;
  if (context && !context.connection.local_device_allowed) engineFailure("LOCAL_DEVICE_NOT_SHARED", "This computer is not connected to that Engine", 403);
}
export function withEngineRequest<T>(scope: EngineRequestScope, work: () => T): T { return storage.run(scope, work); }
/** Called within the product row transaction; an engine success is never rebound through current window selection. */
export function commitEngineSessionBinding(productSessionId: string): void {
  const scope = storage.getStore(); if (!scope) return;
  const binding = scope.pendingBindings.get(productSessionId);
  if (!binding) engineFailure("ENGINE_BINDING_REQUIRED", "Engine session creation has no captured binding");
  const existing = scope.store.session(scope.principal.owner_user_id, productSessionId);
  if (existing) {
    if (JSON.stringify(existing) !== JSON.stringify(binding)) engineFailure("ENGINE_BINDING_MISMATCH", "Existing session binding cannot be changed");
  } else scope.store.bindSession(binding);
}
function productSessionId(context: EngineContext, requestId: string, source = ""): string {
  // Persisted bindings own historical IDs; a replay must reuse them before applying the new-ID formula.
  return `ps_${createHash("sha256").update(JSON.stringify([context.principal.owner_user_id, context.connection.connection_id, context.connection.product_id, source, requestId])).digest("base64url")}`;
}

/** A deterministic ID is only a lookup key. Replay requires an owned, committed binding to the captured connection. */
export function committedNewSessionId(requestId: string): string | undefined {
  const scope = storage.getStore(), context = scope?.context;
  if (!scope || !context || context.target.scope !== "new_session") return undefined;
  if (requestId !== context.request_id) engineFailure("ENGINE_REQUEST_MISMATCH", "Creation request identity changed after context capture");
  const id = scope.declaredNewSessionId ?? productSessionId(context, requestId);
  const owner = scope.principal.owner_user_id;
  const binding = scope.store.session(owner, id);
  if (!binding || binding.connection_id !== context.connection.connection_id || binding.product_id !== context.connection.product_id
    || !scope.store.ownsSession(owner, id)) return undefined;
  scope.clients.assert(context);
  return id;
}
/**
 * Engine → product response translation. The engine only ever speaks its own session ids, so any id the
 * frontend can act on must leave the product as a product id:
 *   - `session_id` equal to the requested engine id → this session's product id (top level on every response
 *     type, but tool-card payloads may echo it nested too);
 *   - `source_session_id` (fork markers) names a *different* session of the same connection, so it resolves
 *     through the persisted binding directory — an id with no binding stays verbatim and the frontend
 *     truthfully reports that source as unavailable.
 * Metadata, inherited references and tool schemas are opaque declarations. Business fields named
 * session_id or source_session_id inside a JSON Schema are not navigation targets.
 */
type SourceSessionResolver = (engineSessionId: string) => string | null;
function translate(value: unknown, engineId: string, productId: string, resolveSource?: SourceSessionResolver): unknown {
  if (Array.isArray(value)) return value.map(item => translate(item, engineId, productId, resolveSource));
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) return Object.fromEntries(Object.entries(value).map(([key, item]) => [
    key,
    key === "session_id" && item === engineId ? productId
      : key === "source_session_id" && typeof item === "string" && item ? resolveSource?.(item) ?? item
      : key === "metadata" || key === "inherited_subagents" || key === "input_schema" || key === "output_schema" ? item
      : translate(item, engineId, productId, resolveSource),
  ]));
  return value;
}
/**
 * Resolve a fork marker's source session through the persisted binding directory, scoped to the
 * current request's connection: engine session ids are only unique within (connection_id, product_id),
 * so a same-engine-id row from another connection must never satisfy this connection's marker.
 * Returns null when no binding exists (the source was never created here, or its product row is gone);
 * the caller keeps the engine id verbatim rather than inventing a product id that nothing would resolve.
 */
function sourceSessionResolver(scope: EngineRequestScope, context: EngineContext): SourceSessionResolver {
  const cache = new Map<string, string | null>();
  return engineSessionId => {
    if (!cache.has(engineSessionId)) {
      const binding = scope.store.sessionByEngineId(
        scope.principal.owner_user_id,
        context.connection.connection_id,
        context.connection.product_id,
        engineSessionId,
      );
      cache.set(engineSessionId, binding && scope.store.ownsSession(scope.principal.owner_user_id, binding.product_session_id)
        ? binding.product_session_id : null);
    }
    return cache.get(engineSessionId) ?? null;
  };
}
/** Resolve only through the authenticated current session binding; no engine reads or ancestor traversal. */
export function resolveInheritedSubagentSource(productSessionId: string, engineSessionId: string): InheritedSubagentSourceDTO {
  const scope = storage.getStore();
  const context = scope?.sessions.get(productSessionId);
  if (!scope || !context || context.target.scope !== "agent_session") return { status: "unavailable" };
  const source = sourceSessionResolver(scope, context)(engineSessionId);
  return source ? { status: "available", session_id: source } : { status: "unavailable" };
}
const sessionMethods = new Set(["stopSubagent", "abandonProcesses", "context", "contextEntries", "readSessionTimeline", "readSessionSubagents", "readSessionInput", "journal", "streamSessionUpdates", "readProcessDirectory", "streamProcessDirectory", "stopProcess", "processLog"]);

/** Legacy config keys the next-generation composer knows how to place; anything else is refused, never dropped. */
const NEXT_CONFIG_KNOWN_LEGACY_KEYS = new Set([
  "agent_name", "agent_label", "system_prompt", "model", "context", "max_running_subagents", "permission", "budget",
  "tools", "skills", "mcps", "subagents", "hooks", "devices", "workspaces", "subagent_catalogue",
]);
/** The engine removed this key (TL-37); a source still carrying it is refused by name rather than "no placement". */
const NEXT_CONFIG_REMOVED_KEYS = new Set(["disabled_tools"]);
/** Catalogue-entry keys copied verbatim from the legacy model object (all inside the engine's closed MODEL_FIELDS). */
const NEXT_CATALOG_PASSTHROUGH = new Set([
  "id", "name", "description", "provider", "base_url", "api_key", "context_window_tokens", "max_tokens", "temperature", "input_types", "supports_custom_tools", "max_retries", "timeout_s",
  "output_idle_timeout_s", "extra_body", "extra_headers", "response_header_forwarding",
]);
/** `context` keys the next generation keeps on `agent.context` (closed set per submit.schema agentConfigFields). */
const NEXT_AGENT_CONTEXT_KEYS = new Set(["trigger_ratio", "reserve_ratio", "tool_result_limit", "tool_result_batch_limit", "compaction_prompt"]);

/** One legacy model definition (toEngineModel output) → one same-generation catalogue entry. `$enc` stays opaque. */
const nextLevels = registeredNextLevels;
const sameBody = (a: unknown, b: unknown) => isDeepStrictEqual(a ?? {}, b ?? {});

/**
 * One legacy model (toEngineModel output) → one same-generation catalogue entry.
 *
 * With the authoritative side channel (`registeredNextLevels`, from the product's own definition): the entry body is the
 * MODEL-LEVEL body as declared and every level carries ITS OWN raw body, so the engine's derived_model union
 * (entry ∪ level) reproduces exactly what resolveModelWire would have produced for whichever level an agent picks.
 * No inference: a level that never declared a key does not inherit it from another level.
 *
 * Without it (a child `model_config` in the selection-source shape, which carries only the merged body of its one
 * level): the level keeps its merged body, and the entry body is left for the authoritative declaration to supply.
 * A merged body is never published as the entry body — that is what leaked level-specific keys across levels.
 */
function legacyModelToCatalog(model: Record<string, unknown>, what: string): Record<string, unknown> {
  const catalog: Record<string, unknown> = {};
  const authoritative = nextLevels(model);
  for (const [key, value] of Object.entries(model)) {
    if (key === "thinking_level" || key === "extra_body") continue;
    if (NEXT_CATALOG_PASSTHROUGH.has(key)) catalog[key] = value;
    else engineFailure("INVALID_CONFIG", `${what} key ${key} has no same-generation catalogue placement`, 400);
  }
  const merged = { ...(model.extra_body as Record<string, unknown> | undefined) ?? {} };
  const level = model.thinking_level;
  const selected = typeof level === "string" && level.trim() ? level : "";
  if (authoritative) {
    const entryBody = { ...authoritative.model_body };
    if (typeof authoritative.temperature === "number") catalog.temperature = authoritative.temperature;
    else delete catalog.temperature;
    // The selected level's declared body must agree with what the product merged onto the legacy model; if it does
    // not, the side channel and the legacy wire describe different definitions and nothing here may guess.
    const declaredSelected = authoritative.levels.find(l => l.id === selected);
    if (declaredSelected && !sameBody(merged, { ...entryBody, ...declaredSelected.extra_body })) {
      engineFailure("INVALID_CONFIG", `${what} level ${selected} disagrees between the definition and the merged request body; refusing to publish a split identity`, 400);
    }
    catalog.extra_body = entryBody;
    catalog.thinking_levels = authoritative.levels.map(({ id, extra_body, temperature }) => ({
      id,
      ...(Object.keys(extra_body).length ? { extra_body } : {}),
      ...(temperature !== undefined ? { temperature } : {}),
    }));
    if (selected) catalog.default_thinking_level = selected;
    return catalog;
  }
  catalog.thinking_levels = [];
  if (selected) {
    const levelEntry = Object.keys(merged).length ? { id: selected, extra_body: merged } : { id: selected };
    mergedLevels.add(levelEntry);
    catalog.thinking_levels = [levelEntry];
    catalog.default_thinking_level = selected;
  }
  // The only declaration of this id so far: its merged body is the entry body (nothing else can be contaminated,
  // and the engine union re-derives the same effective body). Tagged so a second declaration can withdraw it.
  if (Object.keys(merged).length) catalog.extra_body = merged;
  mergedSources.add(catalog);
  return catalog;
}
/** Marks an entry whose body came from a single merged declaration (to be withdrawn once another declaration joins). */
const mergedSources = new WeakSet<object>();
/** Identity fields two catalogue entries with the same `id` must agree on; a disagreement is refused, never merged. */
const NEXT_MODEL_IDENTITY = ["provider", "base_url", "name"] as const;
/**
 * Insert a catalogue entry under its `id`. The same-generation catalogue is keyed by `id`, so two legacy models
 * that share an id must be the SAME model: identity fields must agree, and their thinking levels are unioned into
 * one entry (one catalogue identity serves every level the product pins for that model). An incompatible
 * definition under an existing id is an explicit INVALID_CONFIG — the adapter never overwrites one model with
 * another. Returns the catalogue entry (the caller derives its model_policy from it).
 */
/**
 * Insert a catalogue entry under its `id`. The same-generation catalogue is keyed by `id`, so two legacy models
 * that share an id must be the SAME model: identity fields must agree, and their thinking levels are unioned into
 * one entry (one catalogue identity serves every level the product pins for that model).
 *
 * Bodies are merged at DECLARATION level, never inferred from merged results:
 *  - the entry (model-level) body comes from an authoritative declaration (`registeredNextLevels`) and is kept as declared;
 *  - a level declared twice must declare the SAME body both times — a different body for the same id+level is two
 *    definitions wearing one identity and is refused (INVALID_CONFIG); a level declared only with a merged body
 *    (selection-source child) joins as-is unless the authoritative declaration already names that level.
 */
function addCatalogEntry(catalogue: Record<string, Record<string, unknown>>, entry: Record<string, unknown>, what: string): Record<string, unknown> {
  const id = entry.id;
  if (typeof id !== "string" || !id.trim()) engineFailure("INVALID_CONFIG", `${what} has no id to reference from the same-generation catalogue`, 400);
  const existing = catalogue[id];
  if (!existing) { catalogue[id] = entry; return entry; }
  for (const key of NEXT_MODEL_IDENTITY) {
    if (JSON.stringify(existing[key]) !== JSON.stringify(entry[key])) {
      engineFailure("INVALID_CONFIG", `${what} id ${id} is already declared with a different ${key}; refusing to overwrite a catalogue identity`, 400);
    }
  }
  if (entry.supports_custom_tools !== undefined) {
    if (existing.supports_custom_tools !== undefined && existing.supports_custom_tools !== entry.supports_custom_tools) {
      engineFailure("INVALID_CONFIG", `${what} id ${id} has conflicting supports_custom_tools declarations`, 400);
    }
    existing.supports_custom_tools = entry.supports_custom_tools;
  }
  // Entry (model-level) body. Authoritative (declared model-level) bodies must agree when declared twice. A body that
  // was published from a SINGLE merged declaration is withdrawn as soon as another declaration joins the id — it
  // contained that level's keys and would otherwise leak into the other declaration's level — and the authoritative
  // declaration (if any) supplies the entry body instead.
  const existingMerged = mergedSources.delete(existing);
  const incomingMerged = mergedSources.delete(entry);
  if (existingMerged && !incomingMerged) delete existing.extra_body;
  if (!existing.extra_body && entry.extra_body) existing.extra_body = entry.extra_body;
  else if (entry.extra_body && existing.extra_body && !existingMerged && !incomingMerged && !sameBody(entry.extra_body, existing.extra_body)) {
    engineFailure("INVALID_CONFIG", `${what} id ${id} declares a different model-level request body; refusing to overwrite a catalogue identity`, 400);
  }
  // Levels: union by id; a level named by both must agree on its body.
  // Compare level bodies on ONE basis. An authoritative declaration publishes a level's RAW body; a selection-source
  // declaration carries the MERGED body (model-level ∪ level). For the same id+level these must satisfy
  // merged == model_body ∪ raw — anything else is two different definitions wearing one identity.
  const entryBody = (existing.extra_body ?? {}) as Record<string, unknown>;
  const canonical = (level: Record<string, unknown>): Record<string, unknown> => {
    const body = (level.extra_body ?? {}) as Record<string, unknown>;
    const mergedSourced = mergedLevels.has(level);
    return mergedSourced ? body : { ...entryBody, ...body };
  };
  const levels = new Map<string, Record<string, unknown>>();
  for (const level of [...(existing.thinking_levels as Array<Record<string, unknown>> | undefined) ?? [], ...(entry.thinking_levels as Array<Record<string, unknown>> | undefined) ?? []]) {
    if (typeof level?.id !== "string") continue;
    const prior = levels.get(level.id);
    if (prior && !sameBody(canonical(prior), canonical(level))) {
      engineFailure("INVALID_CONFIG", `${what} id ${id} level ${level.id} is declared with two different request bodies; refusing to merge two definitions into one identity`, 400);
    }
    if (!prior) levels.set(level.id, level);
    else if (mergedLevels.has(prior) && !mergedLevels.has(level)) {
      levels.set(level.id, level); // prefer the authoritative (raw) form over a merged form of the same level
    }
  }
  for (const level of levels.values()) mergedLevels.delete(level);
  if (levels.size) existing.thinking_levels = [...levels.values()];
  return existing;
}
/** Marks a level whose body is a merged (model ∪ level) body rather than the level's raw declaration. */
const mergedLevels = new WeakSet<object>();

function encodeResourcePath(device: unknown, path: unknown): string {
  if (typeof device === "string" && typeof path === "string") {
    try { return deviceFileUri(device, path); } catch { /* report the invalid configuration below */ }
  }
  return engineFailure("INVALID_CONFIG", "A resource requires a valid Device reference and absolute path", 400);
}
function encodeSkillLocations(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map(({ device, path, ...declaration }) => declaration.source_uri !== undefined
    ? declaration
    : { ...declaration, source_uri: encodeResourcePath(device, path) });
}
function encodeMcpLocations(value: unknown): unknown {
  if (!Array.isArray(value)) return value;
  return value.map(({ device, package: pkg, ...declaration }) => {
    if (declaration.transport === "http") {
      return device === undefined ? declaration : { ...declaration, connect_from_device: device };
    }
    if (pkg === undefined) return declaration;
    return {
      ...declaration,
      source_uri: encodeResourcePath(pkg.device, pkg.path),
      ...(pkg.version !== undefined ? { version: pkg.version } : {}),
    };
  });
}

// The product selects the grant. Only the engine chooses its model-facing tools.
function writeGrant(name: unknown): unknown {
  return name === "Edit" || name === "apply_patch" || name === "ApplyPatch" ? "Write" : name;
}

/** One `tools` entry: a built-in name or a `!`-prefixed exclusion (TL-37). The grant is normalized behind the prefix. */
function writeGrantEntry(name: unknown): unknown {
  return typeof name === "string" && name.startsWith("!") ? `!${writeGrant(name.slice(1))}` : writeGrant(name);
}

function normalizeWriteGrants(target: Record<string, unknown>): void {
  // `tools` may be the literal "all" (TL-37); only an array is normalized.
  const names = target.tools;
  if (Array.isArray(names)) target.tools = [...new Set(names.map(writeGrantEntry))];
  const permission = target.permission as Record<string, unknown> | undefined;
  if (Array.isArray(permission?.rules)) {
    target.permission = { ...permission, rules: permission.rules.map(rule =>
      rule && typeof rule === "object" && Object.hasOwn(rule, "tools")
        ? { ...rule, tools: writeGrant(rule.tools) } : rule) };
  }
}

/** The engine rejects `disabled_tools` outright (TL-37); the product refuses it before the round trip, naming the replacement. */
function assertNoRemovedKeys(source: Record<string, unknown>, what: string): void {
  for (const key of NEXT_CONFIG_REMOVED_KEYS) {
    if (Object.hasOwn(source, key)) {
      engineFailure("INVALID_CONFIG", `${what} key ${key} has been removed; use the tools selection instead (omit or "all" for every built-in tool, or a pure "!Tool" exclusion array)`, 400);
    }
  }
}

/**
 * Legacy request config (buildEngineRequestConfig: 13 top-level keys + devices/workspaces) → the same-generation
 * `config` for POST /sessions/inputs/submit (closed CONFIG_FIELDS: agent, models, permission, devices, workspaces,
 * hooks, mcps, subagents, max_running_subagents). Permission, devices, workspaces, mcps, hooks and
 * max_running_subagents keep their semantics. Resource locations are encoded as URIs. The single legacy `model` becomes
 * `models[0]` + `agent.model_policy`. Subagents send one `model_policy`: a catalogue reference for a fixed model,
 * or a string for automatic selection or fixed inheritance. agent_name/agent_label/system_prompt/tools/budget/skills/context
 * move into `agent`. `$enc` stays opaque. A legacy key the composer does not know is refused
 * (INVALID_CONFIG), never silently dropped — an unplaced key would change execution semantics.
 * `disabled_tools` is a known-but-removed key (TL-37): it is refused by name on the main agent and on every subagent item.
 */
export function toNextInputConfig(legacy: unknown, productSessionId: string): Record<string, unknown> {
  if (!legacy || typeof legacy !== "object" || Array.isArray(legacy)) engineFailure("INVALID_CONFIG", "A request configuration is required", 400);
  const source = legacy as Record<string, unknown>;
  assertNoRemovedKeys(source, "Configuration");
  for (const key of Object.keys(source)) {
    if (!NEXT_CONFIG_KNOWN_LEGACY_KEYS.has(key)) engineFailure("INVALID_CONFIG", `Configuration key ${key} has no same-generation placement for session ${productSessionId}`, 400);
  }
  const model = source.model as Record<string, unknown> | undefined;
  if (!model || typeof model !== "object") engineFailure("INVALID_CONFIG", "The request configuration has no model for the same-generation catalogue", 400);
  const catalogue: Record<string, Record<string, unknown>> = {};
  const mainEntry = legacyModelToCatalog(model, "Model");
  const legacyContext = source.context as Record<string, unknown> | undefined;
  if (legacyContext && typeof legacyContext.window === "number") mainEntry.context_window_tokens = Math.trunc(legacyContext.window);
  addCatalogEntry(catalogue, mainEntry, "The main model");
  const agentContext = Object.fromEntries(Object.entries(legacyContext ?? {}).filter(([key]) => NEXT_AGENT_CONTEXT_KEYS.has(key)));
  const policy: Record<string, unknown> = { model_id: mainEntry.id };
  if (mainEntry.default_thinking_level !== undefined) policy.thinking_level = mainEntry.default_thinking_level;
  const agent: Record<string, unknown> = {
    model_policy: policy,
    ...(source.agent_name !== undefined ? { name: source.agent_name } : {}),
    ...(source.agent_label !== undefined ? { label: source.agent_label } : {}),
    ...(source.system_prompt !== undefined ? { system_prompt: source.system_prompt } : {}),
  };
  for (const key of ["tools", "budget"] as const) if (source[key] !== undefined) agent[key] = source[key];
  normalizeWriteGrants(agent);
  if (source.skills !== undefined) agent.skills = encodeSkillLocations(source.skills);
  if (Object.keys(agentContext).length) agent.context = agentContext;
  // `models` is assigned AFTER subagent conversion: a child pinning a different model adds a catalogue entry.
  const config: Record<string, unknown> = { agent, permission: source.permission };
  normalizeWriteGrants(config);
  // Subagents: convert the legacy inline `model` into a catalogue reference. Everything else on the item is kept.
  if (source.subagents !== undefined) {
    if (!Array.isArray(source.subagents)) engineFailure("INVALID_CONFIG", "subagents must be an array of agent definitions", 400);
    config.subagents = (source.subagents as Array<Record<string, unknown>>).map((item, index) => {
      if (!item || typeof item !== "object") engineFailure("INVALID_CONFIG", `subagents[${index}] must be an object`, 400);
      const { model: childModel, model_selection: declaredMode, ...rest } = item;
      assertNoRemovedKeys(rest, `subagents[${index}]`);
      normalizeWriteGrants(rest);
      if (rest.skills !== undefined) rest.skills = encodeSkillLocations(rest.skills);
      // Direct callers of this legacy converter may still supply an inline model without a mode.
      const mode = declaredMode === undefined ? (childModel === undefined ? "automatic" : "fixed") : declaredMode;
      if (mode !== "automatic" && mode !== "inheritFixed" && mode !== "fixed") {
        engineFailure("INVALID_CONFIG", `subagents[${index}].model_selection is invalid`, 400);
      }
      if (Object.hasOwn(rest, "model_policy")) engineFailure("INVALID_CONFIG", `subagents[${index}].model_policy must be assembled from the subagent model mode`, 400);
      if (mode !== "fixed") {
        if (childModel !== undefined) engineFailure("INVALID_CONFIG", `subagents[${index}].model is only allowed for fixed selection`, 400);
        return { ...rest, model_policy: mode };
      }
      if (!childModel || typeof childModel !== "object") engineFailure("INVALID_CONFIG", `subagents[${index}].model must be an object for fixed selection`, 400);
      const what = `Subagent "${String(rest.name ?? index)}" model`;
      const childEntry = legacyModelToCatalog(childModel as Record<string, unknown>, what);
      const context = rest.context;
      if (context && typeof context === "object" && !Array.isArray(context) && Object.hasOwn(context, "window")) {
        const { window, ...policy } = context as Record<string, unknown>;
        childEntry.context_window_tokens = window;
        if (Object.keys(policy).length) rest.context = policy;
        else delete rest.context;
      }
      // The child's own pinned level comes from ITS legacy model, never from the catalogue entry's default (that
      // default belongs to whoever declared the model first — the main agent when ids coincide).
      const childLevel = typeof childEntry.default_thinking_level === "string" ? childEntry.default_thinking_level : undefined;
      const entry = addCatalogEntry(catalogue, childEntry, what);
      const childPolicy: Record<string, unknown> = { model_id: entry.id };
      if (childLevel !== undefined) {
        childPolicy.thinking_level = childLevel;
        // The engine refuses a policy level the selected catalogue model does not list (measured: input.rejected).
        if (!(entry.thinking_levels as Array<{ id: string }> | undefined)?.some(level => level.id === childLevel)) {
          engineFailure("INVALID_CONFIG", `${what} pins thinking level ${childLevel} that the catalogue entry does not list`, 400);
        }
      }
      return { ...rest, model_policy: childPolicy };
    });
  }
  for (const key of ["devices", "hooks", "max_running_subagents"] as const) {
    if (source[key] !== undefined) config[key] = source[key];
  }
  if (source.mcps !== undefined) config.mcps = encodeMcpLocations(source.mcps);
  if (source.workspaces !== undefined) {
    const { active, list, ...fields } = source.workspaces as Record<string, unknown>;
    config.workspaces = {
      ...fields,
      ...(active ? { active } : {}),
      ...(list !== undefined ? { list: Array.isArray(list)
        ? list.map(({ device, path, ...workspace }) => workspace.root_uri !== undefined
          ? workspace
          : { ...workspace, root_uri: encodeResourcePath(device, path) })
        : list } : {}),
    };
  }
  if (Array.isArray(source.subagent_catalogue)) {
    config.subagent_model_ids = source.subagent_catalogue.map((model: Record<string, unknown>) => {
      const declaration = legacyModelToCatalog(model, "Selectable subagent model");
      const entry = addCatalogEntry(catalogue, declaration, "Selectable subagent model");
      entry.context_window_tokens ??= declaration.context_window_tokens;
      if (declaration.description !== undefined) entry.description = declaration.description;
      if (declaration.default_thinking_level !== undefined) {
        entry.default_thinking_level = declaration.default_thinking_level;
      }
      return entry.id;
    });
  }
  config.models = Object.values(catalogue) as Array<Record<string, unknown>>;
  if (config.permission === undefined) engineFailure("INVALID_CONFIG", "The request configuration has no session permission", 400);
  return config;
}
/** Create and fork share the same receipt. Check it against the authorized request before binding the result. */
function assertSessionCreationReceipt(result: unknown, requestId: string, mainAgentId: string): asserts result is CreateSessionNextResponse {
  if (!result || typeof result !== "object") engineFailure("ENGINE_PROTOCOL", "Invalid session creation receipt", 502);
  const receipt = result as Record<string, unknown>;
  if (typeof receipt.session_id !== "string" || !receipt.session_id.trim()
    || receipt.status !== "created" || receipt.request_id !== requestId || receipt.main_agent_id !== mainAgentId) {
    engineFailure("ENGINE_PROTOCOL", "Session creation receipt does not match the authorized request", 502);
  }
}
/** Product-to-Engine ID conversion is confined to this facade; raw SDK still receives only Engine IDs. */
export function requestEngineClient(userId?: string): AnywhereClient | undefined {
  const scope = storage.getStore(); if (!scope) return undefined;
  if (userId && userId !== scope.principal.owner_user_id) engineFailure("ENGINE_OWNER_MISMATCH", "Engine requester does not match captured authentication", 403);
  function session(id: string): EngineContext & { target: Extract<EngineContext["target"], { scope: "agent_session" }> } {
    const unavailable = scope!.unavailableSessions?.get(id);
    if (unavailable) engineFailure(unavailable, "Session engine ownership could not be resolved");
    const context = scope!.sessions.get(id);
    if (!context || context.target.scope !== "agent_session") engineFailure("ENGINE_BINDING_REQUIRED", "Session was not authorized at request entry");
    return context as EngineContext & { target: Extract<EngineContext["target"], { scope: "agent_session" }> };
  }
  async function creation(
    context: EngineContext,
    requestId: string | undefined,
    mainAgentId: string,
    call: (raw: AnywhereClient) => Promise<CreateSessionNextResponse>,
  ): Promise<CreateSessionNextResponse> {
    if (!requestId || requestId !== context.request_id) {
      engineFailure("ENGINE_REQUEST_MISMATCH", "Creation request identity changed after context capture");
    }
    const result = await call(scope!.clients.get(context));
    scope!.clients.assert(context);
    assertSessionCreationReceipt(result, requestId, mainAgentId);
    const source = context.target.scope === "agent_session" ? context.target : undefined;
    if (source?.engine_session_id === result.session_id) {
      engineFailure("ENGINE_PROTOCOL", "Fork receipt points to the source session", 502);
    }
    const owner = scope!.principal.owner_user_id;
    const { connection_id, product_id } = context.connection;
    const existing = scope!.store.sessionByEngineId(owner, connection_id, product_id, result.session_id);
    if (source && existing && existing.main_agent_id !== result.main_agent_id) {
      engineFailure("ENGINE_BINDING_MISMATCH", "Existing session binding cannot be changed");
    }
    // A declared id (Home draft activation) must match whatever this engine session is already bound to:
    // the same request replayed must settle on the same product identity, never fork it.
    if (scope!.declaredNewSessionId && existing && existing.product_session_id !== scope!.declaredNewSessionId) {
      engineFailure("ENGINE_BINDING_MISMATCH", "This creation was already committed under a different product session id");
    }
    const id = scope!.declaredNewSessionId ?? existing?.product_session_id ?? productSessionId(context, requestId, source?.product_session_id);
    scope!.pendingBindings.set(id, existing ?? {
      product_session_id: id, owner_user_id: owner, connection_id, product_id,
      engine_session_id: result.session_id, main_agent_id: result.main_agent_id, binding_revision: "1",
    });
    return { ...result, session_id: id };
  }
  const facade = new Proxy({} as AnywhereClient, { get(_target, name) {
    if (name === "createSessionNext") return (input: CreateSessionNextRequest & {
      inherit_context?: { session_id: string; agent_id: string; note: string };
    }) => {
      if (!scope.context || scope.context.target.scope !== "new_session") engineFailure("ENGINE_SELECTION_REQUIRED", "New session requires an explicit window connection", 400);
      const reference = input.inherit_context;
      if (reference) {
        const source = session(reference.session_id);
        scope.clients.assert(source);
        if (source.connection.connection_id !== scope.context.connection.connection_id
          || source.connection.product_id !== scope.context.connection.product_id
          || source.target.main_agent_id !== reference.agent_id) {
          engineFailure("ENGINE_BINDING_MISMATCH", "The authorized background source changed", 403);
        }
        const request = { ...input, inherit_context: {
          session_id: source.target.engine_session_id, agent_id: source.target.main_agent_id,
          reference_id: source.target.product_session_id, note: reference.note, incomplete_tools: "complete" as const,
        } };
        return creation(scope.context, input.request_id, input.main_agent_id ?? "m", async raw => {
          const receipt = await raw.createSessionNext(request);
          scope.clients.assert(source);
          if (receipt.session_id === source.target.engine_session_id) {
            engineFailure("ENGINE_PROTOCOL", "Creation receipt points to the source session", 502);
          }
          return receipt;
        });
      }
      return creation(scope.context, input.request_id, input.main_agent_id ?? "m", raw => raw.createSessionNext(input));
    };
    if (name === "forkSessionFromCheckpoint") return (input: ForkSessionFromCheckpointRequest) => {
      const context = session(input.session_id);
      return creation(context, input.request_id, context.target.main_agent_id, raw =>
        raw.forkSessionFromCheckpoint({ ...input, session_id: context.target.engine_session_id }));
    };
    if (name === "rewindSessionFromCheckpoint") return async (input: RewindSessionFromCheckpointRequest) => {
      const context = session(input.session_id);
      if (input.request_id !== context.request_id) {
        engineFailure("ENGINE_REQUEST_MISMATCH", "Rewind request identity changed after context capture");
      }
      const assertActive = () => {
        if (scope.store.sessionArchived(scope.principal.owner_user_id, input.session_id)) {
          engineFailure("SESSION_ARCHIVED", "Archived session content is unavailable");
        }
      };
      assertActive();
      const engineId = context.target.engine_session_id;
      const result = await scope.clients.get(context).rewindSessionFromCheckpoint({ ...input, session_id: engineId });
      scope.clients.assert(context);
      assertActive();
      if (result?.status !== "rewound" || result.session_id !== engineId || result.request_id !== input.request_id) {
        engineFailure("ENGINE_PROTOCOL", "Rewind receipt does not match the authorized request", 502);
      }
      return { ...result, session_id: input.session_id };
    };
    if (name === "archiveSessionNext" || name === "restoreSession" || name === "deleteSession") return async (input: SessionArchiveRequest) => {
      const context = session(input.session_id);
      const raw = scope.clients.get(context);
      const request = { ...input, session_id: context.target.engine_session_id };
      try {
        const result = await raw[name](request);
        const status = { archiveSessionNext: "archived", restoreSession: "restored", deleteSession: "deleted" }[name];
        if (result?.status !== status ||
            result.session_id !== request.session_id || result.request_id !== request.request_id) {
          engineFailure("ENGINE_PROTOCOL", "Lifecycle receipt does not match the authorized request", 502);
        }
        return { ...result, session_id: input.session_id };
      } catch (error) {
        if (error instanceof TransportError || error instanceof ProtocolError) {
          const { status, body } = engineErrorResponse(error);
          throw Object.assign(new Error(body.error, { cause: error }), { code: body.code, status, retryable: body.retryable });
        }
        throw error;
      } finally {
        scope.clients.assert(context);
      }
    };
    if (name === "withdrawSessionInput") return async (input: WithdrawSessionInputRequest) => {
      const context = session(input.session_id);
      const raw = scope.clients.get(context);
      if (scope.store.sessionArchived(scope.principal.owner_user_id, input.session_id)) {
        engineFailure("SESSION_ARCHIVED", "Archived session content is unavailable");
      }
      try {
        return await raw.withdrawSessionInput({ ...input, session_id: context.target.engine_session_id });
      } finally {
        scope.clients.assert(context);
      }
    };
    if (name === "submitSessionInput") return async (request: SubmitSessionInputRequest) => {
      const id = request.session_id;
      const context = session(id);
      const raw = scope.clients.get(context);
      if (scope.store.sessionArchived(scope.principal.owner_user_id, id)) {
        engineFailure("SESSION_ARCHIVED", "Archived session content is unavailable");
      }
      const list = ((request.config ?? request.config_patch)?.devices as { list?: unknown } | undefined)?.list;
      if (Array.isArray(list)) for (const device of list) {
        if (device && typeof device === "object") assertDeviceDefinitionCurrent(device, context);
      }
      const receipt = await raw.submitSessionInput({ ...request, session_id: context.target.engine_session_id });
      scope.clients.assert(context);
      return receipt;
    };
    if (name === "stopSessionRun") return async (request: StopSessionRunRequest) => {
      const id = request.session_id;
      const context = session(id);
      const assertActive = () => {
        if (scope.store.sessionArchived(scope.principal.owner_user_id, id)) {
          engineFailure("SESSION_ARCHIVED", "Archived session content is unavailable");
        }
      };
      assertActive();
      try {
        return await scope.clients.get(context).stopSessionRun({ session_id: context.target.engine_session_id, run_id: request.run_id });
      } finally {
        scope.clients.assert(context);
        assertActive();
      }
    };
    if (name === "respondToSessionBlock") return async (request: RespondToSessionBlockRequest) => {
      const id = request.session_id;
      const context = session(id);
      const assertActive = () => {
        if (scope.store.sessionArchived(scope.principal.owner_user_id, id)) {
          engineFailure("SESSION_ARCHIVED", "Archived session content is unavailable");
        }
      };
      assertActive();
      try {
        const devices = (request.config ?? request.config_patch)?.devices as { list?: unknown } | undefined;
        if (Array.isArray(devices?.list)) for (const device of devices.list) {
          if (device && typeof device === "object") assertDeviceDefinitionCurrent(device, context);
        }
        return await scope.clients.get(context).respondToSessionBlock({ ...request, session_id: context.target.engine_session_id });
      } finally {
        scope.clients.assert(context);
        assertActive();
      }
    };
    if (name === "readSessionStatuses") return async (ids: readonly string[]) => {
      const groups = new Map<string, { context: EngineContext; mappings: Map<string, string> }>();
      const items = new Map<string, unknown>();
      const unavailable = (id: string, code: string) => items.set(id, { session_id: id, result: "unavailable", code });
      const failureCode = (error: unknown) => engineErrorResponse(error).body.code || "ENGINE_UNAVAILABLE";
      for (const id of ids) {
        const code = scope.unavailableSessions?.get(id);
        if (code) { unavailable(id, code); continue; }
        const context = session(id), key = engineContextKey(context);
        const group = groups.get(key) ?? { context, mappings: new Map<string, string>() };
        group.mappings.set(context.target.engine_session_id, id);
        groups.set(key, group);
      }
      await mapWithConcurrency([...groups.values()], 4, async ({ context, mappings }) => {
        try {
          const result = await scope.clients.get(context)[name]([...mappings.keys()]);
          if (!Array.isArray(result.items)) engineFailure("ENGINE_PROTOCOL", "Invalid Engine status response", 502);
          const resolveSource = sourceSessionResolver(scope, context);
          for (const item of result.items) {
            const id = mappings.get(item.session_id);
            if (id) items.set(id, translate(item, item.session_id, id, resolveSource));
          }
        } catch (error) {
          if (!scope.sessionStatusBatch) throw error;
          const code = failureCode(error);
          for (const id of mappings.values()) unavailable(id, code);
        }
      });
      // An earlier group may have been revoked while a later deployment was still responding.
      // Keep the existing request-level authorization fence, independently of upstream availability.
      for (const { mappings } of groups.values()) {
        for (const id of mappings.values()) scope.clients.assert(session(id));
      }
      return { items: ids.flatMap(id => items.has(id) ? [items.get(id)] : []) };
    };
    if (typeof name === "string" && sessionMethods.has(name)) return async (id: string, ...args: unknown[]) => {
      const context = session(id), raw = scope.clients.get(context), engineId = context.target.engine_session_id;
      const assertReadable = () => {
        if (scope.store.sessionArchived(scope.principal.owner_user_id, id)) {
          engineFailure("SESSION_ARCHIVED", "Archived session content is unavailable");
        }
      };
      assertReadable();
      const resolveSource = sourceSessionResolver(scope, context);
      const streaming = name === "streamSessionUpdates" || name === "streamProcessDirectory" || name === "processLog";
      const result = await (raw[name as keyof AnywhereClient] as (...parameters: unknown[]) => Promise<unknown>).apply(raw, [engineId, ...args]);
      try {
        scope.clients.assert(context);
        assertReadable();
      } catch (error) {
        if (streaming) {
          await (result as { close(): Promise<void> }).close().catch(() => {});
        }
        throw error;
      }
      if (streaming) {
        const stream = result as { events: AsyncIterable<object>; close(): Promise<void>; lastEventId?(): string; acknowledge?(event: object): void };
        const originals = new WeakMap<object, object>();
        return {
          ...stream,
          close: () => stream.close(),
          ...(stream.lastEventId ? { lastEventId: () => stream.lastEventId!() } : {}),
          ...(stream.acknowledge ? { acknowledge: (event: object) => {
            const original = originals.get(event);
            if (!original) throw new Error("Cannot acknowledge an event from another stream");
            stream.acknowledge!(original);
          } } : {}),
          events: (async function* () {
            let revoked: unknown;
            const timer = setInterval(() => { try { scope.clients.assert(context); assertReadable(); } catch (error) { revoked = error; void stream.close().catch(() => {}); } }, 5_000);
            timer.unref();
            try {
              for await (const event of stream.events) {
                scope.clients.assert(context);
                assertReadable();
                const translated = translate(event, engineId, id, resolveSource) as object;
                originals.set(translated, event);
                yield translated;
              }
              if (revoked) throw revoked;
            } finally { clearInterval(timer); }
          })(),
        };
      }
      assertReadable();
      return translate(result, engineId, id, resolveSource);
    };
    return () => engineFailure("ENGINE_CONTEXT_OPERATION_UNSUPPORTED", "This operation is not allowed in a captured session request", 400);
  } });
  return facade;
}
