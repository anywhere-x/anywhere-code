import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { localDeviceExecutable } from "./local-device-runtime";

// Where the product takes the local Device executable from. No environment variable designates a
// program: there are exactly two places, the desktop app's own layout under engine/bin, and the
// package the product installed, through the entry package, for a development checkout that has no
// such layout. Nothing else is consulted and no location is guessed.
describe("localDeviceExecutable", () => {
  afterEach(() => vi.doUnmock("@anywhere-x/device"));

  it("takes the Device from the installed Device platform package, through the entry package", async () => {
    const device = path.join(os.tmpdir(), `from-the-package-${process.pid}`);
    vi.doMock("@anywhere-x/device", () => ({ deviceExecutable: async () => device }));
    expect(await localDeviceExecutable()).toBe(device);
  });

  it("does not ask the entry package while the desktop app's own layout is present", async () => {
    // A development checkout has no engine/bin under the product root; the desktop app does. The
    // product root is three levels up from this file at run time (backend/src/services → the repo).
    const productRoot = path.resolve(__dirname, "../../..");
    const packaged = path.join(productRoot, "engine", "bin", process.platform === "win32" ? "anywhere-device.exe" : "anywhere-device");
    const asked = vi.fn(async () => path.join(os.tmpdir(), "never-used"));
    vi.doMock("@anywhere-x/device", () => ({ deviceExecutable: asked }));
    // The desktop layout is created for this test and removed whole, including the engine/ directory
    // a development checkout does not have.
    const layout = path.join(productRoot, "engine");
    fs.mkdirSync(path.dirname(packaged), { recursive: true });
    fs.writeFileSync(packaged, "", { mode: 0o755 });
    try {
      expect(await localDeviceExecutable()).toBe(packaged);
      expect(asked).not.toHaveBeenCalled();
    } finally { fs.rmSync(layout, { recursive: true, force: true }); }
  });

  it("reports the entry package's own refusal when the package has no usable Device", async () => {
    vi.doMock("@anywhere-x/device", () => ({ deviceExecutable: async () => { throw Object.assign(new Error("Missing @anywhere-x/device-darwin-arm64."), { code: "ERR_DEVICE_PLATFORM_PACKAGE_MISSING" }); } }));
    await expect(localDeviceExecutable()).rejects.toMatchObject({ code: "ERR_DEVICE_PLATFORM_PACKAGE_MISSING" });
  });

  // A layout entry without executable permission is not the desktop app's device: the entry package
  // is asked, rather than a file that cannot be started being returned. Permission bits are the
  // one thing a Windows file mode cannot express, so that host has no such case.
  const itPermission = process.platform === "win32" ? it.skip : it;
  itPermission("does not take a desktop layout entry that is not executable", async () => {
    const productRoot = path.resolve(__dirname, "../../..");
    const name = process.platform === "win32" ? "anywhere-device.exe" : "anywhere-device";
    const packaged = path.join(productRoot, "engine", "bin", name);
    const layout = path.join(productRoot, "engine");
    fs.mkdirSync(path.dirname(packaged), { recursive: true });
    fs.writeFileSync(packaged, "", { mode: 0o600 });
    const device = path.join(os.tmpdir(), `from-the-package-${process.pid}`);
    vi.doMock("@anywhere-x/device", () => ({ deviceExecutable: async () => device }));
    try {
      expect(await localDeviceExecutable()).toBe(device);
    } finally { fs.rmSync(layout, { recursive: true, force: true }); }
  });
});

// Not a mock: the real entry package resolving the real installed platform package. If this
// fails, the product cannot start a local Device in a development checkout at all.
describe("localDeviceExecutable against the installed packages", () => {
  it("resolves the Device of this platform from its own platform package, and it is an executable file", async () => {
    const device = await localDeviceExecutable();
    expect(device).toMatch(/@anywhere-x[\\/]device-[a-z0-9]+-[a-z0-9]+[\\/]bin[\\/]anywhere-device(\.exe)?$/);
    expect(fs.statSync(device).isFile()).toBe(true);
    fs.accessSync(device, fs.constants.X_OK); // throws if not executable
  });
});
