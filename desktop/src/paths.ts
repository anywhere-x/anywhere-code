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

/** The desktop app resolves its executable once before spawning or supervising it. */
export function resolveEngineExecutable(isPackaged: boolean): string {
  const root = repoRoot();
  let executable: string;
  if (isPackaged) {
    executable = path.join(root, "engine", "bin", process.platform === "win32" ? "anywhere-engine.exe" : "anywhere-engine");
  } else {
    const configured = process.env.ANYWHERE_ENGINE_BIN;
    if (!configured?.trim()) {
      throw new Error("请设置 ANYWHERE_ENGINE_BIN 指向已构建的 anywhere-engine 可执行文件（相对路径按产品仓库根目录解析）");
    }
    executable = path.resolve(root, configured);
  }
  try {
    if (!fs.statSync(executable).isFile()) throw new Error("Expected an executable file");
    fs.accessSync(executable, fs.constants.X_OK);
  } catch (cause) {
    const source = isPackaged ? "应用内的引擎可执行文件" : "ANYWHERE_ENGINE_BIN 指定的文件";
    throw new Error(`${source}不存在或不可执行：${executable}`, { cause });
  }
  return executable;
}

/** Rounded Anywhere application artwork for native window and Dock icons. */
export const appIcon = (): string =>
  path.join(repoRoot(), "frontend", "public", "branding", process.platform === "win32" ? "app-icon.ico" : "app-icon.png");

/** Loading pages use the same rounded artwork as the web UI and native application. */
export const brandLogo = (): string => path.join(repoRoot(), "frontend", "public", "branding", "logo_dark.png");
