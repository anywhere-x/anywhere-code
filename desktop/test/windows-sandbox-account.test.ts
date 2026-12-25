import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import type { IpcMain, IpcMainInvokeEvent, WebContents } from "electron";
import type { WindowsSandboxAccountResult } from "../../contracts/windows-sandbox-account";
import { setupWindowsSandboxAccountIpc } from "../src/windows-sandbox-account";

const origin = "http://127.0.0.1:25001";
const account = "aw-sbx-123456789abcd";
const statusChannel = "anywhere:windows-sandbox-account-status";
const setupChannel = "anywhere:windows-sandbox-account-setup";

function fixture(run: Parameters<typeof setupWindowsSandboxAccountIpc>[4]) {
  const handlers = new Map<string, (event: IpcMainInvokeEvent) => unknown>();
  const ipc = { handle: (channel: string, handler: (event: IpcMainInvokeEvent) => unknown) => handlers.set(channel, handler) };
  const mainFrame = { url: `${origin}/#/settings/devices` };
  const owner = { mainFrame };
  const engine = path.resolve("fixture", "anywhere-engine.exe");
  setupWindowsSandboxAccountIpc(ipc as Pick<IpcMain, "handle">, owner as WebContents, origin, engine, run);
  const invoke = (channel: string, sender: object = owner, senderFrame: object = mainFrame) =>
    handlers.get(channel)!({ sender, senderFrame } as IpcMainInvokeEvent);
  return { invoke, mainFrame, device: path.resolve("fixture", "anywhere-device.exe") };
}

test("Windows account setup is restricted to the owning product frame", async () => {
  const f = fixture(() => assert.fail("an untrusted caller must not start Device"));
  assert.deepEqual(f.invoke(setupChannel, {}, f.mainFrame), { state: "error" });
  assert.deepEqual(f.invoke(setupChannel, undefined, { url: f.mainFrame.url }), { state: "error" });
  f.mainFrame.url = "http://127.0.0.1:25002/";
  assert.deepEqual(f.invoke(setupChannel), { state: "error" });
  assert.deepEqual(f.invoke(statusChannel), { state: "error" });
});

test("concurrent setup shares the UAC request and verifies the actual worker", async () => {
  const calls: Array<[string, string]> = [];
  let finishSetup!: (value: WindowsSandboxAccountResult) => void;
  const setup = new Promise<WindowsSandboxAccountResult>(resolve => { finishSetup = resolve; });
  const f = fixture(async (file, command) => {
    calls.push([file, command]);
    if (command === "setup") return setup;
    return { state: "ready", account, verified: true };
  });
  const first = f.invoke(setupChannel);
  const second = f.invoke(setupChannel);
  assert.equal(first, second);
  assert.deepEqual(calls, [[f.device, "setup"]]);
  finishSetup({ state: "ready", account, verified: false });
  assert.deepEqual(await first, { state: "ready", account, verified: true });
  assert.deepEqual(calls, [[f.device, "setup"], [f.device, "probe"]]);
});

test("a cancelled administrator prompt does not run a worker probe", async () => {
  const f = fixture(async (_file, command) => {
    assert.equal(command, "setup");
    return { state: "cancelled" };
  });
  assert.deepEqual(await f.invoke(setupChannel), { state: "cancelled" });
});
