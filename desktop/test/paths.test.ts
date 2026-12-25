import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { test } from "node:test";
import vm from "node:vm";
import { createRequire } from "node:module";
import type * as Paths from "../src/paths";

interface EngineEntry {
  engineExecutable(options?: { platform?: string; arch?: string }): Promise<string>;
}

/**
 * 用真实生产/asar 模块位置执行编译结果，不启动 Electron。
 * `engine` 是注入给 `@anywhere-x/engine` 的替身：产品代码通过 require 取它，测试据此断言它是否被调用。
 */
function pathsAt(directory: string, resourcesPath?: string, platform = process.platform, env: NodeJS.ProcessEnv = {},
  engine?: EngineEntry | (() => never)): typeof Paths {
  const exports = {};
  const runtimeProcess = Object.assign(Object.create(process), { resourcesPath, env });
  Object.defineProperty(runtimeProcess, "platform", { value: platform });
  // Only the engine entry package is intercepted; the built-in modules paths.ts needs come from Node.
  const real = createRequire(path.join(directory, "paths.js"));
  const require = (name: string) => {
    if (name === "@anywhere-x/engine") {
      if (!engine) throw Object.assign(new Error("the engine entry package must not be loaded on this path"), { code: "UNEXPECTED_ENGINE_IMPORT" });
      return typeof engine === "function" ? engine() : engine;
    }
    return real(name);
  };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../src/paths.js"), "utf8"), {
    exports, require, __dirname: directory, process: runtimeProcess,
  });
  return exports as typeof Paths;
}

/** A recording stand-in for `@anywhere-x/engine`: counts calls, remembers the options, returns what it is told. */
function fakeEngine(result: string | Error) {
  const calls: Array<{ platform?: string; arch?: string } | undefined> = [];
  const engine: EngineEntry = { engineExecutable: async options => { calls.push(options); if (result instanceof Error) throw result; return result; } };
  return { engine, calls };
}

function missingPlatformPackage(platform: string, arch: string) {
  const name = `@anywhere-x/engine-${platform}-${arch}`;
  return Object.assign(new Error(`Missing ${name}. Install the engine platform package for ${platform}/${arch}.`), { code: "ERR_ENGINE_PLATFORM_PACKAGE_MISSING" });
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
  assert.equal(paths.brandLogo(), path.join(root, "frontend", "public", "branding", "logo_dark.png"));
  assert.equal(fs.existsSync(paths.brandLogo()), true);
  assert.equal(paths.appIcon(), path.join(root, "frontend", "public", "branding", process.platform === "win32" ? "app-icon.ico" : "app-icon.png"));
  assert.equal(fs.existsSync(paths.appIcon()), true);
});

test("a packaged app always runs its own engine/bin, whatever ANYWHERE_ENGINE_BIN or the platform package says", async t => {
  const resources = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-bundle-paths-"));
  t.after(() => fs.rmSync(resources, { recursive: true, force: true }));
  const root = path.join(resources, "app");
  const engine = executableAt(root, path.join("engine", "bin", process.platform === "win32" ? "anywhere-engine.exe" : "anywhere-engine"));
  const never = fakeEngine(new Error("the platform package must not be consulted for a packaged app"));
  const paths = pathsAt(path.join(root, "desktop", "dist"), resources, process.platform, { ANYWHERE_ENGINE_BIN: process.execPath }, never.engine);
  assert.equal(paths.bundledAppRoot(), root);
  assert.equal(await paths.resolveEngineExecutable(true), engine);
  assert.deepEqual(never.calls, []);
  fs.unlinkSync(engine);
  await assert.rejects(paths.resolveEngineExecutable(true), /应用内的引擎可执行文件/);
});

test("ANYWHERE_ENGINE_BIN is used as the development engine, resolved against the product root, without consulting the platform package", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-source-paths-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const relative = path.join("build output", process.platform === "win32" ? "anywhere-engine.exe" : "anywhere-engine");
  const executable = executableAt(root, relative);
  const dist = path.join(root, "desktop", "dist");
  const never = fakeEngine(new Error("an explicit engine binary must not fall through to the platform package"));
  assert.equal(await pathsAt(dist, undefined, process.platform, { ANYWHERE_ENGINE_BIN: relative }, never.engine).resolveEngineExecutable(false), executable);
  assert.equal(await pathsAt(dist, undefined, process.platform, { ANYWHERE_ENGINE_BIN: executable }, never.engine).resolveEngineExecutable(false), executable);
  assert.deepEqual(never.calls, []);
  // A directory at the named path, a blank value and a retired variable are each refused or ignored, never started.
  await assert.rejects(pathsAt(dist, undefined, process.platform, { ANYWHERE_ENGINE_BIN: "build output" }, never.engine).resolveEngineExecutable(false), /不存在或不可执行/);
  await assert.rejects(pathsAt(dist, undefined, process.platform, { ANYWHERE_ENGINE_BIN: "build output", ANYWHERE_PYTHON: executable }, never.engine).resolveEngineExecutable(false), /不存在或不可执行/);
  if (process.platform !== "win32") {
    fs.chmodSync(executable, 0o600);
    await assert.rejects(pathsAt(dist, undefined, process.platform, { ANYWHERE_ENGINE_BIN: relative }, never.engine).resolveEngineExecutable(false), /不存在或不可执行/);
    fs.chmodSync(executable, 0o700);
  }
});

test("without ANYWHERE_ENGINE_BIN the development engine is the platform package's, through @anywhere-x/engine, and its path is passed through unchanged", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-platform-paths-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dist = path.join(root, "desktop", "dist");
  // The entry package resolves and verifies the platform package itself; paths.ts must neither rewrite nor re-check it.
  const resolved = path.join(root, "not-touched-by-paths", "anywhere-engine");
  const fake = fakeEngine(resolved);
  const blank = fakeEngine(resolved);
  assert.equal(await pathsAt(dist, undefined, process.platform, {}, fake.engine).resolveEngineExecutable(false), resolved);
  assert.equal(fake.calls.length, 1, "engineExecutable is called exactly once");
  assert.equal(fake.calls[0], undefined, "paths.ts passes no target: the entry package resolves the platform it runs on");
  // An explicitly exported runtime override is still honoured by the product's launcher, not by this resolver.
  assert.equal(await pathsAt(dist, undefined, process.platform, { ANYWHERE_ENGINE_RUNTIME: "1" }, blank.engine).resolveEngineExecutable(false), resolved);
  assert.equal(blank.calls.length, 1);
});

test("a missing platform package is reported by the entry package's own error, naming the package, and is not swallowed", async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-missing-engine-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dist = path.join(root, "desktop", "dist");
  const fake = fakeEngine(missingPlatformPackage(process.platform, process.arch));
  await assert.rejects(pathsAt(dist, undefined, process.platform, {}, fake.engine).resolveEngineExecutable(false), error => {
    assert.equal((error as NodeJS.ErrnoException).code, "ERR_ENGINE_PLATFORM_PACKAGE_MISSING");
    assert.match((error as Error).message, new RegExp(`@anywhere-x/engine-${process.platform}-${process.arch}`));
    return true;
  });
  // An invalid platform package (manifest of another platform, or a digest mismatch) is likewise the entry package's refusal.
  const invalid = Object.assign(new Error("Invalid @anywhere-x/engine: its manifest does not describe this platform."), { code: "ERR_ENGINE_PLATFORM_PACKAGE_INVALID" });
  await assert.rejects(pathsAt(dist, undefined, process.platform, {}, fakeEngine(invalid).engine).resolveEngineExecutable(false),
    { code: "ERR_ENGINE_PLATFORM_PACKAGE_INVALID" });
  // If the entry package itself cannot be installed, the resolver fails loudly instead of guessing a location.
  const unloaded = Object.assign(new Error("Cannot find module '@anywhere-x/engine'"), { code: "MODULE_NOT_FOUND" });
  await assert.rejects(pathsAt(dist, undefined, process.platform, {}, () => { throw unloaded; }).resolveEngineExecutable(false), { code: "MODULE_NOT_FOUND" });
});

test("asar execution reports the missing distribution capability before guessing resource paths", () => {
  const paths = pathsAt("/Applications/Anywhere.app/Contents/Resources/app.asar/dist");
  assert.throws(() => paths.backendEntry(), /asar: false/);
  assert.throws(() => paths.brandLogo(), /asar: false/);
  assert.throws(() => paths.appIcon(), /asar: false/);
});
