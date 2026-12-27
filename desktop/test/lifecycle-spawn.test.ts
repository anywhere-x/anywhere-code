import assert from "node:assert/strict";
import childProcess, { type ChildProcess, type SpawnOptions } from "node:child_process";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, before, mock, test } from "node:test";
import { spawnBackend, prepareChildEnvironment, terminate, formatProcessFailure } from "../src/lifecycle";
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

test("managed services do not allocate Windows consoles and keep POSIX process groups", () => {
  const { calls } = interceptSpawn();
  spawnBackend(5678);
  assert.equal(calls[0]!.options.windowsHide, true);
  assert.deepEqual(calls[0]!.options.stdio, ["ignore", "pipe", "pipe", "ipc"]);
  assert.equal(calls[0]!.options.detached, process.platform !== "win32");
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

/** The exact text Node prints for a thrown error (the backend is a Node process), produced by really throwing it. */
function nodePrints(run: () => unknown): string {
  try { run(); return "did not throw"; }
  catch (error) { return `[startup failed] initialization did not finish: ${error}`; }
}

test("a Node backend startup failure shows the real error line, not Python exception names", () => {
  // Captured from Node itself for the common startup failures; each line ends with `<ErrorClass>: <message>`.
  const real = [
    nodePrints(() => JSON.parse("{bad")),
    nodePrints(() => (null as unknown as { foo: { bar: unknown } }).foo.bar),
    nodePrints(() => fs.readFileSync("/nonexistent-directory/x.json")),
  ];
  for (const line of real) {
    assert.match(line, /: (?:[A-Za-z]+)?Error: .+/, `fixture must be a real Node error line: ${line}`);
    const text = formatProcessFailure("backend", 1, null, `INFO: unrelated noise\n${line}\n    at Object.<anonymous> (x.js:1:1)\n`);
    assert.ok(text.startsWith("backend进程启动失败（code=1，signal=null）。"), text);
    assert.ok(text.includes(line.replace("[startup failed] initialization did not finish: ", "")), `the real cause must be shown: ${text}`);
    assert.ok(!text.includes("INFO: unrelated noise") && !text.includes("    at Object."), `noise must not crowd out the cause: ${text}`);
  }
});

test("an engine diagnostic that is not a JS error class is still extracted ahead of the generic tail", () => {
  const line = "Engine failed: cannot initialize SQLite store: SQLite schema version mismatch (found 3, expected 4). Use a compatible engine or back up and upgrade the database.";
  const text = formatProcessFailure("backend", 1, null, `INFO: Started server process\n${line}\n`);
  assert.ok(text.endsWith(line), text);
});

test("Python exception names are no longer treated as the backend's failure vocabulary", () => {
  // The backend is Node: it never prints Python's built-in exception classes, so such a line is ordinary
  // tail text and must not be promoted as "the exception".
  const python = "Traceback (most recent call last): OperationalError: unable to open database file";
  const text = formatProcessFailure("backend", 1, null, `${python}\n`);
  assert.ok(!text.includes("Traceback"), `a Python traceback is not surfaced as the cause: ${text}`);
});

test("without any exception line the recent log tail is shown so the dialog is never empty", () => {
  const text = formatProcessFailure("backend", 1, null, "[startup failed] initialization did not finish\nEADDRINUSE: port 9001 is already in use\n");
  assert.ok(text.includes("EADDRINUSE: port 9001 is already in use"), text);
  assert.equal(formatProcessFailure("backend", 1, null, "  \n\r\n"), "backend进程启动失败（code=1，signal=null）。");
});
