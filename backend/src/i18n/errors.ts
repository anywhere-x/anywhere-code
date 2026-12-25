/**Error response helpers: render {error, code, retryable} in the request language.
 *
 * Routes no longer inline message text: pass a code (plus optional params); messages.ts
 * renders from its bilingual table per the negotiated language. An unregistered code
 * falls back to the code itself, so responses stay readable.
 */
import type { Request, Response } from "express";
import { negotiateLanguage, type SupportedLang } from "./negotiate";
import { renderError } from "./messages";

export interface ErrorBodyOptions {
  code: string;
  params?: Record<string, string | number>;
  retryable?: boolean;
}

/**Request language: computed per request for direct use in routes.
 *
 * Typed as the closed supported set, so any consumer that picks per-language product data
 * (catalogues, display names) is checked against the same set the negotiator can return. */
export function requestLang(req: Request): SupportedLang {
  return negotiateLanguage(req.headers["accept-language"]);
}

/**Render an error message text in the request language. */
export function errorMessage(
  req: Request,
  code: string,
  params?: Record<string, string | number>,
): string {
  return renderError(code, requestLang(req), params);
}

/**Unified error response: status + {error, code, retryable}. */
export function sendError(
  req: Request,
  res: Response,
  status: number,
  options: ErrorBodyOptions,
): void {
  const { code, params, retryable = false } = options;
  res.status(status).json({
    error: errorMessage(req, code, params),
    code,
    retryable,
  });
}
