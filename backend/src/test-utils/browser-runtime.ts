/** Isolated compiled desktop runtime for backend fixtures that execute real browser Workers. */
import fs from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { createRequire } from "node:module";
import type { IncomingMessage, ServerResponse } from "node:http";

interface BrowserMcpRuntime {
  handleBrowserMcpRequest(
    req: IncomingMessage,
    res: ServerResponse,
    deps: { host: unknown; vault: unknown; token: string },
  ): Promise<boolean>;
}

const desktopRoot = path.resolve(__dirname, "../../../desktop");
let output: string | undefined;
let runtime: Promise<BrowserMcpRuntime> | undefined;

/** Compile once per test module; never consume or overwrite shared dist/dist-test. */
export function loadBrowserMcpTestRuntime(): Promise<BrowserMcpRuntime> {
  runtime ??= (async () => {
    const directory = fs.mkdtempSync(path.join(desktopRoot, "node_modules", ".browser-test-runtime-"));
    output = directory;
    try {
      await new Promise<void>((resolve, reject) => {
        execFile(process.execPath, [
          path.join(desktopRoot, "node_modules", "typescript", "bin", "tsc"),
          "-p", path.join(desktopRoot, "tsconfig.json"), "--outDir", directory,
        ], { cwd: desktopRoot, maxBuffer: 4 * 1024 * 1024 }, (error, stdout, stderr) => {
          if (error) reject(new Error(`Desktop browser fixture compilation failed:\n${stdout}${stderr}`, { cause: error }));
          else resolve();
        });
      });
      const requireRuntime = createRequire(path.join(desktopRoot, "package.json"));
      return requireRuntime(path.join(directory, "browser", "mcp-server.js")) as BrowserMcpRuntime;
    } catch (error) {
      fs.rmSync(directory, { recursive: true, force: true });
      output = undefined;
      runtime = undefined;
      throw error;
    }
  })();
  return runtime;
}

export async function disposeBrowserMcpTestRuntime(): Promise<void> {
  if (runtime) await runtime;
  if (output) fs.rmSync(output, { recursive: true, force: true });
  output = undefined;
  runtime = undefined;
}
