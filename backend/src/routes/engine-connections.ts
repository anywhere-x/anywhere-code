import { Router, type Request } from "express";
import { TransportError, ProtocolError } from "@anywhere-x/engine-sdk";
import type { CreateEngineConnectionInput, EditEngineConnectionInput, EngineConnectionCandidateInput, StoredEngineConnectionTestInput } from "../../../contracts/engine-connections";
import { productConfig } from "../config";
import { defaultUserId } from "../services/default-user";
import type { AuthenticatedRequest } from "../middleware/auth";
import { engineFailure, newEnginePrincipal, type TrustedEnginePrincipal } from "../services/engine/context";
import { engineErrorHttpStatus } from "../services/engine/http-timeout";
import type { EngineConnectionDirectory } from "../services/engine/connection-directory";

/** Auth middleware must run first. Auth-off accepts only the trusted profile user, never arbitrary X-User-Id. */
export function enginePrincipalForRequest(req: Request & AuthenticatedRequest): TrustedEnginePrincipal {
  const owner = productConfig.auth.authEnabled ? req.authUserId?.trim() : defaultUserId();
  if (!owner) engineFailure("UNAUTHORIZED", "Authenticated user identity is required", 401);
  if (!productConfig.auth.authEnabled && req.get("X-User-Id") && req.get("X-User-Id") !== owner) engineFailure("UNAUTHORIZED", "Trusted local mode supports only the profile user", 403);
  return newEnginePrincipal(owner, productConfig.auth.authEnabled);
}
const candidateFields = ["name", "endpoint", "product_id", "product_key_version", "private_key_pem"];
const storedCandidateFields = ["expected_revision", "name", "endpoint", "product_key_version", "private_key_pem"];
const sharingFields = ["allow_configuration_snapshot"];

function inputObject(value: unknown, stringFields: string[], booleanFields: string[] = []): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) engineFailure("ENGINE_CONNECTION_INVALID", "An object is required", 400);
  const object = value as Record<string, unknown>;
  const invalid = Object.entries(object).some(([key, field]) =>
    !(stringFields.includes(key) && typeof field === "string") && !(booleanFields.includes(key) && typeof field === "boolean"));
  if (invalid) engineFailure("ENGINE_CONNECTION_INVALID", "Unknown connection fields or invalid field types", 400);
  return object;
}
/** Mounted after user authentication. Every operation derives owner from the trusted request identity. */
export function createEngineConnectionsRouter(directory: EngineConnectionDirectory, ensureBuiltinReference?: (principal: TrustedEnginePrincipal) => string | null): Router {
  const router = Router();
  const wrap = (work: (req: Request, principal: TrustedEnginePrincipal) => Promise<unknown> | unknown) => async (req: Request, res: import("express").Response) => {
    try { res.json(await work(req, enginePrincipalForRequest(req))); }
    catch (error) {
      const e = error as { code?: string; status?: number; retryable?: boolean; cause?: { name?: string } };
      const transport = error instanceof TransportError;
      const timeout = transport && ["TimeoutError", "AbortError"].includes(e.cause?.name ?? "");
      // Never reflect remote error text or arbitrary exception messages (they may contain supplied secrets).
      res.status(engineErrorHttpStatus(error, transport ? (timeout ? 504 : 503) : 502)).json({ error: "Engine connection request failed", code: e.code ?? (transport ? (timeout ? "ENGINE_TIMEOUT" : "ENGINE_UNAVAILABLE") : error instanceof ProtocolError ? "ENGINE_PROTOCOL" : "ENGINE_CONNECTION_FAILED"), retryable: e.retryable ?? transport });
    }
  };
  router.get("/", wrap((_req, principal) => {
    ensureBuiltinReference?.(principal);
    return { connections: directory.list(principal) };
  }));
  router.post("/test", wrap((req, principal) => directory.test(principal, inputObject(req.body, candidateFields) as unknown as EngineConnectionCandidateInput)));
  router.post("/", wrap((req, principal) => directory.create(principal, inputObject(req.body, candidateFields, sharingFields) as unknown as CreateEngineConnectionInput)));
  router.post("/:connectionId/select", wrap((req, principal) => {
    const body = inputObject(req.body, ["expected_revision"]);
    return directory.select(principal, String(req.params.connectionId), String(body.expected_revision ?? ""));
  }));
  router.post("/:connectionId/revalidate", wrap((req, principal) => {
    const body = inputObject(req.body, ["expected_revision"]);
    return directory.revalidate(principal, String(req.params.connectionId), String(body.expected_revision ?? ""));
  }));
  router.post("/:connectionId/sharing", wrap((req, principal) => {
    const body = inputObject(req.body, ["expected_revision"], sharingFields);
    if (typeof body.expected_revision !== "string" || typeof body.allow_configuration_snapshot !== "boolean") engineFailure("ENGINE_CONNECTION_INVALID", "Explicit sharing choice and expected revision are required", 400);
    return directory.store.setConfigurationSharing(principal.owner_user_id, String(req.params.connectionId), body.expected_revision, body.allow_configuration_snapshot);
  }));
  // Turns this computer's device access for one remote connection on or off. Independent of configuration sharing.
  router.post("/:connectionId/local-device", wrap(async (req, principal) => {
    const body = inputObject(req.body, ["expected_revision"], ["allow"]);
    if (typeof body.expected_revision !== "string" || typeof body.allow !== "boolean") engineFailure("ENGINE_CONNECTION_INVALID", "An explicit device access choice and expected revision are required", 400);
    return directory.setLocalDeviceAllowed(principal, String(req.params.connectionId), body.expected_revision, body.allow);
  }));
  router.post("/:connectionId/test", wrap((req, principal) => directory.testStored(principal, String(req.params.connectionId), inputObject(req.body, storedCandidateFields) as unknown as StoredEngineConnectionTestInput)));
  router.patch("/:connectionId", wrap((req, principal) => directory.edit(principal, String(req.params.connectionId), inputObject(req.body, storedCandidateFields, sharingFields) as unknown as EditEngineConnectionInput)));
  router.delete("/:connectionId", wrap((req, principal) => {
    const body = inputObject(req.body, ["expected_revision"]);
    directory.remove(principal, String(req.params.connectionId), String(body.expected_revision ?? ""));
    return { removed: true };
  }));
  return router;
}
