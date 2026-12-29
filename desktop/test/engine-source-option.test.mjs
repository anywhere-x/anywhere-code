// `--engine` on the macOS packager decides which Engine and Device a release ships. The default is the
// installed npm packages; `local` first puts the sibling checkout's build into those packages. The
// choice is settled before anything is read, so a wrong value refuses the whole run, and no spelling
// of it can silently mean something else.
import assert from "node:assert/strict";
import { test } from "node:test";
import path from "node:path";

const { ENGINE_SOURCE_HELP, EngineSourceArgumentError, localEngineHelper, parseEngineSource } = await import("../scripts/engine-source-option.mjs");

test("--engine alone, or --engine npm, is the npm packages", () => {
  assert.deepEqual(parseEngineSource([]), { kind: "npm" });
  assert.deepEqual(parseEngineSource(["npm"]), { kind: "npm" });
});

test("--engine local installs the sibling build, and `local build` builds it first", () => {
  assert.deepEqual(parseEngineSource(["local"]), { kind: "local", build: false });
  assert.deepEqual(parseEngineSource(["local", "build"]), { kind: "local", build: true });
});

test("every other value is refused by name, including a word after `local build`", () => {
  for (const [args, expected] of [
    [["npmx"], "--engine 的值只能是 npm 或 local，收到：npmx"],
    [["local", "npm"], "--engine local 之后只能是 build，收到：npm"],
    [["local", "build", "extra"], "--engine local 之后只能是 build，收到：extra"],
    [["build"], "--engine 的值只能是 npm 或 local，收到：build"],
    [["--out", "/x"], "--engine 的值只能是 npm 或 local，收到：--out"],
  ]) {
    assert.throws(() => parseEngineSource(args), error => {
      assert.ok(error instanceof EngineSourceArgumentError, `${args.join(" ")} is an argument error`);
      assert.equal(error.message, expected);
      return true;
    });
  }
});

test("the helper is read from the product checkout it belongs to, under tools/", () => {
  assert.equal(localEngineHelper(path.resolve("/repo/anywhere-code")), path.resolve("/repo/anywhere-code/tools/local-engine.mjs"));
});

test("the help names the default and both local forms", () => {
  for (const text of ["--engine npm", "默认", "--engine local ", "--engine local build", "../anywhere-harness"]) assert.ok(ENGINE_SOURCE_HELP.includes(text), text);
});

test("the packager's argument loop hands --engine its own words only: an option that follows ends it", async () => {
  // The loop lives in package-mac.mjs beside the other arguments; the rule it follows is re-stated here
  // against the real parser so that `--engine local --out dir` is `local` plus `--out dir`.
  const options = new Set(["--electron-zip", "--out", "--rust-device-runtime-dir", "--engine", "--check-rust-device-runtime", "--check-app", "--help", "-h"]);
  const readEngine = args => {
    const index = args.indexOf("--engine");
    const following = [];
    for (const value of args.slice(index + 1)) {
      if (options.has(value)) break;
      following.push(value);
    }
    return parseEngineSource(following);
  };
  assert.deepEqual(readEngine(["--engine", "local", "--out", "dir"]), { kind: "local", build: false });
  assert.deepEqual(readEngine(["--engine", "local", "build", "--check-app"]), { kind: "local", build: true });
  assert.deepEqual(readEngine(["--out", "dir", "--engine"]), { kind: "npm" });
});

// The step that makes the choice true. It is what the packager runs right before it reads the pair, so
// its contract is exact: which program, with which arguments, from which directory, and what is not run.
const { applyEngineSource } = await import("../scripts/engine-source-option.mjs");

test("npm runs nothing and says so: the installed packages already are the npm source", () => {
  const calls = [];
  const lines = [];
  applyEngineSource("/repo/anywhere-code", { kind: "npm" }, (...args) => calls.push(args), line => lines.push(line));
  assert.deepEqual(calls, []);
  assert.deepEqual(lines, ["→ engine source: npm (the platform packages installed under backend/node_modules)"]);
});

test("local runs the product's helper from this checkout with `install`; `local build` adds `build`", () => {
  const linuxLine = "→ the Linux device program for SSH targets still comes from the npm platform package @anywhere-x/device-linux-x64";
  for (const [source, args, line] of [
    [{ kind: "local", build: false }, ["install"], "→ engine source: local — this machine's engine and device from the sibling ../anywhere-harness"],
    [{ kind: "local", build: true }, ["install", "build"], "→ engine source: local — this machine's engine and device built from the sibling ../anywhere-harness"],
  ]) {
    const calls = [];
    const lines = [];
    applyEngineSource("/repo/anywhere-code", source, (...args) => calls.push(args), line => lines.push(line));
    // Both lines are printed before the helper runs, so what is and is not local is said up front.
    assert.deepEqual(lines, [line, linuxLine]);
    assert.equal(calls.length, 1);
    const [command, helperArguments, cwd] = calls[0];
    assert.equal(command, process.execPath, "node itself starts the helper, not a shell");
    assert.deepEqual(helperArguments, [path.resolve("/repo/anywhere-code/tools/local-engine.mjs"), ...args]);
    assert.equal(cwd, "/repo/anywhere-code", "the helper's default roots are this checkout and its sibling");
  }
});

test("a refused helper stops the packaging: its failure propagates, nothing is caught or softened", () => {
  const refusal = new Error("no local build for anywhere-device in …");
  let started = false;
  assert.throws(() => applyEngineSource("/repo/anywhere-code", { kind: "local", build: false }, () => { started = true; throw refusal; }), error => error === refusal);
  assert.equal(started, true);
});
