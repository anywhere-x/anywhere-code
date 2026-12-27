/**
 * Auth-family endpoints: the current product user.
 *
 * Product credential management (register / status / rotate-key) was retired: the backend always starts its
 * own local engine and no longer registers against a remote one, so those routes could only ever refuse.
 * This router is therefore reachable without credentials for exactly one path, `GET /api/auth/me` (see
 * middleware/auth.ts): the login gate needs it before any identity exists. `product_code` is not answered
 * here any more; the frontend settings page's use of that word is a separate concern.
 */

import { Router, type Request, type Response } from "express";

import { productConfig } from "../config";
import { authService, AuthUnauthorizedError } from "../services/auth-service";
import { defaultUserId } from "../services/default-user";

const router = Router();

/**
 * GET /api/auth/me — the current product user.
 *
 * There is no local login page: with authentication off the answer is the configured local user; with
 * authentication on (an upstream gateway supplies the credential) the forwarded verdict decides, and a
 * request without valid credentials is 401.
 */
router.get("/me", async (req: Request, res: Response) => {
  const { authEnabled } = productConfig.auth;
  if (!authEnabled) {
    const userId = defaultUserId();
    res.json({ authEnabled: false, user: { userId, username: userId, displayName: userId === "local-user" ? "Local user" : userId } });
    return;
  }
  try {
    const user = await authService.requireUser(req.headers);
    res.json({ authEnabled: true, user });
  } catch (err) {
    if (err instanceof AuthUnauthorizedError) {
      res.status(err.status).json({
        error: err.message,
        code: err.code,
        retryable: err.retryable,
      });
      return;
    }
    throw err;
  }
});

export default router;
