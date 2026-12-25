import type { RequestHandler } from "express";
import type { DeviceHostSelectionInput, DeviceHostSelectionFrame } from "../../../contracts/device-host-selection";
import type { engineBackendServices } from "../services/engine/backend-context";
import type { DeviceHostSelectionClaim } from "../services/engine/reverse-device-host";
import { enginePrincipalForRequest } from "./engine-connections";
import { authService } from "../services/auth-service";
import { defaultUserId } from "../services/default-user";
import { engineFailure } from "../services/engine/context";

/**
 * Read-only status stream for this computer's device channel to one remote Engine connection. The route path,
 * request body and frame format are unchanged from the window-selection stream it replaces, so the current
 * frontend keeps working. What changed is the meaning: the stream no longer selects an Engine or opens a channel.
 * The channel exists because the connection's `local_device` grant is on (it is restored at startup and follows
 * the switch); this stream only reports whether it is connecting, ready or failed. Closing the stream leaves the
 * channel untouched.
 */
export function createDeviceHostSelectionHandler(
  services: () => Pick<ReturnType<typeof engineBackendServices>, "reverseDevices">,
): RequestHandler {
  return async (req, res) => {
    let claim: DeviceHostSelectionClaim | undefined, closePromise: Promise<void> | undefined;
    let closed = false, heartbeat: ReturnType<typeof setInterval> | undefined;
    let resolveClosed!: () => void;
    const disconnected = new Promise<void>(resolve => { resolveClosed = resolve; });
    const release = (): Promise<void> => claim ? closePromise ??= claim.close() : Promise.resolve();
    const stop = () => { closed = true; resolveClosed(); void release().catch(() => {}); };
    const send = (frame: DeviceHostSelectionFrame) => {
      if (closed || res.destroyed || res.writableEnded) return;
      if (!res.write(`${JSON.stringify(frame)}\n`)) { stop(); res.destroy(); }
    };
    req.once("aborted", stop); res.once("close", stop);
    try {
      // Authentication middleware can finish after the client has already disconnected.
      if (req.aborted || res.destroyed || res.writableEnded || req.socket?.destroyed) return;
      const body: unknown = req.body;
      // The local status stream accepts the existing window fields without using them.
      if (!body || typeof body !== "object" || Array.isArray(body)
        || Object.keys(body).some(field => !["window_id", "selection_revision", "connection_id"].includes(field))
        || Object.values(body).some(value => typeof value !== "string")) engineFailure("ENGINE_SELECTION_REQUIRED", "An explicit connection reference is required", 400);
      const principal = enginePrincipalForRequest(req);
      const credentials = structuredClone({ cookie: req.headers.cookie, authorization: req.headers.authorization, "x-ls-token": req.headers["x-ls-token"] });
      const assertPrincipalCurrent = async () => {
        const owner = principal.authentication_mode === "authenticated_user" ? (await authService.requireUser(credentials)).userId : defaultUserId();
        if (owner !== principal.owner_user_id) engineFailure("ENGINE_OWNER_MISMATCH", "The current product account changed", 403);
      };
      res.status(200);
      res.setHeader("Content-Type", "application/x-ndjson"); res.setHeader("Cache-Control", "no-cache, no-transform"); res.setHeader("X-Accel-Buffering", "no");
      const subscription = services().reverseDevices.observe(principal, body as DeviceHostSelectionInput, assertPrincipalCurrent, send);
      claim = subscription;
      if (closed) await release();
      heartbeat = setInterval(() => { if (!closed && !res.destroyed && !res.writableEnded && !res.write("\n")) { stop(); res.destroy(); } }, 15_000); heartbeat.unref();
      await Promise.race([subscription.ready, subscription.closed, disconnected]);
      if (!closed) await Promise.race([subscription.closed, disconnected]);
    } catch (error) {
      const code = (error as { code?: unknown })?.code;
      if (!closed) {
        if (!res.headersSent) res.status((error as { status?: number })?.status ?? 409);
        send({ state: "error", code: typeof code === "string" && /^[A-Z][A-Z0-9_]{0,80}$/.test(code) ? code : "DEVICE_UNAVAILABLE", retryable: false });
      }
    } finally {
      closed = true; if (heartbeat) clearInterval(heartbeat);
      req.off("aborted", stop); res.off("close", stop);
      try { await release(); } catch { console.error("[device-host] Status stream closed but its cleanup did not finish"); }
      if (!res.destroyed && !res.writableEnded) res.end();
    }
  };
}
