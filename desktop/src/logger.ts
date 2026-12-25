import fs from "node:fs";
import path from "node:path";
import { app } from "electron";
import {
  LOG_GENERATIONS,
  LOG_MAX_BYTES,
  applyRotation,
  applyRotationSync,
  shouldRotate,
} from "./log-rotate";

/**
 * Main-process file log: console.log/warn/error and child-process output (which goes
 * through pipeLog to console) are all written to userData/logs/desktop.log. A packaged
 * GUI has no visible stdout, so diagnosing problems in the field depends on this file.
 *
 * Size rotation: a file is rotated once it reaches 10MB, keeping 5 generations of
 * history (desktop.log.1 ~ .5). Checked both at startup and during writes (writes stat
 * the real size about every 1MB); renaming is asynchronous and never blocks logging.
 */

/**Once this many bytes have been written since the last real size check, stat again to decide whether to rotate. */
const ROTATE_CHECK_INTERVAL_BYTES = 1024 * 1024;

function formatArg(x: unknown): string {
  if (typeof x === "string") return x;
  if (x instanceof Error) return x.stack || `${x.name}: ${x.message}`;
  try {
    return JSON.stringify(x);
  } catch {
    return String(x);
  }
}

function format(args: unknown[]): string {
  return args.map(formatArg).join(" ");
}

function openStream(file: string): fs.WriteStream {
  const stream = fs.createWriteStream(file, { flags: "a" });
  // A failed write (disk full / rotation window) must not throw uncaughtException in the process — logging is best-effort.
  stream.on("error", () => {});
  return stream;
}

export function initFileLogging(): void {
  try {
    const dir = path.join(app.getPath("userData"), "logs");
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, "desktop.log");

    // Startup rotation: if the current file already reached the size cap, move it into
    // the history sequence; otherwise keep appending (history survives restarts while the
    // cap stays enforced by runtime rotation).
    try {
      if (shouldRotate(fs.statSync(file).size)) applyRotationSync(file, LOG_GENERATIONS);
    } catch {
      /* File missing or rotation failed → keep appending to the original file */
    }

    let stream = openStream(file);
    stream.write(`\n===== Anywhere 启动 ${new Date().toISOString()} =====\n`);
    let bytesSinceCheck = 0;
    let rotating = false;

    /**Runtime size rotation: checked at ~1MB granularity; once over the cap, rename asynchronously and reopen a fresh stream. */
    const maybeRotate = (incoming: number): void => {
      if (rotating) return;
      bytesSinceCheck += incoming;
      if (bytesSinceCheck < ROTATE_CHECK_INTERVAL_BYTES) return;
      bytesSinceCheck = 0;
      try {
        if (!shouldRotate(fs.statSync(file).size)) return;
      } catch {
        return; /* stat 失败（文件被外部删掉等）→ 本轮跳过 */
      }
      rotating = true;
      console.warn(`[logger] desktop.log 达到 ${LOG_MAX_BYTES / 1024 / 1024}MB，轮转`);
      const old = stream;
      old.end();
      void applyRotation(file, LOG_GENERATIONS)
        .catch(() => {
          /* Rotation failed: reopen the original file and keep appending */
        })
        .finally(() => {
          stream = openStream(file);
          stream.write(`\n===== Anywhere 日志轮转 ${new Date().toISOString()} =====\n`);
          rotating = false;
        });
    };

    const write = (level: string, args: unknown[]) => {
      try {
        const line = `[${new Date().toISOString()}] [${level}] ${format(args)}\n`;
        maybeRotate(Buffer.byteLength(line));
        stream.write(line);
      } catch {
        /* Write failed, stay silent */
      }
    };
    const origLog = console.log.bind(console);
    const origWarn = console.warn.bind(console);
    const origErr = console.error.bind(console);
    console.log = (...args: unknown[]) => { origLog(...args); write("info", args); };
    console.warn = (...args: unknown[]) => { origWarn(...args); write("warn", args); };
    console.error = (...args: unknown[]) => { origErr(...args); write("error", args); };
    process.on("uncaughtException", (err) => {
      write("uncaught", [err.stack || String(err)]);
    });
  } catch {
    /* Log initialization failure must not affect app startup */
  }
}
