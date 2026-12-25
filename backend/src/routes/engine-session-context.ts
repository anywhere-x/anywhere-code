import type { RequestHandler } from "express";
import { randomUUID } from "node:crypto";
import { enginePrincipalForRequest } from "./engine-connections";
import { engineFailure, type EngineContext, type TrustedEnginePrincipal } from "../services/engine/context";
import { withEngineRequest } from "../services/engine/request-context";
import type { engineBackendServices } from "../services/engine/backend-context";
import { sideChatSourceSessionId } from "../services/side-chat";
import { hostedSideChatIds, isDeletedSideChat, isHostedSideChat } from "../services/side-chat-registry";
import { authService } from "../services/auth-service";
import { defaultUserId } from "../services/default-user";

export interface EngineSessionContextOptions {
  /** Explicit GET-only product metadata paths, relative to this middleware's mount. Default: none. */
  metadataReadPaths?: readonly string[];
}

/** Capture authorized bindings; product-only reads must be declared by the mounting owner. */
export function createEngineSessionContextMiddleware(services: () => ReturnType<typeof engineBackendServices>, ensureBuiltinReference?: (principal: TrustedEnginePrincipal) => string | null, options: EngineSessionContextOptions = {}): RequestHandler {
  const metadataReadPaths = new Set(options.metadataReadPaths ?? []);
  return (req, res, next) => {
    try {
      const principal = enginePrincipalForRequest(req), backend = services();
      const body = req.body && typeof req.body === "object" ? req.body as Record<string, unknown> : {};
      // A deleted side has no remaining Engine binding. Its owner+host product receipt
      // authorizes confirmation only; it must not initialize or re-access an Engine session.
      const deletionReceipt = req.baseUrl === "/api/sessions" && req.method === "POST" && req.path === "/delete"
        && typeof body.id === "string" && isDeletedSideChat(principal.owner_user_id, body.id);
      const productMetadataRead = req.method === "GET" && metadataReadPaths.has(req.path);
      const removeReference = req.baseUrl === "/api/sessions" && req.method === "POST" && req.path === "/remove-reference";
      const productOnly = productMetadataRead || deletionReceipt || removeReference;
      const deviceProbePath = req.baseUrl.toLowerCase() === "/api/devices" && req.method === "POST"
        ? req.path.toLowerCase().replace(/\/$/, "") : undefined;
      // Creating the dedicated account is the first step of an installation, bound to the same Engine connection.
      const installsDevice = deviceProbePath === "/https-install" || deviceProbePath === "/https-install/check-host"
        || deviceProbePath === "/https-install/create-account";
      const startsDevice = deviceProbePath === "/https-start" || deviceProbePath === "/https-start/check-host";
      const importsDevice = deviceProbePath === "/share/import";
      const exportsLocalDevice = deviceProbePath === "/share/export-local";
      const windowId = req.get("X-Anywhere-Window-Id"), selectionRevision = req.get("X-Anywhere-Selection-Revision");
      const reverseDeviceWindow = windowId && selectionRevision ? { window_id: windowId, selection_revision: selectionRevision } : undefined;
      // Checking a WebSocket device before saving it addresses an Engine the same way testing a saved one does.
      const deviceConnectionSelection = installsDevice || startsDevice || importsDevice || exportsLocalDevice
        || ((deviceProbePath === "/status" || deviceProbePath === "/test" || deviceProbePath === "/ws-check") && body.connection_id !== undefined);
      if (deviceConnectionSelection && (typeof body.connection_id !== "string" || !body.connection_id.trim())) engineFailure("ENGINE_SELECTION_REQUIRED", "Device actions require a valid connection reference", 400);
      if (deviceConnectionSelection && ["session_id", "session_ids", "ids"].some(field => body[field] !== undefined || req.query[field] !== undefined)) engineFailure("ENGINE_CONTEXT_OVERRIDE_FORBIDDEN", "Device selection cannot override a session binding", 400);
      // A catalogue status read that names a view per device addresses several Engines in one request. No single
      // Engine is the request's own, so none is captured here: the route authorizes each view on its own. The
      // request is still fenced: it names exactly its list of views and cannot borrow a session's binding.
      const deviceViews = deviceProbePath === "/status" && !deviceConnectionSelection && body.devices !== undefined;
      if (deviceViews) {
        if (!Array.isArray(body.devices) || body.devices.length === 0 || body.devices.length > 500
          || Object.keys(body).some(field => field !== "devices")
          || ["session_id", "session_ids", "ids", "connection_id", "device_id"].some(field => req.query[field] !== undefined)) {
          engineFailure("ENGINE_CONTEXT_OVERRIDE_FORBIDDEN", "A per-device status read carries only its list of device views", 400);
        }
        for (const view of body.devices as unknown[]) {
          const { device_id, connection_id, ...rest } = (view ?? {}) as Record<string, unknown>;
          if (!view || typeof view !== "object" || Array.isArray(view) || typeof device_id !== "string" || !device_id.trim()
            || typeof connection_id !== "string" || !connection_id.trim() || Object.keys(rest).length) {
            engineFailure("ENGINE_SELECTION_REQUIRED", "Each device view names a device and the Engine connection it is read through", 400);
          }
        }
      }
      // Copying this computer's settings is addressed to the request's connection; it no longer needs a window to
      // have selected that Engine, so missing window headers are not an error. A supplied pair is still validated
      // because the legacy SSH bridge reads it.
      if (exportsLocalDevice && reverseDeviceWindow && (!/^[ -~]{1,128}$/.test(reverseDeviceWindow.window_id)
        || !/^[1-9][0-9]{0,31}$/.test(reverseDeviceWindow.selection_revision))) {
        engineFailure("ENGINE_SELECTION_REQUIRED", "The window selection headers are malformed", 400);
      }
      // Status batches address only the captured bindings of the requested product sessions.
      const sessionStatusBatch = req.baseUrl === "/api/sessions" && req.method === "POST" && req.path === "/status";
      const sessionSearch = req.baseUrl === "/api/sessions" && req.method === "POST" && req.path === "/search";
      if (sessionSearch && Object.keys(body).some(key => key !== "query" && key !== "offset")) engineFailure("INVALID_ARGUMENT", "Search scope comes from the owner directory", 400);
      const usePrimary = !productOnly && !deviceConnectionSelection && !deviceViews && !sessionStatusBatch && !sessionSearch;
      // Sync the current host credentials only if the request targets the builtin connection.
      const refreshBuiltin = usePrimary && ensureBuiltinReference ? () => ensureBuiltinReference(principal) : undefined;
      const sessions = new Map<string, EngineContext>(), unavailableSessions = new Map<string, string>();
      if ((installsDevice || importsDevice) && typeof body.request_id !== "string") engineFailure("INVALID_REQUEST_ID", "Device registration requires a stable request identity", 400);
      const requestId = typeof body.request_id === "string" ? body.request_id : randomUUID();
      let context: EngineContext | undefined;
      if (req.path === "/create") {
        if (typeof body.connection_id !== "string" || typeof body.window_id !== "string" || typeof body.selection_revision !== "string" || typeof body.request_id !== "string") engineFailure("ENGINE_SELECTION_REQUIRED", "New sessions require an explicit window connection and stable request identity", 400);
        // The client may own its product session id before the Engine does: a Home draft carries resources
        // under this id and activation must commit exactly that identity. Validation happens here, once,
        // so both the replay lookup and the creation facade can trust the captured value.
        const declaredId = body.id;
        if (declaredId !== undefined) {
          if (sideChatSourceSessionId(body.side_chat_source)) engineFailure("INVALID_ARGUMENT", "Side Chat creation computes its product session id server-side", 400);
          if (typeof declaredId !== "string" || !/^ps_[0-9a-f]{32}$/.test(declaredId)) engineFailure("INVALID_ARGUMENT", "A client-declared session id must be ps_ plus 32 lowercase hex characters", 400);
        }
        context = backend.resolver.resolveForNewSession(principal, { connection_id: body.connection_id, window_id: body.window_id, selection_revision: body.selection_revision, request_id: body.request_id }, refreshBuiltin);
        const sourceId = sideChatSourceSessionId(body.side_chat_source);
        if (sourceId) {
          const source = backend.resolver.resolveForSession(principal, { product_session_id: sourceId, request_id: requestId });
          if (source.connection.connection_id !== context.connection.connection_id || source.connection.product_id !== context.connection.product_id) {
            engineFailure("SIDE_CHAT_CONNECTION_MISMATCH", "Side Chat must use the authorized source connection", 403);
          }
          sessions.set(sourceId, source);
        }
      } else {
        const catalogSelection = req.path === "/" || (productMetadataRead && req.path === "/projects");
        if (["connection_id", "engine_url", "endpoint", "deployment_id", "engine_context"].some(field => (body[field] !== undefined && !(deviceConnectionSelection && field === "connection_id")) || (req.query[field] !== undefined && !(catalogSelection && field === "connection_id")))) engineFailure("ENGINE_CONTEXT_OVERRIDE_FORBIDDEN", "Existing sessions route by their authorized stored binding", 400);
        if (deviceConnectionSelection) {
          // The local-device export names its actual connected window. Imports
          // carry the Engine for this operation without changing window selection.
          const localClaim = exportsLocalDevice ? reverseDeviceWindow : undefined;
          const window = localClaim?.window_id ?? (installsDevice ? "device-https-install" : startsDevice ? "device-https-start"
            : importsDevice ? "device-share-import" : deviceProbePath === "/test" ? "device-test"
            : deviceProbePath === "/ws-check" ? "device-ws-check" : "device-status");
          context = backend.resolver.resolveForNewSession(principal, {
            connection_id: body.connection_id as string, window_id: window,
            selection_revision: localClaim?.selection_revision ?? "1", request_id: requestId,
          });
        }
        const metadataOnly = req.path === "/mark-read" || (req.path === "/update" && body.archived === undefined && body.workspaces === undefined && body.project_id === undefined && body.project_path === undefined);
        // Only these explicitly mounted session mutations use `id`; device/resource ids never become sessions.
        const usesProductId = req.baseUrl === "/api/sessions" && req.method === "POST" && ["/update", "/delete"].includes(req.path);
        const id = usesProductId ? (typeof body.id === "string" ? body.id : undefined)
          : typeof body.session_id === "string" ? body.session_id : typeof req.query.session_id === "string" ? req.query.session_id : undefined;
        if (id && !metadataOnly && !productOnly) {
          context = backend.resolver.resolveForSession(principal, { product_session_id: id, request_id: requestId }, refreshBuiltin);
          sessions.set(id, context);
        }
        if (!context && usePrimary) {
          // Session-less reads use the explicitly declared primary, independently of list order.
          const builtinId = ensureBuiltinReference
            ? ensureBuiltinReference(principal)
            : backend.store.primaryBuiltin(principal.owner_user_id)?.connection_id;
          if (builtinId) context = backend.resolver.resolveForNewSession(principal, { connection_id: builtinId, window_id: "engine-scope", selection_revision: "1", request_id: requestId });
        }
        const batch = productOnly ? [] : Array.isArray(body.session_ids) ? body.session_ids : Array.isArray(body.ids) ? body.ids : [];
        for (const candidate of batch) {
          if (typeof candidate !== "string" || !backend.store.ownsSession(principal.owner_user_id, candidate)) continue;
          try {
            const captured = backend.resolver.resolveForSession(principal, { product_session_id: candidate, request_id: requestId });
            sessions.set(candidate, captured);
          } catch (error) {
            const partialBatch = req.baseUrl === "/api/sessions" && req.method === "POST" && ["/batch-update", "/batch-delete"].includes(req.path);
            if (req.path !== "/status" && !partialBatch) throw error;
            unavailableSessions.set(candidate, (error as { code?: string }).code ?? "ENGINE_CONTEXT_REQUIRED");
          }
        }
      }
      const captureHostedSideSession = (hostId: string, sideId: string): void => {
        if (!sessions.has(hostId) || !isHostedSideChat(principal.owner_user_id, hostId, sideId)) engineFailure("ENGINE_BINDING_REQUIRED", "Side Chat resource ownership was not authorized", 403);
        const existing = sessions.get(sideId);
        if (existing) { backend.clients.assert(existing); return; }
        const unavailable = unavailableSessions.get(sideId);
        if (unavailable) engineFailure(unavailable, "Side Chat resource binding could not be resolved");
        const captured = backend.resolver.resolveForSession(principal, { product_session_id: sideId, request_id: requestId });
        sessions.set(sideId, captured);
        unavailableSessions.delete(sideId);
      };
      const closesResources = req.baseUrl === "/api/sessions" && req.method === "POST"
        && (["/delete", "/batch-delete"].includes(req.path) || (["/update", "/batch-update"].includes(req.path) && Boolean(body.archived)));
      if (closesResources) {
        for (const hostId of [...sessions.keys()]) {
          for (const sideId of hostedSideChatIds(principal.owner_user_id, hostId)) {
            try { captureHostedSideSession(hostId, sideId); }
            catch (error) { unavailableSessions.set(sideId, (error as { code?: string }).code ?? "ENGINE_CONTEXT_REQUIRED"); }
          }
        }
      }
      // The same trusted resolver remains available after acquiring a host lock: an earlier
      // queued create may have registered one more side session since middleware entry.
      const credentials = structuredClone({ cookie: req.headers.cookie, authorization: req.headers.authorization, "x-ls-token": req.headers["x-ls-token"] });
      const assertPrincipalCurrent = async (): Promise<void> => {
        const owner = principal.authentication_mode === "authenticated_user"
          ? (await authService.requireUser(credentials)).userId : defaultUserId();
        if (owner !== principal.owner_user_id) engineFailure("ENGINE_OWNER_MISMATCH", "The current product account changed", 403);
      };
      // This computer's channel follows the connection's device grant, not a window. Make sure it is open for the
      // request's connection without waiting: an account other than the host owner gets its channel on its first
      // request, and a channel fenced by a credential change is reopened. It runs before the handler so the
      // channel entry exists when the handler reads it; the handler still sees the channel's real state. This is
      // best effort and is contained here: nothing about it may turn the request into an error, because the
      // request is answered from the channel's real state either way.
      try { if (context) backend.reverseDevices?.ensureChannel?.(principal, context.connection); }
      catch { /* A later request, or the switch, opens the channel if this did not. */ }
      withEngineRequest({ principal, context, sessions, clients: backend.clients, keys: backend.keys, store: backend.store, vault: backend.vault, reverseDevices: backend.reverseDevices, reverseDeviceWindow, assertPrincipalCurrent, pendingBindings: new Map(), unavailableSessions, sessionStatusBatch, captureHostedSideSession, ...(context?.target.scope === "new_session" && req.path === "/create" && typeof body.id === "string" ? { declaredNewSessionId: body.id } : {}) }, next);
    } catch (error) {
      const e = error as { status?: number; code?: string };
      res.status(e.status ?? 409).json({ error: "Engine session ownership could not be resolved", code: e.code ?? "ENGINE_CONTEXT_REQUIRED", retryable: false });
    }
  };
}
