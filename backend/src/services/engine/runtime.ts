/**
 * Engine runtime (@anywhere-x/engine-runtime): the product always owns the local engine process.
 * There is no mode switch and no remote default: the backend starts this machine's engine itself,
 * from the executable `resolveEngineExecutable` names, under the shared host identity of the
 * canonical product root. The desktop shell only starts the backend.
 */
import { DEVICE_OPERATION_GRANTS } from "@anywhere-x/device-protocol";
import { EngineStartupError, upgradeEngineDatabase, startEngine, stopEngine, type EngineProcess } from "@anywhere-x/engine-runtime";
import { rmSync } from "node:fs";
import path from "node:path";

import { productConfig, setRuntimeEngineUrl } from "../../config";
import { requirePreparedLocalDeviceExecutable } from "../local-device-runtime";
import { resolveEngineExecutable } from "./executable";
import { localEngineIdentity } from "./local-identity";

/** The engine process currently running (null = not started, or a replacement is starting). */
let engine: EngineProcess | null = null;

/** What the backend can say about the engine it owns, read from `/api/health`. */
export interface EmbeddedEngineStatus { state: "starting" | "healthy" | "degraded" | "stopped"; restarts: number; pid: number | null }

/**
 * The engine is the backend's own child, so the backend is also the one that keeps it alive.
 *
 * An exit the backend did not ask for is answered by a restart at once, and then, for as long as
 * the engine keeps failing, with an exponential backoff that caps at `ENGINE_RESTART_MAX_DELAY_MS`.
 * There is no limit on the attempts: the product stays usable and recovers on its own however long
 * the fault lasts. A run that lasted `ENGINE_STABLE_RUN_MS` resets the backoff, so a crash after
 * hours is answered at once again rather than at the cap. While a replacement is starting the
 * engine is `degraded`; once it reports readiness it is `healthy` again. The engine recovers its
 * own journal on start, so nothing is replayed here. An exit the backend asked for, through
 * `stopEmbeddedEngine`, is not a fault and starts nothing.
 *
 * The engine picks its own port, so a replacement is reached at a new address. Every start -
 * the first one and each replacement alike - reports that address to the start's `onAddress`, and the
 * product keeps everything bound to the engine in step with it there. Updating the in-memory
 * `engineUrl` alone is not enough: the connection every session is bound to is a durable record.
 */
const ENGINE_RESTART_MAX_DELAY_MS = 30_000;
const ENGINE_STABLE_RUN_MS = 60_000;
const status = { state: "stopped" as EmbeddedEngineStatus["state"], restarts: 0 };
/** Identifies the run an observation belongs to; a stop or a replacement invalidates the earlier ones. */
let generation = 0;
let running: { process: EngineProcess; startedAt: number } | undefined;
let replacement: Promise<string> | undefined;
/** Ends the wait of a caller that joined a replacement, when the product stops the engine meanwhile. */
let abandonReplacement: ((reason: unknown) => void) | undefined;
let restartTimer: ReturnType<typeof setTimeout> | undefined;
/**
 * Start this machine's engine with the persisted transport, master key and kid. The database is
 * upgraded offline first, by the same executable that is then started. A call while the engine is
 * running, or while a replacement is starting, joins that run instead of starting another.
 */
/** The engine's state as the backend sees it: a snapshot, which a later call may contradict. */
export function embeddedEngineStatus(): EmbeddedEngineStatus {
  return { state: status.state, restarts: status.restarts, pid: engine?.pid ?? null };
}

/** What the first start and every replacement need. `onAddress` is told the engine's address each time one is running. */
export interface EmbeddedEngineStart {
  profile: { initializeNewProfile: boolean; hasHistoricalData: boolean };
  /** Settles what is bound to the engine's address - the durable connection - before the engine is called healthy. */
  onAddress: (address: string) => Promise<void>;
}

export async function startEmbeddedEngine(start: EmbeddedEngineStart): Promise<string> {
  const { profile, onAddress } = start;
  if (replacement) return replacement;
  if (engine) return engine.baseUrl;
  // A start from stopped is a new life, not the next attempt of an old fault: the count of restarts
  // begins again, so that what /api/health reports is about the engine that is running now.
  if (status.state === "stopped") { status.state = "starting"; status.restarts = 0; }

  const executablePath = await resolveEngineExecutable();
  const dataDir = path.join(productConfig.dataRoot, "engine");
  // The identity is settled before anything is written beside it: once the engine's database
  // exists, a missing identity record is refused rather than regenerated.
  const identity = localEngineIdentity(productConfig.dataRoot, profile);
  const components = productConfig.engineComponents ?? {
    store: { type: "sqlite", config: { path: "engine.db" } },
    message_bus: { type: "in_process", config: {} },
  };
  const store = components.store as { type?: unknown; config?: { path?: unknown } } | undefined;
  const sqlitePath = store?.config?.path;
  if (store?.type === "sqlite" && typeof sqlitePath === "string" && sqlitePath && sqlitePath !== ":memory:") {
    await upgradeEngineDatabase({ executablePath, dataDir, sqlitePath });
  }
  return startAndSupervise({ executablePath, dataDir, components, identity, onAddress });
}

/** What one launch of the engine needs. The identity in it is this process's own, settled once. */
interface EngineLaunch {
  executablePath: string; dataDir: string; components: Record<string, unknown>;
  identity: ReturnType<typeof localEngineIdentity>;
  onAddress: (address: string) => Promise<void>;
}

/** Start the engine once and keep it alive; the same launch is what a restart repeats. */
async function startAndSupervise(launch: EngineLaunch): Promise<string> {
  const started = await launchEngine(launch);
  const own = ++generation;
  engine = started;
  console.log(`[engine-runtime] engine started: ${started.baseUrl} (pid: ${started.pid}; data: ${launch.dataDir})`);
  // The engine picks a free port each time, so a replacement is reached at a new address. The
  // product's own record of the engine is settled before the engine is called healthy: a caller
  // told the engine is healthy must be able to reach it through the product.
  setRuntimeEngineUrl(started.baseUrl);
  try {
    await launch.onAddress(started.baseUrl);
  } catch (error) {
    // The engine runs, but nothing can reach it through the product: that is a fault like any
    // other, and takes the same replacement path as an engine that will not come up. The engine
    // is stopped first so that the next start is not a second process on the same data.
    status.state = "degraded";
    engine = null;
    console.error(`[engine-runtime] the product could not follow the engine to ${started.baseUrl}: ${error instanceof Error ? error.message : String(error)}`);
    await stopEngine(started).catch(() => {});
    // This start moved the generation above, and nothing observes this engine any more: no caller
    // was told it is healthy. Give the generation back, so that the caller who replaces engines
    // reads this as its own attempt failing and tries again on the backoff, rather than as a stop.
    // A stop that came in the meantime moved the generation again; then it is left where it is.
    if (generation === own) generation = own - 1;
    throw error;
  }
  if (generation !== own) throw new Error("The engine was stopped while its address was being registered");
  status.state = "healthy";
  // The engine may have exited between its readiness line and now: observe reports that at once,
  // and it is then the one that says the engine is degraded.
  observe(started, own, () => startAndSupervise(launch));
  return started.baseUrl;
}

/**
 * Remove the deployment file the engine was started from.
 *
 * `startEngine` hands the engine its configuration as a file in the data directory, and that file
 * carries the transport private key and the master key in clear text. It is the product's own root
 * material, and it already lives where it belongs, in `local-identity.json`; a second copy that
 * outlives the process would break the rule that removing the identity record is the rotation.
 *
 * The engine reads the file once, before it announces readiness, and never opens it again - so by
 * the time `startEngine` resolves the file has done its work. A start that fails leaves the same
 * file behind, with the same keys in it, and nothing else removes it: the runtime package cleans up
 * only a data directory it created itself, and the product always names its own. So the file is
 * removed on every outcome of a launch, a failed one included, and a supervisor that keeps retrying
 * a start that keeps failing never accumulates copies.
 *
 * The removal is best effort in one direction only. On a successful start the engine is already
 * serving, so a file that cannot be removed is reported and the start still succeeds. On a failed
 * start the start's own error is the one thrown, and the file is reported the same way. A file that
 * is not there - the start failed before the runtime package got as far as writing it - is nothing
 * to remove.
 *
 * It is synchronous on purpose. It runs once per launch, on a file of a few kilobytes, and making
 * the caller wait for a turn of the event loop would put that turn between a failed start and the
 * error the supervisor is waiting for: the supervisor schedules its retry from that error, and its
 * backoff is counted in attempts, not in time. Removing the file must not be able to delay it.
 */
function discardLaunchConfig(dataDir: string): void {
  const configPath = path.join(dataDir, "engine-config.json");
  try {
    rmSync(configPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    console.error(`[engine-runtime] the engine's launch configuration could not be removed: ${error instanceof Error ? error.message : String(error)}`);
  }
}

async function launchEngine(launch: EngineLaunch): Promise<EngineProcess> {
  const { executablePath, dataDir, components, identity } = launch;
  try {
    return await startEngine({
      executablePath,
      dataDir,
      config: {
        server: {
          deployment_mode: "single",
          allow_archive_delete: true,
          transport_key: identity.transport_private_key_pem,
          host: "127.0.0.1",
          local_devices: "allow",
          local_runtime: {
            device_executable: requirePreparedLocalDeviceExecutable(),
            profile_dir: path.join(dataDir, "local-runtime"),
            scope: { operations: [...DEVICE_OPERATION_GRANTS], read_roots: [path.parse(dataDir).root],
              write_roots: [path.parse(dataDir).root], deny_roots: [], allow_unsandboxed: true },
          },
          master_keys: { active: identity.master_key.kid, keys: [identity.master_key] },
        },
        // A configured declaration replaces both ports together; the engine owns validation.
        components,
        auth: { allow_product_registration: true },
      },
      }).catch((error: unknown) => {
        if (error instanceof EngineStartupError) {
          if (error.diagnostic) console.error(`[engine-runtime] ${error.diagnostic}`);
          throw error;
        }
        // The startup handler prints this error. OS and config errors may contain private data.
        throw new Error("The embedded engine could not start.");
      });
  } finally {
    // On success and on failure alike: the file is written before the engine is spawned, so a start
    // that fails after that point leaves it behind, keys included. `discardLaunchConfig` never
    // throws, so the launch's own result - its address, or its error - is what the caller receives.
    discardLaunchConfig(dataDir);
  }
}

/**
 * Keep the engine alive: an exit that nobody asked for is followed by a replacement.
 *
 * The first exit is answered at once and every later one after an exponential backoff. The
 * attempts are not counted down, so the product keeps trying for as long as it runs. A
 * replacement that fails to start is one more exit, and takes the same backoff.
 */
function observe(process: EngineProcess, own: number, restart: () => Promise<string>): void {
  const startedAt = Date.now();
  running = { process, startedAt };
  const child = process.child;
  // A stand-in without a child cannot exit behind the product's back; there is nothing to observe.
  if (!child || typeof child.once !== "function") return;
  const exited = (code: number | null, signal: NodeJS.Signals | null) => {
    // Only the run this observation was made for counts: a stop, or an already replaced run, does not.
    if (generation !== own || running?.process !== process) return;
    running = undefined;
    engine = null;
    console.error(`[engine-runtime] engine exited without being stopped (pid: ${process.pid}; code: ${code}; signal: ${signal})`);
    scheduleReplacement(own, restart, startedAt);
  };
  child.once("exit", exited);
  if (child.exitCode === null && child.signalCode === null) return;
  // It ended before anyone was watching: the listener above will not fire for an exit already counted.
  child.off("exit", exited);
  exited(child.exitCode, child.signalCode);
}

/**
 * Replace the engine after a fault. `since` is when the run that just ended had started: a run that
 * lasted the stable interval makes this a fresh fault, so the backoff starts over.
 */
function scheduleReplacement(own: number, restart: () => Promise<string>, since: number): void {
  if (generation !== own) return;
  if (Date.now() - since >= ENGINE_STABLE_RUN_MS) status.restarts = 0;
  const attempt = ++status.restarts;
  status.state = "degraded";
  const delay = attempt === 1 ? 0 : Math.min(ENGINE_RESTART_MAX_DELAY_MS, 1000 * 2 ** (attempt - 2));
  if (delay > 0) console.error(`[engine-runtime] restart ${attempt} in ${delay}ms`);
  restartTimer = setTimeout(() => {
    restartTimer = undefined;
    if (generation !== own) return;
    const failedAt = Date.now();
    // A caller that joins a replacement waits for the engine to be back, not for one attempt: the
    // promise settles only when a replacement reports readiness, or is abandoned by a stop.
    let settled: { resolve: (baseUrl: string) => void; reject: (reason: unknown) => void } | undefined;
    replacement = new Promise<string>((resolve, reject) => { settled = { resolve, reject }; });
    // Only a caller that joins this replacement awaits it; a replacement the supervisor started on its
    // own has no one to tell, and a stop that abandons it must not become an unhandled rejection.
    replacement.catch(() => {});
    abandonReplacement = reason => { settled?.reject(reason); };
    void restart().then(
      baseUrl => { replacement = undefined; settled?.resolve(baseUrl); },
      (error: unknown) => {
        if (generation !== own) { settled?.reject(error); return; }
        console.error(`[engine-runtime] engine did not restart: ${error instanceof Error ? error.message : String(error)}`);
        // The fault continues: this attempt counts as a run that ended as soon as it began, so the
        // backoff keeps growing from attempt to attempt. `since` is when that run began, which is
        // the moment it ended: a start that fails is never a stable run.
        scheduleReplacement(own, restart, failedAt);
      },
    );
  }, delay);
}

/** Stop the engine (graceful SIGTERM exit; idempotent). Called from the product's exit hook. */
export async function stopEmbeddedEngine(): Promise<void> {
  // Invalidate every pending observation first: the exit that follows is the one this asked for.
  ++generation;
  status.state = "stopped";
  if (restartTimer) { clearTimeout(restartTimer); restartTimer = undefined; }
  running = undefined;
  // Nobody is left waiting for a replacement that will not come.
  abandonReplacement?.(new Error("The engine was stopped while a replacement was pending"));
  abandonReplacement = undefined;
  replacement = undefined;
  const current = engine;
  engine = null;
  if (!current) return;
  const url = current.baseUrl;
  await stopEngine(current);
  console.log(`[engine-runtime] engine stopped: ${url}`);
}
