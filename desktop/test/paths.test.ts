import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { test } from "node:test";
import vm from "node:vm";
import { createRequire } from "node:module";
import type * as Paths from "../src/paths";

interface EngineEntry {
  deviceExecutable(options?: { platform?: string; arch?: string }): Promise<string>;
}

/**
 * 用真实生产/asar 模块位置执行编译结果，不启动 Electron。
 * `engine` 是注入给 `@anywhere-x/device` 的替身：产品代码通过 require 取它，测试据此断言它是否被调用。
 */
function pathsAt(directory: string, resourcesPath?: string, platform = process.platform, env: NodeJS.ProcessEnv = {},
  engine?: EngineEntry | (() => never)): typeof Paths {
  const exports = {};
  const runtimeProcess = Object.assign(Object.create(process), { resourcesPath, env });
  Object.defineProperty(runtimeProcess, "platform", { value: platform });
  // Only the Device entry package is intercepted; the built-in modules paths.ts needs come from Node.
  const real = createRequire(path.join(directory, "paths.js"));
  const require = (name: string) => {
    if (name === "@anywhere-x/device") {
      if (!engine) throw Object.assign(new Error("the Device entry package must not be loaded on this path"), { code: "UNEXPECTED_DEVICE_IMPORT" });
      return typeof engine === "function" ? engine() : engine;
    }
    return real(name);
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../src/paths.js"), "utf8"), {
    exports, require, __dirname: directory, process: runtimeProcess,
  });
  return exports as typeof Paths;
}

/** A recording stand-in for `@anywhere-x/device`: counts calls, remembers the options, returns what it is told. */
function fakeEngine(result: string | Error) {
  const calls: Array<{ platform?: string; arch?: string } | undefined> = [];
  const engine: EngineEntry = { deviceExecutable: async options => { calls.push(options); if (result instanceof Error) throw result; return result; } };
  return { engine, calls };
}

function missingPlatformPackage(platform: string, arch: string) {
  const name = `@anywhere-x/device-${platform}-${arch}`;
  return Object.assign(new Error(`Missing ${name}. Install the device platform package for ${platform}/${arch}.`), { code: "ERR_DEVICE_PLATFORM_PACKAGE_MISSING" });
}

/** The artwork must be a real image Electron can decode, whichever file name it carries. */
function imageSignature(file: string): string {
  const bytes = fs.readFileSync(file);
  if (bytes.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) return "png";
  if (bytes.subarray(0, 4).equals(Buffer.from([0x00, 0x00, 0x01, 0x00]))) return "ico";
  return "not-an-image";
}

function executableAt(root: string, relative: string, mode = 0o700) {
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "fixture", { mode });
  return file;
}

test("desktop production module resolves the flattened product checkout", () => {
  const root = path.resolve(__dirname, "../../..");
  const paths = pathsAt(path.join(root, "desktop", "dist"));
  assert.equal(paths.repoRoot(), root);
  assert.equal(paths.backendEntry(), path.join(root, "backend", "dist", "index.js"));
});

test("the branding artwork the shell hands to Electron is a real image inside the checkout, whatever its file is called", () => {
  const root = path.resolve(__dirname, "../../..");
  const paths = pathsAt(path.join(root, "desktop", "dist"));
  for (const artwork of [paths.brandLogo(), paths.appIcon()]) {
    assert.ok(artwork.startsWith(root + path.sep), "artwork ships with the checkout rather than being read from elsewhere");
    assert.ok(fs.statSync(artwork).isFile(), "artwork exists");
    assert.notEqual(imageSignature(artwork), "not-an-image", `${artwork} must be an image Electron can decode`);
  }
  assert.equal(imageSignature(paths.appIcon()), process.platform === "win32" ? "ico" : "png", "the platform gets the icon format its native APIs accept");
});

test("a packaged app names the Device under its own engine/bin and does not consult the platform package", async t => {
  const resources = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-bundle-paths-"));
  t.after(() => fs.rmSync(resources, { recursive: true, force: true }));
  const root = path.join(resources, "app");
  const device = executableAt(root, path.join("engine", "bin", process.platform === "win32" ? "anywhere-device.exe" : "anywhere-device"));
  const never = fakeEngine(new Error("the platform package must not be consulted for a packaged app"));
  const paths = pathsAt(path.join(root, "desktop", "dist"), resources, process.platform, {}, never.engine);
  assert.equal(paths.bundledAppRoot(), root);
  assert.equal(await paths.resolveDeviceExecutable(true), device);
  assert.deepEqual(never.calls, []);
  fs.unlinkSync(device);
  await assert.rejects(paths.resolveDeviceExecutable(true), /应用内的设备可执行文件/);
});

// No environment variable names a program. A development checkout has no engine/bin of its own, so
// the shell takes the Device from its own platform package through @anywhere-x/device. The entry package
// resolves and verifies that package itself; paths.ts must neither rewrite nor re-check it.
test("in a development checkout the Device is its platform package's, through @anywhere-x/device, passed through unchanged", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-platform-paths-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dist = path.join(root, "desktop", "dist");
  const resolved = path.join(root, "not-touched-by-paths", "anywhere-device");
  const fake = fakeEngine(resolved);
  assert.equal(await pathsAt(dist, undefined, process.platform, {}, fake.engine).resolveDeviceExecutable(false), resolved);
  assert.equal(fake.calls.length, 1, "deviceExecutable is called exactly once");
  assert.equal(fake.calls[0], undefined, "paths.ts passes no target: the entry package resolves the platform it runs on");
  // A leftover setting of a retired variable in the environment changes nothing: none is read.
  const ignored = fakeEngine(resolved);
  assert.equal(await pathsAt(dist, undefined, process.platform, { ANYWHERE_ENGINE_BIN: process.execPath, ANYWHERE_DEVICE_BIN: "build output", ANYWHERE_ENGINE_RUNTIME: "1" }, ignored.engine)
    .resolveDeviceExecutable(false), resolved);
  assert.equal(ignored.calls.length, 1);
});

test("a missing platform package is reported by the entry package's own error, naming the package, and is not swallowed", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-missing-engine-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dist = path.join(root, "desktop", "dist");
  const fake = fakeEngine(missingPlatformPackage(process.platform, process.arch));
  await assert.rejects(pathsAt(dist, undefined, process.platform, {}, fake.engine).resolveDeviceExecutable(false), error => {
    assert.equal((error as NodeJS.ErrnoException).code, "ERR_DEVICE_PLATFORM_PACKAGE_MISSING");
    assert.match((error as Error).message, new RegExp(`@anywhere-x/device-${process.platform}-${process.arch}`));
    return true;
  });
  // An invalid platform package (manifest of another platform, or a digest mismatch) is likewise the entry package's refusal.
  const invalid = Object.assign(new Error(`Invalid @anywhere-x/device-${process.platform}-${process.arch}: its manifest does not describe this platform.`), { code: "ERR_DEVICE_PLATFORM_PACKAGE_INVALID" });
  await assert.rejects(pathsAt(dist, undefined, process.platform, {}, fakeEngine(invalid).engine).resolveDeviceExecutable(false),
    { code: "ERR_DEVICE_PLATFORM_PACKAGE_INVALID" });
  // If the entry package itself cannot be installed, the resolver fails loudly instead of guessing a location.
  const unloaded = Object.assign(new Error("Cannot find module '@anywhere-x/device'"), { code: "MODULE_NOT_FOUND" });
  await assert.rejects(pathsAt(dist, undefined, process.platform, {}, () => { throw unloaded; }).resolveDeviceExecutable(false), { code: "MODULE_NOT_FOUND" });
});

test("asar execution refuses to guess resource paths and names the packaging setting that fixes it", () => {
  const paths = pathsAt("/Applications/Anywhere.app/Contents/Resources/app.asar/dist");
  for (const resolve of [() => paths.backendEntry(), () => paths.brandLogo(), () => paths.appIcon()]) {
    assert.throws(resolve, (error: NodeJS.ErrnoException) => /asar/i.test(error.message), "the refusal tells the packager which setting to change");
  }
});
