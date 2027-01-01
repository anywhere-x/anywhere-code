import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { describeInstalled, installLocalBuild, main, resolveLocations, restorePublished, workspaceId } from "./local-engine.mjs";

const script = fileURLToPath(new URL("./local-engine.mjs", import.meta.url));
const suffix = `${process.platform}-${process.arch}`;
const PACKAGES = [["engine", "anywhere-engine"], ["device", "anywhere-device"]];
let directory;
let product;
let harness;
let cache;
let build;
let tools;

const fakeProgram = text => `#!/bin/sh\n# ${text}\nexit 0\n`;

/**
 * A product checkout whose platform packages hold the published pair, beside a harness build cache.
 * `built` names the programs the harness has produced; `published` says whether the packages are installed.
 */
function fixture(options) {
  // Each call starts from an empty tree, so a test that loops gets a fresh checkout every time.
  rmSync(directory, { recursive: true, force: true });
  mkdirSync(directory, { recursive: true });
  fill(options);
}

function fill({ published = true, built = ["anywhere-engine", "anywhere-device"] } = {}) {
  product = path.join(directory, "anywhere-code");
  harness = path.join(directory, "anywhere-harness");
  cache = path.join(directory, "cache");
  tools = path.join(product, "tools");
  build = path.join(cache, "workspaces", workspaceId(harness), "target", "release");
  mkdirSync(build, { recursive: true });
  mkdirSync(path.join(harness, "packages", "engine"), { recursive: true });
  writeFileSync(path.join(harness, "packages", "engine", "Cargo.toml"),
    '[workspace.package]\nversion = "0.3.2"\n[workspace.dependencies]\nother = "1.0.0"\n');
  mkdirSync(tools, { recursive: true });
  copyFileSync(script, path.join(tools, "local-engine.mjs"));
  if (published) {
    for (const [entry, name] of PACKAGES) {
      const pkg = path.join(product, "backend", "node_modules", "@anywhere-x", `${entry}-${suffix}`);
      mkdirSync(path.join(pkg, "bin"), { recursive: true });
      writeFileSync(path.join(pkg, "package.json"), JSON.stringify({ version: "0.2.0" }));
      writeFileSync(path.join(pkg, "bin", name), fakeProgram(`published ${name}`), { mode: 0o755 });
      writeFileSync(path.join(pkg, "manifest.json"), JSON.stringify({
        schema_version: 1, platform: process.platform, arch: process.arch,
        [entry]: { path: `bin/${name}`, version: "0.2.0", sha256: "published-digest" },
        device_protocol: { protocol_version: 2, local_ipc_version: 1 },
      }, null, 2) + "\n");
    }
  }
  for (const name of built) writeFileSync(path.join(build, name), fakeProgram(`local ${name}`), { mode: 0o755 });
}

const locations = () => resolveLocations(product, harness, cache);
const bin = entry => path.join(entry.package, "bin", entry.name);
const text = file => readFileSync(file, "utf8");
const manifest = entry => JSON.parse(text(path.join(entry.package, "manifest.json")));
const digestOf = file => execFileSync("shasum", ["-a", "256", file], { encoding: "utf8" }).split(/\s/)[0];
const snapshot = () => locations().packages.map(entry => [text(bin(entry)), manifest(entry)[entry.manifestKey].sha256]);
/** The command line as `start.sh` runs it, with this fixture's roots named explicitly. */
const cli = (...args) => spawnSync(process.execPath, [path.join(tools, "local-engine.mjs"), ...args, "--harness", harness, "--cache", cache], { encoding: "utf8" });

test.beforeEach(() => { directory = mkdtempSync(path.join(tmpdir(), "anywhere-local-engine-")); });
test.afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

test("the build directory is the harness driver's own: sha256 of the checkout root, first 24 digits", () => {
  // Same derivation as the harness's scripts/rust-target-cache.mjs `workspaceId`.
  const expected = execFileSync("shasum", ["-a", "256"], { input: "/example/anywhere-harness", encoding: "utf8" }).split(/\s/)[0].slice(0, 24);
  assert.equal(workspaceId("/example/anywhere-harness"), expected);
  fixture();
  assert.equal(locations().build, build, "the fixture's build directory is exactly where the script looks");
});

test("a local pair replaces both executables, keeps each manifest's digest true, and backs up the published pair", () => {
  fixture();
  const publishedDigests = locations().packages.map(entry => digestOf(bin(entry)));
  const installed = installLocalBuild(locations());

  assert.deepEqual(installed.map(item => item.name), ["anywhere-engine", "anywhere-device"]);
  for (const [index, entry] of locations().packages.entries()) {
    assert.match(text(bin(entry)), /^#!\/bin\/sh\n# local anywhere-/);
    assert.equal(manifest(entry)[entry.manifestKey].sha256, digestOf(bin(entry)), "the manifest digest follows the file");
    assert.equal(manifest(entry)[entry.manifestKey].version, "0.3.2", "the executable manifest must follow the local build");
    assert.equal(JSON.parse(text(path.join(entry.package, "package.json"))).version, "0.2.0", "npm still owns the package version");
    assert.deepEqual(manifest(entry).device_protocol, { protocol_version: 2, local_ipc_version: 1 });
    const backup = path.join(locations().backup, entry.name);
    assert.equal(digestOf(backup), publishedDigests[index], "the backup is byte-for-byte the published file");
    assert.deepEqual(readdirSync(path.join(entry.package, "bin")), [entry.name], "no staging file is left beside the executable");
  }
  assert.match(describeInstalled(locations()).detail, /^from the sibling harness \(built engine \d\d:\d\d:\d\d, device \d\d:\d\d:\d\d\)$/);
});

test("a second install keeps the first backup, so restore returns to the published pair and not to an earlier local build", () => {
  fixture();
  installLocalBuild(locations());
  writeFileSync(path.join(build, "anywhere-engine"), fakeProgram("local anywhere-engine, rebuilt"), { mode: 0o755 });
  installLocalBuild(locations());
  assert.match(text(bin(locations().packages[0])), /rebuilt/);
  assert.match(text(path.join(locations().backup, "anywhere-engine")), /published anywhere-engine/);

  assert.equal(restorePublished(locations()), true);
  for (const entry of locations().packages) {
    assert.match(text(bin(entry)), /published anywhere-/);
    assert.equal(manifest(entry)[entry.manifestKey].sha256, "published-digest", "the published manifest comes back with the file");
  }
  assert.equal(restorePublished(locations()), false, "nothing is left to restore");
  assert.deepEqual(describeInstalled(locations()), { source: "npm package", detail: "engine 0.2.0, device 0.2.0" });
});

test("a missing local workspace version refuses before either executable is replaced", () => {
  fixture();
  writeFileSync(path.join(harness, "packages", "engine", "Cargo.toml"), '[workspace.dependencies]\nversion = "9.0.0"\n');
  const before = snapshot();
  assert.throws(() => installLocalBuild(locations()), /workspace.package/);
  assert.deepEqual(snapshot(), before);
  assert.equal(existsSync(locations().backup), false);
});

test("an incomplete build refuses before anything in the product changes", () => {
  for (const [built, named] of [[["anywhere-engine"], "anywhere-device"], [["anywhere-device"], "anywhere-engine"], [[], "anywhere-engine, anywhere-device"]]) {
    fixture({ built });
    const before = snapshot();
    assert.throws(() => installLocalBuild(locations()), error => {
      assert.match(error.message, new RegExp(`^no local build for ${named} in `));
      assert.match(error.message, /build the harness first \(npm run cargo -- build --release in the harness\), or start without --engine$/);
      return true;
    });
    assert.deepEqual(snapshot(), before);
    assert.equal(describeInstalled(locations()).source, "npm package");
  }
});

test("a program that is present but not executable is not a build", () => {
  fixture();
  chmodSync(path.join(build, "anywhere-device"), 0o644);
  assert.throws(() => installLocalBuild(locations()), /no local build for anywhere-device/);
  assert.match(text(bin(locations().packages[0])), /published anywhere-engine/);
});

test("an uninstalled platform package is refused rather than created", () => {
  fixture({ published: false });
  assert.throws(() => installLocalBuild(locations()), /is not installed under backend\/node_modules\/@anywhere-x; run npm install in backend first/);
  assert.equal(existsSync(path.dirname(locations().packages[0].package)), false, "nothing is created under @anywhere-x");
});

test("the command line installs, reports its source, and refuses an incomplete build with exit 1", () => {
  fixture();
  assert.match(cli("status").stdout, /^\[engine\] npm package \(engine 0\.2\.0, device 0\.2\.0\)\n$/);

  const installed = cli("install");
  assert.equal(installed.status, 0, installed.stderr);
  assert.match(installed.stdout, /^\[engine\] local build \(from the sibling harness \(built engine \d\d:\d\d:\d\d, device \d\d:\d\d:\d\d\)\)\n$/);
  assert.match(text(bin(locations().packages[1])), /local anywhere-device/);

  const restored = cli("restore");
  assert.equal(restored.status, 0);
  assert.match(restored.stdout, /^\[engine\] restored the published engine and device from the npm packages\n$/);
  assert.match(cli("restore").stdout, /nothing to restore/);

  rmSync(path.join(build, "anywhere-engine"));
  const refused = cli("install");
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /^\[engine\] no local build for anywhere-engine in /);
  assert.equal(cli("bogus").status, 2);
  assert.equal(cli("install", "--cache").status, 2, "an option without a value is a usage error");
});

test("`install build` builds in the harness first and then installs; a failed build replaces nothing", () => {
  fixture();
  // A stand-in for npm, written in node so that no shell quoting is involved. It checks the call the
  // helper makes, then plays the harness's `cargo` script: it writes the pair, or fails on request.
  const fakeBin = path.join(directory, "fake-bin");
  mkdirSync(fakeBin, { recursive: true });
  const script = path.join(directory, "fake-npm.cjs");
  const log = path.join(directory, "build.log");
  writeFileSync(script, [
    "const fs = require('node:fs');",
    "const [prefix, dir, run, scriptName, ...rest] = process.argv.slice(2);",
    "fs.appendFileSync(process.env.ANYWHERE_TEST_BUILD_LOG, [prefix, dir, run, scriptName, ...rest].join(' ') + '\\n');",
    "const expected = ['--', 'build', '--release', '-p', 'anywhere-engine-server', '-p', 'anywhere-device-executor', '--bin', 'anywhere-engine', '--bin', 'anywhere-device'];",
    "if (prefix !== '--prefix' || run !== 'run' || scriptName !== 'cargo' || JSON.stringify(rest) !== JSON.stringify(expected)) { console.error('not the harness build entry: ' + process.argv.slice(2).join(' ')); process.exit(94); }",
    "if (process.env.ANYWHERE_TEST_BUILD_FAIL === '1') { console.error('fixture build failure'); process.exit(101); }",
    "// The real `cargo` script is `node scripts/test-engine.mjs cargo`; the stand-in harness carries that file.",
    "require('node:child_process').execFileSync(process.execPath, [dir + '/scripts/test-engine.mjs', 'cargo', ...rest], { stdio: 'inherit' });",
  ].join("\n") + "\n");
  const npmName = process.platform === "win32" ? "npm.cmd" : "npm";
  // A shim named exactly `npm`, so PATH lookup finds it like the real one.
  writeFileSync(path.join(fakeBin, npmName), `#!/bin/sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  mkdirSync(path.join(harness, "scripts"), { recursive: true });
  // What the real driver does for `cargo build …`: it puts the artifacts in the workspace target directory.
  writeFileSync(path.join(harness, "scripts", "test-engine.mjs"), [
    "import fs from 'node:fs'; import path from 'node:path';",
    "const target = process.env.ANYWHERE_TEST_BUILD_DIR; fs.mkdirSync(target, { recursive: true });",
    "for (const name of ['anywhere-engine', 'anywhere-device']) {",
    "  const file = path.join(target, name);",
    "  fs.writeFileSync(file, '#!/bin/sh\\n# built by npm ' + name + '\\nexit 0\\n'); fs.chmodSync(file, 0o755);",
    "}",
  ].join("\n") + "\n");
  writeFileSync(path.join(harness, "package.json"), JSON.stringify({ name: "anywhere-harness", scripts: { cargo: "node scripts/test-engine.mjs cargo" } }, null, 2) + "\n");
  rmSync(build, { recursive: true, force: true });

  const run = fail => spawnSync(process.execPath, [path.join(tools, "local-engine.mjs"), "install", "build", "--harness", harness, "--cache", cache], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${fakeBin}${path.delimiter}${process.env.PATH}`, ANYWHERE_TEST_BUILD_LOG: log, ANYWHERE_TEST_BUILD_DIR: build, ANYWHERE_TEST_BUILD_FAIL: fail },
  });
  const failed = run("1");
  assert.equal(failed.status, 1, failed.stderr);
  assert.match(failed.stderr, /the harness build exited with status 101; the installed engine and device were not replaced/);
  assert.match(text(bin(locations().packages[0])), /published anywhere-engine/, "a failed build replaces nothing");
  assert.equal(existsSync(locations().backup), false, "and takes no backup");

  rmSync(log, { force: true });
  const built = run("0");
  assert.equal(built.status, 0, built.stderr);
  const call = readFileSync(log, "utf8");
  assert.equal(call, `--prefix ${harness} run cargo -- build --release -p anywhere-engine-server -p anywhere-device-executor --bin anywhere-engine --bin anywhere-device\n`);
  for (const entry of locations().packages) assert.match(text(bin(entry)), /^#!\/bin\/sh\n# built by npm /);
});

test("`install build` without a sibling checkout says so and replaces nothing", () => {
  fixture();
  rmSync(harness, { recursive: true, force: true });
  const result = spawnSync(process.execPath, [path.join(tools, "local-engine.mjs"), "install", "build", "--harness", harness, "--cache", cache], { encoding: "utf8" });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /no engine checkout at .*; --engine local build needs the sibling \.\.\/anywhere-harness/);
  assert.match(text(bin(locations().packages[0])), /published anywhere-engine/);
});

test("the commands are install, restore and status; anything else is a usage error with exit 2", () => {
  fixture();
  for (const args of [[], ["bogus"], ["restore", "build"], ["install", "build", "extra"], ["status", "build"]]) {
    const result = cli(...args);
    assert.equal(result.status, 2, `${args.join(" ") || "(none)"}: ${result.stderr}`);
    assert.match(result.stderr, /^\[engine\] (unknown command|unexpected argument)/);
  }
  assert.match(text(bin(locations().packages[0])), /published anywhere-engine/);
});

test("a package that is not installed yet is reported on the status line, not thrown", async () => {
  fixture({ published: false });
  const lines = [];
  const log = console.log;
  console.log = line => lines.push(line);
  try {
    assert.equal(await main(["status", "--harness", harness, "--cache", cache], product), 0);
  } finally {
    console.log = log;
  }
  assert.deepEqual(lines, ["[engine] npm package (engine not installed, device not installed)"]);
});
