import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { DEVICE_PROTOCOL_VERSION } from "@anywhere-x/device-protocol";
import { rustExecutables } from "../../test-fixtures/rust-executables";
import { startEmbeddedEngine, stopEmbeddedEngine } from "./engine/runtime";
import { followAddress } from "./engine/runtime.test-support";
import { closeLocalTerminalRuntime, configureProductLocalRuntimeScope, preparedLocalDeviceExecutable, localProductDevice } from "./local-device-runtime";

const state = vi.hoisted(() => ({ root: "" }));
// Only where the product keeps its data is redirected, to a private directory; the engine is the real
// one, started by the product's own start, which names the Device the product settled.
vi.mock("../../config", () => ({ productConfig: { get dataRoot() { return state.root; } }, setRuntimeEngineUrl: () => {} }));

// The real pair the product starts: the Engine and the Device, each from its own installed platform
// package through its entry package, exactly as the backend resolves them. The engine platform package
// carries the engine alone, so the product names the Device to the engine it starts. Nothing is copied
// into a layout and no environment variable names a program; what is proven is that the product's own
// start brings the pair up and that the product completes a real IPC exchange with the Device the
// engine was told to run.
it("starts the installed Rust Engine through the product's own start and reads a file through the Device it named", async () => {
  const { device: deviceExecutable } = await rustExecutables();
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-rust-bundle-")));
  state.root = root;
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

    // The product's own order: the Device executable is settled first, then the engine is started. The
    // engine's configuration names that executable, so the one the engine runs is the one that was settled.
    expect(await preparedLocalDeviceExecutable()).toBe(deviceExecutable);
    const baseUrl = await startEmbeddedEngine({ profile: { initializeNewProfile: true, hasHistoricalData: false }, onAddress: followAddress });
    await expect.poll(async () => {
      const response = await fetch(new URL("/readyz", baseUrl), { redirect: "error", signal: AbortSignal.timeout(2_000) });
      return response.ok && (await response.json() as { ok: boolean }).ok === true;
    }, { timeout: 5_000 }).toBe(true);

    // The engine runs exactly the program the product named, as its own child.
    const enginePid = Number(embeddedPid(baseUrl));
    expect(enginePid).toBeGreaterThan(0);
    expect(childrenOf(enginePid)).toContain(deviceExecutable);

    configureProductLocalRuntimeScope({ operations: ["capabilities", "file.stat", "file.read"],
      read_roots: [workspace], write_roots: [], deny_roots: [], allow_unsandboxed: false });
    const device = await localProductDevice(workspace, { kind: "direct_device", authorization_context_id: "bundle-fixture" });
  // The Device reports the protocol the installed SDK speaks (DV-26); a literal here would pass
  // against a stale SDK and fail on the next version for the wrong reason.
    expect(await device.localCapabilities()).toMatchObject({ protocol_version: DEVICE_PROTOCOL_VERSION });
    expect(Buffer.from((await device.files.read("fixture.txt")).bytes).toString()).toBe("bundled device fixture\n");
  } finally {
    try { await closeLocalTerminalRuntime(); }
    finally {
      try { await stopEmbeddedEngine(); }
      finally {
        vi.unstubAllEnvs();
        fs.rmSync(root, { recursive: true, force: true });
      }
    }
  }
}, 30_000);

afterEach(() => { vi.unstubAllEnvs(); });

/** The pid of the listening engine process, from the port its ready address names. */
function embeddedPid(baseUrl: string): string {
  const port = new URL(baseUrl).port;
  const out = execFileSync("lsof", ["-nP", "-iTCP:" + port, "-sTCP:LISTEN", "-Fp"], { encoding: "utf8" });
  return out.split("\n").find(line => line.startsWith("p"))?.slice(1) ?? "";
}

/** The executables of the direct children of a process, as the process table names them. */
function childrenOf(pid: number): string[] {
  const out = execFileSync("ps", ["-axo", "pid=,ppid=,comm="], { encoding: "utf8" });
  return out.split("\n").flatMap(line => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+)$/.exec(line);
    if (!match || Number(match[2]) !== pid) return [];
    // Linux comm contains only a short process name. Check the actual executable.
    return [process.platform === "linux" ? fs.realpathSync(`/proc/${match[1]}/exe`) : match[3]!];
  });
}
