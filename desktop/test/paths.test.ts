import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { test } from "node:test";
import vm from "node:vm";
import type * as Paths from "../src/paths";

/** 用真实生产/asar 模块位置执行编译结果，不启动 Electron。 */
function pathsAt(directory: string, resourcesPath?: string, platform = process.platform, env: NodeJS.ProcessEnv = {}): typeof Paths {
  const exports = {};
  const runtimeProcess = Object.assign(Object.create(process), { resourcesPath, env });
  Object.defineProperty(runtimeProcess, "platform", { value: platform });
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, "../src/paths.js"), "utf8"), {
    exports, require, __dirname: directory, process: runtimeProcess,
  });
  return exports as typeof Paths;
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

test("source resolves ANYWHERE_ENGINE_BIN relative to the product root, including paths with spaces", (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-source-paths-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const relative = path.join("build output", process.platform === "win32" ? "anywhere-engine.exe" : "anywhere-engine");
  const executable = path.join(root, relative);
  fs.mkdirSync(path.dirname(executable));
  fs.writeFileSync(executable, "fixture", { mode: 0o700 });
  const dist = path.join(root, "desktop", "dist");
  assert.equal(pathsAt(dist, undefined, process.platform, { ANYWHERE_ENGINE_BIN: relative }).resolveEngineExecutable(false), executable);
  assert.equal(pathsAt(dist, undefined, process.platform, { ANYWHERE_ENGINE_BIN: executable }).resolveEngineExecutable(false), executable);
  assert.throws(() => pathsAt(dist, undefined, process.platform, { ANYWHERE_PYTHON: executable }).resolveEngineExecutable(false), /ANYWHERE_ENGINE_BIN/);
  assert.throws(() => pathsAt(dist, undefined, process.platform, { ANYWHERE_ENGINE_BIN: "build output" }).resolveEngineExecutable(false), /不存在或不可执行/);
  if (process.platform !== "win32") {
    fs.chmodSync(executable, 0o600);
    assert.throws(() => pathsAt(dist, undefined, process.platform, { ANYWHERE_ENGINE_BIN: relative }).resolveEngineExecutable(false), /不存在或不可执行/);
  }
});

for (const platform of ["darwin", "win32"] as const) test(`standalone ${platform} app resolves its own Rust binary and ignores the source override`, (t) => {
  const resources = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-bundle-paths-"));
  t.after(() => fs.rmSync(resources, { recursive: true, force: true }));
  const root = path.join(resources, "app");
  const engine = path.join(root, "engine", "bin", platform === "win32" ? "anywhere-engine.exe" : "anywhere-engine");
  fs.mkdirSync(path.dirname(engine), { recursive: true });
  fs.writeFileSync(engine, "fixture", { mode: 0o700 });
  const paths = pathsAt(path.join(root, "desktop", "dist"), resources, platform, { ANYWHERE_ENGINE_BIN: process.execPath });
  assert.equal(paths.bundledAppRoot(), root);
  assert.equal(paths.resolveEngineExecutable(true), engine);
  fs.unlinkSync(engine);
  assert.throws(() => paths.resolveEngineExecutable(true), /应用内的引擎可执行文件/);
});

test("asar execution reports the missing distribution capability before guessing resource paths", () => {
  const paths = pathsAt("/Applications/Anywhere.app/Contents/Resources/app.asar/dist");
  assert.throws(() => paths.backendEntry(), /asar: false/);
  assert.throws(() => paths.brandLogo(), /asar: false/);
  assert.throws(() => paths.appIcon(), /asar: false/);
});
