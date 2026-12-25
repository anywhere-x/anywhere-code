import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const sourceScript = path.resolve(__dirname, "../../start.sh");
const npmFixture = path.resolve(__dirname, "../test-fixtures/dev-launcher-npm.cjs");
const cargoFixture = path.resolve(__dirname, "../test-fixtures/dev-launcher-cargo.cjs");
let directory: string;
let repository: string;
let records: string;
let home: string;
let bin: string;
let outside: string;
// A fake sibling engine repository at repository/../anywhere-harness, mirroring
// the real layout: packages/engine holds the workspace, .harness an optional
// repository-local toolchain.
let engineRepository: string;
let engineWorkspace: string;

beforeEach(() => {
  directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-dev-launcher-")));
  repository = path.join(directory, "repository with spaces");
  records = path.join(directory, "records");
  home = path.join(directory, "home");
  bin = path.join(directory, "bin");
  outside = path.join(directory, "unrelated-cwd");
  engineRepository = path.join(directory, "anywhere-harness");
  engineWorkspace = path.join(engineRepository, "packages", "engine");
  for (const entry of [path.join(repository, "backend"), path.join(repository, "frontend"), path.join(repository, "tools"), records, home, bin, outside]) {
    fs.mkdirSync(entry, { recursive: true });
  }
  // Execute the current real entry points unchanged, with repository/profile roots isolated.
  fs.copyFileSync(sourceScript, path.join(repository, "start.sh"));
  for (const file of ["dev.mjs", "find-cargo.mjs"]) {
    fs.copyFileSync(path.resolve(__dirname, "../../tools", file), path.join(repository, "tools", file));
  }
  fs.symlinkSync(process.execPath, path.join(bin, "node"));
  fs.writeFileSync(path.join(bin, "npm"), `#!${process.execPath}\n${fs.readFileSync(npmFixture, "utf8")}`, { mode: 0o700 });
  for (const command of ["mkdir", "curl", "lsof", "sync", "rsync", "sqlite3", "python", "python3", "pkill", "killall", "fuser"]) {
    fs.writeFileSync(path.join(bin, command), '#!/bin/sh\nprintf "%s\\n" "$0 $*" >> "$ANYWHERE_LAUNCHER_RECORDS/forbidden.log"\nexit 95\n', { mode: 0o700 });
  }
});

afterEach(() => fs.rmSync(directory, { recursive: true, force: true }));

function launchEnvironment(overrides: Record<string, string> = {}) {
  return { PATH: `${bin}:/usr/bin:/bin`, HOME: home, ANYWHERE_LAUNCHER_RECORDS: records, ANYWHERE_DEV_SHUTDOWN_TIMEOUT_MS: "100", ...overrides };
}

function launch(args: string[] = [], overrides: Record<string, string> = {}) {
  // A fresh environment keeps real user profiles, npm hooks and inherited runtime settings out.
  return spawnSync("/bin/bash", [path.join(repository, "start.sh"), ...args], {
    cwd: outside,
    env: launchEnvironment(overrides),
    encoding: "utf8",
    timeout: 3000,
  });
}

/** Create the sibling engine sources and optionally a repository-local toolchain. */
function installEngineRepository(options: { toolchain?: boolean; existingBinary?: boolean } = {}) {
  fs.mkdirSync(engineWorkspace, { recursive: true });
  fs.writeFileSync(path.join(engineWorkspace, "Cargo.toml"), "[workspace]\nmembers = []\n");
  if (options.existingBinary) {
    const debug = path.join(engineWorkspace, "target", "debug");
    fs.mkdirSync(debug, { recursive: true });
    for (const name of ["anywhere-engine", "anywhere-device"]) {
      fs.writeFileSync(path.join(debug, name), "stale binary\n", { mode: 0o755 });
    }
  }
  if (options.toolchain) {
    const cargoBin = path.join(engineRepository, ".harness", "cargo", "bin");
    fs.mkdirSync(cargoBin, { recursive: true });
    fs.mkdirSync(path.join(engineRepository, ".harness", "rustup"), { recursive: true });
    fs.writeFileSync(path.join(cargoBin, "cargo"), `#!${process.execPath}\n${fs.readFileSync(cargoFixture, "utf8")}`, { mode: 0o700 });
  }
}

/** Put the fixture Cargo on PATH; it is the "usable Cargo on PATH" case. */
function installCargoOnPath() {
  fs.writeFileSync(path.join(bin, "cargo"), `#!${process.execPath}\n${fs.readFileSync(cargoFixture, "utf8")}`, { mode: 0o700 });
}

const standardEngineBinary = () => path.join(engineWorkspace, "target", "debug", "anywhere-engine");

function waitForOutput(child: ReturnType<typeof spawn>, marker: string, stream = child.stdout!): Promise<void> {
  return new Promise((resolve, reject) => {
    let output = "";
    const cleanup = () => {
      stream.off("data", onData);
      child.off("close", onClose);
      child.off("error", onError);
    };
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      if (output.includes(marker)) { cleanup(); resolve(); }
    };
    const onClose = (code: number | null) => { cleanup(); reject(new Error(`Launcher exited ${code} before ${marker}: ${output}`)); };
    const onError = (error: Error) => { cleanup(); reject(error); };
    stream.on("data", onData);
    child.once("close", onClose);
    child.once("error", onError);
  });
}

async function stopTestChild(child: ReturnType<typeof spawn>) {
  if (child.exitCode === null && child.signalCode === null) {
    const closed = once(child, "close");
    child.kill("SIGTERM");
    await closed;
  }
}

interface NpmCall {
  pid: number;
  cwd: string;
  args: string[];
  env: Record<string, string>;
}

function assertReaped(name: string) {
  const call = JSON.parse(fs.readFileSync(path.join(records, `${name}.json`), "utf8")) as { pid: number };
  expect(() => process.kill(call.pid, 0)).toThrow();
}

function assertBackendFailure(result: ReturnType<typeof launch>, status: number, diagnostic: string) {
  expect(result.error, result.stderr).toBeUndefined();
  expect(result.status, result.stderr).toBe(status);
  expect(result.stderr).toContain(diagnostic);
  expect(fs.existsSync(path.join(records, "frontend.json"))).toBe(false);
  assertReaped("backend");
  expect(fs.existsSync(path.join(home, ".anywhere-code-dev"))).toBe(false);
  assertNoInitialization();
}

describe("development readiness and owned-process supervision", () => {
  it("a failed startup fact ends a still-running watcher without starting frontend and preserves the initialization error", () => {
    const result = launch([], { ANYWHERE_FIXTURE_MODE: "failed-event" });
    assertBackendFailure(result, 1, "original bootstrap error: fixture initialization rejected");
    expect(result.stderr).toContain("Backend reported startup failure");
    expect(fs.readFileSync(path.join(records, "backend.terminated"), "utf8")).toBe("SIGTERM");
    // A failed start never publishes readiness: the frontend gate must stay shut.
    expect(fs.existsSync(path.join(records, "backend-ready.json"))).toBe(false);
  });

  it("backend exit before readiness propagates failure without starting frontend", () => {
    assertBackendFailure(launch([], { ANYWHERE_FIXTURE_MODE: "exit-before-ready" }), 17, "backend exited before readiness");
  });

  it("ordinary started text and a different launch's ready fact cannot release frontend; the deadline is explicit", () => {
    const result = launch([], { ANYWHERE_FIXTURE_MODE: "never-ready", ANYWHERE_DEV_READY_TIMEOUT_MS: "150" });
    expect(result.stdout).toContain("Product backend started");
    expect(result.stdout).toContain("another-launch");
    assertBackendFailure(result, 1, "Backend readiness timed out after 150ms");
    expect(fs.readFileSync(path.join(records, "backend.terminated"), "utf8")).toBe("SIGTERM");
  });

  it("a matching nonce on the wrong backend port cannot release frontend", () => {
    assertBackendFailure(launch([], { ANYWHERE_FIXTURE_MODE: "wrong-port", ANYWHERE_DEV_READY_TIMEOUT_MS: "150" }), 1, "Backend readiness timed out after 150ms");
  });

  it("overlong ordinary/protocol lines before and after ready are fully forwarded without releasing or failing frontend", () => {
    const result = launch([], { ANYWHERE_FIXTURE_MODE: "large-logs" });
    assertApplicationCalls(result, path.join(home, ".anywhere-code-dev"));
    expect(result.stdout.indexOf("ordinary-log:" + "x".repeat(131072))).toBeGreaterThanOrEqual(0);
    expect(result.stdout.indexOf("[startup] " + "y".repeat(16384))).toBeGreaterThanOrEqual(0);
    expect(result.stdout.indexOf("after-ready-log:" + "z".repeat(131072))).toBeGreaterThanOrEqual(0);
  });

  it("a declared application failure after ready still closes frontend and preserves its error", () => {
    const result = launch([], { ANYWHERE_FIXTURE_MODE: "failed-after-ready" });
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.status, result.stderr).toBe(1);
    expect(result.stderr).toContain("original post-ready application error");
    expect(fs.readFileSync(path.join(records, "frontend.terminated"), "utf8")).toBe("SIGTERM");
    assertReaped("backend");
    assertReaped("frontend");
    assertNoInitialization();
  });

  it("keeps group ownership after npm exits and kills a closed-stdio descendant ignoring TERM, leaving unrelated processes alive", async () => {
    const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { env: { HOME: home }, stdio: "ignore" });
    await once(unrelated, "spawn");
    try {
      const result = launch([], { ANYWHERE_FIXTURE_MODE: "orphan-closed-stdio" });
      assertApplicationCalls(result, path.join(home, ".anywhere-code-dev"));
      expect(JSON.parse(fs.readFileSync(path.join(records, "descendant.ignored-term"), "utf8"))).toEqual({ npmAlive: false });
      assertReaped("descendant");
      const { anchorPid } = JSON.parse(fs.readFileSync(path.join(records, "backend.json"), "utf8")) as { anchorPid: number };
      expect(() => process.kill(anchorPid, 0)).toThrow();
      expect(process.kill(unrelated.pid!, 0)).toBe(true);
    } finally {
      // The fixture descendant has its own 2s bound even when an assertion fails;
      // never send cleanup signals to a recorded PID after its ownership ended.
      await stopTestChild(unrelated);
    }
  });

  it("frontend failure after readiness terminates the owned backend", () => {
    const result = launch([], { ANYWHERE_FIXTURE_MODE: "frontend-fails" });
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.status, result.stderr).toBe(19);
    expect(result.stderr).toContain("frontend exited");
    expect(fs.readFileSync(path.join(records, "backend.terminated"), "utf8")).toBe("SIGTERM");
    expect(JSON.parse(fs.readFileSync(path.join(records, "before-ready.json"), "utf8"))).toEqual({ frontendExists: false });
    assertReaped("backend");
    assertReaped("frontend");
    assertNoInitialization();
  });

  it("a watcher ignoring SIGTERM is force-reaped within the shutdown window", () => {
    const result = launch([], { ANYWHERE_FIXTURE_MODE: "ignore-term", ANYWHERE_DEV_SHUTDOWN_TIMEOUT_MS: "100" });
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.status, result.stderr).toBe(19);
    expect(fs.readFileSync(path.join(records, "backend.ignored-term"), "utf8")).toBe("SIGTERM");
    assertReaped("backend");
    assertReaped("frontend");
    assertNoInitialization();
  });

  it.each([{ signal: "SIGTERM" as const, code: 143 }, { signal: "SIGINT" as const, code: 130 }])("$signal reaps npm and watcher descendants without touching an unrelated process", async ({ signal, code }) => {
    const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { env: { HOME: home }, stdio: "ignore" });
    const child = spawn("/bin/bash", [path.join(repository, "start.sh")], { cwd: outside, env: launchEnvironment({ ANYWHERE_FIXTURE_MODE: "hold" }), stdio: ["ignore", "pipe", "pipe"] });
    child.stderr!.resume();
    try {
      await waitForOutput(child, "fixture_frontend_running");
      const closed = once(child, "close");
      child.kill(signal);
      expect((await closed)[0]).toBe(code);
      for (const name of ["backend", "frontend", "descendant"]) {
        expect(fs.readFileSync(path.join(records, `${name}.terminated`), "utf8")).toBe("SIGTERM");
        assertReaped(name);
      }
      expect(process.kill(unrelated.pid!, 0)).toBe(true);
      assertNoInitialization();
    } finally {
      await stopTestChild(child);
      await stopTestChild(unrelated);
    }
  });

  it("cancelling before readiness never starts frontend", async () => {
    const child = spawn("/bin/bash", [path.join(repository, "start.sh")], { cwd: outside, env: launchEnvironment({ ANYWHERE_FIXTURE_MODE: "never-ready" }), stdio: ["ignore", "pipe", "pipe"] });
    child.stderr!.resume();
    try {
      await waitForOutput(child, "fixture_backend_waiting");
      const closed = once(child, "close");
      child.kill("SIGTERM");
      expect((await closed)[0]).toBe(143);
      expect(fs.existsSync(path.join(records, "frontend.json"))).toBe(false);
      assertReaped("backend");
      assertNoInitialization();
    } finally { await stopTestChild(child); }
  });
});

function assertNoInitialization(hasEnvFile = false, homeEntries: string[] = []) {
  expect(fs.readdirSync(repository).sort()).toEqual([...(hasEnvFile ? [".env"] : []), "backend", "frontend", "start.sh", "tools"]);
  expect(fs.readdirSync(path.join(repository, "tools")).sort()).toEqual(["dev.mjs", "find-cargo.mjs"]);
  expect(fs.readdirSync(path.join(repository, "backend"))).toEqual([]);
  expect(fs.readdirSync(path.join(repository, "frontend"))).toEqual([]);
  expect(fs.readdirSync(home).sort()).toEqual(homeEntries);
  expect(fs.existsSync(path.join(records, "forbidden.log"))).toBe(false);
  expect(fs.existsSync(path.join(records, "unexpected-npm.jsonl"))).toBe(false);
  expect(fs.existsSync(path.join(records, "frontend-too-early"))).toBe(false);
}

interface CargoCall {
  pid: number;
  cwd: string;
  args: string[];
  env: Record<string, string | undefined>;
  path: string | undefined;
}

function readCargoCall(): CargoCall {
  return JSON.parse(fs.readFileSync(path.join(records, "cargo.json"), "utf8")) as CargoCall;
}

/** Nothing from npm ran, the stale binary is untouched and no profile was made. */
function assertPreBuildRefused(result: ReturnType<typeof launch>, diagnostic: string) {
  expect(result.error, result.stderr).toBeUndefined();
  expect(result.status, result.stderr).toBe(2);
  expect(result.stderr).toContain("Engine pre-build failed; nothing was started");
  expect(result.stderr).toContain(diagnostic);
  expect(fs.existsSync(path.join(records, "backend.json"))).toBe(false);
  expect(fs.existsSync(path.join(records, "frontend.json"))).toBe(false);
  expect(fs.existsSync(path.join(records, "unexpected-cargo.jsonl"))).toBe(false);
  assertNoInitialization();
}

describe("development launcher rebuilds the sibling engine before starting the backend", () => {
  it("rebuilds the standard sibling debug output with a locked offline Cargo before the backend, then starts normally", () => {
    installEngineRepository({ existingBinary: true });
    installCargoOnPath();
    const result = launch([], { ANYWHERE_ENGINE_BIN: standardEngineBinary() });
    assertApplicationCalls(result, path.join(home, ".anywhere-code-dev"), { runtime: "1" });

    const cargo = readCargoCall();
    expect(JSON.parse(fs.readFileSync(path.join(records, "cargo.probe"), "utf8")).cwd).toBe(engineWorkspace);
    expect(cargo.cwd).toBe(engineWorkspace);
    expect(cargo.args).toEqual(["build", "--locked", "--offline", "--bin", "anywhere-engine", "--bin", "anywhere-device", "--message-format=json-render-diagnostics"]);
    // Locked and offline: the rustup proxy is kept offline as well, and no
    // toolchain, target directory or job override is injected by the launcher.
    expect(cargo.env.RUSTUP_AUTO_INSTALL).toBe("0");
    expect(cargo.env.CARGO_HOME).toBeUndefined();
    expect(cargo.env.RUSTUP_HOME).toBeUndefined();
    expect(cargo.env.RUSTUP_TOOLCHAIN).toBeUndefined();
    expect(cargo.env.CARGO_TARGET_DIR).toBeUndefined();
    // Cargo is resolved from PATH and the launcher does not prepend its own directories.
    expect(cargo.path).toBe(launchEnvironment().PATH);
    // Both binaries now exist where the backend and the local Device derive them.
    expect(fs.readFileSync(path.join(engineWorkspace, "target", "debug", "anywhere-engine"), "utf8")).not.toBe("stale binary\n");
    expect(fs.readFileSync(path.join(engineWorkspace, "target", "debug", "anywhere-device"), "utf8")).not.toBe("stale binary\n");
  });

  it("a repository .env that names the standard output triggers the pre-build even though it already points at built files", () => {
    installEngineRepository({ existingBinary: true });
    installCargoOnPath();
    fs.writeFileSync(path.join(repository, ".env"), `ANYWHERE_ENGINE_BIN=${standardEngineBinary()}\n`);
    const result = launch();
    assertApplicationCalls(result, path.join(home, ".anywhere-code-dev"), { runtime: "1", hasEnvFile: true });
    expect(readCargoCall().cwd).toBe(engineWorkspace);
  });

  it("Cargo finishes before the backend npm process is spawned", () => {
    installEngineRepository();
    installCargoOnPath();
    assertApplicationCalls(launch([], { ANYWHERE_ENGINE_BIN: standardEngineBinary() }), path.join(home, ".anywhere-code-dev"), { runtime: "1" });
    // The supervisor waits for Cargo to finish before starting the backend.
    expect(fs.statSync(path.join(records, "cargo.json")).mtimeMs).toBeLessThanOrEqual(fs.statSync(path.join(records, "backend.json")).mtimeMs);
    const backend = JSON.parse(fs.readFileSync(path.join(records, "backend.json"), "utf8")) as NpmCall;
    expect(backend.pid).not.toBe(readCargoCall().pid);
    // The built binaries are present by the time the backend starts.
    expect(fs.existsSync(path.join(engineWorkspace, "target", "debug", "anywhere-device"))).toBe(true);
  });

  it("cancels an in-flight Cargo build when SIGTERM is sent only to the launcher", async () => {
    installEngineRepository();
    installCargoOnPath();
    const child = spawn("/bin/bash", [path.join(repository, "start.sh")], {
      cwd: outside,
      env: launchEnvironment({ ANYWHERE_ENGINE_BIN: standardEngineBinary(), ANYWHERE_LAUNCHER_CARGO_MODE: "hold" }),
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout!.resume();
    try {
      await waitForOutput(child, "fixture_cargo_running", child.stderr!);
      const closed = once(child, "close");
      child.kill("SIGTERM");
      expect((await closed)[0]).toBe(143);
      expect(fs.readFileSync(path.join(records, "cargo.terminated"), "utf8")).toBe("SIGTERM");
      assertReaped("cargo");
      expect(fs.existsSync(path.join(records, "backend.json"))).toBe(false);
      expect(fs.existsSync(path.join(records, "frontend.json"))).toBe(false);
      assertNoInitialization();
    } finally {
      await stopTestChild(child);
    }
  });

  it("still rebuilds in remote engine mode, because the backend derives the local Device from the same directory", () => {
    installEngineRepository();
    installCargoOnPath();
    const result = launch([], { ANYWHERE_ENGINE_BIN: standardEngineBinary(), ANYWHERE_ENGINE_RUNTIME: "0" });
    assertApplicationCalls(result, path.join(home, ".anywhere-code-dev"), { runtime: "0" });
    expect(readCargoCall().cwd).toBe(engineWorkspace);
  });

  it("falls back to the engine repository's .harness toolchain when no usable Cargo is on PATH", () => {
    installEngineRepository({ toolchain: true });
    const result = launch([], { ANYWHERE_ENGINE_BIN: standardEngineBinary() });
    assertApplicationCalls(result, path.join(home, ".anywhere-code-dev"), { runtime: "1" });
    const cargo = readCargoCall();
    expect(cargo.env.CARGO_HOME).toBe(path.join(engineRepository, ".harness", "cargo"));
    expect(cargo.env.RUSTUP_HOME).toBe(path.join(engineRepository, ".harness", "rustup"));
    expect(cargo.env.RUSTUP_AUTO_INSTALL).toBe("0");
    expect(cargo.path!.startsWith(path.join(engineRepository, ".harness", "cargo", "bin") + path.delimiter)).toBe(true);
  });

  it.each([true, false])("probes the pinned local Rust compiler before building (usable: %s)", usable => {
    installEngineRepository();
    fs.writeFileSync(path.join(engineWorkspace, "rust-toolchain.toml"), '[toolchain]\nchannel = "1.95.0"\n');
    const arch = { arm64: "aarch64", x64: "x86_64" }[process.arch];
    const os = { darwin: "apple-darwin", linux: "unknown-linux-gnu", win32: "pc-windows-msvc" }[process.platform];
    expect(arch && os).toBeTruthy();
    const installed = path.join(home, ".rustup", "toolchains", `1.95.0-${arch}-${os}`, "bin");
    fs.mkdirSync(installed, { recursive: true });
    fs.writeFileSync(path.join(installed, "cargo"), `#!${process.execPath}\n${fs.readFileSync(cargoFixture, "utf8")}`, { mode: 0o700 });
    fs.writeFileSync(path.join(installed, "rustc"), usable ? '#!/bin/sh\nprintf "rustc 1.95.0 (fixture)\\n"\n' : '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    const result = launch([], { ANYWHERE_ENGINE_BIN: standardEngineBinary() });
    if (usable) {
      assertApplicationCalls(result, path.join(home, ".anywhere-code-dev"), { runtime: "1", homeEntries: [".rustup"] });
      expect(readCargoCall().path!.split(path.delimiter)[0]).toBe(installed);
    } else {
      expect(result.error).toBeUndefined();
      expect(result.status).toBe(2);
      expect(result.stderr).toContain("no usable .harness/cargo toolchain or pinned local Rust installation");
      for (const file of ["cargo.json", "backend.json", "frontend.json"]) {
        expect(fs.existsSync(path.join(records, file))).toBe(false);
      }
      assertNoInitialization(false, [".rustup"]);
    }
    expect(fs.readdirSync(installed).sort()).toEqual(["cargo", "rustc"]);
  });

  it("does not fall back to .harness when CARGO_HOME or RUSTUP_HOME declares an explicit toolchain", () => {
    installEngineRepository({ toolchain: true, existingBinary: true });
    const declared = path.join(directory, "declared-cargo-home");
    const result = launch([], { ANYWHERE_ENGINE_BIN: standardEngineBinary(), CARGO_HOME: declared });
    assertPreBuildRefused(result, "Cargo is not usable");
    expect(fs.existsSync(path.join(records, "cargo.probe"))).toBe(false);
    expect(fs.existsSync(path.join(records, "cargo.json"))).toBe(false);
  });

  it("respects an explicitly selected RUSTUP_TOOLCHAIN instead of substituting the repository toolchain", () => {
    installEngineRepository({ toolchain: true });
    installCargoOnPath();
    assertApplicationCalls(launch([], { ANYWHERE_ENGINE_BIN: standardEngineBinary(), RUSTUP_TOOLCHAIN: "1.95.0" }), path.join(home, ".anywhere-code-dev"), { runtime: "1" });
    const cargo = readCargoCall();
    expect(cargo.env.RUSTUP_TOOLCHAIN).toBe("1.95.0");
    expect(cargo.env.CARGO_HOME).toBeUndefined();
    expect(cargo.env.RUSTUP_HOME).toBeUndefined();
  });

  it("refuses to start when the PATH Cargo probes unsuccessfully and no repository toolchain exists", () => {
    installEngineRepository({ existingBinary: true });
    installCargoOnPath();
    assertPreBuildRefused(launch([], { ANYWHERE_ENGINE_BIN: standardEngineBinary(), ANYWHERE_LAUNCHER_CARGO_MODE: "probe-fails" }), "no usable .harness/cargo toolchain");
    expect(fs.readFileSync(path.join(engineWorkspace, "target", "debug", "anywhere-engine"), "utf8")).toBe("stale binary\n");
  });

  it("refuses to start when no Cargo exists anywhere, leaving the previous program untouched", () => {
    installEngineRepository({ existingBinary: true });
    assertPreBuildRefused(launch([], { ANYWHERE_ENGINE_BIN: standardEngineBinary() }), "Cargo is not on PATH");
    expect(fs.existsSync(path.join(records, "cargo.probe"))).toBe(false);
    expect(fs.existsSync(path.join(records, "cargo.json"))).toBe(false);
    expect(fs.readFileSync(path.join(engineWorkspace, "target", "debug", "anywhere-engine"), "utf8")).toBe("stale binary\n");
  });

  it("refuses when the sibling engine workspace directory is missing, even though the binary path matches", () => {
    // The standard path is derived from the launcher's own location; without
    // the sibling checkout Cargo cannot even be started and nothing may start.
    installCargoOnPath();
    const missing = path.join(directory, "anywhere-harness", "packages", "engine", "target", "debug", "anywhere-engine");
    assertPreBuildRefused(launch([], { ANYWHERE_ENGINE_BIN: missing }), "Engine source workspace is missing its Cargo.toml");
    expect(fs.existsSync(path.join(records, "cargo.probe"))).toBe(false);
    expect(fs.existsSync(path.join(records, "cargo.json"))).toBe(false);
  });

  it.each([
    { mode: "fail", diagnostic: "Cargo build failed with status 101" },
    { mode: "signal", diagnostic: "Cargo stopped by SIGTERM" },
    { mode: "garbage", diagnostic: "Cargo produced unreadable build output" },
    { mode: "reports-no-device", diagnostic: "Cargo did not report both anywhere-engine and anywhere-device" },
  ])("a $mode pre-build never launches the backend with the previous program", ({ mode, diagnostic }) => {
    installEngineRepository({ existingBinary: true });
    installCargoOnPath();
    assertPreBuildRefused(launch([], { ANYWHERE_ENGINE_BIN: standardEngineBinary(), ANYWHERE_LAUNCHER_CARGO_MODE: mode }), diagnostic);
  });

  it("refuses when Cargo reports an engine at a different location than the launcher would run", () => {
    installEngineRepository({ existingBinary: true });
    installCargoOnPath();
    // The fixture builds wherever ANYWHERE_LAUNCHER_CARGO_BUILD_ROOT says; point it elsewhere.
    assertPreBuildRefused(launch([], {
      ANYWHERE_ENGINE_BIN: standardEngineBinary(),
      ANYWHERE_LAUNCHER_CARGO_BUILD_ROOT: path.join(directory, "elsewhere"),
    }), "but the launcher would run");
  });

  it.each([
    { label: "a release build", binary: () => path.join(engineWorkspace, "target", "release", "anywhere-engine") },
    { label: "an unrelated directory", binary: () => path.join(directory, "custom", "anywhere-engine") },
    { label: "a differently named file beside the standard output", binary: () => path.join(engineWorkspace, "target", "debug", "anywhere-engine-other") },
  ])("uses $label as an explicit external binary without invoking Cargo", ({ binary }) => {
    installEngineRepository({ toolchain: true, existingBinary: true });
    installCargoOnPath();
    const result = launch([], { ANYWHERE_ENGINE_BIN: binary() });
    assertApplicationCalls(result, path.join(home, ".anywhere-code-dev"), { runtime: "1" });
    expect(fs.existsSync(path.join(records, "cargo.probe"))).toBe(false);
    expect(fs.existsSync(path.join(records, "cargo.json"))).toBe(false);
    expect(fs.readFileSync(path.join(engineWorkspace, "target", "debug", "anywhere-engine"), "utf8")).toBe("stale binary\n");
  });

  it("does not build when no engine binary is configured", () => {
    installEngineRepository({ toolchain: true });
    installCargoOnPath();
    assertApplicationCalls(launch(), path.join(home, ".anywhere-code-dev"));
    expect(fs.existsSync(path.join(records, "cargo.probe"))).toBe(false);
    expect(fs.existsSync(path.join(records, "cargo.json"))).toBe(false);
  });

  it("recognizes the standard output through a relative .env path and a symlinked engine checkout", () => {
    const link = path.join(directory, "engine-link");
    installEngineRepository({ toolchain: true });
    installCargoOnPath();
    fs.symlinkSync(engineRepository, link);
    fs.writeFileSync(path.join(repository, ".env"), `ANYWHERE_ENGINE_BIN=${path.join(link, "packages", "engine", "target", "debug", "anywhere-engine")}\n`);
    const result = launch();
    assertApplicationCalls(result, path.join(home, ".anywhere-code-dev"), { runtime: "1", hasEnvFile: true });
    expect(readCargoCall().cwd).toBe(engineWorkspace);
  });
});

function assertApplicationCalls(result: ReturnType<typeof launch>, root: string, options: {
  port?: string; frontendPort?: string; vite?: string; runtime?: string; hasEnvFile?: boolean; redisPassword?: string; homeEntries?: string[];
} = {}) {
  expect(result.error, result.stderr).toBeUndefined();
  expect(result.signal, result.stderr).toBeNull();
  expect(result.status, result.stderr).toBe(0);
  const port = options.port || "9001";
  const backend = JSON.parse(fs.readFileSync(path.join(records, "backend.json"), "utf8")) as NpmCall;
  const frontend = JSON.parse(fs.readFileSync(path.join(records, "frontend.json"), "utf8")) as NpmCall;
  expect(backend.cwd).toBe(path.join(repository, "backend"));
  expect(frontend.cwd).toBe(path.join(repository, "frontend"));
  expect(backend.args).toEqual(["run", "dev"]);
  expect(frontend.args).toEqual(["run", "dev", "--", "--port", options.frontendPort || "9002", "--strictPort"]);
  const expectedEnv = {
    NODE_ENV: "development", ANYWHERE_ENGINE_RUNTIME: options.runtime || "0", ANYWHERE_PRODUCT_DATA_ROOT: root,
    PORT: port, VITE_BACKEND_URL: options.vite || `http://127.0.0.1:${port}`, HOME: home,
    ...(options.redisPassword === undefined ? {} : { ANYWHERE_DEV_REDIS_PASSWORD: options.redisPassword }),
  };
  for (const call of [backend, frontend]) {
    expect(call.env).toEqual(expectedEnv);
    expect(() => process.kill(call.pid, 0)).toThrow();
  }
  expect(JSON.parse(fs.readFileSync(path.join(records, "before-ready.json"), "utf8"))).toEqual({ frontendExists: false });
  expect(fs.readFileSync(path.join(records, "frontend.terminated"), "utf8")).toBe("SIGTERM");
  expect(fs.existsSync(root)).toBe(false);
  assertNoInitialization(options.hasEnvFile, options.homeEntries);
}

describe("development launcher delegates application startup without initializing a profile", () => {
  it("uses the default profile and remote engine mode without a configured binary", () => {
    fs.writeFileSync(path.join(outside, ".env"), "PORT=not-a-port\n");
    assertApplicationCalls(launch(), path.join(home, ".anywhere-code-dev"));
  });

  it("selects the local engine when an executable is configured", () => {
    const result = launch([], { ANYWHERE_ENGINE_BIN: path.join(directory, "engine-binary") });
    assertApplicationCalls(result, path.join(home, ".anywhere-code-dev"), { runtime: "1" });
  });

  it("loads repository .env before resolving the profile and ports and preserves quoted Redis passwords", () => {
    const redisPassword = "fixture $redis#password = value";
    const envFile = path.join(repository, ".env");
    const contents = [
      'ANYWHERE_PRODUCT_DATA_ROOT="dotenv profile"',
      "PORT=19101",
      "FRONTEND_PORT=19102",
      `ANYWHERE_DEV_REDIS_PASSWORD='${redisPassword}'`,
      "",
    ].join("\n");
    fs.writeFileSync(envFile, contents, { mode: 0o600 });
    const result = launch();
    assertApplicationCalls(result, path.join(repository, "dotenv profile"), {
      port: "19101", frontendPort: "19102", hasEnvFile: true, redisPassword,
    });
    expect(result.stdout + result.stderr).not.toContain(redisPassword);
    expect(fs.readFileSync(envFile, "utf8")).toBe(contents);
  });

  it("keeps --data and explicitly exported ports ahead of .env", () => {
    fs.writeFileSync(path.join(repository, ".env"), "ANYWHERE_PRODUCT_DATA_ROOT=dotenv-profile\nPORT=19111\nFRONTEND_PORT=19112\n");
    const root = path.join(directory, "explicit profile");
    const result = launch(["--data", root], {
      DATA: path.join(directory, "data-fallback"), ANYWHERE_PRODUCT_DATA_ROOT: path.join(directory, "environment-profile"),
      PORT: "19101", FRONTEND_PORT: "19102",
    });
    assertApplicationCalls(result, root, { port: "19101", frontendPort: "19102", hasEnvFile: true });
    expect(fs.existsSync(path.join(directory, "data-fallback"))).toBe(false);
    expect(fs.existsSync(path.join(directory, "environment-profile"))).toBe(false);
  });

  it.each(["directory", "symlink loop"])("reports an unreadable .env (%s) before spawning either application", kind => {
    const envFile = path.join(repository, ".env");
    if (kind === "directory") fs.mkdirSync(envFile);
    else fs.symlinkSync(".env", envFile);
    const result = launch();
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.status, result.stderr).toBe(2);
    expect(result.stderr).toContain(`Could not load ${envFile}`);
    expect(fs.readdirSync(records)).toEqual([]);
    assertNoInitialization(true);
  });

  it("--data= resolves relative paths from the repository rather than the launch cwd", () => {
    assertApplicationCalls(launch(["--data=relative profile"]), path.join(repository, "relative profile"));
  });

  it("DATA selects a profile when the canonical environment override is absent", () => {
    const root = path.join(directory, "data-profile");
    assertApplicationCalls(launch([], { DATA: root }), root);
  });

  it("ANYWHERE_PRODUCT_DATA_ROOT takes priority over DATA and retains explicit runtime and Vite settings", () => {
    const root = path.join(directory, "environment-profile");
    assertApplicationCalls(launch([], { ANYWHERE_PRODUCT_DATA_ROOT: root, DATA: path.join(directory, "unused-data"), ANYWHERE_ENGINE_RUNTIME: "0", VITE_BACKEND_URL: "http://fixture.invalid" }), root, { runtime: "0", vite: "http://fixture.invalid" });
    expect(fs.existsSync(path.join(directory, "unused-data"))).toBe(false);
  });

  it("expands an explicit tilde only against the isolated HOME", () => {
    assertApplicationCalls(launch(["--data", "~/isolated profile"]), path.join(home, "isolated profile"));
  });

  it.each([
    { args: ["--help"], status: 0, message: "用法" },
    { args: ["-h"], status: 0, message: "用法" },
    { args: ["--data", "unused-profile", "--help"], status: 0, message: "用法" },
    { args: ["--unknown"], status: 2, message: "未知参数" },
    { args: ["--data"], status: 2, message: "--data 需要路径" },
    { args: ["--data", ""], status: 2, message: "--data 需要路径" },
    { args: ["--data="], status: 2, message: "数据路径不能为空" },
  ])("$args exits with $status before application startup or profile creation", ({ args, status, message }) => {
    const root = path.join(directory, "must-not-be-created");
    const result = launch(args, { ANYWHERE_PRODUCT_DATA_ROOT: root });
    expect(result.error, result.stderr).toBeUndefined();
    expect(result.status, result.stderr).toBe(status);
    expect(result.stdout + result.stderr).toContain(message);
    if (status === 0) expect(result.stdout).toContain("~/.anywhere-code-dev");
    expect(fs.readdirSync(records)).toEqual([]);
    expect(fs.existsSync(root)).toBe(false);
    assertNoInitialization();
  });

  it("reaps its npm children while leaving an unrelated test-owned process alive", async () => {
    const unrelated = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { env: { HOME: home }, stdio: "ignore" });
    await once(unrelated, "spawn");
    try {
      assertApplicationCalls(launch(), path.join(home, ".anywhere-code-dev"));
      expect(unrelated.exitCode).toBeNull();
      expect(unrelated.signalCode).toBeNull();
      expect(process.kill(unrelated.pid!, 0)).toBe(true);
    } finally {
      if (unrelated.exitCode === null && unrelated.signalCode === null) {
        const exited = once(unrelated, "exit");
        unrelated.kill("SIGTERM");
        await exited;
      }
    }
  });
});
