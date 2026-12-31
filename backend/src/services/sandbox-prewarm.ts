/** Warm the Windows sandbox write-root ACL for a newly created project in the background. */
import { newRequestId } from "@anywhere-x/engine-sdk";
import { productConfig } from "../config";
import { connectProductDevice } from "./device-runtime-client";

interface WorkspaceLike {
  device_id?: unknown;
  path?: unknown;
}

function localWindowsDirectory(value: unknown): string | null {
  if (typeof value !== "string" || !/^[A-Za-z]:[\\/]/.test(value)) return null;
  const normalized = value.replace(/\//g, "\\").replace(/\\+$/, "");
  return normalized.length > 3 ? normalized : null;
}

/**
 * Run one harmless sandboxed command inside every local workspace directory of a project.
 * The first sandboxed command in a directory makes the Device grant the per-directory write
 * ACL, which Windows propagates to every existing file; on large trees that takes a while.
 * Doing it once here in the background keeps that one-time cost off the agent's first command.
 */
export function warmProjectSandbox(ownerUserId: string, workspaces: readonly WorkspaceLike[]): void {
  if (process.platform !== "win32") return;
  const roots: string[] = [];
  const seen = new Set<string>();
  for (const workspace of workspaces) {
    if (workspace?.device_id !== "local") continue;
    const root = localWindowsDirectory(workspace.path);
    if (!root) continue;
    const key = root.toUpperCase();
    if (seen.has(key)) continue;
    seen.add(key);
    roots.push(root);
  }
  if (!roots.length) return;
  void (async () => {
    for (const root of roots) {
      try {
        const device = await connectProductDevice("local", ownerUserId, productConfig.localDeviceDataRoot, {
          authorizationContextId: newRequestId(),
        });
        await device.exec("pwd", {
          cwd: root,
          apply_sandbox: true,
          outside_sandbox: false,
          sandbox_paths: { writable: [root] },
          timeoutMs: 120_000,
        });
      } catch (error) {
        console.warn(`[sandbox-prewarm] ${root}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
  })();
}
