import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";

/** The product root: backend/dist/services/engine → the repository, or the app's own directory when packaged. */
const productRoot = path.resolve(__dirname, "../../../..");

function isExecutableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch { return false; }
}

/**
 * The engine executable the product starts, resolved the same way as its local Device
 * (`localDeviceExecutable`): the desktop app's own copy under <product root>/engine/bin when that
 * layout is present, otherwise the one the installed engine platform package names, through the
 * entry package `@anywhere-x/engine`. The Device has its own platform package and entry package,
 * `@anywhere-x/device`: the engine platform package carries the engine alone.
 *
 * A development checkout has no engine/bin of its own: its engine and device are npm packages. A
 * packaged App ships them under engine/bin and installs no platform package, so the two never
 * compete. No environment variable designates the program, and no location is guessed: the refusal
 * of a missing or unusable package is the entry package's own structured error, passed through.
 */
export async function resolveEngineExecutable(): Promise<string> {
  const bundled = path.join(productRoot, "engine", "bin", process.platform === "win32" ? "anywhere-engine.exe" : "anywhere-engine");
  if (isExecutableFile(bundled)) return bundled;
  const { engineExecutable } = await import("@anywhere-x/engine");
  return engineExecutable();
}
