import { randomUUID } from "node:crypto";
import { Router, type Request, type Response } from "express";
import { newRequestId } from "@anywhere-x/engine-sdk";
import type { WsDeviceCheckFailure, WsDeviceCheckResult } from "../../../contracts/device-catalog";
import { resolveRequestUserId } from "../middleware/auth";
import { normalizeDeviceRoot } from "../services/device-data-root";
import { isReverseDeviceEndpoint } from "../services/engine/credential-vault";
import { currentEngineRequest } from "../services/engine/request-context";
import { sealSecret } from "../services/engine/seal";

/**
 * Check a WebSocket device against its Engine before it is saved.
 *
 * WHY THIS EXISTS. A WebSocket device belongs to an Engine the user has already configured: the Engine's address
 * and the product come from that connection, and only the endpoint and the token are the user's to supply.
 * Typing them and hoping is how a device gets saved broken and found out later. This asks the Engine, right
 * then, whether that endpoint and token reach a live device of its own.
 *
 * WHAT IT DOES NOT DO. It saves nothing. The token is sealed for this one Engine call and dropped; no row is
 * written. A device that passes here is saved through the ordinary create route afterwards.
 */

/** The Engine's own answers, in the vocabulary the rest of the product already uses for device probes. */
const refusals: Readonly<Record<string, [number, string]>> = {
  ENGINE_CONTEXT_REQUIRED: [409, "Select the Engine this device belongs to"],
  ENGINE_CONTEXT_STALE: [409, "The Engine connection changed during the check. Try again"],
  ENGINE_OWNER_MISMATCH: [409, "This Engine connection does not belong to the current account"],
  ENGINE_RESOURCE_SHARING_REQUIRED: [409, "Authorize configuration sharing with this Engine before checking the device"],
  ENGINE_UNREACHABLE: [502, "The selected Engine is unreachable"],
  ENGINE_AUTHENTICATION_FAILED: [502, "The selected Engine rejected this product's authentication"],
  WS_DEVICE_ENGINE_MISMATCH: [409, "The device does not belong to the selected Engine"],
  WS_DEVICE_UNREACHABLE: [502, "The Engine could not reach this device with the endpoint and token given"],
};
const probeFailed: [number, string] = [502, "The Engine could not confirm this device"];

/** A failed check. `code` is what clients branch on; `error` is only ever shown. */
function refuse(res: Response, code: string, [status, error]: readonly [number, string]): void {
  const body: WsDeviceCheckFailure = { ok: false, code, error };
  res.status(status).json(body);
}
/** A request that never reached the Engine: the client sent something the check cannot use. */
function reject(res: Response, code: string, error: string): void {
  refuse(res, code, [400, error]);
}

export function createWsDeviceCheckRouter(): Router {
  const router = Router();
  router.post("/ws-check", async (req: Request, res: Response) => {
    res.set("Cache-Control", "no-store");
    const owner = resolveRequestUserId(req);
    const body = req.body as Record<string, unknown>;
    if (!body || typeof body !== "object" || Array.isArray(body)
        || Object.keys(body).some(key => !["connection_id", "device_endpoint", "device_token", "root_path"].includes(key))) {
      return reject(res, "INVALID_ARGUMENT", "Enter an Engine, an endpoint, a token and a data directory");
    }
    const { connection_id: connectionId, device_token: deviceToken } = body;
    // The Engine supplies the address and the product, so the request names neither.
    if (!isReverseDeviceEndpoint(body.device_endpoint)) return reject(res, "WS_DEVICE_TARGET_INVALID", "Enter the endpoint the Engine issued for this device");
    const endpoint = body.device_endpoint;
    if (typeof connectionId !== "string" || !connectionId || typeof deviceToken !== "string" || !deviceToken.trim()
        || deviceToken.length > 8192 || /[\r\n\0]/.test(deviceToken)) {
      return reject(res, "INVALID_ARGUMENT", "Enter the device's access token");
    }
    let root: string;
    try { root = normalizeDeviceRoot(body.root_path); }
    catch { return reject(res, "DEVICE_ROOT_PATH_INVALID", "Enter the device's data directory"); }
    delete body.device_token;

    // The same captured, authorized Engine binding every device action goes through.
    const request = currentEngineRequest();
    const context = request?.context;
    if (!request || !context || context.connection.connection_id !== connectionId || context.principal.owner_user_id !== owner) {
      return refuse(res, "ENGINE_CONTEXT_REQUIRED", refusals.ENGINE_CONTEXT_REQUIRED);
    }
    try {
      const deviceId = `check-${randomUUID()}`;
      // Sealed for this Engine's transport key, and never stored: a saved device's token is read back from the
      // catalogue, but this one exists only for the call that follows.
      const token = await sealSecret(deviceToken);
      const device = { id: deviceId, type: "ws" as const, root, endpoint, token };
      const assertCurrent = () => request.clients.assert(context);
      await request.assertPrincipalCurrent?.();
      const result = await request.clients.forDirectDevice(context, newRequestId(), { assertDeviceCurrent: assertCurrent })
        .probeDevice({ id: `ws-${deviceId}`, path: root, device });
      await request.assertPrincipalCurrent?.();
      assertCurrent();
      if (result.reachable !== true) return refuse(res, "WS_DEVICE_UNREACHABLE", refusals.WS_DEVICE_UNREACHABLE);
      const system = result.system_info;
      const reply: WsDeviceCheckResult = { ok: true,
        ...(system && typeof system === "object" && !Array.isArray(system) ? { system_info: system as WsDeviceCheckResult["system_info"] } : {}) };
      return res.json(reply);
    } catch (error) {
      const code = typeof (error as { code?: unknown } | null)?.code === "string" ? (error as { code: string }).code : "";
      const named = Object.hasOwn(refusals, code) ? code : "WS_DEVICE_PROBE_FAILED";
      return refuse(res, named, refusals[named] ?? probeFailed);
    }
  });
  return router;
}
