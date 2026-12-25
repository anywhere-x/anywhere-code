import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { test } from "node:test";
import { captureShellEnvironment } from "../src/shell-environment";
import { StartupTimings } from "../src/startup-timings";

test("登录shell等待期间主线程可继续，退出后保留完整环境值", async (t) => {
  let finish!: (error: Error | null, stdout: string) => void;
  t.mock.method(childProcess, "execFile", (...args: unknown[]) => {
    assert.deepEqual(args.slice(0, 2), ["/bin/zsh", ["-l", "-c", "env"]]);
    assert.equal((args[2] as { timeout: number }).timeout, 5000);
    finish = args[3] as typeof finish;
    return {};
  });
  let completed = false;
  const pending = captureShellEnvironment("darwin").then((env) => { completed = true; return env; });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(completed, false);
  finish(null, "PATH=/shell/bin\nHTTPS_PROXY=http://proxy/?a=b\ninvalid line\n");
  assert.deepEqual(await pending, { PATH: "/shell/bin", HTTPS_PROXY: "http://proxy/?a=b" });
});

test("shell失败回退到进程环境，不采用不完整输出；非macOS不启动shell", async (t) => {
  const exec = t.mock.method(childProcess, "execFile", (...args: unknown[]) => {
    (args[3] as (error: Error, stdout: string) => void)(new Error("timeout"), "PATH=partial");
    return {};
  });
  assert.deepEqual(await captureShellEnvironment("darwin"), {});
  assert.deepEqual(await captureShellEnvironment("win32"), {});
  assert.equal(exec.mock.callCount(), 1);
});

test("计时器使用启动后安装的文件日志接收器", async (t) => {
  const timings = new StartupTimings();
  const log = t.mock.method(console, "log", () => {});
  await timings.measure("loading_page", () => undefined);
  assert.equal(log.mock.callCount(), 2);
});

test("并行启动阶段独立计时，失败不输出错误中的秘密", async () => {
  let now = 0;
  const lines: string[] = [];
  const timings = new StartupTimings(() => now, (line) => lines.push(line));
  let finish!: () => void;
  const loading = timings.measure("loading_page", () => new Promise<void>((resolve) => { finish = resolve; }));
  now = 12;
  await timings.measure("engine_spawn", () => "started");
  now = 30;
  finish();
  await loading;
  const error = new Error("private-key-must-not-be-logged");
  await assert.rejects(timings.measure("engine_health", () => { now = 35; throw error; }), error);
  const events = lines.map((line) => JSON.parse(line.slice("[startup] ".length)));
  assert.ok(events.some((event) => event.phase === "loading_page" && event.duration_ms === 30));
  assert.ok(events.some((event) => event.phase === "engine_spawn" && event.elapsed_ms === 12));
  assert.ok(events.some((event) => event.phase === "engine_health" && event.status === "failed" && event.duration_ms === 5));
  assert.ok(!lines.join("\n").includes(error.message));
});
