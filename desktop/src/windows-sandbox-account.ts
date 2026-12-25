import { execFile } from "node:child_process";
import path from "node:path";
import type { IpcMain, IpcMainInvokeEvent, WebContents } from "electron";
import type { WindowsSandboxAccountResult } from "../../contracts/windows-sandbox-account";

const ACCOUNT_NAME = /^aw-sbx-[0-9a-f]{13}$/;
const ERROR: WindowsSandboxAccountResult = { state: "error" };

type Command = "status" | "setup" | "probe";

function runDevice(executable: string, command: Command): Promise<WindowsSandboxAccountResult> {
  return new Promise(resolve => {
    execFile(executable, ["sandbox-account", command], {
      cwd: path.dirname(executable), windowsHide: true,
      timeout: command === "setup" ? 180_000 : 15_000,
      maxBuffer: 8192, encoding: "utf8",
    }, (failure, stdout, stderr) => {
      if (failure) {
        resolve(command === "setup" && /\bsandbox_provision_elevation\b[^\r\n]*\b1223\b/.test(stderr)
          ? { state: "cancelled" } : ERROR);
        return;
      }
      try {
        const value: { account?: unknown; status?: unknown } = JSON.parse(stdout);
        if (typeof value.account !== "string" || !ACCOUNT_NAME.test(value.account)
          || (value.status !== "ready" && value.status !== "unprovisioned")) {
          resolve(ERROR);
          return;
        }
        resolve({ state: value.status, account: value.account, verified: command === "probe" && value.status === "ready" });
      } catch {
        resolve(ERROR);
      }
    });
  });
}

export function setupWindowsSandboxAccountIpc(
  ipc: Pick<IpcMain, "handle">,
  owner: WebContents,
  origin: string,
  engineExecutable: string,
  run = runDevice,
): void {
  const device = path.join(path.dirname(engineExecutable), "anywhere-device.exe");
  let setup: Promise<WindowsSandboxAccountResult> | undefined;
  function owns(event: IpcMainInvokeEvent): boolean {
    if (event.sender !== owner || event.senderFrame !== owner.mainFrame) return false;
    try { return new URL(event.senderFrame.url).origin === origin; }
    catch { return false; }
  }
  ipc.handle("anywhere:windows-sandbox-account-status", event => owns(event) ? run(device, "status") : ERROR);
  ipc.handle("anywhere:windows-sandbox-account-setup", event => {
    if (!owns(event)) return ERROR;
    setup ??= (async () => {
      const account = await run(device, "setup");
      if (account.state !== "ready") return account;
      return run(device, "probe");
    })().finally(() => { setup = undefined; });
    return setup;
  });
}
