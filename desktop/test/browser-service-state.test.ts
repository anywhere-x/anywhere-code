import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { test, type TestContext } from "node:test";
import { startBrowserBridge, type BrowserBridge } from "../src/browser/bridge";
import {
  BROWSER_SERVICE_PORT_FILE, DEFAULT_BROWSER_BRIDGE_PORT,
  loadBrowserServiceState, savePreferredBridgePort,
} from "../src/browser/service-state";
import type { BrowserGuestManager } from "../src/browser/guest-manager";
import type { CredentialVault } from "../src/browser/credentials";

const host = {} as BrowserGuestManager;
const vault = {} as CredentialVault;
// Profiles can restart on the same port. Never carry pooled fetch sockets
// across the real servers' lifetimes, even between different test cases.
function fixtureHeaders(token: string) {
  return { Connection: "close", Authorization: `Bearer ${token}`, "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
}

// Keep the production preference requests observable while letting the OS
// assign each new fixture's listener directly, without probing/releasing a port.
// Persisted ephemeral ports pass through unchanged on restart.
function isolateDefaultPort(t: TestContext): number[] {
  const requestedPorts: number[] = [];
  const original = http.Server.prototype.listen;
  t.mock.method(http.Server.prototype, "listen", function (this: http.Server, ...args: unknown[]) {
    requestedPorts.push(args[0] as number);
    if (args[0] === DEFAULT_BROWSER_BRIDGE_PORT) args[0] = 0;
    return Reflect.apply(original, this, args);
  });
  return requestedPorts;
}

function profile(t: TestContext): string {
  const directory = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), "browser-state-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  return directory;
}
function mockWindows(t: TestContext, windowsStatFields = false): void {
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...descriptor, value: "win32" });
  t.after(() => Object.defineProperty(process, "platform", descriptor));
  if (windowsStatFields) {
    for (const method of ["lstatSync", "fstatSync"] as const) {
      const original = fs[method];
      t.mock.method(fs, method, (...args: unknown[]) => {
        const stat = Reflect.apply(original, fs, args) as fs.Stats;
        stat.mode = (stat.mode & ~0o777) | (stat.isDirectory() ? 0o777 : 0o666);
        stat.uid = (process.getuid?.() ?? 0) + 1;
        return stat;
      });
    }
  }
}

function start(t: TestContext, userDataDir: string): Promise<BrowserBridge> {
  return startBrowserBridge(host, vault, { userDataDir }).then((bridge) => {
    t.after(async () => { bridge.close(); await bridge.closed; });
    return bridge;
  });
}
async function listen(server: http.Server, port: number): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => { server.removeListener("error", reject); resolve(); });
  });
  return (server.address() as { port: number }).port;
}
async function close(server: http.Server): Promise<void> {
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
}

test("每次启动生成新的服务密钥；密钥永不落盘", async (t) => {
  isolateDefaultPort(t);
  const dir = profile(t);
  const first = await start(t, dir);
  const { token } = first;
  first.close();
  await first.closed;
  const second = await start(t, dir);
  assert.ok(second.token !== token, "the service secret must rotate on every launch");
  assert.match(second.token, /^[a-f0-9]{64}$/);
  // Old credentials die with the previous process: they must be rejected after rotation.
  const response = await fetch(`http://127.0.0.1:${second.port}/mcp`, {
    method: "POST", headers: fixtureHeaders(token),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(response.status, 401);
  await response.text();
  const probe = await fetch(`http://127.0.0.1:${second.port}/mcp`, {
    method: "POST", headers: fixtureHeaders(second.token),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(probe.status, 200);
  await probe.text();
  const persisted = fs.readdirSync(dir).filter(name => name.endsWith(".json"));
  assert.deepEqual(persisted, [BROWSER_SERVICE_PORT_FILE], "only the port preference may be persisted");
  const raw = fs.readFileSync(path.join(dir, BROWSER_SERVICE_PORT_FILE), "utf8");
  assert.ok(!raw.includes(first.token) && !raw.includes(second.token), "plaintext token must not be persisted");
  if (process.platform !== "win32") assert.equal(fs.statSync(path.join(dir, BROWSER_SERVICE_PORT_FILE)).mode & 0o777, 0o600);
  else assert.equal(fs.lstatSync(path.join(dir, BROWSER_SERVICE_PORT_FILE)).nlink, 1);
});

test("普通重启不重写相同端口，端口改变仍持久化", (t) => {
  const dir = profile(t);
  savePreferredBridgePort(dir, 9003);
  const file = path.join(dir, BROWSER_SERVICE_PORT_FILE);
  const before = fs.statSync(file);
  const sync = t.mock.method(fs, "fsyncSync");
  const rename = t.mock.method(fs, "renameSync");
  savePreferredBridgePort(dir, 9003);
  assert.equal(sync.mock.callCount(), 0);
  assert.equal(rename.mock.callCount(), 0);
  assert.equal(fs.statSync(file).ino, before.ino);
  savePreferredBridgePort(dir, 9004);
  assert.equal(loadBrowserServiceState(dir).port, 9004);
  assert.ok(sync.mock.callCount() > 0);
  assert.equal(rename.mock.callCount(), 1);
});

test("Windows合成0666文件0777目录及uid不会阻止保存和重开", (t) => {
  const dir = profile(t);
  mockWindows(t, true);
  const state = loadBrowserServiceState(dir);
  savePreferredBridgePort(dir, state.port);
  const restored = loadBrowserServiceState(dir);
  assert.equal(restored.port, state.port);
});

test("Windows不打开目录fsync，仍执行文件fsync和原子rename", (t) => {
  const dir = profile(t);
  mockWindows(t);
  const open = fs.openSync;
  t.mock.method(fs, "openSync", (...args: unknown[]) => {
    if (args[0] === dir) throw Object.assign(new Error("directory handles unsupported"), { code: "EPERM" });
    return Reflect.apply(open, fs, args);
  });
  const sync = t.mock.method(fs, "fsyncSync");
  const rename = t.mock.method(fs, "renameSync");
  const state = loadBrowserServiceState(dir);
  savePreferredBridgePort(dir, state.port);
  assert.equal(sync.mock.callCount(), 1);
  assert.equal(rename.mock.callCount(), 1);
});

test("Windows文件fsync失败仍明确失败并清理临时文件", (t) => {
  const dir = profile(t);
  mockWindows(t, true);
  t.mock.method(fs, "fsyncSync", () => { throw Object.assign(new Error("sync failed"), { code: "EIO" }); });
  loadBrowserServiceState(dir);
  assert.throws(() => savePreferredBridgePort(dir, 9003), { code: "EIO" });
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("POSIX目录句柄打开失败不会被忽略（纯平台边界）", (t) => {
  const dir = profile(t);
  const descriptor = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { ...descriptor, value: "darwin" });
  t.after(() => Object.defineProperty(process, "platform", descriptor));
  if (descriptor.value === "win32") {
    const lstat = fs.lstatSync;
    t.mock.method(fs, "lstatSync", (...args: unknown[]) => {
      const stat = Reflect.apply(lstat, fs, args) as fs.Stats;
      stat.mode = (stat.mode & ~0o777) | (stat.isDirectory() ? 0o700 : 0o600);
      return stat;
    });
  }
  const open = fs.openSync;
  t.mock.method(fs, "openSync", (...args: unknown[]) => {
    if (args[0] === dir) throw Object.assign(new Error("directory denied"), { code: "EPERM" });
    return Reflect.apply(open, fs, args);
  });
  loadBrowserServiceState(dir);
  assert.throws(() => savePreferredBridgePort(dir, 9003), { code: "EPERM" });
});

test("Windows仍拒绝向链接及多硬链接状态文件写入", (t) => {
  const dir = profile(t);
  loadBrowserServiceState(dir);
  savePreferredBridgePort(dir, DEFAULT_BROWSER_BRIDGE_PORT);
  mockWindows(t);
  const original = fs.lstatSync;
  let kind: "symlink" | "hardlink" | "directory" = "symlink";
  t.mock.method(fs, "lstatSync", (...args: unknown[]) => {
    const stat = Reflect.apply(original, fs, args) as fs.Stats;
    if (args[0] === path.join(dir, BROWSER_SERVICE_PORT_FILE)) {
      if (kind === "symlink") stat.isSymbolicLink = () => true;
      if (kind === "hardlink") stat.nlink = 2;
      if (kind === "directory") stat.isFile = () => false;
    }
    return stat;
  });
  for (kind of ["symlink", "hardlink", "directory"] as const) {
    // Loading is deliberately lenient: the port preference carries no secret, a tampered file
    // just falls back to the default port and never blocks startup.
    assert.equal(loadBrowserServiceState(dir).port, DEFAULT_BROWSER_BRIDGE_PORT);
    assert.throws(() => savePreferredBridgePort(dir, DEFAULT_BROWSER_BRIDGE_PORT), /普通文件/);
  }
});

test("同 profile 普通重启保留端口偏好；旧格式状态文件的端口仍被采纳", async (t) => {
  const requestedPorts = isolateDefaultPort(t);
  const dir = profile(t);
  // Simulate an upgraded profile carrying the legacy keychain-encrypted state file.
  const legacyFile = path.join(dir, "browser-service-state.json");
  const legacyState = { version: 1, port: 0, tokenEncB64: Buffer.from("legacy-encrypted-secret").toString("base64") };
  fs.writeFileSync(legacyFile, JSON.stringify(legacyState), { mode: 0o600 });
  const first = await start(t, dir);
  const { port } = first;
  first.close();
  await first.closed;
  const second = await start(t, dir);
  assert.equal(second.port, port);
  const probe = await fetch(`http://127.0.0.1:${port}/mcp`, {
    method: "POST", headers: fixtureHeaders(second.token),
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(probe.status, 200);
  const catalogue = await probe.json() as { result: { tools: Array<{ name: string }> } };
  assert.deepEqual(catalogue.result.tools.map((tool) => tool.name), ["use"]);
  second.close();
  await second.closed;
  // A valid legacy port must also work when no modern preference exists.
  fs.writeFileSync(legacyFile, JSON.stringify({ ...legacyState, port }), { mode: 0o600 });
  fs.unlinkSync(path.join(dir, BROWSER_SERVICE_PORT_FILE));
  assert.equal(loadBrowserServiceState(dir).port, port);
  const upgraded = await start(t, dir);
  assert.equal(upgraded.port, port);
  assert.deepEqual(requestedPorts, [DEFAULT_BROWSER_BRIDGE_PORT, port, port], "both restarts must bind the saved port without fallback");
});

test("默认9003冲突才分配随机端口，保存实际端口并跨重启优先复用", async (t) => {
  const blocker = http.createServer();
  const blockedPort = await listen(blocker, 0);
  t.after(async () => { if (blocker.listening) await close(blocker); });
  // Hold our own IPv4 socket throughout launch instead of relying on another
  // test/process to keep 9003 occupied after the blocker's EADDRINUSE.
  const requestedPorts: number[] = [];
  const original = http.Server.prototype.listen;
  t.mock.method(http.Server.prototype, "listen", function (this: http.Server, ...args: unknown[]) {
    requestedPorts.push(args[0] as number);
    assert.equal(args[1], "127.0.0.1");
    if (args[0] === DEFAULT_BROWSER_BRIDGE_PORT) args[0] = blockedPort;
    return Reflect.apply(original, this, args);
  });
  const dir = profile(t);
  const first = await start(t, dir);
  assert.deepEqual(requestedPorts, [DEFAULT_BROWSER_BRIDGE_PORT, 0]);
  assert.ok(blocker.listening, "the conflicting socket must stay reserved until launch completes");
  assert.notEqual(first.port, 9003);
  assert.notEqual(first.port, blockedPort);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, BROWSER_SERVICE_PORT_FILE), "utf8")).port, first.port);
  const port = first.port;
  first.close(); await first.closed;
  await close(blocker);
  const second = await start(t, dir);
  assert.deepEqual(requestedPorts, [DEFAULT_BROWSER_BRIDGE_PORT, 0, port]);
  assert.equal(second.port, port);
});

test("新profile首选9003；不同profile独立密钥", async (t) => {
  const requestedPorts = isolateDefaultPort(t);
  const first = await start(t, profile(t));
  assert.equal(requestedPorts[0], 9003);
  const second = await start(t, profile(t));
  assert.deepEqual(requestedPorts, [DEFAULT_BROWSER_BRIDGE_PORT, DEFAULT_BROWSER_BRIDGE_PORT]);
  assert.ok(first.token !== second.token, "profiles must not share a service secret");
  assert.notEqual(first.port, second.port);
});

test("已有首选端口冲突只变更端口，密钥本来就每次轮换", async (t) => {
  isolateDefaultPort(t);
  const dir = profile(t);
  const first = await start(t, dir);
  first.close(); await first.closed;
  const blocker = http.createServer();
  await listen(blocker, first.port);
  t.after(() => close(blocker));
  const second = await start(t, dir);
  assert.notEqual(second.port, first.port);
});

test("损坏的端口文件不影响启动，回退默认端口", (t) => {
  const dir = profile(t);
  const file = path.join(dir, BROWSER_SERVICE_PORT_FILE);
  for (const content of ["{bad", "null", JSON.stringify({ version: 1, port: 0 })]) {
    fs.writeFileSync(file, content, { mode: 0o600 });
    assert.equal(loadBrowserServiceState(dir).port, DEFAULT_BROWSER_BRIDGE_PORT);
    assert.match(loadBrowserServiceState(dir).token, /^[a-f0-9]{64}$/);
  }
});

test("拒绝不安全权限和symlink的写入；读取宽容回退", (t) => {
  const dir = profile(t);
  loadBrowserServiceState(dir);
  savePreferredBridgePort(dir, DEFAULT_BROWSER_BRIDGE_PORT);
  const file = path.join(dir, BROWSER_SERVICE_PORT_FILE);
  if (process.platform === "win32") {
    // The port contains no secret; Windows mode/uid are synthetic by contract.
    fs.chmodSync(file, 0o644);
    savePreferredBridgePort(dir, DEFAULT_BROWSER_BRIDGE_PORT);
    assert.equal(loadBrowserServiceState(dir).port, DEFAULT_BROWSER_BRIDGE_PORT);
  } else {
  fs.chmodSync(file, 0o644);
  assert.throws(() => savePreferredBridgePort(dir, DEFAULT_BROWSER_BRIDGE_PORT), /独占/);
  fs.chmodSync(file, 0o600);
  fs.chmodSync(dir, 0o500);
  assert.throws(() => loadBrowserServiceState(dir), /权限/);
  assert.throws(() => savePreferredBridgePort(dir, DEFAULT_BROWSER_BRIDGE_PORT), /权限/);
  fs.chmodSync(dir, 0o700);
  }
  const target = path.join(dir, "original");
  fs.renameSync(file, target);
  if (process.platform === "win32") fs.linkSync(target, file);
  else fs.symlinkSync(target, file);
  assert.throws(() => savePreferredBridgePort(dir, DEFAULT_BROWSER_BRIDGE_PORT), /链接/);
  const linked = path.join(profile(t), "profile-link");
  fs.symlinkSync(dir, linked, "junction");
  assert.throws(() => loadBrowserServiceState(linked), /链接/);
  assert.throws(() => savePreferredBridgePort(linked, DEFAULT_BROWSER_BRIDGE_PORT), /链接/);
});

test("持久化失败会释放已监听端口，不返回ready", async (t) => {
  const dir = profile(t);
  let boundPort = 0;
  const original = http.Server.prototype.listen;
  t.mock.method(http.Server.prototype, "listen", function (this: http.Server, ...args: unknown[]) {
    this.once("listening", () => { boundPort = (this.address() as { port: number }).port; });
    if (args[0] === DEFAULT_BROWSER_BRIDGE_PORT) args[0] = 0;
    return Reflect.apply(original, this, args);
  });
  t.mock.method(fs, "renameSync", () => { throw Object.assign(new Error("rename denied"), { code: "EACCES" }); });
  await assert.rejects(startBrowserBridge(host, vault, { userDataDir: dir }), { code: "EACCES" });
  assert.ok(boundPort > 0);
  const probe = http.createServer();
  await listen(probe, boundPort);
  await close(probe);
});

test("非EADDRINUSE监听错误直接失败，不fallback", async (t) => {
  let calls = 0;
  t.mock.method(http.Server.prototype, "listen", function (this: http.Server) {
    calls++;
    queueMicrotask(() => this.emit("error", Object.assign(new Error("denied"), { code: "EACCES" })));
    return this;
  });
  await assert.rejects(startBrowserBridge(host, vault, { userDataDir: profile(t) }), { code: "EACCES" });
  assert.equal(calls, 1);
});
