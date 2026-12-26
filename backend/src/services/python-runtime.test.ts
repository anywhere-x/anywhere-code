import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DEVICE_CONTRACT_DIGEST } from "@anywhere-x/engine-sdk";
import { expect, it, vi } from "vitest";
import { writeEngineConfig } from "../../../desktop/src/desktop-config";
import { spawnEngine, terminate, waitEngine, type SpawnedChild } from "../../../desktop/src/lifecycle";
import { randomFreePort } from "../../../desktop/src/ports";
import { rustExecutables } from "../../test-fixtures/rust-executables";
import { closeLocalTerminalRuntime, configureProductLocalRuntimeScope, localDeviceExecutable, localProductDevice } from "./local-device-runtime";

// The real pair the product starts: the Engine and the Device that ship beside it, from the installed
// platform package through the entry package, exactly as the backend resolves them. Nothing is copied
// into a layout and no environment variable names a program; what is proven is that the resolved pair
// starts, reaches readiness and completes a real IPC exchange with the product.
it("starts the installed Rust Engine and reads a file through its matching Device", async () => {
  const { engine: engineExecutable, device: deviceExecutable } = await rustExecutables();
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-rust-bundle-")));
  let engine: SpawnedChild | undefined;
  try {
    const home = path.join(root, "home");
    const workspace = path.join(root, "workspace");
    fs.mkdirSync(home);
    fs.mkdirSync(workspace);
    fs.writeFileSync(path.join(workspace, "fixture.txt"), "bundled device fixture\n");
    for (const key of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA", "XDG_CONFIG_HOME"]) vi.stubEnv(key, home);
    for (const key of ["TMPDIR", "TMP", "TEMP"]) vi.stubEnv(key, root);
    const unavailable = path.join(root, "absent-python");
    for (const key of ["PYTHONHOME", "PYTHONPATH", "VIRTUAL_ENV", "ANYWHERE_PYTHON", "ANYWHERE_SDK_TEST_PYTHON"]) vi.stubEnv(key, unavailable);
    vi.stubEnv("ANYWHERE_SDK_TEST_PYTHONPATH", undefined);

    const port = await randomFreePort();
    const { configPath } = writeEngineConfig(path.join(root, "profile"), port);
    engine = spawnEngine(engineExecutable, configPath, port);
    await waitEngine(engine, port, AbortSignal.timeout(15_000));
    await expect.poll(async () => {
      const response = await fetch(`http://127.0.0.1:${port}/readyz`, { redirect: "error", signal: AbortSignal.timeout(2_000) });
      return response.ok && (await response.json() as { ok: boolean }).ok === true;
    }, { timeout: 5_000 }).toBe(true);

    expect(await localDeviceExecutable()).toBe(deviceExecutable);
    configureProductLocalRuntimeScope({ operations: ["capabilities", "file.stat", "file.read"],
      read_roots: [workspace], write_roots: [], deny_roots: [], allow_unsandboxed: false });
    const device = await localProductDevice(workspace, { kind: "direct_device", authorization_context_id: "bundle-fixture" });
    expect(await device.localCapabilities()).toMatchObject({ protocol_version: 11, contract_digest: DEVICE_CONTRACT_DIGEST });
    expect(Buffer.from((await device.files.read("fixture.txt")).bytes).toString()).toBe("bundled device fixture\n");
    await closeLocalTerminalRuntime();
    await terminate(engine.proc);
    expect(engine.proc.exitCode).toBe(0);
  } finally {
    try { await closeLocalTerminalRuntime(); }
    finally {
      try { await terminate(engine?.proc); }
      finally {
        vi.unstubAllEnvs();
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  }
}, 30_000);
