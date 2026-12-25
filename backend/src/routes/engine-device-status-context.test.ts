import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Request, Response } from "express";
import type { engineBackendServices } from "../services/engine/backend-context";
import type { EngineRequestScope } from "../services/engine/request-context";

const state = vi.hoisted(() => ({ scope: undefined as EngineRequestScope | undefined }));
vi.mock("./engine-connections", () => ({ enginePrincipalForRequest: () => ({ owner_user_id: "alice", authentication_mode: "trusted_local_single_user", principal_epoch: "1" }) }));
vi.mock("../services/engine/request-context", () => ({ withEngineRequest: (scope: EngineRequestScope, work: () => void) => { state.scope = scope; work(); } }));
vi.mock("../services/side-chat", () => ({ sideChatSourceSessionId: () => undefined }));
vi.mock("../services/side-chat-registry", () => ({ hostedSideChatIds: () => [], isDeletedSideChat: () => false, isHostedSideChat: () => false }));
vi.mock("../services/auth-service", () => ({ authService: { requireUser: vi.fn() } }));
vi.mock("../services/default-user", () => ({ defaultUserId: () => "alice" }));
import { createEngineSessionContextMiddleware } from "./engine-session-context";

beforeEach(() => { state.scope = undefined; });
function run(body: Record<string, unknown>, mount = "/api/devices", route = "/status") {
  const resolve = vi.fn((principal, input) => {
    if (input.connection_id === "foreign") throw Object.assign(new Error("not owned"), { code: "ENGINE_CONNECTION_NOT_FOUND", status: 404 });
    return { principal, connection: { connection_id: input.connection_id }, target: { scope: "new_session" } };
  });
  const services = { resolver: { resolveForNewSession: resolve }, store: { primaryBuiltin: vi.fn() }, clients: {}, keys: {}, reverseDevices: {} } as unknown as ReturnType<typeof engineBackendServices>;
  const ensureBuiltin = vi.fn();
  const middleware = createEngineSessionContextMiddleware(() => services, ensureBuiltin);
  const req = { body, query: {}, headers: {}, get: () => undefined, method: "POST", baseUrl: mount, path: route } as unknown as Request;
  const status = vi.fn(), json = vi.fn();
  const res = { status, json } as unknown as Response; status.mockReturnValue(res);
  const next = vi.fn(); middleware(req, res, next);
  return { resolve, ensureBuiltin, status, json, next };
}

describe("explicit device status connection context without network or SDK", () => {
  it("authorizes the selected connection for the current owner without initializing a builtin or an execution runtime", () => {
    const result = run({ connection_id: "selected" });
    expect(result.next).toHaveBeenCalledOnce(); expect(result.ensureBuiltin).not.toHaveBeenCalled();
    expect(result.resolve).toHaveBeenCalledWith(expect.objectContaining({ owner_user_id: "alice" }), expect.objectContaining({ connection_id: "selected", window_id: "device-status" }));
    expect(state.scope?.context?.connection.connection_id).toBe("selected");
  });
  it.each(["foreign", "", 3])("rejects an unowned or malformed selection %j", connection_id => {
    const result = run({ connection_id });
    expect(result.next).not.toHaveBeenCalled(); expect(result.status).toHaveBeenCalledWith(connection_id === "foreign" ? 404 : 400);
  });
  it.each([{ session_id: "session" }, { session_ids: ["session"] }, { ids: ["session"] }, { engine_url: "https://untrusted.invalid" }])("does not use explicit device selection to override a session or engine address %j", extra => {
    const result = run({ connection_id: "selected", ...extra });
    expect(result.next).not.toHaveBeenCalled(); expect(result.status).toHaveBeenCalledWith(400);
  });
  it("retains the existing session-route override refusal", () => {
    const result = run({ connection_id: "selected" }, "/api/sessions", "/chat");
    expect(result.next).not.toHaveBeenCalled(); expect(result.json).toHaveBeenCalledWith(expect.objectContaining({ code: "ENGINE_CONTEXT_OVERRIDE_FORBIDDEN" }));
  });
});
