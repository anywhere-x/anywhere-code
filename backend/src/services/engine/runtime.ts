/**
 * Engine runtime (@anywhere-x/engine-runtime): the product owns the local child process.
 * Both launch modes use the shared host identity under the canonical product root.
 */
import { DEVICE_OPERATION_GRANTS } from "@anywhere-x/device-protocol/v11";
import { EngineStartupError, upgradeEngineDatabase, startEngine, stopEngine, type EngineProcess } from "@anywhere-x/engine-runtime";
import path from "node:path";

import { productConfig, productEnv, setRuntimeEngineUrl } from "../../config";
import { localEngineIdentity } from "./local-identity";

/** The engine process started here (null = none: remote mode, or not started). */
let engine: EngineProcess | null = null;

/** Whether runtime mode is on (the product starts the engine itself). */
export function engineRuntimeEnabled(): boolean {
  const mode = productEnv("ENGINE_RUNTIME");
  if (mode === "1") return true;
  if (mode === "0") return false;
  return Boolean(productConfig.engineRuntime);
}

/** Start the child process with the same persisted transport, master key and kid as desktop. */
export async function startEmbeddedEngine(profile: { initializeNewProfile: boolean; hasHistoricalData: boolean } = { initializeNewProfile: false, hasHistoricalData: true }): Promise<string> {
  if (engine) return engine.baseUrl;

  const dataDir = path.join(productConfig.dataRoot, "engine");
  const identity = localEngineIdentity(productConfig.dataRoot, profile);
  const components = productConfig.engineComponents ?? {
    store: { type: "sqlite", config: { path: "engine.db" } },
    message_bus: { type: "in_process", config: {} },
  };
  const store = components.store as { type?: unknown; config?: { path?: unknown } } | undefined;
  const sqlitePath = store?.config?.path;
  if (store?.type === "sqlite" && typeof sqlitePath === "string" && sqlitePath && sqlitePath !== ":memory:") {
    await upgradeEngineDatabase({ dataDir, sqlitePath });
  }
  engine = await startEngine({
    dataDir,
    config: {
      server: {
        deployment_mode: "single",
        allow_archive_delete: true,
        transport_key: identity.transport_private_key_pem,
        host: "127.0.0.1",
        local_devices: "allow",
        local_runtime: {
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
  console.log(`[engine-runtime] engine started: ${engine.baseUrl} (pid: ${engine.pid}; data: ${dataDir})`);
  setRuntimeEngineUrl(engine.baseUrl);
  return engine.baseUrl;
}

/** Stop the engine (graceful SIGTERM exit; idempotent). Called from the product's exit hook. */
export async function stopEmbeddedEngine(): Promise<void> {
  if (!engine) return;
  const url = engine.baseUrl;
  await stopEngine(engine);
  engine = null;
  console.log(`[engine-runtime] engine stopped: ${url}`);
}
