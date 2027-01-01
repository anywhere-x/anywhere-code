import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const sourceScript = path.resolve(__dirname, "../../start.sh");
const npmFixture = path.resolve(__dirname, "../test-fixtures/dev-launcher-npm.cjs");
let directory: string;
let repository: string;
let records: string;
let home: string;
let bin: string;
let outside: string;

beforeEach(() => {
  directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-dev-launcher-")));
  repository = path.join(directory, "repository with spaces");
  records = path.join(directory, "records");
  home = path.join(directory, "home");
  bin = path.join(directory, "bin");
  outside = path.join(directory, "unrelated-cwd");  for (const entry of [path.join(repository, "backend"), path.join(repository, "frontend"), path.join(repository, "tools"), records, home, bin, outside]) {
    fs.mkdirSync(entry, { recursive: true });
  }
  // Execute the current real entry points unchanged, with repository/profile roots isolated.
  fs.copyFileSync(sourceScript, path.join(repository, "start.sh"));
  fs.copyFileSync(path.resolve(__dirname, "../../tools/dev.mjs"), path.join(repository, "tools", "dev.mjs"));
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

function assertNoInitialization(hasEnvFile = false, homeEntries: string[] = [], backendEntries: string[] = []) {
  expect(fs.readdirSync(repository).sort()).toEqual([...(hasEnvFile ? [".env"] : []), "backend", "frontend", "start.sh", "tools"]);
  expect(fs.readdirSync(path.join(repository, "tools")).sort()).toEqual(["dev.mjs"]);
  // The backend directory holds exactly what the test put there: nothing, or a platform package the launcher may only read.
  expect(fs.readdirSync(path.join(repository, "backend"))).toEqual(backendEntries);
  expect(fs.readdirSync(path.join(repository, "frontend"))).toEqual([]);
  expect(fs.readdirSync(home).sort()).toEqual(homeEntries);
  expect(fs.existsSync(path.join(records, "forbidden.log"))).toBe(false);
  expect(fs.existsSync(path.join(records, "unexpected-npm.jsonl"))).toBe(false);
  expect(fs.existsSync(path.join(records, "frontend-too-early"))).toBe(false);
}

function assertApplicationCalls(result: ReturnType<typeof launch>, root: string, options: {
  port?: string; frontendPort?: string; vite?: string; hasEnvFile?: boolean; redisPassword?: string; homeEntries?: string[];
  backendEntries?: string[];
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
    NODE_ENV: "development", ANYWHERE_PRODUCT_DATA_ROOT: root,
    PORT: port, VITE_BACKEND_URL: options.vite || `http://127.0.0.1:${port}`, HOME: home,
    ...(options.redisPassword === undefined ? {} : { ANYWHERE_DEV_REDIS_PASSWORD: options.redisPassword }),
  };
  for (const call of [backend, frontend]) {
    expect(call.env).toEqual(expectedEnv);
    // The launcher names no engine and decides no launch mode: the backend starts its own engine.
    expect(call.env).not.toHaveProperty("ANYWHERE_ENGINE_RUNTIME");
    expect(call.env).not.toHaveProperty("ANYWHERE_ENGINE_BIN");
    expect(() => process.kill(call.pid, 0)).toThrow();
  }
  expect(JSON.parse(fs.readFileSync(path.join(records, "before-ready.json"), "utf8"))).toEqual({ frontendExists: false });
  expect(fs.readFileSync(path.join(records, "frontend.terminated"), "utf8")).toBe("SIGTERM");
  expect(fs.existsSync(root)).toBe(false);
  assertNoInitialization(options.hasEnvFile, options.homeEntries, options.backendEntries);
}

describe("development launcher delegates application startup without initializing a profile", () => {
  it("uses the default profile and passes no engine setting to either application", () => {
    fs.writeFileSync(path.join(outside, ".env"), "PORT=not-a-port\n");
    assertApplicationCalls(launch(), path.join(home, ".anywhere-code-dev"));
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

  it("ANYWHERE_PRODUCT_DATA_ROOT takes priority over DATA and retains an explicit Vite setting", () => {
    const root = path.join(directory, "environment-profile");
    assertApplicationCalls(launch([], { ANYWHERE_PRODUCT_DATA_ROOT: root, DATA: path.join(directory, "unused-data"), VITE_BACKEND_URL: "http://fixture.invalid" }), root, { vite: "http://fixture.invalid" });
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

  describe("--web and --app: how the product is started", () => {
    const artifacts = ["backend/dist/index.js", "frontend/dist/index.html", "desktop/dist/main.js"];
    /** A fake `npm` that records its calls instead of running anything, for the app form's single call. */
    function recordingNpm() {
      const calls = path.join(records, "npm-calls.jsonl");
      fs.writeFileSync(path.join(bin, "npm"), `#!${process.execPath}\nrequire("node:fs").appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ cwd: process.cwd(), args: process.argv.slice(2) }) + "\\n");\n`, { mode: 0o700 });
      return calls;
    }
    const buildOutputs = () => { for (const file of artifacts) { fs.mkdirSync(path.dirname(path.join(repository, file)), { recursive: true }); fs.writeFileSync(path.join(repository, file), "built\n"); } };

    it("the default is the web form, and --web is the same start", () => {
      assertApplicationCalls(launch(), path.join(home, ".anywhere-code-dev"));
    });

    it("--web starts the same two applications as the default", () => {
      assertApplicationCalls(launch(["--web"]), path.join(home, ".anywhere-code-dev"));
    });

    it("--app starts the built desktop shell once, with the profile set, and starts neither application itself", () => {
      buildOutputs();
      const calls = recordingNpm();
      const profile = path.join(directory, "app profile");
      const result = launch(["--app", "--data", profile]);
      expect(result.error, result.stderr).toBeUndefined();
      expect(result.status, result.stderr).toBe(0);
      // The same call start.ps1 makes: `npm --prefix <desktop> start`. npm keeps the caller's directory
      // and runs the script from the package it points at.
      expect(fs.readFileSync(calls, "utf8").trim().split("\n").map(line => JSON.parse(line))).toEqual([{
        cwd: fs.realpathSync(outside), args: ["--prefix", path.join(fs.realpathSync(repository), "desktop"), "start"],
      }]);
      expect(fs.existsSync(path.join(records, "backend.json")), "the shell starts the backend, not the launcher").toBe(false);
      expect(fs.existsSync(path.join(records, "frontend.json"))).toBe(false);
    });

    it("--app passes --data to the shell as the product data root", () => {
      buildOutputs();
      // The environment the shell inherits is recorded by a tiny stand-in for npm.
      const seen = path.join(records, "data-root-seen");
      fs.writeFileSync(path.join(bin, "npm"), `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(seen)}, process.env.ANYWHERE_PRODUCT_DATA_ROOT ?? "unset");\n`, { mode: 0o700 });
      const profile = path.join(directory, "app profile with spaces");
      const result = launch(["--app", "--data", profile]);
      expect(result.status, result.stderr).toBe(0);
      expect(fs.readFileSync(seen, "utf8")).toBe(profile);
    });

    it("--app without --data leaves the data root to the shell's own default", () => {
      buildOutputs();
      const seen = path.join(records, "data-root-seen");
      fs.writeFileSync(path.join(bin, "npm"), `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(seen)}, process.env.ANYWHERE_PRODUCT_DATA_ROOT ?? "unset");\n`, { mode: 0o700 });
      const result = launch(["--app"], { ANYWHERE_PRODUCT_DATA_ROOT: undefined } as Record<string, string>);
      expect(result.status, result.stderr).toBe(0);
      // launchEnvironment sets no data root, so the shell inherits none and applies its own default.
      expect(fs.readFileSync(seen, "utf8")).toBe("unset");
    });

    it("--app reports the first missing build output and starts nothing", () => {
      for (const missing of artifacts) {
        buildOutputs();
        fs.rmSync(path.join(repository, missing));
        const result = launch(["--app"]);
        expect(result.status, result.stderr).toBe(2);
        expect(result.stderr).toContain(`--app：缺少构建产物 ${missing}`);
        expect(result.stderr).toContain("npm --prefix desktop run build");
        expect(fs.existsSync(path.join(records, "backend.json"))).toBe(false);
        expect(fs.existsSync(path.join(records, "npm-calls.jsonl"))).toBe(false);
      }
    });

    it("--app refuses an empty --data like the web form does", () => {
      buildOutputs();
      recordingNpm();
      const result = launch(["--app", "--data", ""]);
      expect(result.status, result.stderr).toBe(2);
      expect(result.stderr).toContain("--data 需要路径");
      expect(fs.existsSync(path.join(records, "npm-calls.jsonl"))).toBe(false);
      const givenThenEmpty = launch(["--app", "--data="]);
      expect(givenThenEmpty.status, givenThenEmpty.stderr).toBe(2);
      expect(givenThenEmpty.stderr).toContain("数据路径不能为空");
    });

    it("--web and --app can each be combined with --engine, which still replaces the pair first", () => {
      fs.copyFileSync(path.resolve(__dirname, "../../tools/local-engine.mjs"), path.join(repository, "tools", "local-engine.mjs"));
      const suffix = `${process.platform}-${process.arch}`;
      const pkg = path.join(repository, "backend", "node_modules", "@anywhere-x", `engine-${suffix}`);
      fs.mkdirSync(path.join(pkg, "bin"), { recursive: true });
      fs.writeFileSync(path.join(pkg, "bin", "anywhere-engine"), "#!/bin/sh\n# published anywhere-engine\nexit 0\n", { mode: 0o755 });
      fs.writeFileSync(path.join(pkg, "manifest.json"), JSON.stringify({ engine: { path: "bin/anywhere-engine", version: "0.2.0", sha256: "published-digest" } }, null, 2) + "\n");
      buildOutputs();
      const refused = launch(["--app", "--engine"]);
      expect(refused.status, refused.stderr).toBe(1, "the build is missing here, so the replacement refuses");
      expect(refused.stderr).toMatch(/no local build for anywhere-engine, anywhere-device/);
      expect(fs.existsSync(path.join(records, "npm-calls.jsonl"))).toBe(false);
      expect(fs.readFileSync(path.join(pkg, "bin", "anywhere-engine"), "utf8")).toMatch(/published anywhere-engine/);
      const restored = launch(["--web", "--engine", "restore"]);
      expect(restored.status, restored.stderr).toBe(0);
      expect(restored.stdout).toContain("nothing to restore");
      expect(fs.existsSync(path.join(records, "backend.json")), "restore starts nothing in either form").toBe(false);
    });

    it("the help names both forms, with the web form as the default", () => {
      const result = launch(["--help"]);
      expect(result.status, result.stderr).toBe(0);
      for (const text of ["[--web|--app]", "--web（默认）", "--app ", "http://127.0.0.1:9002"]) expect(result.stdout).toContain(text);
      expect(fs.existsSync(path.join(records, "backend.json"))).toBe(false);
    });
  });

  describe("--engine: the engine and device from the sibling harness build", () => {
    const suffix = `${process.platform}-${process.arch}`;
    // `repository` is chosen per test in the outer beforeEach, so everything under it is read lazily.
    const scope = () => path.join(repository, "backend", "node_modules", "@anywhere-x");
    const packages: Record<string, { entry: string; file: string }> = {
      "anywhere-engine": { entry: "engine", file: "anywhere-engine" },
      "anywhere-device": { entry: "device", file: "anywhere-device" },
    };
    const packageDirectory = (name: string) => path.join(scope(), `${packages[name]!.entry}-${suffix}`);
    let harness: string;
    let build: string;
    const program = (text: string) => `#!/bin/sh\n# ${text}\nexit 0\n`;
    const executable = (name: string) => path.join(packageDirectory(name), "bin", name);
    const installed = (name: string) => fs.readFileSync(executable(name), "utf8");
    const manifest = (name: string) => JSON.parse(fs.readFileSync(path.join(packageDirectory(name), "manifest.json"), "utf8")) as Record<string, { sha256?: string; version?: string }>;

    /** A published pair in the platform packages, beside a harness build cache holding `built`. */
    function pair(built: string[]) {
      harness = path.join(directory, "anywhere-harness");
      fs.mkdirSync(path.join(harness, "packages", "engine"), { recursive: true });
      fs.writeFileSync(path.join(harness, "packages", "engine", "Cargo.toml"), '[workspace.package]\nversion = "0.3.3"\n');
      for (const [name, { entry, file }] of Object.entries(packages)) {
        const pkg = path.join(scope(), `${entry}-${suffix}`);
        fs.mkdirSync(path.join(pkg, "bin"), { recursive: true });
        fs.writeFileSync(path.join(pkg, "bin", file), program(`published ${file}`), { mode: 0o755 });
        fs.writeFileSync(path.join(pkg, "manifest.json"), JSON.stringify({ schema_version: 1, [entry]: { path: `bin/${name}`, version: "0.2.0", sha256: "published-digest" } }, null, 2) + "\n");
      }
      // The harness driver keys a checkout's build directory by sha256 of its root; the helper reads the same place.
      const id = createHash("sha256").update(harness).digest("hex").slice(0, 24);
      build = path.join(home, ".cache/anywhere-harness/rust-target/workspaces", id, "target/release");
      for (const name of built) {
        fs.mkdirSync(build, { recursive: true });
        fs.writeFileSync(path.join(build, name), program(`local ${name}`), { mode: 0o755 });
      }
    }

    const didNotStart = (result: ReturnType<typeof launch>) => {
      expect(result.error, result.stderr).toBeUndefined();
      expect(fs.existsSync(path.join(records, "backend.json")), "nothing was started").toBe(false);
    };

    beforeEach(() => {
      // Only this group's checkout carries the helper; the other tests still assert that the
      // launcher itself needs nothing beside dev.mjs.
      fs.copyFileSync(path.resolve(__dirname, "../../tools/local-engine.mjs"), path.join(repository, "tools", "local-engine.mjs"));
      pair(["anywhere-engine", "anywhere-device"]);
    });

    it("without the option nothing in the platform packages changes and the start names the npm packages", () => {
      const result = launch();
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toContain("[engine] npm package (engine 0.2.0, device 0.2.0)");
      expect(installed("anywhere-engine")).toMatch(/published anywhere-engine/);
      expect(fs.existsSync(path.join(scope(), ".local-engine-backup"))).toBe(false);
    });

    it("replaces both executables before the application starts, and the start says where they came from", () => {
      const result = launch(["--engine"]);
      expect(result.status, result.stderr).toBe(0);
      expect(result.stdout).toMatch(/^\[engine\] local build \(from the sibling harness \(built engine \d\d:\d\d:\d\d, device \d\d:\d\d:\d\d\)\)$/m);
      for (const name of ["anywhere-engine", "anywhere-device"]) {
        expect(installed(name)).toMatch(new RegExp(`^#!/bin/sh\n# local ${name}\n`));
        const binary = manifest(name)[name === "anywhere-engine" ? "engine" : "device"]!;
        expect(binary.version).toBe("0.3.3");
        expect(binary.sha256).toBe(createHash("sha256").update(fs.readFileSync(executable(name))).digest("hex"));
      }
      expect(fs.readFileSync(path.join(scope(), ".local-engine-backup", "anywhere-engine"), "utf8")).toMatch(/published anywhere-engine/);
    });

    it("the replacement happened before the backend was started, not after", () => {
      const result = launch(["--engine"]);
      expect(result.status, result.stderr).toBe(0);
      // The supervisor's own first line is printed after the engine line: the copy is complete first.
      const lines = result.stdout.split("\n");
      const engine = lines.findIndex(line => line.startsWith("[engine] local build"));
      const supervisor = lines.findIndex(line => line.startsWith("[dev] Waiting for this backend"));
      expect(engine).toBeGreaterThanOrEqual(0);
      expect(supervisor).toBeGreaterThan(engine);
    });

    it("an incomplete build refuses with the missing program named and starts nothing", () => {
      fs.rmSync(path.join(build, "anywhere-device"));
      const result = launch(["--engine"]);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toMatch(/^\[engine\] no local build for anywhere-device in /);
      expect(result.stderr).toContain("build the harness first");
      expect(result.stderr).toContain("未替换引擎和设备，未启动。");
      didNotStart(result);
      expect(installed("anywhere-engine")).toMatch(/published anywhere-engine/);
      expect(installed("anywhere-device")).toMatch(/published anywhere-device/);
    });

    it("a checkout that was never built refuses the same way", () => {
      fs.rmSync(path.join(home, ".cache"), { recursive: true, force: true });
      const result = launch(["--engine"]);
      expect(result.status, result.stderr).toBe(1);
      expect(result.stderr).toMatch(/no local build for anywhere-engine, anywhere-device/);
      didNotStart(result);
    });

    it("restore puts the published pair back and starts nothing; a second restore says there is nothing to do", () => {
      expect(launch(["--engine"]).status).toBe(0);
      expect(installed("anywhere-engine")).toMatch(/local anywhere-engine/);
      // That start is the earlier launch's; the two below must not start anything of their own.
      for (const name of fs.readdirSync(records)) fs.rmSync(path.join(records, name), { recursive: true, force: true });
      const restored = launch(["--engine", "restore"]);
      expect(restored.status, restored.stderr).toBe(0);
      expect(restored.stdout).toContain("[engine] restored the published engine and device from the npm packages");
      didNotStart(restored);
      expect(installed("anywhere-engine")).toMatch(/published anywhere-engine/);
      expect(manifest("anywhere-engine").engine!.sha256).toBe("published-digest");
      expect(manifest("anywhere-engine").engine!.version).toBe("0.2.0");
      const again = launch(["--engine=restore"]);
      expect(again.status, again.stderr).toBe(0);
      expect(again.stdout).toContain("nothing to restore");
      didNotStart(again);
    });

    it("an unknown argument to --engine is a usage error and starts nothing", () => {
      const result = launch(["--engine", "publish"]);
      expect(result.status, result.stderr).toBe(2);
      expect(result.stderr).toContain("--engine 的参数只能是 build 或 restore");
      didNotStart(result);
    });

    it("the help names the three ways the programs can be chosen", () => {
      const result = launch(["--help"]);
      expect(result.status, result.stderr).toBe(0);
      for (const text of ["--engine                ", "--engine build", "--engine restore", "npm 平台包"]) expect(result.stdout).toContain(text);
      didNotStart(result);
    });
  });
});
