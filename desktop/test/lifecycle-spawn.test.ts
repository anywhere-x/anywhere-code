import assert from "node:assert/strict";
import childProcess, { type ChildProcess, type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, before, mock, test } from "node:test";
import { spawnBackend, spawnEngine, waitEngine, prepareChildEnvironment, terminate } from "../src/lifecycle";
import { readWorkingCount } from "../src/quit-status";
import { backendEntry, repoRoot } from "../src/paths";

const originalEnv = { ...process.env };
before(async () => {
  mock.method(childProcess, "execFile", (...args: unknown[]) => {
    (args[3] as (error: null, stdout: string) => void)(null, "PATH=/shell/bin\nANYWHERE_PRODUCT_CONFIG=/shell/secret.yaml\n");
    return {};
  });
  await prepareChildEnvironment();
  mock.restoreAll();
});
afterEach(() => {
  process.env = { ...originalEnv };
  mock.restoreAll();
});

function interceptSpawn() {
  const calls: Array<{ command: string; args: string[]; options: SpawnOptions }> = [];
  const signals: Array<[number, NodeJS.Signals]> = [];
  const proc = Object.assign(new EventEmitter(), {
    pid: 12345, exitCode: null, signalCode: null,
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
    kill(signal: NodeJS.Signals) { signals.push([this.pid, signal]); return true; },
  });
  mock.method(childProcess, "spawn", (command: string, args: string[], options: SpawnOptions) => {
    calls.push({ command, args, options });
    return proc as unknown as ChildProcess;
  });
  mock.method(process, "kill", (pid: number, signal: NodeJS.Signals) => { signals.push([pid, signal]); return true; });
  return { calls, proc, signals };
}

test("backend uses source output, Electron Node ABI and loopback without inventing product config", () => {
  delete process.env.ANYWHERE_PRODUCT_CONFIG;
  const { calls } = interceptSpawn();
  spawnBackend(5678);
  const call = calls[0]!;
  assert.equal(call.command, process.execPath);
  assert.deepEqual(call.args, [backendEntry()]);
  assert.equal(call.options.cwd, path.join(repoRoot(), "backend", "dist"));
  assert.equal(call.options.env!.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(call.options.env!.PORT, "5678");
  assert.equal(call.options.env!.HOST, "127.0.0.1");
  assert.equal(call.options.env!.ANYWHERE_PRODUCT_CONFIG, undefined);
  // The shell starts no engine and hands the backend none: no address, no program and no launch mode.
  // The backend starts this machine's engine itself.
  for (const retired of ["ANYWHERE_ENGINE_URL", "ANYWHERE_ENGINE_BIN", "ANYWHERE_DEVICE_BIN", "ANYWHERE_ENGINE_RUNTIME", "ANYWHERE_HOST_ENGINE"]) {
    assert.equal(Object.hasOwn(call.options.env!, retired), false, retired);
  }
  if (process.platform === "darwin") assert.ok(call.options.env!.PATH!.split(path.delimiter).includes("/shell/bin"));
});

test("backend preserves current product config and host extras while filtering retired settings and secrets", () => {
  process.env.ANYWHERE_PRODUCT_CONFIG = "/user/product.yaml";
  process.env.ANYWHERE_PRODUCT_DATA_ROOT = "/user/data";
  process.env.ANYWHERE_ALLOW_PRIVATE_HTTP_HOSTS = "1";
  process.env.SECRET_TOKEN = "must-not-leak";
  const { calls } = interceptSpawn();
  spawnBackend(5678, {
    ANYWHERE_BOOTSTRAP_TOKEN: "bootstrap",
    ANYWHERE_DESKTOP_BROWSER_BRIDGE: "http://127.0.0.1:3456",
    ANYWHERE_DESKTOP_BROWSER_TOKEN: "bridge-token",
  });
  const env = calls[0]!.options.env!;
  assert.equal(env.ANYWHERE_PRODUCT_CONFIG, "/user/product.yaml");
  assert.equal(env.ANYWHERE_PRODUCT_DATA_ROOT, "/user/data");
  assert.equal(Object.hasOwn(env, "ANYWHERE_ALLOW_PRIVATE_HTTP_HOSTS"), false);
  assert.equal(env.SECRET_TOKEN, undefined);
  assert.equal(env.ANYWHERE_BOOTSTRAP_TOKEN, "bootstrap");
  assert.equal(env.ANYWHERE_DESKTOP_BROWSER_BRIDGE, "http://127.0.0.1:3456");
  assert.equal(env.ANYWHERE_DESKTOP_BROWSER_TOKEN, "bridge-token");
  // A leftover of a retired setting in the shell's own environment is not passed on either: only the
  // settings the backend still reads are selected from it.
  process.env.ANYWHERE_ENGINE_BIN = "leftover/engine";
  process.env.ANYWHERE_ENGINE_RUNTIME = "1";
  spawnBackend(5678, { ANYWHERE_PRODUCT_CONFIG: "/host/product.yaml" });
  assert.equal(calls[1]!.options.env!.ANYWHERE_PRODUCT_CONFIG, "/host/product.yaml");
  assert.equal(Object.hasOwn(calls[1]!.options.env!, "ANYWHERE_ENGINE_BIN"), false);
  assert.equal(Object.hasOwn(calls[1]!.options.env!, "ANYWHERE_ENGINE_RUNTIME"), false);
});

const config = path.resolve(os.tmpdir(), "fixture profile", "engine", "engine-config.json");
const executable = path.resolve(os.tmpdir(), "build output", process.platform === "win32" ? "anywhere-engine.exe" : "anywhere-engine");

test("engine runs the explicitly resolved Rust binary with the SDK CLI from the profile's engine directory", () => {
  process.env.ANYWHERE_ENGINE_BIN = "ignored-by-spawn";
  process.env.ANYWHERE_ENGINE_SRC = "ignored-by-spawn";
  process.env.ANYWHERE_PYTHON = "ignored-by-spawn";
  process.env.PYTHONPATH = "ignored-by-spawn";
  process.env.NO_PROXY = "existing.test";
  delete process.env.no_proxy;
  const { calls } = interceptSpawn();
  spawnEngine(executable, config, 1234);
  const call = calls[0]!;
  const windows = process.platform === "win32";
  assert.equal(call.command, executable);
  assert.deepEqual(call.args, ["--config", config, "--host", "127.0.0.1", "--port", "1234", ...(windows ? ["--parent-control"] : [])]);
  assert.equal(call.options.cwd, path.dirname(config));
  assert.equal(call.options.detached, !windows);
  assert.equal(call.options.windowsHide, true);
  assert.deepEqual(call.options.stdio, [windows ? "pipe" : "ignore", "pipe", "pipe"]);
  assert.equal(call.options.env!.ANYWHERE_ENGINE_BIN, undefined);
  assert.equal(call.options.env!.ANYWHERE_PYTHON, undefined);
  assert.equal(call.options.env!.ANYWHERE_ENGINE_SRC, undefined);
  assert.equal(call.options.env!.PYTHONPATH, undefined);
  assert.equal(call.options.env!.NO_PROXY, "existing.test,127.0.0.1,localhost,::1");
});

test("engine never receives browser service signing or administrator credentials", () => {
  const { calls } = interceptSpawn();
  spawnEngine(executable, config, 1234, {
    ENGINE_FIXTURE: "explicit-extra",
    ANYWHERE_DESKTOP_BROWSER_BRIDGE: "http://127.0.0.1:9003",
    anywhere_desktop_browser_token: "browser-service-signing-key",
    ANYWHERE_DESKTOP_BROWSER_TOKEN: "browser-service-signing-key",
  });
  const env = calls[0]!.options.env!;
  assert.equal(env.ENGINE_FIXTURE, "explicit-extra");
  assert.equal(env.ANYWHERE_DESKTOP_BROWSER_BRIDGE, undefined);
  assert.equal(env.ANYWHERE_DESKTOP_BROWSER_TOKEN, undefined);
  assert.equal(env.anywhere_desktop_browser_token, undefined);
});

test("engine spawn requires explicitly resolved absolute paths", () => {
  const { calls } = interceptSpawn();
  assert.throws(() => spawnEngine("anywhere-engine", config, 1234), /paths must be absolute/);
  assert.throws(() => spawnEngine(executable, "engine-config.json", 1234), /paths must be absolute/);
  assert.equal(calls.length, 0);
});

test("engine readiness requires the owned child's complete stdout line for this port", async () => {
  const { proc } = interceptSpawn();
  const ready = waitEngine(spawnEngine(executable, config, 1234), 1234);
  let settled = false;
  void ready.then(() => { settled = true; });
  proc.stderr.write("Engine started: http://127.0.0.1:1234\n");
  proc.stdout.write("INFO Engine started: http://127.0.0.1:1234\nEngine sta");
  proc.stdout.write("rted: http://127.0.0.1:1234 (ready)\r");
  await Promise.resolve();
  assert.equal(settled, false);
  proc.stdout.write("\n");
  await ready;
  assert.equal(settled, true);
  assert.equal(proc.stdout.listenerCount("data"), 1, "ready observer is removed; logging remains");
});

test("engine readiness rejects a different port instead of moving the backend to it", async () => {
  const { proc } = interceptSpawn();
  const ready = waitEngine(spawnEngine(executable, config, 1234), 1234);
  proc.stdout.write("Engine started: http://127.0.0.1:4567\n");
  await assert.rejects(ready, /固定监听地址.*1234/);
});

test("cancelling engine readiness preserves the first reason and releases its observer", async () => {
  const { proc } = interceptSpawn();
  const abort = new AbortController();
  const ready = waitEngine(spawnEngine(executable, config, 1234), 1234, abort.signal);
  const reason = new Error("fixture startup cancelled");
  abort.abort(reason);
  await assert.rejects(ready, error => error === reason);
  assert.equal(proc.stdout.listenerCount("data"), 1);
  assert.equal(proc.listenerCount("close"), 0);
});

test("engine startup reports the actual stderr and exit code", async () => {
  const { proc } = interceptSpawn();
  const spawned = spawnEngine(executable, config, 1234);
  const failed = waitEngine(spawned, 1234);
  const output = "Error: listen on 127.0.0.1:1234 failed: address already in use";
  proc.emit("exit", 1, null);
  proc.stderr.write(`${output}\n`);
  assert.equal(spawned.recentOutput(), `${output}\n`);
  proc.emit("close", 1, null);
  await assert.rejects(failed, (error: Error) => {
    assert.equal(error.message, `引擎进程启动失败（code=1，signal=null）。\n\n${output}`);
    return true;
  });
});

test("engine startup keeps the SQLite version diagnosis ahead of generic error output", async () => {
  const { proc } = interceptSpawn();
  const failed = waitEngine(spawnEngine(executable, config, 1234), 1234);
  const diagnostic = "Engine failed: cannot initialize SQLite store: SQLite schema version mismatch (found 10, expected 11). Use a compatible engine or back up and upgrade the database.";
  proc.emit("exit", 2, null);
  proc.stderr.write(`${diagnostic}\nError: generic shutdown diagnostic\n`);
  proc.emit("close", 2, null);
  await assert.rejects(failed, { message: `引擎进程启动失败（code=2，signal=null）。\n\n${diagnostic}` });
});

test("an actual failed spawn reports ENOENT and leaves no process to terminate", { timeout: 3000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-missing-engine-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const spawned = spawnEngine(path.join(dir, "missing-executable"), path.join(dir, "engine-config.json"), 1234);
  await assert.rejects(waitEngine(spawned, 1234), { code: "ENOENT" });
  assert.equal(spawned.proc.pid, undefined);
  await terminate(spawned.proc);
});

test("managed services do not allocate Windows consoles and keep POSIX process groups", () => {
  const { calls } = interceptSpawn();
  spawnBackend(5678);
  assert.equal(calls[0]!.options.windowsHide, true);
  assert.deepEqual(calls[0]!.options.stdio, ["ignore", "pipe", "pipe", "ipc"]);
  assert.equal(calls[0]!.options.detached, process.platform !== "win32");
});


if (process.platform !== "win32") test("native POSIX shutdown releases the pipe held by a descendant that ignores SIGTERM", { timeout: 5000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-process-group-"));
  const fixture = path.join(dir, "anywhere-engine");
  fs.writeFileSync(fixture, [
    "#!/bin/sh", "trap 'exit 0' TERM", "(", "  trap '' TERM",
    "  printf 'Engine started: http://127.0.0.1:1234\\n'", "  exec /bin/sleep 30", ") &", "wait", "",
  ].join("\n"), { mode: 0o700 });
  const engine = spawnEngine(fixture, path.join(dir, "engine-config.json"), 1234);
  let closed = false;
  const pipeReleased = new Promise<void>(resolve => engine.proc.once("close", () => { closed = true; resolve(); }));
  t.after(async () => {
    if (!closed && engine.proc.pid !== undefined) {
      try { process.kill(-engine.proc.pid, "SIGKILL"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
      await pipeReleased;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await waitEngine(engine, 1234, t.signal);
  await terminate(engine.proc);
  assert.equal(engine.proc.exitCode, 0);
  await pipeReleased;
});

if (process.platform !== "win32") test("native POSIX engine stop lets the Local Device finish on stdin EOF", { timeout: 5000 }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "anywhere-engine-device-eof-"));
  const fixture = path.join(dir, "anywhere-engine");
  fs.writeFileSync(fixture, '#!/bin/sh\nexec "$ENGINE_FIXTURE_NODE" "$0.cjs" "$@"\n', { mode: 0o700 });
  fs.writeFileSync(`${fixture}.cjs`, `
    const { spawn } = require("node:child_process");
    if (process.argv[2] === "--fixture-device") {
      process.stdin.once("end", () => console.log("Local Device cleanup complete"));
      process.stdin.resume();
      console.log("Local Device ready");
    } else {
      const device = spawn(process.execPath, [__filename, "--fixture-device"], {
        stdio: ["pipe", "pipe", "inherit"],
      });
      process.once("SIGTERM", () => device.stdin.end());
      device.stdout.once("data", () => console.log("Engine started: http://127.0.0.1:1234"));
      device.stdout.on("data", chunk => process.stdout.write(chunk));
      device.once("close", (code, signal) => {
        console.log("Local Device exit: code=" + code + " signal=" + signal);
        process.exitCode = code === 0 && signal === null ? 0 : 2;
      });
    }
  `);
  const engine = spawnEngine(fixture, path.join(dir, "engine-config.json"), 1234, { ENGINE_FIXTURE_NODE: process.execPath });
  const closed = new Promise<void>(resolve => engine.proc.once("close", resolve));
  t.after(async () => {
    if (engine.proc.exitCode === null && engine.proc.signalCode === null && engine.proc.pid !== undefined) {
      try { process.kill(-engine.proc.pid, "SIGKILL"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    }
    await closed;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await waitEngine(engine, 1234, t.signal);
  await terminate(engine.proc);
  await closed;
  assert.equal(engine.proc.exitCode, 0, engine.recentOutput());
  assert.equal(engine.proc.signalCode, null);
  assert.match(engine.recentOutput(), /^Local Device cleanup complete$/m);
  assert.match(engine.recentOutput(), /^Local Device exit: code=0 signal=null$/m);
});

async function posixSignals(run: () => Promise<void>): Promise<void> {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "darwin" });
  try { await run(); }
  finally { Object.defineProperty(process, "platform", platform); }
}

test("POSIX engine stop is shared, signals the leader, and reclaims its group after exit", () => posixSignals(async () => {
  const { proc, signals } = interceptSpawn();
  const { proc: managed } = spawnEngine(executable, config, 1234);
  const stopping = terminate(managed, { sleep: () => new Promise<void>(() => {}) });
  assert.equal(terminate(managed), stopping);
  assert.deepEqual(signals, [[proc.pid, "SIGTERM"]]);
  Object.assign(proc, { exitCode: 0 });
  proc.emit("exit", 0, null);
  await stopping;
  assert.deepEqual(signals, [[proc.pid, "SIGTERM"], [-proc.pid, "SIGKILL"]]);
}));

test("POSIX engine without an exit acknowledgement is force-killed as a group and awaited", () => posixSignals(async () => {
  const { proc, signals } = interceptSpawn();
  const { proc: managed } = spawnEngine(executable, config, 1234);
  const stopping = terminate(managed, { sleep: async () => {} });
  let resolved = false;
  void stopping.then(() => { resolved = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(signals, [[proc.pid, "SIGTERM"], [-proc.pid, "SIGKILL"]]);
  assert.equal(resolved, false, "Sending signals is not an exit acknowledgement");
  Object.assign(proc, { signalCode: "SIGKILL" });
  proc.emit("exit", null, "SIGKILL");
  await stopping;
  assert.equal(proc.exitCode, null);
  assert.equal(proc.signalCode, "SIGKILL");
}));

test("Windows engine drains over inherited stdin before any forced tree termination", async () => {
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...platform, value: "win32" });
  try {
    const { proc, calls } = interceptSpawn();
    let control = "";
    proc.stdin.setEncoding("utf8").on("data", chunk => { control += chunk; });
    proc.stdin.on("end", () => {
      Object.assign(proc, { exitCode: 0 });
      proc.emit("exit", 0, null);
    });
    const { proc: managed } = spawnEngine(executable, config, 1234);
    assert.equal(calls[0]!.args.at(-1), "--parent-control");
    assert.equal(calls[0]!.options.detached, false);
    assert.deepEqual(calls[0]!.options.stdio, ["pipe", "pipe", "pipe"]);
    await terminate(managed, { sleep: () => new Promise<void>(() => {}) });
    assert.equal(control, "shutdown\n");
    assert.equal(calls.length, 1, "a confirmed graceful exit must not spawn taskkill");
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
});

test('Windows managed backend requests private IPC drain before any forced tree termination', async () => {
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  Object.defineProperty(process, 'platform', { ...platform, value:'win32' });
  try {
    const { proc, calls }=interceptSpawn();
    const messages:unknown[]=[];
    const managed=proc as unknown as ChildProcess;
    Object.assign(proc, {exitCode:null,signalCode:null,connected:true,send:(message:unknown,done:(error:Error|null)=>void)=>{
      messages.push(message);done(null);queueMicrotask(()=>{Object.assign(proc,{exitCode:0});proc.emit('exit',0,null);});return true;
    }});
    spawnBackend(5678);
    await terminate(managed,{sleep:()=>new Promise<void>(()=>{})});
    assert.deepEqual(messages,[{type:'anywhere:shutdown'}]);
    assert.equal(calls.length,1,'a confirmed graceful exit must not spawn taskkill');
  } finally { Object.defineProperty(process,'platform',platform); }
});

test("quit status accepts only the matching private IPC reply and cleans up on disconnect", async () => {
  let id = "";
  const proc = Object.assign(new EventEmitter(), { connected: true, send(request: { type: string; requestId: string }) {
    assert.equal(request.type, "anywhere:quit-status"); id = request.requestId;
  } });
  const backend = proc as unknown as ChildProcess;
  const first = readWorkingCount(backend);
  const reply = (requestId: string, working: unknown) => proc.emit("message", { type: "anywhere:quit-status-result", requestId, working });
  reply("unrelated-request", 0); reply(id, 2);
  assert.equal(await first, 2);
  const second = readWorkingCount(backend); reply(id, -1);
  assert.equal(await second, null);
  const third = readWorkingCount(backend); proc.emit("disconnect");
  assert.equal(await third, null);
  assert.deepEqual(proc.eventNames(), []);
  assert.equal(await readWorkingCount(undefined), null);
});
