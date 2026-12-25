#!/usr/bin/env node
/** Development application supervisor. Profile creation and initialization belong to the backend. */
import { spawn } from "node:child_process";
import { resolveCargo } from "./find-cargo.mjs";
import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseEnv } from "node:util";

const filename = fileURLToPath(import.meta.url);
const root = path.dirname(path.dirname(filename));
// The sibling engine repository owns the Rust sources and the standard debug
// output that this launcher keeps up to date.
const engineRepository = path.join(root, "..", "anywhere-harness");
const engineWorkspace = path.join(engineRepository, "packages", "engine");
const engineBinaryName = process.platform === "win32" ? "anywhere-engine.exe" : "anywhere-engine";
const deviceBinaryName = process.platform === "win32" ? "anywhere-device.exe" : "anywhere-device";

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

function configureEnvironment() {
  const env = process.env;
  loadRepositoryEnvironment(env);
  const homeDir = homedir();
  let dataRoot = env.ANYWHERE_PRODUCT_DATA_ROOT || env.DATA || path.join(homeDir, ".anywhere-code-dev");
  if (dataRoot === "~") dataRoot = homeDir;
  else if (dataRoot.startsWith("~/")) dataRoot = path.join(homeDir, dataRoot.slice(2));
  env.ANYWHERE_PRODUCT_DATA_ROOT = path.resolve(root, dataRoot);
  env.NODE_ENV ||= "development";
  const engineBinary = env.ANYWHERE_ENGINE_BIN;
  if (engineBinary?.trim()) env.ANYWHERE_ENGINE_BIN = path.resolve(root, engineBinary);
  env.ANYWHERE_ENGINE_RUNTIME = env.ANYWHERE_ENGINE_RUNTIME
    || (env.ANYWHERE_ENGINE_BIN?.trim() ? "1" : "0");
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

// A path that names the standard debug output of the sibling engine repository.
// Comparison is by real path so a symlinked checkout still counts; any other
// location (a release bundle, another machine, a custom target directory) is an
// explicit external binary and is never rebuilt here.
function canonicalPath(target) {
  // Resolve the deepest existing ancestor so a not-yet-built output directory
  // (the first-build case) still normalizes symlinked parents such as /var.
  let current = path.resolve(target);
  const trailing = [];
  for (;;) {
    try {
      return path.join(realpathSync(current), ...trailing);
    } catch {
      const parent = path.dirname(current);
      if (parent === current) return path.join(current, ...trailing);
      trailing.unshift(path.basename(current));
      current = parent;
    }
  }
}

function isStandardEngineBinary(binary) {
  if (!binary) return false;
  const standard = path.join(engineWorkspace, "target", "debug", engineBinaryName);
  return canonicalPath(binary) === canonicalPath(standard);
}

// Incrementally build anywhere-engine and anywhere-device from the engine
// sources before the backend starts. Locked and offline: no dependency may be
// resolved, updated or downloaded by this launcher.
async function buildEngineBinaries(binary, ownBuild) {
  if (!existsSync(path.join(engineWorkspace, "Cargo.toml"))) {
    return { ok: false, message: `Engine source workspace is missing its Cargo.toml at ${engineWorkspace}` };
  }
  let cargo;
  try {
    cargo = resolveCargo({ engineRepository, workspace: engineWorkspace });
  } catch (error) {
    return { ok: false, message: error.message };
  }
  const env = {
    ...process.env,
    ...cargo.env,
    // Cargo's offline flag does not govern the rustup proxy; keep it offline too.
    RUSTUP_AUTO_INSTALL: "0",
  };
  const args = ["build", "--locked", "--offline", "--bin", "anywhere-engine", "--bin", "anywhere-device", "--message-format=json-render-diagnostics"];
  console.log(`[dev] Building ${engineBinaryName} and ${deviceBinaryName} from ${engineWorkspace}`);
  const child = spawn(cargo.command, args, {
    cwd: engineWorkspace,
    env,
    detached: true,
    stdio: ["ignore", "pipe", "inherit"],
  });
  let spawnError;
  child.once("error", error => { spawnError = error; });
  const closed = new Promise(resolve => child.once("close", (status, signal) => resolve({ status, signal })));
  ownBuild({ child, anchored: true, closed });
  const output = [];
  const maxOutputBytes = 64 * 1024 * 1024;
  let bytes = 0;
  child.stdout.on("data", chunk => {
    bytes += chunk.length;
    if (bytes <= maxOutputBytes) output.push(chunk);
  });
  const result = await closed;
  if (spawnError) return { ok: false, message: `Could not start Cargo: ${spawnError.message}` };
  if (result.signal) return { ok: false, message: `Cargo stopped by ${result.signal}` };
  if (result.status !== 0) return { ok: false, message: `Cargo build failed with status ${result.status}` };
  if (bytes > maxOutputBytes) return { ok: false, message: "Cargo build output exceeded the read limit" };
  // Cargo reports the exact artifact even when the caller sets CARGO_TARGET_DIR.
  let engine;
  let device;
  try {
    for (const line of Buffer.concat(output).toString("utf8").split("\n").filter(Boolean)) {
      const event = JSON.parse(line);
      if (event.reason === "compiler-artifact" && event.target.kind.includes("bin")) {
        if (event.target.name === "anywhere-engine") engine = event.executable;
        else if (event.target.name === "anywhere-device") device = event.executable;
      }
    }
  } catch {
    return { ok: false, message: "Cargo produced unreadable build output" };
  }
  if (!engine || !device) return { ok: false, message: "Cargo did not report both anywhere-engine and anywhere-device" };
  // Cargo reports real paths; compare canonically so a symlinked checkout
  // (for example /var -> /private/var on macOS) is not mistaken for a mismatch.
  if (canonicalPath(engine) !== canonicalPath(binary)) {
    return { ok: false, message: `Cargo built ${engine} but the launcher would run ${binary}` };
  }
  return { ok: true };
}

// Decide whether this launch must rebuild. Only the standard sibling debug
// output is owned by this launcher; an explicit external binary is used as is.
// configureEnvironment() has already resolved ANYWHERE_ENGINE_BIN against root.
function prepareEngineBinary() {
  const binary = process.env.ANYWHERE_ENGINE_BIN?.trim();
  if (!binary) return { build: false };
  return isStandardEngineBinary(binary) ? { build: true, binary } : { build: false };
}

// This same executable anchors one POSIX process group. npm may exit and its
// descendants may close stdio, but the anchor survives until the group is killed.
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
    } else process.exit(1);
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
    configureEnvironment();
    backendPort = Number(process.env.PORT);
    readinessTimeout = duration("DEV_READY_TIMEOUT_MS", 45000);
    shutdownTimeout = duration("DEV_SHUTDOWN_TIMEOUT_MS", 3000);
    if (!Number.isInteger(backendPort) || backendPort < 1 || backendPort > 65535) throw new Error("PORT must be an integer from 1 to 65535");
    if (process.platform === "win32") throw new Error("The Bash development launcher requires POSIX process groups");
  } catch (error) {
    console.error(`[dev] ${error.message}`);
    process.exit(2);
  }

  function signalOwned(entry, signal) {
    const { child } = entry;
    // Never address a historic PGID after the direct anchor's lifetime ended.
    if (!child.pid || child.exitCode !== null || child.signalCode !== null) return;
    try {
      if (entry.anchored) process.kill(-child.pid, signal);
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

  // Fail before spawning the backend if the standard source build fails.
  try {
    const engineTarget = prepareEngineBinary();
    if (engineTarget.build) {
      const outcome = await buildEngineBinaries(engineTarget.binary, entry => children.push(entry));
      if (stopping) return;
      children.length = 0; // The Cargo process has closed and no workers have started.
      if (!outcome.ok) throw new Error(`Engine pre-build failed; nothing was started. ${outcome.message}`);
      console.log("[dev] Engine pre-build completed.");
    }
  } catch (error) {
    await finish(2, error.message);
    return;
  }

  console.log(`[dev] Waiting for this backend to become ready (deadline ${readinessTimeout}ms).`);
  start("backend");
  readinessTimer = setTimeout(() => void finish(1, `Backend readiness timed out after ${readinessTimeout}ms; frontend was not started.`), readinessTimeout);
}

if (process.argv[2] === "--worker") worker(process.argv[3]);
else await supervise();
