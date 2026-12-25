import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { runInNewContext } from "node:vm";
import { DEVICE_CONTRACT_DIGEST } from "@anywhere-x/engine-sdk";
import ts from "typescript";
import { expect, it, vi } from "vitest";
import { writeEngineConfig } from "../../../desktop/src/desktop-config";
import { spawnEngine, terminate, waitEngine, type SpawnedChild } from "../../../desktop/src/lifecycle";
import { randomFreePort } from "../../../desktop/src/ports";
import { closeLocalTerminalRuntime, configureProductLocalRuntimeScope, localExecutablePath, localProductDevice } from "./local-device-runtime";

// Execute the real desktop resolver at the asar:false bundle location without a desktop build.
function bundledPaths(resources: string, sourceEngine: string): typeof import("../../../desktop/src/paths") {
  const source = fs.readFileSync(new URL("../../../desktop/src/paths.ts", import.meta.url), "utf8");
  const { outputText } = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, esModuleInterop: true } });
  const exports = {};
  runInNewContext(outputText, {
    exports, require: createRequire(import.meta.url), __dirname: path.join(resources, "app", "desktop", "dist"),
    process: { resourcesPath: resources, platform: process.platform, env: { ANYWHERE_ENGINE_BIN: sourceEngine } },
  });
  return exports as typeof import("../../../desktop/src/paths");
}

it("locates and starts the packaged Rust Engine and its matching Device from the desktop layout", async () => {
  const suffix = process.platform === "win32" ? ".exe" : "";
  const engineName = `anywhere-engine${suffix}`;
  const deviceName = `anywhere-device${suffix}`;
  const sourceEngine = process.env.ANYWHERE_ENGINE_BIN;
  if (!sourceEngine || !path.isAbsolute(sourceEngine)) throw new Error("Set ANYWHERE_ENGINE_BIN to the absolute path of the matching Rust Engine");
  const sourceDevice = process.env.ANYWHERE_DEVICE_BIN || path.join(path.dirname(sourceEngine), deviceName);
  if (!path.isAbsolute(sourceDevice)) throw new Error("Set ANYWHERE_DEVICE_BIN to the absolute path of the matching Rust Device");

  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-rust-bundle-")));
  let engine: SpawnedChild | undefined;
  try {
    const resources = path.join(root, "Resources");
    const bin = path.join(resources, "app", "engine", "bin");
    fs.mkdirSync(bin, { recursive: true });
    for (const [source, filename] of [[sourceEngine, engineName], [sourceDevice, deviceName]]) {
      fs.accessSync(source, fs.constants.X_OK);
      const target = path.join(bin, filename);
      fs.copyFileSync(source, target, fs.constants.COPYFILE_FICLONE);
      fs.chmodSync(target, 0o700);
    }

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

    const executable = await bundledPaths(resources, sourceEngine).resolveEngineExecutable(true);
    expect(executable).toBe(path.join(bin, engineName));
    const port = await randomFreePort();
    const { configPath } = writeEngineConfig(path.join(root, "profile"), port);
    engine = spawnEngine(executable, configPath, port);
    await waitEngine(engine, port, AbortSignal.timeout(15_000));
    await expect.poll(async () => {
      const response = await fetch(`http://127.0.0.1:${port}/readyz`, { redirect: "error", signal: AbortSignal.timeout(2_000) });
      return response.ok && (await response.json() as { ok: boolean }).ok === true;
    }, { timeout: 5_000 }).toBe(true);

    vi.stubEnv("ANYWHERE_ENGINE_BIN", executable);
    vi.stubEnv("ANYWHERE_DEVICE_BIN", undefined);
    expect(localExecutablePath()).toBe(path.join(bin, deviceName));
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
