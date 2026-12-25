import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { configureDesktopProfile, PRODUCT_NAME } from "../src/profile";

function fixture(t: TestContext, packaged = false) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-profile-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const home = path.join(directory, "home");
  const repositoryRoot = path.join(directory, "checkout");
  const calls: Array<[string, string]> = [];
  const paths = new Map<string, string>();
  const app = {
    isPackaged: packaged,
    getPath(name: "appData" | "home") { return name === "home" ? home : path.join(home, "AppData"); },
    setPath(name: "userData" | "sessionData", value: string) {
      assert.ok(fs.statSync(value).isDirectory(), "profile must exist before Electron setPath");
      paths.set(name, value); calls.push([name, value]);
    },
    setName(name: string) { calls.push(["name", name]); },
  };
  return { app, calls, paths, home, repositoryRoot, options: { repositoryRoot, env: {} } };
}

test("native application identity is canonical from the first setup call", t => {
  const f = fixture(t);
  configureDesktopProfile(f.app, f.options);
  assert.equal(PRODUCT_NAME, "Anywhere");
  assert.deepEqual(f.calls[0], ["name", "Anywhere"]);
  assert.ok(f.calls.every(([key, value]) => key !== "name" || value === "Anywhere"));
});

test("packaged desktop keeps its entire profile under the current account's ~/.anywhere-code", t => {
  const f = fixture(t, true);
  const legacy = path.join(f.home, ".anywhere");
  fs.mkdirSync(legacy, { recursive: true });
  fs.writeFileSync(path.join(legacy, "product.db"), "legacy fixture");
  configureDesktopProfile(f.app, f.options);
  assert.equal(f.paths.get("userData"), path.join(f.home, ".anywhere-code"));
  assert.equal(f.paths.get("sessionData"), path.join(f.home, ".anywhere-code"));
  assert.equal(fs.readFileSync(path.join(legacy, "product.db"), "utf8"), "legacy fixture");
  assert.deepEqual(fs.readdirSync(path.join(f.home, ".anywhere-code")), []);
  assert.equal(fs.existsSync(path.join(f.repositoryRoot, "anywhere-code-dev")), false);
});

test("source profile belongs to home/.anywhere-code-dev regardless of repository, cwd or NODE_ENV", t => {
  const f = fixture(t);
  configureDesktopProfile(f.app, { ...f.options, env: { NODE_ENV: "production" } });
  assert.equal(f.paths.get("userData"), path.join(f.home, ".anywhere-code-dev"));
  assert.equal(f.paths.get("sessionData"), path.join(f.home, ".anywhere-code-dev"));
  assert.equal(fs.existsSync(path.join(f.home, ".anywhere-code")), false);
  assert.equal(fs.existsSync(f.repositoryRoot), false);
});

for (const packaged of [false, true]) {
  test(`explicit isolation overrides the ${packaged ? "packaged" : "source"} profile`, t => {
    const f = fixture(t, packaged);
    configureDesktopProfile(f.app, { ...f.options, env: {
      ANYWHERE_PRODUCT_DATA_ROOT: "./isolated",
    } });
    assert.equal(f.paths.get("userData"), path.join(f.repositoryRoot, "isolated"));
    assert.equal(f.paths.get("sessionData"), path.join(f.repositoryRoot, "isolated"));
    assert.equal(fs.existsSync(path.join(f.home, ".anywhere-code")), false);
  });
}

test("repeated setup keeps canonical identity and current paths without deferred name changes", t => {
  const f = fixture(t);
  configureDesktopProfile(f.app, f.options);
  const first = [...f.calls];
  configureDesktopProfile(f.app, f.options);
  assert.deepEqual(f.calls.slice(3), first);
});
