/**
 * Multipart upload with one size limit, and the answer that goes with it.
 *
 * Every route that accepts a file goes through here, so that a body over the limit is answered the
 * same way wherever it arrives. Without the error handler multer's limit error reaches Express's
 * default handler, which answers 500 as an HTML page with a stack trace and the server's own paths
 * in it; the limit is the caller's mistake to correct, and is answered as such.
 */
import type { NextFunction, Request, Response } from "express";
import multer from "multer";

import { sendError } from "../i18n/errors";

export interface LimitedUpload {
  /** The multer middleware for a single `file` field, held in memory up to `limitBytes`. */
  upload: multer.Multer;
  /** Router-level error handler: mounts after the routes that use `upload`, before any other. */
  handleUploadError(err: unknown, req: Request, res: Response, next: NextFunction): void;
}

export function createLimitedUpload(limitBytes: number): LimitedUpload {
  const upload = multer({ storage: multer.memoryStorage(), limits: { fileSize: limitBytes } });
  const limitMb = Math.floor(limitBytes / (1024 * 1024));
  return {
    upload,
    handleUploadError(err, req, res, next) {
      if (err instanceof multer.MulterError && err.code === "LIMIT_FILE_SIZE") {
        sendError(req, res, 413, { code: "FILE_TOO_LARGE", params: { limit: limitMb } });
        return;
      }
      next(err);
    },
  };
}
