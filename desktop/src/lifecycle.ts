import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { backendEntry, bundledAppRoot, repoRoot } from "./paths";
import { buildChildEnv } from "./env-filter";
import { captureShellEnvironment } from "./shell-environment";

/**
 * The desktop host starts the Rust engine before the Node backend, whose bootstrap needs a ready
 * engine. The host resolves the executable for each launch, and the backend uses Electron's own Node ABI.
 */

/** spawn result: process handle + recent stdout/stderr, so a startup failure can show the real cause. */
export type SpawnedChild = {
  proc: ChildProcess;
  /** Recent merged output (tail-truncated, newest last). */
  recentOutput: () => string;
};

const OUTPUT_CAPTURE_CHARS = 64 * 1024;
const FAILURE_DETAIL_CHARS = 2500;

/**
 * Shared spawn options for managed child processes:
 * - `detached: true`: the child starts as the leader of a new process group, so terminate() can signal the
 *   whole group with a negative pid. A hard host crash may leave child processes behind; the current engine
 *   instance lock carries no launcher identity and cannot be reclaimed safely automatically, so the next
 *   start keeps the engine's real error.
 * - Windows keeps background services in the inherited console and hides their windows.
 */
const managedSpawnOptions = () => ({ detached: process.platform !== "win32", windowsHide: true });
const managedChildren = new WeakMap<ChildProcess, "engine" | "backend">();

function registerManagedChild(child: ChildProcess, label: "engine" | "backend"): void {
  managedChildren.set(child, label);
  child.on("error", (err) => {
    console.error(`[${label}] spawn 失败: ${err.message}`);
  });
  const group = child.pid;
  if (process.platform !== "win32" && group !== undefined) {
    child.once("exit", () => {
      // The detached leader exited. Reclaim any remaining members of its group before a restart.
      try {
        process.kill(-group, "SIGKILL");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
          console.error(`[${label}] 子进程组回收失败:`, error);
        }
      }
    });
  }
}

// ── Login-shell environment inheritance (the VS Code approach) ──
// A GUI app launched from Finder/Dock only has the system's minimal environment: no user PATH
// (nvm/Homebrew), no proxy variables (HTTPS_PROXY etc., so the LLM API is unreachable on proxied intranet
// machines), and none of the shell profile's custom variables. At startup the full env is captured through
// the login shell, but only the allowlisted keys (PATH/proxy/locale/SSL/HOME/TMPDIR — see env-filter.ts) are
// injected into child processes: the rest of the shell profile's custom variables (possibly secrets or
// toolchain hooks) must not reach production child processes. PATH is unioned, and the process's own
// variables win over the shell-captured values.
let cachedShellEnv: Record<string, string> = {};
let shellEnvPreparation: Promise<void> | undefined;
/** Start alongside window initialization; await once before spawning either service. */
export function prepareChildEnvironment(signal?: AbortSignal): Promise<void> {
  return shellEnvPreparation ??= captureShellEnvironment(process.platform, signal).then((environment) => {
    cachedShellEnv = environment;
  });
}

let loggedEnvFiltering = false;

/**Build the child-process environment: allowlisted login-shell env (fallback) + allowlisted own process
 * env (wins) + PATH union + extra; the number of dropped keys is logged (first time only, to avoid noise). */
function childEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const { env, droppedShellKeys, droppedProcKeys } = buildChildEnv(
    cachedShellEnv,
    process.env,
    extra,
    { pathDelimiter: path.delimiter }, // Windows separates PATH with ";"
  );
  const dropped = droppedShellKeys + droppedProcKeys;
  if (!loggedEnvFiltering && dropped > 0) {
    loggedEnvFiltering = true;
    console.log(
      `[env] 子进程环境白名单：丢弃 ${dropped} 个非白名单键` +
        `（shell ${droppedShellKeys} + 进程 ${droppedProcKeys}）`,
    );
  }
  return env;
}

// Capabilities are registered only for children created by this host. Never
// write a shutdown command into an arbitrary interactive child's stdin.
const managedShutdown = new WeakMap<ChildProcess, () => void>();

const ENGINE_HOST = "127.0.0.1";

export function spawnEngine(
  executable: string,
  configPath: string,
  enginePort: number,
  extraEnv: Record<string, string> = {},
): SpawnedChild {
  if (!path.isAbsolute(executable) || !path.isAbsolute(configPath)) {
    throw new Error("Engine executable and config paths must be absolute");
  }
  const windows = process.platform === "win32";
  const args = ["--config", configPath, "--host", ENGINE_HOST, "--port", String(enginePort)];
  if (windows) args.push("--parent-control");
  // Product-owned browser credentials are never forwarded to the engine.
  const engineEnv = { ...extraEnv };
  for (const key of Object.keys(engineEnv)) {
    if (/^ANYWHERE_DESKTOP_BROWSER_(?:BRIDGE|TOKEN)$/.test(key.toUpperCase())) delete engineEnv[key];
  }

  const env = childEnv(engineEnv);
  // The Desktop engine's product-managed Device tunnels are local, never HTTP proxy targets.
  const bypass = [...new Set([...(env.no_proxy ?? env.NO_PROXY ?? "").split(",").filter(Boolean), ENGINE_HOST, "localhost", "::1"])].join(",");
  env.no_proxy = env.NO_PROXY = bypass;
  const child = spawn(executable, args, {
    cwd: path.dirname(configPath),
    env,
    stdio: [windows ? "pipe" : "ignore", "pipe", "pipe"],
    ...managedSpawnOptions(),
  });
  if (windows && child.stdin) {
    const control = child.stdin;
    control.on("error", (error: NodeJS.ErrnoException) => console.error("[engine] parent control failed:", error.code ?? "IO_ERROR"));
    managedShutdown.set(child, () => control.end("shutdown\n"));
  }
  registerManagedChild(child, "engine");
  return { proc: child, recentOutput: attachOutputCapture(child, "engine") };
}

export function spawnBackend(
  enginePort: number,
  backendPort: number,
  extraEnv: Record<string, string> = {},
): SpawnedChild {
  const entry = backendEntry();
  // Electron's Node runtime stays consistent with better-sqlite3's Electron ABI.
  // Only the current product config the user set explicitly is inherited; default config sources are left to the backend to resolve uniformly.
  const productEnv: Record<string, string> = {};
  for (const setting of [
    "PRODUCT_CONFIG", "PRODUCT_DATA_ROOT", "DEFAULT_USER_ID", "HOOK_CALLBACK_BASE",
    "AUTH_USER_INFO_URL", "AUTH_LOGIN_BASE", "AUTH_CACHE_TTL_MS", "AUTH_TIMEOUT_MS", "AUTH_SESSION_COOKIE_NAME",
  ]) {
    const key = `ANYWHERE_${setting}`;
    const value = process.env[key];
    if (value !== undefined) productEnv[key] = value;
  }
  const appRoot = bundledAppRoot();
  const child = spawn(process.execPath, [entry], {
    cwd: path.dirname(entry),
    env: childEnv({
      ELECTRON_RUN_AS_NODE: "1",
      NODE_ENV: "production",
      PORT: String(backendPort),
      // In the desktop scenario only the local loopback is listened on — every caller (the Electron window) is
      // on localhost, and binding any would expose the service to the LAN.
      HOST: "127.0.0.1",
      ANYWHERE_ENGINE_URL: `http://127.0.0.1:${enginePort}`,
      ...productEnv,
      ...extraEnv,
      // The desktop host already started and supervises the engine; product YAML cannot start a second one.
      ANYWHERE_ENGINE_RUNTIME: "0",
      ANYWHERE_DESKTOP_RUST_DEVICE_RUNTIME: appRoot
        ? path.join(path.dirname(appRoot), "rust-device-runtime")
        : path.join(repoRoot(), "release", "rust-device-runtime"),
    }),
    stdio: ["ignore", "pipe", "pipe", "ipc"],
    ...managedSpawnOptions(),
  });
  managedShutdown.set(child, () => {
    if (!child.connected) throw new Error('Backend parent IPC is disconnected');
    child.send({ type: 'anywhere:shutdown' }, error => {
      if (error) console.error('[backend] parent control failed:', (error as NodeJS.ErrnoException).code ?? 'IO_ERROR');
    });
  });
  registerManagedChild(child, "backend");
  return { proc: child, recentOutput: attachOutputCapture(child, "backend") };
}

const ENGINE_READY_TIMEOUT_MS = 60_000;
const ENGINE_READY_LINE = /^Engine started: (https?:\/\/\S+?)(?:\s|\(|$)/;

/** Observe the fixed loopback address from this child's stdout, even if a foreign listener takes the port. */
export function waitEngine(spawned: SpawnedChild, port: number, signal?: AbortSignal): Promise<void> {
  const { proc, recentOutput } = spawned;
  const expected = `http://${ENGINE_HOST}:${port}`;
  return new Promise((resolve, reject) => {
    let pending: string | undefined = "";
    const timer = setTimeout(() => {
      const detail = extractFailureDetail(recentOutput());
      fail(new Error(`引擎未在 ${ENGINE_READY_TIMEOUT_MS / 1000}s 内就绪：${expected}${detail ? `\n\n${detail}` : ""}`));
    }, ENGINE_READY_TIMEOUT_MS);
    function cleanup() {
      clearTimeout(timer);
      proc.stdout?.off("data", onStdout);
      proc.off("error", fail);
      proc.off("close", onClose);
      signal?.removeEventListener("abort", onAbort);
    }
    function fail(error: unknown) {
      cleanup();
      reject(error);
    }
    function onAbort() { fail(signal!.reason); }
    // A failed process may still have diagnostics buffered in stderr when it emits exit.
    function onClose(code: number | null, exitSignal: NodeJS.Signals | null) {
      fail(new Error(formatProcessFailure("引擎", code, exitSignal, recentOutput())));
    }
    function onStdout(chunk: Buffer | string) {
      const parts = chunk.toString().split("\n");
      const tail = parts.pop()!;
      for (const part of parts) {
        const line = pending === undefined ? undefined : pending + part;
        pending = "";
        if (line === undefined || line.length > OUTPUT_CAPTURE_CHARS) continue;
        const match = ENGINE_READY_LINE.exec(line);
        if (!match) continue;
        if (match[1] !== expected) {
          fail(new Error(`引擎就绪地址与固定监听地址不一致：预期 ${expected}`));
          return;
        }
        cleanup();
        resolve();
        return;
      }
      if (pending !== undefined) {
        pending = pending.length + tail.length > OUTPUT_CAPTURE_CHARS ? undefined : pending + tail;
      }
    }

    if (signal?.aborted) return onAbort();
    proc.once("error", fail);
    proc.once("close", onClose);
    proc.stdout?.on("data", onStdout);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

export const DESKTOP_LOOPBACK_HEADER = "x-anywhere-desktop-loopback";

/**Backend health check: GET /api/health (reachable after bootstrap completes). */
export const waitBackend = (port: number, signal?: AbortSignal, loopbackToken?: string) =>
  waitForHttp(`http://127.0.0.1:${port}/api/health`, 30_000, "产品后端", signal, loopbackToken);

/**
 * A child process exits before becoming ready -> fail immediately and carry the captured real log into
 * Error.message, so nobody waits out the health check and no guessed message hides the actual fault.
 */
export function rejectOnEarlyExit(
  spawned: SpawnedChild,
  label: string,
): Promise<never> {
  return new Promise((_, reject) => {
    const child = spawned.proc;
    const onError = (error: Error) => {
      child.off("exit", onExit);
      reject(error);
    };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      child.off("error", onError);
      reject(new Error(formatProcessFailure(label, code, signal, spawned.recentOutput())));
    };
    if (child.exitCode !== null || child.signalCode !== null) onExit(child.exitCode, child.signalCode);
    else {
      child.once("exit", onExit);
      child.once("error", onError);
    }
  });
}

/**Upper bound on the graceful wait after SIGTERM; a timeout escalates to SIGKILL (so a wedged process cannot keep the SQLite flock). */
export const TERMINATE_GRACE_MS = 5_000;

export interface TerminateOptions {
  /**Upper bound on the SIGTERM -> SIGKILL wait, 5s by default. */
  graceMs?: number;
  /**Wait injection (for unit tests). */
  sleep?: (ms: number) => Promise<void>;
}

/**
 * POSIX group signal: a detached child is the leader of its process group, so signalling the negative pid
 * reaches every process in the group. When the group leader has already exited, the negative pid throws
 * ESRCH — caught, then falls back to signalling the direct pid (child.kill).
 */
function killGroup(child: ChildProcess, signal: NodeJS.Signals): void {
  const pid = child.pid;
  if (pid != null) {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      /* ESRCH and the like: the group is gone — fall back to signalling the direct pid */
    }
  }
  child.kill(signal); /* 无 pid / 无组时的兜底，同步抛错由调用方处理 */
}

/**
 * Windows has no process groups or POSIX signal semantics: taskkill /T force-kills the whole process tree
 * including grandchildren (child.kill only terminates the direct child, leaving grandchildren holding the
 * lock behind). Returns whether a force kill was started (no pid counts as not started).
 */
function killTreeWindows(pid: number | undefined): boolean {
  if (pid == null) return false;
  const tk = spawn("taskkill", ["/PID", String(pid), "/T", "/F"], {
    stdio: "ignore",
    windowsHide: true,
  });
  tk.on("error", (err) => {
    // Keep an asynchronous spawn error from becoming an uncaughtException; the failure fallback goes through child.kill.
    console.error(`[terminate] taskkill 失败 (pid=${pid}): ${err.message}`);
  });
  return true;
}

/**
 * Request a graceful stop, wait for exit (5s by default), then force group/tree cleanup if needed.
 * The engine holds the node instance lock, so a leftover process blocks the next start.
 * On POSIX its graceful signal goes only to the engine, which closes its Local Device over stdin.
 * Forced cleanup still targets the detached group, or the process tree on Windows.
 */
const pendingStops = new WeakMap<ChildProcess, Promise<void>>();
export function terminate(child: ChildProcess | undefined, opts: TerminateOptions = {}): Promise<void> {
  if (!child) return Promise.resolve();
  let pending = pendingStops.get(child);
  if (!pending) {
    pending = terminateChild(child, opts);
    pendingStops.set(child, pending);
  }
  return pending;
}

async function terminateChild(child: ChildProcess, opts: TerminateOptions): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  // Node reports a failed spawn with error and close but no pid and no exit event.
  if (managedChildren.has(child) && child.pid === undefined) return;
  const graceMs = opts.graceMs ?? TERMINATE_GRACE_MS;
  const exited = new Promise<void>((resolve) => {
    child.once("exit", () => resolve());
  });
  const gracefulOrTimeout = async () => {
    const timer = new AbortController();
    const timeout = opts.sleep ? opts.sleep(graceMs).then(() => false) : delay(graceMs, false, { signal: timer.signal });
    try {
      return await Promise.race([exited.then(() => true), timeout]);
    } finally {
      timer.abort();
    }
  };

  if (process.platform === "win32") {
    const request = managedShutdown.get(child);
    if (request) {
      try { request(); }
      catch (error) { console.error('[terminate] graceful request failed:', error instanceof Error ? error.message : 'IO_ERROR'); }
      if (await gracefulOrTimeout()) return;
    }
    if (!killTreeWindows(child.pid)) return; /* 无 pid：进程从未真正 spawn */
    if (!(await gracefulOrTimeout())) {
      try {
        child.kill(); /* taskkill 未生效的兜底（Windows 上等效强杀） */
      } catch {
        /* already dead */
      }
      await exited;
    }
    return;
  }

  const isEngine = managedChildren.get(child) === "engine";
  try {
    if (isEngine) {
      // The Engine owns its Local Device. A group SIGTERM would kill the worker before stdin EOF.
      child.kill("SIGTERM");
    } else {
      killGroup(child, "SIGTERM");
    }
  } catch (error) {
    if (!isEngine) return; /* 保留通用进程的已退出处理 */
    console.error("[engine] graceful stop signal failed:", (error as NodeJS.ErrnoException).code ?? "IO_ERROR");
  }
  if (await gracefulOrTimeout()) return;
  try {
    killGroup(child, "SIGKILL");
  } catch {
    /* already dead */
  }
  await exited; /* SIGKILL 不可被忽略，exit 事件必然到达 */
}

/**Turn a child-process failure into dialog-ready text: prefer extracting the exception line, otherwise fall back to the tail of the recent log. */
export function formatProcessFailure(
  label: string,
  code: number | null,
  signal: NodeJS.Signals | null,
  output: string,
): string {
  const header = `${label}进程启动失败（code=${code ?? "null"}，signal=${signal ?? "null"}）。`;
  const detail = extractFailureDetail(output);
  if (!detail) return header;
  return `${header}\n\n${detail}`;
}

function extractFailureDetail(output: string): string {
  const text = output.replace(/\r\n/g, "\n").trim();
  if (!text) return "";

  const lines = text
    .split("\n")
    .map((line) => line.trimEnd())
    .filter((line) => line.length > 0);

  // Keep the engine's explicit version diagnostic ahead of generic exception noise.
  const schemaDiagnostic = lines.find(line => /^Engine failed: cannot initialize SQLite store: SQLite schema version mismatch \(found -?\d{1,10}, expected \d{1,10}\)\. Use a compatible engine or back up and upgrade the database\.$/.test(line));
  if (schemaDiagnostic) return schemaDiagnostic;

  // Prefer the exception-type line.
  const exceptionRe =
    /(?:^|\s)((?:StartupError|RuntimeError|OperationalError|FileNotFoundError|PermissionError|OSError|ValueError|TypeError|KeyError|Exception|Error):\s.+)$/;
  const exceptionLines: string[] = [];
  for (const line of lines) {
    const m = line.match(exceptionRe);
    if (m?.[1]) exceptionLines.push(m[1].trim());
  }
  if (exceptionLines.length > 0) {
    // After dedupe, take the last few (often a causal chain: OperationalError -> RuntimeError).
    const uniq = [...new Set(exceptionLines)];
    return truncate(uniq.slice(-4).join("\n"), FAILURE_DETAIL_CHARS);
  }

  // Fallback: the log tail after dropping pure INFO noise.
  const tail = lines
    .filter((line) => !/^INFO:\s+(?:Started server process|Waiting for application startup)/.test(line))
    .slice(-20);
  return truncate((tail.length > 0 ? tail : lines.slice(-20)).join("\n"), FAILURE_DETAIL_CHARS);
}

function truncate(s: string, max: number): string {
  if (s.length <= max) return s;
  return `…${s.slice(-(max - 1))}`;
}

async function waitForHttp(url: string, timeoutMs: number, label: string, signal?: AbortSignal, loopbackToken?: string): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    try {
      const timeout = AbortSignal.timeout(2000);
      const res = await fetch(url, {
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        redirect: "error",
        ...(loopbackToken ? { headers: { [DESKTOP_LOOPBACK_HEADER]: loopbackToken } } : {}),
      });
      if (res.ok) return;
    } catch {
      signal?.throwIfAborted();
      /* not ready yet, keep polling */
    }
    await delay(400, undefined, { signal });
  }
  throw new Error(`${label}未在 ${timeoutMs / 1000}s 内就绪：${url}`);
}

/**Write to console/desktop.log while keeping recent output for the failure dialog. */
function attachOutputCapture(child: ChildProcess, label: string): () => string {
  let buf = "";
  const append = (chunk: string) => {
    buf += chunk;
    if (buf.length > OUTPUT_CAPTURE_CHARS) {
      buf = buf.slice(-OUTPUT_CAPTURE_CHARS);
    }
  };
  child.stdout?.on("data", (d: Buffer) => {
    const text = d.toString();
    append(text);
    console.log(`[${label}] ${text.trimEnd()}`);
  });
  child.stderr?.on("data", (d: Buffer) => {
    const text = d.toString();
    append(text);
    console.error(`[${label}] ${text.trimEnd()}`);
  });
  child.on("exit", (code, signal) =>
    console.warn(`[${label}] 退出: code=${code} signal=${signal}`),
  );
  return () => buf;
}
