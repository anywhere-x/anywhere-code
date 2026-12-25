/**
 * Auth-family endpoints: the current user and product credential management (register / query / rotate private key).
 *
 * None of the three hand-rolls HTTP any more: the new engine's registration protocol differs
 * from the old one (`POST /v1/products` + bootstrap token, returning a one-time private key and
 * `product_id`), and the JWT `iss` names `product_id`. Everything goes through
 *
 * Response fields keep `product_code` (= the new engine's `product_id`): the frontend settings
 * page reads that word; renaming it is a separate change, not a drive-by in the engine migration.
 */

import { Router, type Request, type Response } from "express";

import { productConfig } from "../config";
import { getDb } from "../db";
import { authService, AuthUnauthorizedError } from "../services/auth-service";
import { defaultUserId } from "../services/default-user";
import { errorMessage, sendError } from "../i18n/errors";
import {
  EngineNotRegisteredError,
  ensureProductRegistered,
  engineBaseUrl,
  rotateProductCredentials,
} from "../services/engine/connection";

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

/**POST /api/auth/register — register the product (overwriting existing credentials is refused). */
router.post("/register", async (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  // The engine URL comes from deployment config / env vars (in standalone mode the frontend may
  // not point it elsewhere: that would let the login page register product credentials against an
  const requested = typeof body.engine_url === "string" && body.engine_url
    ? body.engine_url
    : engineBaseUrl();
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(requested);
  } catch {
    sendError(req, res, 400, { code: "ENGINE_URL_INVALID" });
    return;
  }
  if (parsedUrl.protocol !== "http:" && parsedUrl.protocol !== "https:") {
    sendError(req, res, 400, { code: "ENGINE_URL_SCHEME_INVALID" });
    return;
  }

  const db = getDb();
  const existing = db
    .prepare("SELECT product_code FROM product_credentials WHERE id = 1")
    .get() as { product_code?: string } | undefined;
  if (existing?.product_code) {
    // Overwriting loses the only private key (the engine stores just the public key; a lost key
    sendError(req, res, 409, { code: "PRODUCT_ALREADY_REGISTERED" });
    return;
  }

  try {
    const creds = await ensureProductRegistered({
      productName: typeof body.product_name === "string" && body.product_name
        ? body.product_name
        : undefined,
    });
    res.json({ product_code: creds.productId, engine_url: creds.engineUrl, registered: true });
  } catch (err) {
    const e = err as { status?: number; detail?: string; message?: string };
    const status = e.status && e.status >= 400 ? e.status : 500;
    res.status(status).json({ error: e.detail || e.message || errorMessage(req, "ENGINE_REGISTER_FAILED"), retryable: status >= 500 });
  }
});

/**GET /api/auth/status — check whether the product is already registered. */
router.get("/status", (_req, res) => {
  const db = getDb();
  const row = db
    .prepare("SELECT product_code, engine_url FROM product_credentials WHERE id = 1")
    .get() as { product_code: string; engine_url: string } | undefined;
  res.json({ registered: !!row, ...row });
});

/**
 * POST /api/auth/rotate-key — rotate the product key pair.
 *
 * The old private key stops working on the engine immediately; sealed `$enc` blobs are
 * unaffected (they are opened by the engine's master key ring, not by the product key). Before
 * being replaced, the old key is backed up to `product_credentials_history` — a lost key cannot
  */
router.post("/rotate-key", async (req, res) => {
  try {
    const next = await rotateProductCredentials();
    res.json({ rotated: true, product_code: next.productId });
  } catch (err) {
    if (err instanceof EngineNotRegisteredError) {
      // Being unregistered means "wrong call shape", not a server fault — answer 400 so the settings
      res.status(400).json({ error: err.message });
      return;
    }
    const e = err as { status?: number; detail?: string; message?: string };
    const status = e.status && e.status >= 400 ? e.status : 500;
    res.status(status).json({
      error: e.detail || e.message || errorMessage(req, "ENGINE_ROTATE_FAILED"),
      code: "ENGINE_ROTATE_FAILED",
      retryable: status >= 500,
    });
  }
});

export default router;
