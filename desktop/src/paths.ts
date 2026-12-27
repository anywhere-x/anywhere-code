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
 * The local Device executable the shell itself runs, for the one job the shell keeps: the Windows
 * sandbox account commands. The engine and the Device the product works through are started by the
 * backend, which resolves them the same way; the shell starts no engine of its own.
 *
 * The Device comes from exactly one of two places, as the backend resolves it. A packaged app ships
 * its own copy under `engine/bin`. A development checkout takes it from the npm platform package of
 * the running operating system and architecture, `@anywhere-x/device-<os>-<cpu>`, resolved through
 * the entry package `@anywhere-x/device`; the engine platform package carries the engine only. No
 * environment variable designates a program, and nothing here searches the PATH or a source tree.
 */
export async function resolveDeviceExecutable(isPackaged: boolean): Promise<string> {
  if (isPackaged) {
    const executable = path.join(repoRoot(), "engine", "bin", process.platform === "win32" ? "anywhere-device.exe" : "anywhere-device");
    return requireExecutable(executable, "应用内的设备可执行文件");
  }
  const { deviceExecutable } = await import("@anywhere-x/device");
  return deviceExecutable();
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
