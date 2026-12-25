import { timingSafeEqual } from "node:crypto";
import type { RequestHandler } from "express";

const HEADER = "x-anywhere-desktop-loopback";
const TOKEN_FORMAT = /^[0-9a-f]{64}$/;

/** Windows desktop launches carry a new secret across the private parent-child boundary. */
export function createDesktopLoopbackGuard(token: string | undefined, host: string): RequestHandler {
  if (token === undefined) return (_req, _res, next) => next();
  if (host !== "127.0.0.1" || !TOKEN_FORMAT.test(token)) {
    throw new Error("Invalid desktop loopback authentication configuration");
  }
  const expected = Buffer.from(token, "hex");
  return (req, res, next) => {
    const received = req.get(HEADER);
    if (received && TOKEN_FORMAT.test(received) && timingSafeEqual(Buffer.from(received, "hex"), expected)) {
      next();
      return;
    }
    res.status(401).json({ error: "Desktop instance authentication required", code: "UNAUTHORIZED", retryable: false });
  };
}
