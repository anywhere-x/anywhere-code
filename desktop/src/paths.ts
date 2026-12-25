import path from "node:path";
import fs from "node:fs";

/** Development checkout or the same directory layout inside a standalone app (asar: false). */
export function repoRoot(): string {
  if (__dirname.includes("app.asar")) {
    throw new Error("桌面包需要保留目录布局（asar: false），请重新运行对应平台的打包入口");
  }
  return path.resolve(__dirname, "..", "..");
}

/** Electron declares the Resources directory independently of the launch working directory. */
export function bundledAppRoot(): string | null {
  const resources = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const root = repoRoot();
  return resources && root === path.join(resources, "app") ? root : null;
}

/** Product backend entry (run npm run build in backend first). */
export const backendEntry = (): string =>
  path.join(repoRoot(), "backend", "dist", "index.js");

/**
 * The desktop app resolves its executable once before spawning or supervising it.
 *
 * The engine comes from exactly one of two places. A packaged app ships its own copy under
 * `engine/bin`. A development checkout honours ANYWHERE_ENGINE_BIN when it is set and otherwise
 * takes the engine from the npm platform package of the running operating system and
 * architecture, through `@anywhere-x/engine`. That resolver reads the package manifest, refuses
 * a manifest that describes another platform and refuses an executable that does not match the
 * digest in its manifest. Nothing here searches the PATH or a source tree.
 */
export async function resolveEngineExecutable(isPackaged: boolean): Promise<string> {
  const root = repoRoot();
  if (isPackaged) {
    const executable = path.join(root, "engine", "bin", process.platform === "win32" ? "anywhere-engine.exe" : "anywhere-engine");
    return requireExecutable(executable, "应用内的引擎可执行文件");
  }
  const configured = process.env.ANYWHERE_ENGINE_BIN;
  if (configured?.trim()) {
    return requireExecutable(path.resolve(root, configured), "ANYWHERE_ENGINE_BIN 指定的文件");
  }
  const { engineExecutable } = await import("@anywhere-x/engine");
  return engineExecutable();
}

function requireExecutable(executable: string, source: string): string {
  try {
    if (!fs.statSync(executable).isFile()) throw new Error("Expected an executable file");
    fs.accessSync(executable, fs.constants.X_OK);
  } catch (cause) {
    throw new Error(`${source}不存在或不可执行：${executable}`, { cause });
  }
  return executable;
}

/** Rounded Anywhere application artwork for native window and Dock icons. */
export const appIcon = (): string =>
  path.join(repoRoot(), "frontend", "public", "branding", process.platform === "win32" ? "app-icon.ico" : "app-icon.png");

/** Loading pages use the same rounded artwork as the web UI and native application. */
export const brandLogo = (): string => path.join(repoRoot(), "frontend", "public", "branding", "logo_dark.png");
