/**
 * The real Rust engine and device a test starts, from the same place the product takes them.
 *
 * The product names no program through its environment, and neither does this by default: a
 * development checkout resolves its engine through the entry package `@anywhere-x/engine` and its
 * Device through `@anywhere-x/device`, exactly as `services/engine/executable` and
 * `localDeviceExecutable` do, so a test and the product can never drift to different binaries.
 *
 * A probe of another build, such as a frozen engine the product must stay compatible with, names
 * that pair one of two ways. A test passes it to `selectRustExecutables` before the first lookup, or
 * the test run sets the test-only `ANYWHERE_TEST_ENGINE_BIN` and `ANYWHERE_TEST_DEVICE_BIN`. Those
 * belong to the same family the harness's own tests read and are read here and nowhere else: the
 * product never sees them. They are a pair or neither, because an engine beside a device from
 * another build proves nothing about either.
 */
import { resolve } from 'node:path';

export interface RustExecutables { engine: string; device: string }

let resolved: Promise<RustExecutables> | undefined;

/** The pair a test run named, or undefined when it named none. Relative paths resolve from the test's working directory. */
function designatedPair(): RustExecutables | undefined {
  const engine = process.env.ANYWHERE_TEST_ENGINE_BIN?.trim(), device = process.env.ANYWHERE_TEST_DEVICE_BIN?.trim();
  if (!engine && !device) return undefined;
  if (!engine || !device) {
    throw new Error("ANYWHERE_TEST_ENGINE_BIN and ANYWHERE_TEST_DEVICE_BIN name a pair: set both or neither");
  }
  return { engine: resolve(engine), device: resolve(device) };
}

/** Name the pair every following lookup returns. Call it before the first lookup, in a setup that owns the whole file. */
export function selectRustExecutables(pair: RustExecutables): void {
  if (resolved) throw new Error("The Rust executables were already resolved; select them before the first lookup");
  const designated = designatedPair();
  // An explicit argument wins over the run's setting, and the conflict is stated rather than silently resolved.
  if (designated && (designated.engine !== resolve(pair.engine) || designated.device !== resolve(pair.device))) {
    throw new Error("The test named one pair and ANYWHERE_TEST_ENGINE_BIN / ANYWHERE_TEST_DEVICE_BIN name another");
  }
  resolved = Promise.resolve({ engine: resolve(pair.engine), device: resolve(pair.device) });
}

/** The engine and the Device of the installed pair, each from its own platform package, resolved once per test process. */
export function rustExecutables(): Promise<RustExecutables> {
  const designated = designatedPair();
  if (designated) return (resolved ??= Promise.resolve(designated));
  resolved ??= (async () => {
    const { engineExecutable } = await import('@anywhere-x/engine');
    const { deviceExecutable } = await import('@anywhere-x/device');
    const [engine, device] = await Promise.all([engineExecutable(), deviceExecutable()]);
    return { engine, device };
  })();
  return resolved;
}
