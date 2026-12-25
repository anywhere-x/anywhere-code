import path from "node:path";
import fs from "node:fs";
import { createRequire } from "node:module";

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
 * `engine/bin`. A development checkout takes the engine from the npm platform package that
 * matches this operating system and architecture, unless ANYWHERE_ENGINE_BIN names one.
 * It is never searched for on the PATH or in a source tree.
 */
export function resolveEngineExecutable(isPackaged: boolean): string {
  const root = repoRoot();
  let executable: string;
  let source: string;
  if (isPackaged) {
    executable = path.join(root, "engine", "bin", process.platform === "win32" ? "anywhere-engine.exe" : "anywhere-engine");
    source = "应用内的引擎可执行文件";
  } else {
    const configured = process.env.ANYWHERE_ENGINE_BIN;
    if (configured?.trim()) {
      executable = path.resolve(root, configured);
      source = "ANYWHERE_ENGINE_BIN 指定的文件";
    } else {
      return packagedEngineExecutable(root);
    }
  }
  return requireExecutable(executable, source);
}

/** The engine shipped by `@anywhere-x/engine-<os>-<cpu>` for the running platform. */
function packagedEngineExecutable(root: string): string {
  const packageName = `@anywhere-x/engine-${process.platform}-${process.arch}`;
  const entry = process.platform === "win32" ? "bin/anywhere-engine.exe" : "bin/anywhere-engine";
  let manifestUrl: URL;
  let executable: string;
  try {
    // Resolved from the product checkout so the package is looked up under its node_modules.
    const require = createRequire(path.join(root, "package.json"));
    manifestUrl = require.resolve(`${packageName}/manifest.json`);
    executable = path.join(path.dirname(manifestUrl), entry);
  } catch (cause) {
    throw new Error(`未安装当前平台的引擎包 ${packageName}。请在产品仓库运行 npm install，或设置 ANYWHERE_ENGINE_BIN 指定引擎可执行文件。`, { cause });
  }
  try {
    const facts = JSON.parse(fs.readFileSync(manifestUrl, "utf8")) as { platform?: string; arch?: string };
    if (facts.platform !== process.platform || facts.arch !== process.arch) {
      throw new Error(`${packageName} 的清单与当前平台不符`);
    }
  } catch (cause) {
    throw new Error(`${packageName} 不是可用的引擎包：${(cause as Error).message}`, { cause });
  }
  return requireExecutable(executable, `${packageName} 中的引擎可执行文件`);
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
