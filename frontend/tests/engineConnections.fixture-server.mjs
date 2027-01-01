/** Isolated browser fixture server: serves the built frontend and owns every /api response; never proxies to a backend. */
import { idleSessionStatus, sessionCatalogFixtureResponse, isSessionCatalogRequest } from './fixtures/sessionCatalog.mjs';
import { createDeviceStatusFixture } from './fixtures/deviceStatus.mjs';
import { observationOpening } from './fixtures/sessionObservation.mjs';
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { extname, resolve, sep } from "node:path";
const dist = resolve(process.env.ENGINE_FIXTURE_DIST || fileURLToPath(new URL("../dist/", import.meta.url)));
const owner = "engine-browser-fixture";
const timestamp = "2026-11-10T00:00:00Z";
// Independent HTTP workspace alongside the built-in local device.
const workspaceDevice = { id: "fixture-workspace-device", device_id: "fixture-workspace-device", owner_user_id: owner,
  name: "Fixture workspace device", type: "http", base_url: "http://workspace-device.fixture.invalid",
  enabled: true, sandbox_enabled: false, headers_configured: false, config: { root_path: "/fixture-device" },
  created_at: timestamp, updated_at: timestamp };
const builtinLocalDevice = {
  id: "builtin-local", device_id: "local", owner_user_id: owner, name: "Local device", type: "local", managed_by: "builtin",
  enabled: true, sandbox_enabled: false, headers_configured: false, config: { root_path: "/fixture-local-device" },
  created_at: timestamp, updated_at: timestamp,
};
const registrationPath = "/api/devices/local-registration-credentials";
const localSharePath = "/api/devices/share/export-local";
const fixtureDeviceToken = "fixture-only-local-device-token";
const registeredLocalDevices = new Set();
const localRegistrationKey = connection => JSON.stringify([connection.connection_id, connection.endpoint, connection.product_id]);
let exposeBuiltinLocalDevice = false;
const listedDevices = () => exposeBuiltinLocalDevice ? [workspaceDevice, builtinLocalDevice] : [workspaceDevice];
const connection = (id, name, kind = "manual_remote") => ({ connection_id: id, owner_user_id: owner, name, kind, endpoint: kind === "builtin_local" ? "http://127.0.0.1:65530" : `https://${id}.fixture.invalid`, deployment_id: `deployment-${id}`, product_id: `product-${id}`, connection_revision: "1", product_auth_version: "1", product_key_version: "1", state: "active", credential_configured: true, configuration_sharing_allowed: kind === "builtin_local", local_device_allowed: kind === "builtin_local", created_at: timestamp, updated_at: timestamp });
let connections = [connection("builtin", "Local Engine", "builtin_local"), connection("remote-a", "Remote A fixture"), connection("remote-b", "Remote B fixture"),
  { ...connection("no-credential", "Missing credentials fixture"), credential_configured: false }];
const projects = [["remote-a", "Only A fixture project"], ["remote-b", "Only B fixture project"]].map(([connectionId, title]) => {
  const id = `project-${connectionId}`;
  const project = {
    id, owner_user_id: owner, title, sort_order: 0, created_at: timestamp, updated_at: timestamp,
    workspaces: [{
      id: `workspace-${connectionId}`, project_id: id, device_id: workspaceDevice.device_id, name: title,
      path: `${workspaceDevice.config.root_path}/${id}`, sort_order: 0, created_at: timestamp, updated_at: timestamp,
    }],
  };
  return { connectionId, project };
});
const session = (id, connectionId, title) => ({ id, binding_state: "bound", connection_id: connectionId, deployment_id: `deployment-${connectionId}`, product_id: `product-${connectionId}`, engine_session_id: "same-engine-session-id", agent_id: "same-agent-id", title, group_name: null, project_path: null, project_id: null, pinned: 0, archived: 0, created_at: timestamp, updated_at: timestamp, workspaces: [], active_workspace_id: "" });
let sessions = [session("local-history", "builtin", "Local fixture history"), session("a-history", "remote-a", "Only A fixture history"), session("b-history", "remote-b", "Only B fixture history")]
  .map(record => ({ ...record, project_id: projects[0].project.id }));
const model = { id: "fixture-model", model: "fixture-model", provider_id: "fixture-provider", provider_type: "openai", provider_enabled: 1, enabled: 1, api_format: "chat", thinking_options: [{ value: "off", label: "不思考" }], input_types: ["text"], capabilities: { tool_calling: true, structured_output: false, reasoning: false } };
const requests = [], unexpected = [], gates = new Map(), pending = new Map(), streams = new Set();
const deviceHostPath = "/api/engine-connections/device-host/selection";
const deviceHostFields = ["connection_id", "window_id", "selection_revision"];
const deviceHostHeaders = { "Content-Type": "application/x-ndjson", "Cache-Control": "no-cache, no-transform", "X-Accel-Buffering": "no" };
const deviceHostSelections = [], deviceHostObservers = new Set(), localChannels = new Map();
const deviceHostReadyGate = connectionId => `device-host-ready:${connectionId}`;
const localDeviceUnavailable = { state: "error", code: "DEVICE_UNAVAILABLE", retryable: false };
const localDeviceNotAllowed = { state: "error", code: "DEVICE_NOT_AVAILABLE", retryable: false };
let unsupportedTest = false, unsupportedSelection = false;
// Reject only explicitly configured fixture inputs. Never probe a candidate engine.
let invalidCandidateEndpoints = new Set(), unavailableCandidateSaveEndpoint = null;
const candidateFields = ["name", "endpoint", "product_id", "product_key_version", "private_key_pem"];
const storedFields = ["expected_revision", "name", "endpoint", "product_key_version", "private_key_pem"];
// Explicit isolated mutation controls. Empty maps mean success; values are protocol error codes.
let archiveFailures = {}, restoreFailures = {}, deleteFailures = {};
const mutationFailure = (operation, id) => (operation === "archive" ? archiveFailures : operation === "restore" ? restoreFailures : deleteFailures)[id];
const mutationStatus = code => code === "ARCHIVE_DELETE_DISABLED" ? 403 : code === "SESSION_NOT_ARCHIVED" || code === "SESSION_NOT_FOUND" ? 400 : 503;
let timelineFailure = false, timelineAuthFailure = false, timelineLoginFailure = false, authRequired = false;
function agent() { return { rev: 1, status: "idle", run_id: null, last_title: null, last_outcome: null, last_completed: null, suspended: false, step: 0, stage: null, tool_sources: [], config_request_id: null, model: { id: model.id, name: model.model, provider: "openai-chat", thinking_level: "off" }, permission: { name: null, preset: "workspace_default", presence: "attended", attitude: "cautious" }, workspace: { id: "", cwd: "", list: [] }, context_usage: null, last_call: null }; }
const identity = c => ({ deployment_id: c.deployment_id, product_id: c.product_id, product_auth_version: c.product_auth_version, product_key_version: c.product_key_version, engine_api_version: "1", identity_schema_revision: "1" });
async function gate(name) { if (!gates.get(name)) return; pending.set(name, (pending.get(name) ?? 0) + 1); await new Promise(yes => { const listeners = gates.get(`${name}:waiters`) ?? []; listeners.push(yes); gates.set(`${name}:waiters`, listeners); }); pending.set(name, pending.get(name) - 1); }
function release(name) { gates.set(name, false); for (const listener of gates.get(`${name}:waiters`) ?? []) listener(); gates.delete(`${name}:waiters`); }
async function bodyOf(req) { const chunks = []; for await (const chunk of req) chunks.push(chunk); return chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {}; }
function json(res, value, status = 200) { res.writeHead(status, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(value)); }
function failure(res, code, status = 409) { return json(res, { error: "Fixture request rejected", code, retryable: false }, status); }
function isLocalRegistrationRead(body) {
  return body && typeof body === "object" && !Array.isArray(body) && Object.keys(body).length === 1
    && typeof body.connection_id === "string" && !!body.connection_id.trim();
}
function readLocalRegistration(req, res, input, shared = false) {
  if (authRequired) return failure(res, "UNAUTHORIZED", 401);
  if (req.headers["x-user-id"] && req.headers["x-user-id"] !== owner) return failure(res, "UNAUTHORIZED", 403);
  if (!input) return failure(res, "INVALID_ARGUMENT", 400);
  const connection = connections.find(item => item.connection_id === input.connection_id && item.owner_user_id === owner);
  if (connection?.kind !== "manual_remote" || connection.state !== "active") return failure(res, "ENGINE_CONNECTION_NOT_FOUND", 404);
  if (!connection.credential_configured || !connection.local_device_allowed) return failure(res, "ENGINE_RESOURCE_SHARING_REQUIRED", 403);
  if (shared) {
    if (!exposeBuiltinLocalDevice || localChannels.get(input.connection_id)?.state !== "ready") return failure(res, "ENGINE_DEVICE_NOT_READY");
    return json(res, { format: "anywhere-device", version: 1, type: "ws", name: builtinLocalDevice.name, root_path: builtinLocalDevice.config.root_path,
      ws: { engine_url: connection.endpoint, product_id: connection.product_id, endpoint: `dep_${"A".repeat(43)}` }, device_token: fixtureDeviceToken });
  }
  if (!exposeBuiltinLocalDevice || !registeredLocalDevices.has(localRegistrationKey(connection))) return failure(res, "LOCAL_DEVICE_NOT_REGISTERED", 404);
  return json(res, {
    connection_id: connection.connection_id, engine_url: connection.endpoint, product_id: connection.product_id,
    endpoint: `deployment-${connection.connection_id}-local`, root_path: builtinLocalDevice.config.root_path, device_token: fixtureDeviceToken,
  });
}
const redactAudit = value => JSON.parse(JSON.stringify(value, (key, item) => {
  if (key === "private_key_pem" || key === "device_token") return "[fixture-redacted]";
  return typeof item === "string" ? item.replaceAll(fixtureDeviceToken, "[fixture-redacted]") : item;
}));
function isConnectionInput(body, stringFields, allowSharing = false) {
  return body && typeof body === "object" && !Array.isArray(body) && Object.entries(body).every(([field, value]) => (
    field === "allow_configuration_snapshot" ? allowSharing && typeof value === "boolean" : stringFields.includes(field) && typeof value === "string"
  ));
}
function isDeviceHostSelection(body) {
  return body && typeof body === "object" && !Array.isArray(body) && !!body.connection_id
    && Object.entries(body).every(([field, value]) => deviceHostFields.includes(field) && typeof value === "string");
}
/** @param {import('../../contracts/device-host-selection').DeviceHostSelectionFrame} frame */
const deviceHostLine = frame => `${JSON.stringify(frame)}\n`;
function deviceHostFailure(response, status, code) {
  response.writeHead(status, deviceHostHeaders);
  response.end(deviceHostLine({ state: "error", code, retryable: false }));
}
function publishLocalChannel(connection, frame) {
  const id = connection.connection_id;
  if (frame) localChannels.set(id, frame);
  else localChannels.delete(id);
  if (frame?.state === "ready") registeredLocalDevices.add(localRegistrationKey(connection));
  for (const observer of deviceHostObservers) {
    if (observer.entry.connection_id === id) observer.send(frame ?? localDeviceNotAllowed);
  }
}
function startLocalChannel(connection) {
  if (connection.kind === "manual_remote" && connection.local_device_allowed) {
    publishLocalChannel(connection, { state: gates.get(deviceHostReadyGate(connection.connection_id)) ? "connecting" : "ready" });
  }
}
function openDeviceHostSelection(req, response, input) {
  if (authRequired || (req.headers["x-user-id"] && req.headers["x-user-id"] !== owner)) return failure(response, "UNAUTHORIZED", authRequired ? 401 : 403);
  if (!input) return deviceHostFailure(response, 400, "ENGINE_SELECTION_REQUIRED");
  const connection = connections.find(item => item.connection_id === input.connection_id && item.owner_user_id === owner);
  if (!connection) return deviceHostFailure(response, 404, "ENGINE_CONNECTION_NOT_FOUND");
  if (connection.state !== "active") return deviceHostFailure(response, 409, "ENGINE_CONNECTION_REMOVED");
  if (!connection.credential_configured) return deviceHostFailure(response, 503, "ENGINE_CREDENTIAL_UNAVAILABLE");
  if (connection.kind !== "manual_remote") return deviceHostFailure(response, 400, "ENGINE_CONNECTION_INVALID");
  const frame = localChannels.get(input.connection_id) ?? localDeviceNotAllowed;
  if (frame.state === "error" && !frame.retryable) return deviceHostFailure(response, 200, frame.code);

  // Window metadata is audit-only. Observers coexist and never create, retry or release a channel.
  const entry = { ...input, id: deviceHostSelections.length + 1, state: frame.state, closedBy: null };
  const observer = { entry, close, send };
  deviceHostSelections.push(entry);
  deviceHostObservers.add(observer);
  response.once("close", () => close("client"));
  response.writeHead(200, deviceHostHeaders);
  const heartbeat = setInterval(() => write("\n"), 15_000);
  heartbeat.unref();
  send(frame);

  function send(value) {
    entry.state = value.state;
    write(deviceHostLine(value));
    if (value.state === "error" && !value.retryable) close("fixture-error");
  }
  function write(line) {
    if (entry.closedBy) return;
    if (response.destroyed || response.writableEnded) return close("client");
    if (!response.write(line)) {
      close("backpressure");
      response.destroy();
    }
  }
  function close(reason) {
    if (entry.closedBy) return;
    entry.closedBy = reason;
    clearInterval(heartbeat);
    deviceHostObservers.delete(observer);
    if (reason !== "client" && reason !== "backpressure") response.end();
  }
}
const server = createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://fixture.invalid"); const path = url.pathname;
    const body = ["POST", "PATCH", "DELETE", "PUT"].includes(req.method) ? await bodyOf(req) : {};
    if (path === "/__fixture/control") {
      if (body.hold) gates.set(body.hold, true);
      if (typeof body.pauseLocalChannel === "string") {
        const connection = connections.find(item => item.connection_id === body.pauseLocalChannel);
        if (!connection || localChannels.get(connection.connection_id)?.state !== "ready") return failure(res, "FIXTURE_DEVICE_HOST_NOT_ACTIVE");
        gates.set(deviceHostReadyGate(connection.connection_id), true);
        publishLocalChannel(connection, { state: "connecting" });
      }
      if (body.release) {
        release(body.release);
        for (const connection of connections) {
          const frame = localChannels.get(connection.connection_id);
          if (body.release === deviceHostReadyGate(connection.connection_id) && (frame?.state === "connecting" || frame?.retryable)) {
            publishLocalChannel(connection, { state: "ready" });
          }
        }
      }
      if (typeof body.failLocalChannel === "string") {
        const connection = connections.find(item => item.connection_id === body.failLocalChannel);
        if (!connection || !localChannels.has(connection.connection_id)) return failure(res, "FIXTURE_DEVICE_HOST_NOT_ACTIVE");
        publishLocalChannel(connection, { ...localDeviceUnavailable, retryable: body.retryable === true });
      }
      if (typeof body.unsupportedTest === "boolean") unsupportedTest = body.unsupportedTest;
      if (typeof body.unsupportedSelection === "boolean") unsupportedSelection = body.unsupportedSelection;
      if (typeof body.exposeBuiltinLocalDevice === "boolean") exposeBuiltinLocalDevice = body.exposeBuiltinLocalDevice;
      if (body.invalidCandidateEndpoints !== undefined) {
        if (!Array.isArray(body.invalidCandidateEndpoints) || body.invalidCandidateEndpoints.some(endpoint => typeof endpoint !== "string")) {
          return failure(res, "FIXTURE_INVALID_CANDIDATE_ENDPOINTS", 400);
        }
        invalidCandidateEndpoints = new Set(body.invalidCandidateEndpoints);
      }
      if (body.unavailableCandidateSaveEndpoint === null || typeof body.unavailableCandidateSaveEndpoint === "string") {
        unavailableCandidateSaveEndpoint = body.unavailableCandidateSaveEndpoint;
      }
      if (typeof body.timelineFailure === "boolean") timelineFailure = body.timelineFailure;
      if (typeof body.timelineAuthFailure === "boolean") timelineAuthFailure = body.timelineAuthFailure;
      if (typeof body.timelineLoginFailure === "boolean") timelineLoginFailure = body.timelineLoginFailure;
      if (typeof body.authRequired === "boolean") authRequired = body.authRequired;
      if (body.archiveFailures) archiveFailures = { ...body.archiveFailures };
      if (body.restoreFailures) restoreFailures = { ...body.restoreFailures };
      if (body.deleteFailures) deleteFailures = { ...body.deleteFailures };
      // Simulates another window's confirmed server-side archival for metadata synchronization checks.
      if (body.sessionArchived) sessions = sessions.map(item => item.id in body.sessionArchived ? { ...item, archived: body.sessionArchived[item.id] ? 1 : 0 } : item);
      return json(res, { fixture: true, pending: Object.fromEntries(pending), requests, unexpected, connections, sessions, deviceHostSelections,
        localChannels: Object.fromEntries(localChannels), archiveFailures, restoreFailures, deleteFailures });
    }
    if (path.startsWith("/api/")) {
      const selection = path === deviceHostPath && isDeviceHostSelection(body) ? body : null;
      const readsRegistration = path === registrationPath || path === localSharePath;
      const registration = readsRegistration && isLocalRegistrationRead(body) ? body : null;
      // Only validated metadata is recorded for these identity-specific routes.
      const auditedBody = path === deviceHostPath ? { ...selection } : readsRegistration ? { ...registration } : { ...body };
      requests.push(redactAudit({ path, method: req.method, query: Object.fromEntries(url.searchParams), body: auditedBody }));
      if (path === deviceHostPath && req.method === "POST") return openDeviceHostSelection(req, res, selection);
      if (readsRegistration && req.method === "POST") return readLocalRegistration(req, res, registration, path === localSharePath);
      if (path === "/api/auth/me") return authRequired ? failure(res, "UNAUTHORIZED", 401) : json(res, { authEnabled: false, user: { userId: owner, username: owner, displayName: "Fixture user" } });
      if (path === "/api/engine-connections" && req.method === "GET") return json(res, { connections });
      if (req.method === "POST" && ["/api/engine-connections", "/api/engine-connections/test"].includes(path)) {
        const testing = path.endsWith("/test");
        if (!isConnectionInput(body, candidateFields, !testing) || ![body.name, body.endpoint, body.product_id, body.private_key_pem].every(value => value?.trim())) {
          return failure(res, "ENGINE_CONNECTION_INVALID", 400);
        }
        if (invalidCandidateEndpoints.has(body.endpoint)) return failure(res, "ENGINE_ENDPOINT_INVALID", 400);
        if (testing) {
          if (unsupportedTest) return failure(res, "ENGINE_IDENTITY_UNSUPPORTED", 501);
          return json(res, { product_id: body.product_id, product_auth_version: "1", product_key_version: "1", engine_api_version: "1" });
        }
        if (body.endpoint === unavailableCandidateSaveEndpoint) return failure(res, "ENGINE_UNAVAILABLE", 503);
        const created = {
          ...connection(`added-${connections.length}`, body.name), endpoint: body.endpoint, product_id: body.product_id,
          configuration_sharing_allowed: body.allow_configuration_snapshot ?? true, local_device_allowed: true,
        };
        connections.push(created);
        startLocalChannel(created);
        return json(res, created);
      }
      const selectTarget = path.match(/^\/api\/engine-connections\/([^/]+)\/select$/);
      if (selectTarget && req.method === "POST") {
        if (authRequired || (req.headers["x-user-id"] && req.headers["x-user-id"] !== owner)) return failure(res, "UNAUTHORIZED", authRequired ? 401 : 403);
        if (!isConnectionInput(body, ["expected_revision"]) || typeof body.expected_revision !== "string") {
          return failure(res, "ENGINE_CONNECTION_INVALID", 400);
        }
        if (!/^[1-9][0-9]*$/.test(body.expected_revision)) return failure(res, "INVALID_ENGINE_REVISION", 400);
        const selected = connections.find(item => item.connection_id === decodeURIComponent(selectTarget[1]) && item.owner_user_id === owner);
        if (!selected) return failure(res, "ENGINE_CONNECTION_NOT_FOUND", 404);
        if (selected.connection_revision !== body.expected_revision) return failure(res, "ENGINE_CONTEXT_STALE");
        if (selected.state !== "active") return failure(res, "ENGINE_CONNECTION_REMOVED");
        if (!selected.credential_configured) return failure(res, "ENGINE_CREDENTIAL_UNAVAILABLE", 503);
        if (selected.configuration_sharing_allowed) return json(res, selected);
        // Hold the simulated identity check so tests can observe the old window selection until the receipt arrives.
        await gate(`select:${selected.connection_id}`);
        if (unsupportedSelection) return failure(res, "ENGINE_IDENTITY_UNSUPPORTED", 501);
        if (selected.connection_revision !== body.expected_revision) return failure(res, "ENGINE_CONTEXT_STALE");
        Object.assign(selected, { configuration_sharing_allowed: true, connection_revision: String(BigInt(selected.connection_revision) + 1n) });
        return json(res, selected);
      }
      const target = path.match(/^\/api\/engine-connections\/([^/]+)(?:\/(test|sharing|local-device))?$/);
      if (target) {
        if (authRequired || (req.headers["x-user-id"] && req.headers["x-user-id"] !== owner)) return failure(res, "UNAUTHORIZED", authRequired ? 401 : 403);
        const c = connections.find(item => item.connection_id === decodeURIComponent(target[1]) && item.owner_user_id === owner);
        if (!c) return failure(res, "ENGINE_CONNECTION_NOT_FOUND", 404);
        const action = target[2];
        if (action === "local-device" && req.method === "POST") {
          if (Object.keys(body).length !== 2 || typeof body.allow !== "boolean" || typeof body.expected_revision !== "string") {
            return failure(res, "ENGINE_CONNECTION_INVALID", 400);
          }
          if (!/^[1-9][0-9]*$/.test(body.expected_revision)) return failure(res, "INVALID_ENGINE_REVISION", 400);
          if (body.expected_revision !== c.connection_revision) return failure(res, "ENGINE_CONTEXT_STALE");
          if (c.state !== "active") return failure(res, "ENGINE_CONNECTION_REMOVED");
          if (c.kind !== "manual_remote") return failure(res, "ENGINE_BUILTIN_PROTECTED", 400);
          Object.assign(c, { local_device_allowed: body.allow, connection_revision: String(BigInt(c.connection_revision) + 1n) });
          if (body.allow) startLocalChannel(c);
          else publishLocalChannel(c, null);
          return json(res, c);
        }
        const testing = action === "test" && req.method === "POST";
        const sharing = action === "sharing" && req.method === "POST";
        const editing = !action && req.method === "PATCH";
        const removing = !action && req.method === "DELETE";
        if (testing || sharing || editing || removing) {
          const fields = sharing || removing ? ["expected_revision"] : storedFields;
          if (!isConnectionInput(body, fields, sharing || editing) || typeof body.expected_revision !== "string"
            || (sharing && typeof body.allow_configuration_snapshot !== "boolean")
            || (editing && Object.hasOwn(body, "allow_configuration_snapshot") && body.endpoint === undefined)) {
            return failure(res, "ENGINE_CONNECTION_INVALID", 400);
          }
          if (!/^[1-9][0-9]*$/.test(body.expected_revision)) return failure(res, "INVALID_ENGINE_REVISION", 400);
          if (body.expected_revision !== c.connection_revision) return failure(res, "ENGINE_CONTEXT_STALE");
          if (c.state !== "active") return failure(res, "ENGINE_CONNECTION_REMOVED");
          if (invalidCandidateEndpoints.has(body.endpoint)) return failure(res, "ENGINE_ENDPOINT_INVALID", 400);
          if (testing) return unsupportedTest ? failure(res, "ENGINE_IDENTITY_UNSUPPORTED", 501) : json(res, identity(c));
          const revision = String(BigInt(c.connection_revision) + 1n);
          if (sharing) {
            Object.assign(c, { configuration_sharing_allowed: body.allow_configuration_snapshot, connection_revision: revision });
            return json(res, c);
          }
          if (editing) {
            const endpoint = body.endpoint ?? c.endpoint;
            if (c.kind === "builtin_local" && (body.endpoint !== undefined || body.private_key_pem !== undefined || body.product_key_version !== undefined)) {
              return failure(res, "ENGINE_BUILTIN_PROTECTED");
            }
            const sharingAllowed = body.allow_configuration_snapshot ?? (endpoint === c.endpoint && c.configuration_sharing_allowed);
            const targetChanged = endpoint !== c.endpoint;
            if (targetChanged && c.local_device_allowed) publishLocalChannel(c, null);
            Object.assign(c, { name: body.name ?? c.name, endpoint, connection_revision: revision, configuration_sharing_allowed: sharingAllowed });
            if (targetChanged) startLocalChannel(c);
            return json(res, c);
          }
          Object.assign(c, { state: "removed", connection_revision: revision });
          if (localChannels.has(c.connection_id)) publishLocalChannel(c, null);
          return json(res, { removed: true });
        }
      }
      if (path === "/api/projects" || path.startsWith("/api/projects/")) {
        if (authRequired || (req.headers["x-user-id"] && req.headers["x-user-id"] !== owner)) return failure(res, "UNAUTHORIZED", authRequired ? 401 : 403);
        const items = projects.map(({ project }) => project).filter(project => project.owner_user_id === owner);
        if (req.method === "GET" && path === "/api/projects") return json(res, { items });
        if (req.method === "GET" && /^\/api\/projects\/[^/]+$/.test(path)) {
          const project = items.find(item => item.id === decodeURIComponent(path.split("/").at(-1)));
          return project ? json(res, project) : failure(res, "NOT_FOUND", 404);
        }
      }
      if (isSessionCatalogRequest(path) && req.method === "GET") {
        if (authRequired || (req.headers["x-user-id"] && req.headers["x-user-id"] !== owner)) return failure(res, "UNAUTHORIZED", authRequired ? 401 : 403);
        const id = url.searchParams.get("connection_id");
        if (path === "/api/sessions") {
          if (url.searchParams.getAll("connection_id").length > 1 || id === "" || id && url.searchParams.get("unresolved_only") === "1") return failure(res, "INVALID_ARGUMENT", 400);
          const scoped = connections.find(item => item.connection_id === id && item.owner_user_id === owner);
          if (id && !scoped) return failure(res, "ENGINE_CONNECTION_NOT_FOUND", 404);
          if (scoped?.kind === "manual_remote" && url.searchParams.has("include_legacy")) return failure(res, "INVALID_ARGUMENT", 400);
          await gate(`list:${id ?? "owner"}`);
          // Preserve the shared first-screen fixture gate for its aggregate sidebar request.
          if (!id) await gate("list:builtin");
        }
        const reply = sessionCatalogFixtureResponse(url, sessions);
        return json(res, reply.json, reply.status ?? 200);
      }
      if (path === "/api/sessions/update" && req.method === "POST") {
        await gate("session-update");
        const item = sessions.find(item => item.id === body.id);
        if (!item) return failure(res, "SESSION_NOT_FOUND", 400);
        if (body.archived !== undefined) {
          const archived = Boolean(body.archived), code = mutationFailure(archived ? "archive" : "restore", item.id);
          if (code) return failure(res, code, mutationStatus(code));
          item.archived = archived ? 1 : 0;
          return json(res, { id: item.id, updated: true, archived, engine_archived: true });
        }
        for (const key of ["title", "pinned"]) if (body[key] !== undefined) item[key] = body[key];
        return json(res, { id: item.id, updated: true });
      }
      if (path === "/api/sessions/batch-update" && req.method === "POST") {
        await gate("batch-update");
        const archived = Boolean(body.archived), updated = [], failed = [];
        for (const id of [...new Set(body.ids ?? [])]) {
          const item = sessions.find(item => item.id === id);
          const code = !item ? "SESSION_NOT_FOUND" : mutationFailure(archived ? "archive" : "restore", id);
          if (code) { failed.push({ id, code, message: "Fixture request rejected" }); continue; }
          item.archived = archived ? 1 : 0; updated.push(id);
        }
        return json(res, { updated, archived, failed });
      }
      if (path === "/api/sessions/batch-delete" && req.method === "POST") {
        await gate("batch-delete");
        const deleted = [], missing = [], failed = [];
        for (const id of [...new Set(body.ids ?? [])]) {
          const item = sessions.find(item => item.id === id);
          if (!item) { missing.push(id); continue; }
          const code = !item.archived ? "SESSION_NOT_ARCHIVED" : mutationFailure("delete", id);
          if (code) { failed.push({ id, code, message: "Fixture request rejected" }); continue; }
          sessions = sessions.filter(item => item.id !== id); deleted.push(id);
        }
        return json(res, { deleted, missing, failed, engine_archive_failed: [] });
      }
      if (path === "/api/sessions/create") {
        if (![body.connection_id, body.window_id, body.selection_revision, body.request_id].every(value => typeof value === "string" && value)) return failure(res, "ENGINE_SELECTION_REQUIRED", 400);
        const c = connections.find(item => item.connection_id === body.connection_id && item.state === "active"); if (!c) return failure(res, "ENGINE_CONNECTION_NOT_FOUND", 404);
        const device = listedDevices().find(item => item.device_id === body.standalone_device_id);
        if (!device) return failure(res, "DEVICE_NOT_FOUND", 404);
        if (c.kind === "manual_remote") {
          if (!c.configuration_sharing_allowed) return failure(res, "ENGINE_RESOURCE_SHARING_REQUIRED", 403);
          if (device.type === "local" && (!c.local_device_allowed || localChannels.get(c.connection_id)?.state !== "ready")) return failure(res, "ENGINE_DEVICE_NOT_READY");
        }
        if (body.project_id || body.project_path || body.workspaces || body.active_workspace_id) return failure(res, "INVALID_ARGUMENT", 400);
        await gate(`create:${body.connection_id}`);
        let created = sessions.find(s => s.fixture_request_id === body.request_id);
        if (!created) {
          const id = `new-${sessions.length + 1}`, workspaceId = `ws-fixture-${id}`;
          created = { ...session(id, c.connection_id, body.title || "New fixture session"), fixture_request_id: body.request_id,
            workspaces: [{ id: workspaceId, device_id: device.device_id, path: `${device.config.root_path}/workspaces/${workspaceId}` }], active_workspace_id: workspaceId };
          sessions.push(created);
        }
        const { fixture_request_id: _, ...dto } = created; return json(res, { ...dto, status: "created" });
      }
      if (path === "/api/sessions/chat") {
        if (["connection_id", "endpoint", "engine_url"].some(key => key in body)) return failure(res, "ENGINE_CONTEXT_OVERRIDE_FORBIDDEN", 400);
        const s = sessions.find(item => item.id === body.session_id); if (!s) return failure(res, "SESSION_NOT_FOUND", 404);
        const c = connections.find(item => item.connection_id === s.connection_id);
        if (c.kind === "manual_remote" && !c.configuration_sharing_allowed) return failure(res, "ENGINE_RESOURCE_SHARING_REQUIRED", 403);
        return json(res, { status: "delivered", request_id: body.request_id });
      }
      if (path === "/api/sessions/status") return json(res, { items: sessions.filter(s => body.session_ids?.includes(s.id)).map(idleSessionStatus), server_time: timestamp });
      if (path === "/api/sessions/timeline/read" && req.method === "POST") {
        await gate("timeline");
        await gate(`timeline:${body.session_id}`);
        if (timelineFailure) return failure(res, timelineAuthFailure || timelineLoginFailure ? "UNAUTHORIZED" : "INVALID_ARGUMENT", timelineLoginFailure ? 401 : timelineAuthFailure ? 502 : 400);
        const target = sessions.find(item => item.id === body.session_id);
        if (!target || (body.agent_id !== undefined && body.agent_id !== target.agent_id)) return failure(res, "AGENT_NOT_FOUND", 404);
        const { model: selectedModel, ...summary } = agent();
        return json(res, observationOpening(target.id, target.agent_id, {
          agent: { ...summary, model_id: selectedModel.id, thinking_level: selectedModel.thinking_level },
        }));
      }
      if (path === "/api/sessions/updates/subscribe" && req.method === "POST") {
        const target = sessions.find(item => item.id === body.session_id);
        if (!target || (body.agent_id !== undefined && body.agent_id !== target.agent_id)) return failure(res, "AGENT_NOT_FOUND", 404);
        if (body.observation_cursor !== observationOpening(target.id, target.agent_id).observation_cursor) return failure(res, "INVALID_ARGUMENT", 400);
        res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store", Connection: "keep-alive" }); streams.add(res);
        res.write('event: live_snapshot\ndata: {"items":[]}\n\n');
        res.on("close", () => streams.delete(res)); return;
      }
      if (path === "/api/sessions/processes" && req.method === "POST") {
        if (typeof body.session_id !== "string" || !body.session_id) return failure(res, "SESSION_ID_REQUIRED", 400);
        if (!sessions.some(item => item.id === body.session_id)) return failure(res, "SESSION_NOT_FOUND", 404);
        return json(res, { session_id: body.session_id, processes: [] });
      }
      if (path === "/api/terminals/list") return json(res, { terminals: [] });
      if (path === "/api/sessions/processes/log") return failure(res, "PROCESS_NOT_FOUND", 400);
      if (path === "/api/sessions/accepted-rules") return json(res, { session_id: url.searchParams.get("session_id"), rules: [] });
      if (path === "/api/sessions/mark-read") return json(res, { last_read_completed_run_id: body.completed_run_id, last_read_completed_rev: body.rev });
      if (path === "/api/permission/presets") return json(res, { presets: [] });
      if (["/api/models", "/api/models/available"].includes(path)) return json(res, { items: [model] });
      if (path === "/api/models/model-policy") return json(res, []);
      if (path === "/api/devices") return json(res, { items: listedDevices(), default_device_id: workspaceDevice.device_id });
      if (path === "/api/devices/status") return json(res, createDeviceStatusFixture(listedDevices().map(device => ({
        device_id: device.device_id, type: device.type, online: true, root_path: device.config.root_path,
      }))));
      if (path === "/api/git/status" || path === "/api/files/list" || path === "/api/files/batch-list") {
        const deviceId = path === "/api/git/status" ? url.searchParams.get("device_id") : body.deviceId;
        const paths = path === "/api/git/status" ? [url.searchParams.get("path")] : path === "/api/files/list" ? [body.path] : body.paths;
        if (!listedDevices().some(device => device.device_id === deviceId)) return failure(res, "DEVICE_NOT_FOUND", 404);
        if (!Array.isArray(paths) || !paths.length || paths.some(directory => !sessions.some(item => item.workspaces.some(workspace => workspace.device_id === deviceId && workspace.path === directory)))) return failure(res, "FILE_NOT_FOUND", 404);
        // Newly allocated fixture workspaces contain no files and are not git repositories.
        if (path === "/api/git/status") return json(res, { device_id: deviceId, path: paths[0], state: "not_repo", repo_root: "", reason: "" });
        if (path === "/api/files/list") return json(res, { deviceId, path: paths[0], entries: [] });
        return json(res, { results: paths.map(directory => ({ path: directory, entries: [] })) });
      }
      if (path === "/api/settings") return json(res, {});
      if (["/api/providers", "/api/tools", "/api/skills", "/api/agents"].includes(path)) return json(res, { items: [], total: 0 });
      unexpected.push({ path, method: req.method }); return failure(res, "FIXTURE_UNEXPECTED_API", 501);
    }
    const file = resolve(dist, `.${path === "/" ? "/index.html" : path}`);
    if (!file.startsWith(dist + sep) && file !== resolve(dist, "index.html")) return failure(res, "FIXTURE_STATIC_DENIED", 403);
    let content = await readFile(file);
    if (extname(file) === ".html") {
      const bootstrap = "<script>localStorage.setItem('anywhere.selection.modelId','fixture-model');localStorage.setItem('anywhere.selection.thinking','off');localStorage.setItem('anywhere.selection.permission','workspace_default');</script>";
      const badge = '<div style="position:fixed;right:8px;bottom:8px;z-index:99999;pointer-events:none;background:#fff1b8;color:#111;padding:3px 8px;font:11px system-ui">API FIXTURE · 非真实部署/安装环境</div>';
      content = Buffer.from(content.toString().replace("<head>", `<head>${bootstrap}`).replace("<body>", `<body>${badge}`));
    }
    const types = { ".html": "text/html; charset=utf-8", ".js": "application/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".png": "image/png" };
    res.writeHead(200, { "Content-Type": types[extname(file)] ?? "application/octet-stream", "Content-Security-Policy": "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; worker-src 'self' blob:" }); res.end(content);
  } catch (error) { if (!res.headersSent) json(res, { error: "Fixture server error", code: error?.code === "ENOENT" ? "FIXTURE_NOT_FOUND" : "FIXTURE_ERROR" }, 404); else res.end(); }
});
const port = Number(process.env.ENGINE_FIXTURE_PORT ?? 0);
server.listen(port, "127.0.0.1", () => console.log(`ENGINE_FIXTURE_URL=http://127.0.0.1:${server.address().port}`));
for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => {
  for (const observer of deviceHostObservers) observer.close("shutdown");
  for (const response of streams) response.end();
  server.close(() => process.exit(0));
});
