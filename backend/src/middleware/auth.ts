/**
  * Request user identity resolution and the user authentication middleware.
 *
  * Two shapes, decided by productConfig.auth.authEnabled (enabled as soon as ANYWHERE_AUTH_USER_INFO_URL
  * is present; off by default):
  * - off (the single-user desktop default): authMiddleware passes through; the X-User-Id header only marks multi-user data
  *   isolation (it carries the engine JWT sub and the local DB filter dimension), falling back to the configured default user
 *   （productConfig.auth.defaultUserId）。
  * - on (forwarding authentication): every /api/* request exchanges credentials for an identity through authMiddleware — the
  *   three credential sources (Cookie Authorization (may be several) → the Authorization header (Bearer stripped) →
  *   X-Ls-Token) are forwarded to eunomia getUserInfo for the verdict, and `req.authUserId` is pre-computed (normalized
  *   accountNo, uppercased); the X-User-Id header is no longer an identity source.
 *
  * Exempt surface (not intercepted when on):
  * - non-/api/ paths: static assets and the SPA shell — the login page itself must load;
  * - /api/health: the liveness probe, called without credentials by the desktop orchestrator;
  * - /api/auth/me: the login gate's own verdict. Before any identity exists the client must be able to ask whether it is
 *   signed in, so this exact path is exempt; the route answers the forwarded identity or 401 itself and consumes nothing
 *   else. The retired product-registration / key-rotation routes under the same prefix are gone, so the exemption is a
 *   single path, not the family;
  * - /api/hooks/engine: engine callbacks carry their own Bearer hook token checked in constant time; forwarding the engine
  *   JWT to eunomia would always fail, so user authentication must not be stacked on top. The exempt prefix covers that
  *   endpoint only — the other routes under /api/hooks (dead-letter ops proxies) consume user identity and
  *   must go through authentication (the invariant that exempt routes never consume user identity).
 *
  * The rest of the inbound defenses are unchanged: origin-guard's local Origin whitelist (403 for non-whitelisted writes) and
  * listening on 127.0.0.1 only by default (see index.ts).
 */

import type { RequestHandler } from "express";

import { productConfig } from "../config";
import { authService, AuthUnauthorizedError } from "../services/auth-service";
import { defaultUserId } from "../services/default-user";

/** The request identity authMiddleware pre-computes when authentication is on (the value of the engine JWT sub). */
export interface AuthenticatedRequest {
  authUserId?: string;
}

/**
  * Resolve the user identity of a product request.
 *
  * Priority: authentication on and authMiddleware already computed req.authUserId → use it directly
  * (the X-User-Id header is ignored — an untrusted source); otherwise go through the X-User-Id header channel (the only
  * channel with authentication off; with it on, reachable only on exempt paths, and exempt routes never consume user identity).
  * With no usable identity, fall back to the configured default user.
 */
export function resolveRequestUserId(
  req: Pick<import("express").Request, "get"> & AuthenticatedRequest,
): string {
  const authed = productConfig.auth.authEnabled ? req.authUserId?.trim() : undefined;
  if (authed) {
    return authed;
  }
  const headerUserId = req.get("X-User-Id");
  return headerUserId && headerUserId.trim().length > 0 && headerUserId.length <= 256
    ? headerUserId.trim()
    : defaultUserId();
}

/** Exactly exempt paths (the liveness probe). */
const EXEMPT_PATHS = new Set(["/api/health"]);
/** Exactly exempt paths the login gate needs before an identity exists (the current-user verdict). */
const EXEMPT_AUTH_PATHS = new Set(["/api/auth/me"]);

function isAuthExempt(path: string): boolean {
  return EXEMPT_PATHS.has(path) || EXEMPT_AUTH_PATHS.has(path);
}

/**
  * The user authentication middleware.
 *
  * It passes through when authentication is off (no request effect); when on, non-exempt /api/* requests exchange credentials
  * for an identity and pre-compute req.authUserId. Any failed verdict (no credentials / invalid credentials / auth service
  * unreachable or timed out) is a plain 401 with the { error, code, retryable } envelope (the repository's error-code convention).
 */
export function authMiddleware(): RequestHandler {
  return (req, res, next) => {
    if (
      !productConfig.auth.authEnabled ||
      !req.path.startsWith("/api/") ||
      isAuthExempt(req.path)
    ) {
      next();
      return;
    }
    void authService
      .requireUser(req.headers)
      .then((user) => {
        (req as typeof req & AuthenticatedRequest).authUserId = user.userId;
        next();
      })
      .catch((err: unknown) => {
        if (err instanceof AuthUnauthorizedError) {
          res.status(err.status).json({
            error: err.message,
            code: "UNAUTHORIZED",
            retryable: false,
          });
          return;
        }
        next(err);
      });
  };
}
