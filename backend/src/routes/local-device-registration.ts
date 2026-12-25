import type { RequestHandler } from "express";
import type { LocalDeviceRegistrationCredentialsDTO, LocalDeviceRegistrationReadInput } from "../../../contracts/local-device-registration";
import { productConfig } from "../config";
import { isAllowedHostHeader } from "../middleware/origin-guard";
import type { engineBackendServices } from "../services/engine/backend-context";
import { EngineContextError, engineFailure } from "../services/engine/context";
import { BUILTIN_LOCAL_DEVICE_ID } from "../services/device-resolver";
import { normalizeDeviceRoot } from "../services/device-data-root";
import { enginePrincipalForRequest } from "./engine-connections";

const loopbackAddresses = new Set(["127.0.0.1", "::1", "::ffff:127.0.0.1"]);

/** An explicit secret read for an existing registration. Status and device catalogue reads are always redacted. */
export function createLocalDeviceRegistrationHandler(
  services: () => Pick<ReturnType<typeof engineBackendServices>, "store" | "vault">,
): RequestHandler {
  return (req, res) => {
    res.set("Cache-Control", "no-store");
    try {
      const principal = enginePrincipalForRequest(req);
      if (principal.authentication_mode === "trusted_local_single_user"
        && (!loopbackAddresses.has(req.socket.remoteAddress ?? "") || !isAllowedHostHeader(req.headers.host))) {
        engineFailure("LOCAL_DEVICE_REGISTRATION_LOCAL_ONLY", "Sign in or open these settings on the local computer", 403);
      }
      const body: unknown = req.body;
      if (!body || typeof body !== "object" || Array.isArray(body) || Object.keys(body).length !== 1
        || !("connection_id" in body) || typeof body.connection_id !== "string" || !body.connection_id.trim()) {
        engineFailure("INVALID_ARGUMENT", "Select the cloud engine where this device is registered", 400);
      }
      const { connection_id } = body as LocalDeviceRegistrationReadInput;
      const { store, vault } = services();
      const owner = principal.owner_user_id;
      const connection = store.connection(owner, connection_id);
      if (!connection || connection.owner_user_id !== owner || connection.kind !== "manual_remote" || connection.state !== "active") {
        engineFailure("ENGINE_CONNECTION_NOT_FOUND", "Remote engine connection not found", 404);
      }
      if (!connection.credential_configured) {
        engineFailure("ENGINE_CREDENTIAL_UNAVAILABLE", "This Engine connection has no usable credential", 403);
      }
      if (!connection.local_device_allowed) {
        engineFailure("LOCAL_DEVICE_NOT_SHARED", "This computer is not connected to the selected Engine", 403);
      }
      const registration = vault.readRegisteredReverseDevice({
        ownerUserId: owner, connectionId: connection.connection_id, productId: connection.product_id,
        engineUrl: connection.endpoint, deviceRef: BUILTIN_LOCAL_DEVICE_ID,
      });
      if (!registration) engineFailure("LOCAL_DEVICE_NOT_REGISTERED", "This device has not registered with the selected engine", 404);
      const result: LocalDeviceRegistrationCredentialsDTO = {
        connection_id: connection.connection_id,
        engine_url: connection.endpoint,
        product_id: connection.product_id,
        endpoint: registration.endpoint,
        root_path: normalizeDeviceRoot(productConfig.localDeviceDataRoot),
        device_token: registration.credential,
      };
      res.json(result);
    } catch (error) {
      const status = error instanceof EngineContextError ? error.status : 500;
      const code = error instanceof EngineContextError ? error.code : "LOCAL_DEVICE_REGISTRATION_READ_FAILED";
      res.status(status).json({ code, error: "Could not read the local device registration", retryable: false });
    }
  };
}
