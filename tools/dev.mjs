#!/usr/bin/env node
/** Development application supervisor. Profile creation and initialization belong to the backend. */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const filename = fileURLToPath(import.meta.url);
const root = path.dirname(path.dirname(filename));

function loadRepositoryEnvironment(env) {
  const envFile = path.join(root, ".env");
  let contents;
  try {
    contents = readFileSync(envFile, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw new Error(`Could not load ${envFile}: ${error.message}`);
  }
  for (const [key, value] of Object.entries(parseEnv(contents))) {
    if (!Object.hasOwn(env, key)) env[key] = value;
  }
}

async function configureEnvironment() {
  const env = process.env;
  loadRepositoryEnvironment(env);
  const homeDir = homedir();
  let dataRoot = env.ANYWHERE_PRODUCT_DATA_ROOT || env.DATA || path.join(homeDir, ".anywhere-code-dev");
  if (dataRoot === "~") dataRoot = homeDir;
  else if (dataRoot.startsWith("~/")) dataRoot = path.join(homeDir, dataRoot.slice(2));
  env.ANYWHERE_PRODUCT_DATA_ROOT = path.resolve(root, dataRoot);
  env.NODE_ENV ||= "development";
  // The backend starts this machine's engine itself and resolves it from the installed packages;
  // the launcher neither names a program nor decides a launch mode.
  env.PORT ||= "9001";
  env.VITE_BACKEND_URL ||= `http://127.0.0.1:${env.PORT}`;
  env.FRONTEND_PORT ||= "9002";
}

function duration(name, fallback) {
  const value = process.env[`ANYWHERE_${name}`] ?? String(fallback);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value)) || Number(value) <= 0 || Number(value) > 2147483647) {
    throw new Error(`${name} must be a positive timer-safe integer in milliseconds`);
  }
  return Number(value);
}

/**
 * Signal every process that descends from `pid`, the way a POSIX process group is signalled.
 *
 * POSIX: the group leader's id is negated, so the whole group is reached at once. Windows has no process
 * groups; `taskkill /T` ends the tree rooted at the pid, grandchildren included (a plain child.kill only
 * ends the direct child and leaves its descendants holding the port). The tree is the one this launcher
 * started, because every member descends from the anchor it spawned: an unrelated process is never in it.
 */
function signalTree(pid, signal) {
  if (!pid) return;
  if (process.platform !== "win32") {
    process.kill(-pid, signal);
    return;
  }
  // Windows has no graceful tree signal; the stop is the force-kill that reaches the whole tree.
  const taskkill = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
  taskkill.once("error", () => { /* the direct child's close is still awaited below */ });
}

// This same executable anchors one process group (POSIX) or one process tree (Windows). npm may
// exit and its descendants may close stdio, but the anchor survives until the group is killed.
function worker(name) {
  if (!process.send || !["backend", "frontend"].includes(name)) {
    console.error("[dev] Internal worker requires its supervisor IPC channel.");
    process.exit(2);
  }
  let started = false;
  let stopping = false;
  process.on("SIGTERM", () => { stopping = true; });
  process.on("SIGINT", () => { stopping = true; });
  process.on("message", message => {
    if (message?.type !== "start" || started || stopping) return;
    started = true;
    const args = name === "backend" ? ["run", "dev"] : ["run", "dev", "--", "--port", process.env.FRONTEND_PORT || "9002", "--strictPort"];
    const npm = spawn("npm", args, { cwd: path.join(root, name), env: process.env, stdio: ["ignore", "inherit", "inherit"] });
    npm.once("error", error => {
      if (process.connected) process.send({ type: "npm_error", message: error.message });
    });
    npm.once("exit", (code, signal) => {
      if (process.connected) process.send({ type: "npm_exit", code, signal });
    });
  });
  process.on("disconnect", () => {
    // If the supervisor disappears, this still-live anchor owns its group ID.
    stopping = true;
    if (process.platform !== "win32") {
      process.kill(-process.pid, "SIGTERM");
      setTimeout(() => process.kill(-process.pid, "SIGKILL"), Math.max(1, Math.floor(duration("DEV_SHUTDOWN_TIMEOUT_MS", 3000) / 2)));
    } else {
      // The anchor is the tree's root: ending it here ends npm and the watcher it started.
      signalTree(process.pid);
      setTimeout(() => process.exit(1), Math.max(1, Math.floor(duration("DEV_SHUTDOWN_TIMEOUT_MS", 3000) / 2)));
    }
  });
  process.send({ type: "anchored" });
}

// Ordinary log lines are forwarded separately and never accumulated here. At
// most 8192 bytes of a candidate protocol frame are retained per stream, even
// without a newline. An overlong line is discarded until its real next newline.
function protocolFrames(consume) {
  const prefix = Buffer.from("[startup] ");
  let parts = [];
  let size = 0;
  let dropping = false;
  return chunk => {
    let offset = 0;
    while (offset < chunk.length) {
      const newline = chunk.indexOf(10, offset);
      const end = newline < 0 ? chunk.length : newline;
      if (!dropping) {
        const segment = chunk.subarray(offset, end);
        const prefixBytes = Math.min(prefix.length - Math.min(size, prefix.length), segment.length);
        for (let i = 0; i < prefixBytes; i++) {
          if (segment[i] !== prefix[size + i]) { dropping = true; break; }
        }
        if (dropping || size + segment.length > 8192) {
          dropping = true;
          parts = [];
          size = 0;
        } else {
          parts.push(Buffer.from(segment));
          size += segment.length;
        }
      }
      if (newline < 0) break;
      if (!dropping && size) consume(Buffer.concat(parts, size).toString("utf8").replace(/\r$/, ""));
      parts = [];
      size = 0;
      dropping = false;
      offset = newline + 1;
    }
  };
}

async function supervise() {
  const launchId = randomUUID();
  const children = [];
  let stopping = false;
  let ready = false;
  let readinessTimer;
  let readinessTimeout;
  let shutdownTimeout;
  let backendPort;
  try {
    await configureEnvironment();
    backendPort = Number(process.env.PORT);
    readinessTimeout = duration("DEV_READY_TIMEOUT_MS", 45000);
    shutdownTimeout = duration("DEV_SHUTDOWN_TIMEOUT_MS", 3000);
    if (!Number.isInteger(backendPort) || backendPort < 1 || backendPort > 65535) throw new Error("PORT must be an integer from 1 to 65535");
  } catch (error) {
    console.error(`[dev] ${error.message}`);
    process.exit(2);
  }

  function signalOwned(entry, signal) {
    const { child } = entry;
    // Never address a historic group or tree root after the direct anchor's lifetime ended.
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    try {
      if (entry.anchored) signalTree(child.pid, signal);
      else child.kill("SIGKILL"); // No npm is spawned before the IPC anchor handshake.
    } catch (error) {
      if (error.code !== "ESRCH") console.error(`[dev] Could not signal owned anchor ${child.pid}: ${error.message}`);
    }
  }

  async function finish(code, message) {
    if (stopping) return;
    stopping = true;
    clearTimeout(readinessTimer);
    if (message) console.error(`[dev] ${message}`);
    for (const entry of children) signalOwned(entry, "SIGTERM");
    // npm_exit/stdio closure cannot cancel this: workers deliberately remain
    // alive, anchoring each group through the mandatory final group kill.
    const force = setTimeout(() => {
      for (const entry of children) signalOwned(entry, "SIGKILL");
    }, Math.max(1, Math.floor(shutdownTimeout / 2)));
    let deadline;
    await Promise.race([
      Promise.all(children.map(entry => entry.closed)),
      new Promise(resolve => { deadline = setTimeout(resolve, shutdownTimeout); }),
    ]);
    clearTimeout(force);
    clearTimeout(deadline);
    process.exit(code);
  }

  function observeBackendLine(line) {
    if (stopping) return;
    let fact;
    try { fact = JSON.parse(line.slice("[startup] ".length)); } catch { return; }
    // pid is diagnostic, not a signal target or an authorization identity: the
    // private worker stream plus per-launch nonce bind facts to this invocation.
    if (!fact || fact.phase !== "backend_ready" || fact.launch_id !== launchId || !Number.isInteger(fact.pid) || fact.pid <= 0 || fact.port !== backendPort) return;
    if (fact.status === "failed") {
      void finish(1, "Backend reported startup failure; frontend will not be started or kept running.");
    } else if (fact.status === "completed" && !ready) {
      ready = true;
      clearTimeout(readinessTimer);
      start("frontend");
      console.log(`[dev] Frontend: http://127.0.0.1:${process.env.FRONTEND_PORT || "9002"}`);
    }
    // After ready, only a failed fact can change state; bounded parsing remains
    // active so a watcher reporting application failure cannot leave Vite alive.
  }

  function start(name) {
    const child = spawn(process.execPath, [filename, "--worker", name], {
      cwd: root,
      env: { ...process.env, ANYWHERE_DEV_LAUNCH_ID: launchId },
      detached: true,
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    const entry = { child, anchored: false, closed: new Promise(resolve => child.once("close", resolve)) };
    children.push(entry);
    for (const [stream, output] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
      const parse = name === "backend" ? protocolFrames(observeBackendLine) : undefined;
      stream.on("data", chunk => {
        output.write(chunk); // Never drop/truncate business output when parsing rejects a frame.
        if (parse) parse(chunk);
      });
    }
    child.on("message", message => {
      if (message?.type === "anchored") {
        entry.anchored = true;
        if (stopping) signalOwned(entry, "SIGTERM");
        else child.send({ type: "start" });
      } else if (message?.type === "npm_error") {
        void finish(1, `Could not start ${name}: ${message.message}`);
      } else if (message?.type === "npm_exit") {
        const beforeReady = name === "backend" && !ready;
        void finish(beforeReady ? (message.code || 1) : (message.code ?? 1), `${name} exited${beforeReady ? " before readiness" : ""} (${message.signal || message.code}).`);
      }
    });
    child.once("error", error => void finish(1, `Could not start ${name} anchor: ${error.message}`));
    child.once("exit", () => {
      if (!stopping) void finish(1, `${name} group anchor exited unexpectedly; its historic PGID will not be signalled.`);
    });
  }

  process.on("SIGINT", () => void finish(130));
  process.on("SIGTERM", () => void finish(143));

  console.log(`[dev] Waiting for this backend to become ready (deadline ${readinessTimeout}ms).`);
  start("backend");
  readinessTimer = setTimeout(() => void finish(1, `Backend readiness timed out after ${readinessTimeout}ms; frontend was not started.`), readinessTimeout);
}

if (process.argv[2] === "--worker") worker(process.argv[3]);
else await supervise();
