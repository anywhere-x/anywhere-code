import { execFile } from "node:child_process";

/** Capture the login environment without stopping Electron's main thread. */
export function captureShellEnvironment(platform = process.platform, signal?: AbortSignal): Promise<Record<string, string>> {
  if (platform !== "darwin") return Promise.resolve({});
  return new Promise((resolve) => {
    execFile("/bin/zsh", ["-l", "-c", "env"], {
      encoding: "utf8", timeout: 5000, maxBuffer: 1 << 20, signal,
    }, (error, stdout) => {
      if (error) { resolve({}); return; }
      const environment: Record<string, string> = {};
      for (const line of stdout.split("\n")) {
        const eq = line.indexOf("=");
        const key = line.slice(0, eq);
        if (eq > 0 && key && !key.includes(" ")) environment[key] = line.slice(eq + 1);
      }
      resolve(environment);
    });
  });
}
