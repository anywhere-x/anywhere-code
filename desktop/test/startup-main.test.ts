import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import vm from "node:vm";

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

// Advance promise continuations only: no timer, real profile, process, socket or Electron runtime.
async function flushUntil(predicate: () => boolean, description: string): Promise<void> {
  for (let turn = 0; turn < 200; turn++) {
    if (predicate()) return;
    await Promise.resolve();
  }
  assert.ok(predicate(), `Microtasks did not reach: ${description}`);
}

function mainFixture(options: { deviceError?: Error; loadingError?: Error; bridgePending?: boolean; diagnosticPending?: boolean; storageError?: Error; trayError?: Error; secondaryInstance?: boolean; working?: number | null; confirm?: () => Promise<{ response: number }>; platform?: "darwin" | "win32" } = {}) {
  const calls: string[] = [];
  const windows: Array<{ options: any; window: FixtureWindow }> = [];
  const errors: unknown[][] = [];
  const dialogs: Array<{ title: string; message: string }> = [];
  const confirmations: Electron.MessageBoxOptions[] = [];
  // The backend's readiness is the one service start the shell waits for: it is what stands in for a
  // pending step whenever a case needs one.
  const shellReady = deferred<void>();
  const loadingReady = deferred<void>();
  const backendHealth = deferred<void>();
  const diagnosticReady = deferred<string>();
  if (!options.diagnosticPending) diagnosticReady.resolve("object");
  const bridgeClosed = deferred<void>();
  const ports = [39101];
  // Named for the host the fixture pretends to be, not the machine the test runs on.
  const deviceExecutable = path.join("/fixture", "engine", "bin", (options.platform ?? "darwin") === "win32" ? "anywhere-device.exe" : "anywhere-device");
  const backend = new EventEmitter();
  const terminated: unknown[] = [];
  let shellSignal: AbortSignal | undefined;
  let healthSignal: AbortSignal | undefined;
  let quits = 0;
  let prevented = 0;
  let bridgeCloses = 0;
  const bridge = {
    port: 39103,
    token: "fixture-only-token",
    close() { calls.push("bridge.close"); bridgeCloses++; },
    closed: bridgeClosed.promise,
  };
  const bridgeReady = deferred<typeof bridge>();
  if (!options.bridgePending) bridgeReady.resolve(bridge);

  const app = Object.assign(new EventEmitter(), {
    name: "startup-main-fixture",
    setAppUserModelId(id: string) { assert.equal(id, "com.anywhere.code"); calls.push("app.windows-identity"); },
    isPackaged: false,
    dock: { setIcon() {} },
    requestSingleInstanceLock: () => !options.secondaryInstance,
    whenReady: () => Promise.resolve(),
    getPath: (name: string) => path.join("/fixture", name),
    getVersion: () => "0.0.0-fixture",
    quit() { quits++; calls.push("app.quit"); },
    exit(code: number) { calls.push(`app.exit:${code}`); },
    relaunch() { calls.push("app.relaunch"); },
  });
  const ipcMain = Object.assign(new EventEmitter(), { handle() {} });
  type TrayMenu = Array<{ label?: string; click?: () => void }>;
  let tray: FixtureTray | undefined;
  class FixtureTray extends EventEmitter {
    menu: TrayMenu = [];
    constructor(_icon: unknown) {
      super();
      if (options.trayError) throw options.trayError;
      calls.push("tray.create");
      tray = this;
    }
    setToolTip(tooltip: string) { assert.equal(tooltip, "Anywhere"); }
    setContextMenu(menu: TrayMenu) { this.menu = menu; }
    destroy() { calls.push("tray.destroy"); }
  }
  type RequestHeaders = Record<string, string>;
  type HeaderInterceptor = (details: { url: string; webContentsId?: number; requestHeaders: RequestHeaders },
    reply: (result: { requestHeaders: RequestHeaders }) => void) => void;
  let headerInterceptor: HeaderInterceptor | undefined;
  let backendLoopbackToken: string | undefined;
  let sandboxAccountArgs: unknown[] | undefined;
  class FixtureWindow extends EventEmitter {
    closed = false;
    webContents = Object.assign(new EventEmitter(), {
      id: 1,
      session: { webRequest: { onBeforeSendHeaders(handler: HeaderInterceptor) { headerInterceptor = handler; } } },
      send() {},
      executeJavaScript: (_script: string) => {
        calls.push("preload.diagnostic");
        return diagnosticReady.promise;
      },
      openDevTools() {},
    });
    constructor(options: unknown) { super(); windows.push({ options, window: this }); calls.push("window.create"); }
    show() { calls.push("window.show"); }
    hide() { calls.push("window.hide"); }
    isMinimized() { return false; }
    isVisible() { return true; }
    focus() { calls.push("window.focus"); }
    loadFile(_file: string): Promise<void> {
      calls.push("window.loadFile");
      return options.loadingError ? Promise.reject(options.loadingError) : loadingReady.promise;
    }
    async loadURL(_url: string): Promise<void> { calls.push("window.loadURL"); }
    static fromWebContents() { return undefined; }
  }
  class GuestManager {
    constructor(_window: unknown) { calls.push("guests.create"); }
    startIdleSweep() { calls.push("guests.startIdleSweep"); }
    stopIdleSweep() { calls.push("guests.stopIdleSweep"); }
    async destroyAll() { calls.push("guests.destroyAll"); }
  }
  class Supervisor {
    constructor(options: { label: string }) {
      // The backend is the one service left to supervise: the shell starts no engine of its own.
      assert.equal(options.label, "backend");
      calls.push("supervisor.create");
    }
    watch(_proc: unknown) { calls.push("supervisor.watch"); }
    stop() { calls.push("supervisor.stop"); }
  }
  const noop = () => {};
  const storage = { get: () => null, close: () => { calls.push("storage.close"); } };
  // Exact module allowlist: an added main-process dependency must be consciously isolated here.
  const modules: Record<string, unknown> = {
    electron: {
      app, BrowserWindow: FixtureWindow, Tray: FixtureTray, ipcMain,
      clipboard: {}, ClipboardItem: class {},
      dialog: {
        showErrorBox(title: string, message: string) { dialogs.push({ title, message }); },
        showMessageBox: async (...args: any[]) => { confirmations.push(args.at(-1)); return options.confirm?.() ?? { response: 1 }; },
      },
      Menu: { buildFromTemplate: (menu: unknown) => menu, setApplicationMenu: noop },
      nativeTheme: {}, nativeImage: { createFromPath: () => ({ isEmpty: () => false }) }, shell: {},
    },
    "node:crypto": require("node:crypto"),
    "node:fs": { statSync: () => ({ isDirectory: () => true }) },
    "node:path": { ...path },
    "./ports": { randomFreePort: async () => {
      calls.push("port");
      return ports.shift()!;
    } },
    "./web-storage": {
      createWebStorage: () => storage,
      initializeWebStorage: () => {
        if (options.storageError) throw options.storageError;
        return "/fixture/web-storage.sqlite";
      },
      setupWebStorageIpc: (_ipc: unknown, owner: unknown) => assert.equal(owner, storage),
    },
    "./draft-media": { createDraftMedia: () => ({}), setupDraftMediaIpc: noop },
    "./profile": { configureDesktopProfile: noop, PRODUCT_NAME: "Anywhere" },
    "./windows-sandbox-account": { setupWindowsSandboxAccountIpc: (...args: unknown[]) => { sandboxAccountArgs = args; calls.push("sandbox-account.setup"); } },
    "./paths": {
      backendEntry: () => "/fixture/backend/dist/index.js",
      appIcon: () => "/fixture/app-icon.png",
      // The one executable the shell still names: the Device its Windows sandbox account commands run.
      resolveDeviceExecutable: async (isPackaged: boolean) => {
        assert.equal(isPackaged, false);
        calls.push("device.resolve");
        if (options.deviceError) throw options.deviceError;
        return deviceExecutable;
      },
    },
    "./lifecycle": {
      prepareChildEnvironment(signal: AbortSignal) {
        calls.push("shell.prepare"); shellSignal = signal;
        // Deliberately ignore abort: StartupGate.wait must cancel independently.
        return shellReady.promise;
      },
      spawnBackend(backendPort: number, env: Record<string, string>) {
        assert.equal(backendPort, 39101);
        assert.equal(env.ANYWHERE_PRODUCT_DATA_ROOT, path.join("/fixture", "userData"));
        assert.equal(env.ANYWHERE_LOCAL_DATA_ROOT, path.join("/fixture", "userData", "devices", "local"));
        // The shell hands the backend no engine: no address, no program, no launch mode.
        for (const retired of ["ANYWHERE_ENGINE_URL", "ANYWHERE_ENGINE_BIN", "ANYWHERE_DEVICE_BIN", "ANYWHERE_ENGINE_RUNTIME", "ANYWHERE_HOST_ENGINE"]) {
          assert.equal(Object.hasOwn(env, retired), false, retired);
        }
        assert.equal(env.ANYWHERE_TRANSPORT_KEY, undefined);
        assert.equal(env.ANYWHERE_MASTER_KEY, undefined);
        backendLoopbackToken = env.ANYWHERE_DESKTOP_LOOPBACK_TOKEN;
        calls.push("backend.spawn"); return { proc: backend };
      },
      DESKTOP_LOOPBACK_HEADER: "x-anywhere-desktop-loopback",
      // The one service start the shell waits for. Cases leave it pending to hold startup at that step.
      waitBackend: async (port: number, signal: AbortSignal, token?: string) => {
        assert.equal(port, 39101);
        assert.equal(token, backendLoopbackToken);
        calls.push("backend.health");
        healthSignal = signal;
        return backendHealth.promise;
      },
      rejectOnEarlyExit: () => new Promise<never>(() => {}),
      async terminate(proc: unknown) { terminated.push(proc); calls.push("terminate"); },
    },
    "./quit-status": { readWorkingCount: async () => { calls.push("quit.status"); return options.working === undefined ? 0 : options.working; } },
    "./loading-page": { resolveLoadingLocale: () => "zh-CN", resolveLoadingAppearance: () => ({ theme: "dark", backgroundColor: "#111111", symbolColor: "#eeeeee" }), writeLoadingPage: (_profile: string, owner: unknown) => { assert.equal(owner, storage); return "/fixture/loading.html"; } },
    "./navigation-guard": { installMainWindowGuards: noop, isExternalBrowserUrl: () => false },
    "./logger": { initFileLogging: noop },
    "./supervisor": { ChildSupervisor: Supervisor },
    "./browser/guest-manager": { BrowserGuestManager: GuestManager },
    "./browser/navigableUrl": { localHtmlTarget: () => undefined },
    "./browser/webview-guest-security": { installWebviewGuestHooks: noop },
    "./browser/bridge": { startBrowserBridge: () => { calls.push("bridge.start"); return bridgeReady.promise; } },
    "./browser/ipc": { setupBrowserIpc: noop },
    "./browser/credentials": { createCredentialVault: () => ({}), performAutofill: noop, setupCredentialIpc: noop },
    "./browser/chrome-import": { importChromePasswords: noop },
    "./browser/permissions": { installPermissionHandlers: noop },
    "./notify": { setupDesktopNotify: noop },
    "./startup-gate": require("../src/startup-gate"),
    "./startup-timings": require("../src/startup-timings"),
  };
  // This resolves to dist-test/src/main.js after tsc, never to a copied orchestration model.
  const filename = require.resolve("../src/main");
  const context = vm.createContext({
    exports: {}, __filename: filename, __dirname: path.dirname(filename),
    Error, Buffer, Blob, URL,
    process: { platform: options.platform ?? "darwin", env: {}, on: noop },
    console: { log: noop, warn: noop, error: (...args: unknown[]) => errors.push(args) },
    require(id: string) {
      assert.ok(Object.hasOwn(modules, id), `Unstubbed main dependency: ${id}`);
      return modules[id];
    },
  });
  new vm.Script(fs.readFileSync(filename, "utf8"), { filename }).runInContext(context);
  const startupTask = vm.runInContext("startupTask", context) as Promise<void>;
  function emitQuitEvent(name: "before-quit" | "will-quit"): number {
    const previous = prevented;
    app.emit(name, { preventDefault() { prevented++; } });
    return prevented - previous;
  }
  // Electron attempts normal window closure between before-quit and will-quit.
  async function closeForQuit(window: FixtureWindow) {
    const previous = quits;
    const attempt = () => {
      assert.equal(emitQuitEvent("before-quit"), 0);
      let veto = false;
      window.emit("close", { preventDefault() { veto = true; } });
      return veto;
    };
    if (attempt()) {
      await flushUntil(() => quits > previous, "quit accepted");
      assert.equal(attempt(), false, "accepted quit must pass to beforeunload");
    }
  }
  async function requestQuit() {
    const open = windows.filter(({ window }) => !window.closed);
    if (!open.length) assert.equal(emitQuitEvent("before-quit"), 0);
    for (const { window } of open) {
      await closeForQuit(window);
      window.closed = true;
      window.emit("closed");
    }
    return emitQuitEvent("will-quit");
  }
  function shutdownTask(): Promise<void> {
    const pending = vm.runInContext("shutdownPromise", context) as Promise<void> | null;
    assert.ok(pending, "main must start shutdown itself");
    return pending;
  }
  function assertNoServices() {
    assert.ok(!calls.includes("backend.spawn"));
    assert.ok(!calls.includes("window.loadURL"));
  }
  async function finishShutdown() {
    bridgeClosed.resolve();
    await shutdownTask();
    // Flush will-quit's finally callback, if that event initiated/joined cleanup.
    await Promise.resolve();
  }
  return {
    get headerInterceptor() { return headerInterceptor; },
    get backendLoopbackToken() { return backendLoopbackToken; },
    calls, windows, errors, dialogs, confirmations, shellReady, loadingReady, backendHealth, diagnosticReady, bridgeReady, bridgeClosed,
    bridge, backend, terminated, startupTask, requestQuit, closeForQuit, emitQuitEvent, shutdownTask, finishShutdown, assertNoServices,
    get sandboxAccountArgs() { return sandboxAccountArgs; },
    activate() { app.emit("activate"); },
    openAnotherInstance() { app.emit("second-instance"); },
    get shellSignal() { return shellSignal; },
    get healthSignal() { return healthSignal; },
    get quits() { return quits; },
    get tray() { return tray; },
    get bridgeCloses() { return bridgeCloses; },
  };
}

test("Windows secondary launch exits before starting its own runtime", async () => {
  const f = mainFixture({ platform: "win32", secondaryInstance: true });
  f.shellReady.resolve();
  f.loadingReady.resolve();
  await f.startupTask;
  assert.equal(f.calls.filter(call => call === "app.exit:0").length, 1);
  f.assertNoServices();
  assert.equal(f.windows.length, 0);
  assert.equal(f.dialogs.length, 0);
});

test("真实 main：Windows 设备可执行文件解析失败不启动后端", async () => {
  const error = new Error("fixture device could not be resolved");
  const f = mainFixture({ platform: "win32", deviceError: error });
  f.shellReady.resolve();
  f.loadingReady.resolve();
  await flushUntil(() => f.dialogs.length === 1, "device resolution failure dialog");
  assert.ok(f.calls.includes("device.resolve"));
  assert.equal(f.dialogs[0].message, error.message);
  await f.startupTask;
  f.assertNoServices();
  await f.finishShutdown();
});

test("真实 main：存储初始化失败进入统一错误处理且不启动服务", async () => {
  const error = new Error("fixture storage import failed");
  const f = mainFixture({ storageError: error });
  await flushUntil(() => f.dialogs.length === 1, "storage failure dialog");
  assert.equal(f.dialogs[0].message, error.message);
  await f.startupTask;
  f.assertNoServices();
  assert.ok(!f.calls.includes("window.create"));
  await f.finishShutdown();
});

test("真实 main：退出取消未返回的 shell，迟到完成后不启动服务或导航", async () => {
  const f = mainFixture();
  await flushUntil(() => f.calls.includes("bridge.start"), "startup reached the shell wait");
  assert.equal(await f.requestQuit(), 1);
  assert.equal(f.shellSignal?.aborted, true);
  // The shell stub ignores abort. Waiting for the shell must still cancel before it resolves.
  await flushUntil(() => f.bridgeCloses === 1, "cleanup before shell completion");
  f.assertNoServices();
  assert.equal(f.quits, 0, "quit must await bridge.closed");
  f.shellReady.resolve();
  await f.startupTask;
  f.assertNoServices();
  await f.finishShutdown();
  assert.equal(f.quits, 1);
  assert.equal(f.dialogs.length, 0);
  assert.equal(await f.requestQuit(), 0, "finished shutdown must allow the final quit");
  assert.equal(f.bridgeCloses, 1);
});

test("真实 main：loadFile 立即失败保留原始错误，不等待永不完成的 health", async () => {
  const original = new Error("fixture loading page failed immediately");
  const f = mainFixture({ loadingError: original });
  f.shellReady.resolve();
  await flushUntil(() => f.dialogs.length === 1, "original loading failure dialog");
  assert.equal(f.dialogs[0].message, original.message);
  assert.equal(f.shellSignal?.reason, original);
  assert.ok(f.errors.some((args) => args.includes(original.message)));
  assert.ok(!f.calls.includes("backend.spawn"));
  assert.ok(!f.calls.includes("window.loadURL"));
  // Neither backendHealth nor any timeout is released by this test.
  await flushUntil(() => f.bridgeCloses === 1, "immediate failure cleanup");
  await f.startupTask;
  await f.finishShutdown();
  assert.equal(f.calls.filter((call) => call === "guests.destroyAll").length, 1);
  assert.equal(f.calls.filter((call) => call === "guests.stopIdleSweep").length, 1);
});

test("真实 main：后端 health pending 时 loadFile 失败会终止后端，首因不被取消覆盖", async () => {
  const f = mainFixture();
  f.shellReady.resolve();
  await flushUntil(() => f.calls.includes("backend.health"), "backend acquired and health pending");
  const original = new Error("fixture delayed loading page failure");
  f.loadingReady.reject(original);
  await flushUntil(() => f.dialogs.length === 1 && f.terminated.includes(f.backend), "loading failure terminates backend");
  assert.equal(f.dialogs[0].message, original.message);
  assert.equal(f.healthSignal?.aborted, true);
  assert.equal(f.healthSignal?.reason, original);
  assert.equal(f.terminated.filter((proc) => proc === f.backend).length, 1);
  // The backend was started and is what is being waited for; the failure stops startup going further.
  assert.equal(f.calls.filter((call) => call === "backend.spawn").length, 1);
  assert.ok(!f.calls.includes("window.loadURL"));
  assert.ok(!f.calls.includes("supervisor.create"));
  await f.startupTask;
  await f.finishShutdown();
  assert.equal(f.bridgeCloses, 1);
  assert.equal(f.dialogs.length, 1);
});

test("真实 main：退出等待 pending bridge 获取，迟到 bridge 关闭完成后才准许退出", async () => {
  const f = mainFixture({ bridgePending: true });
  f.shellReady.resolve();
  f.loadingReady.resolve();
  await flushUntil(() => f.calls.includes("bridge.start"), "pending bridge acquisition");
  assert.equal(await f.requestQuit(), 1);
  let shutdownFinished = false;
  void f.shutdownTask().then(() => { shutdownFinished = true; });
  await Promise.resolve();
  assert.equal(shutdownFinished, false);
  assert.equal(f.bridgeCloses, 0);
  assert.equal(f.quits, 0);
  f.assertNoServices();
  f.bridgeReady.resolve(f.bridge);
  await flushUntil(() => f.bridgeCloses === 1, "late acquired bridge closed");
  assert.equal(shutdownFinished, false, "close alone must not bypass bridge.closed");
  assert.equal(f.quits, 0);
  f.assertNoServices();
  await f.finishShutdown();
  assert.equal(shutdownFinished, true);
  assert.equal(f.quits, 1);
  assert.equal(f.dialogs.length, 0);
  assert.equal(f.calls.filter((call) => call === "guests.destroyAll").length, 1);
  assert.equal(f.calls.filter((call) => call === "guests.stopIdleSweep").length, 1);
  assert.equal(await f.requestQuit(), 0);
  assert.equal(f.bridgeCloses, 1);
});

test("真实 main：产品页已加载但 preload 诊断 pending 时退出，无需等待诊断", async () => {
  const f = mainFixture({ diagnosticPending: true });
  f.shellReady.resolve();
  f.loadingReady.resolve();
  f.backendHealth.resolve();
  await flushUntil(() => f.calls.includes("preload.diagnostic"), "product loaded and preload diagnostic pending");
  assert.equal(f.calls.filter((call) => call === "window.loadURL").length, 1);
  assert.equal(f.calls.filter((call) => call === "supervisor.watch").length, 1);
  assert.equal(await f.requestQuit(), 1);
  // executeJavaScript deliberately ignores abort and remains pending throughout shutdown.
  await flushUntil(() => f.bridgeCloses === 1, "cleanup without diagnostic completion");
  await f.startupTask;
  assert.equal(f.terminated.filter((proc) => proc === f.backend).length, 1);
  assert.equal(f.calls.filter((call) => call === "supervisor.stop").length, 1);
  assert.equal(f.quits, 1);
  await f.finishShutdown();
  assert.equal(f.quits, 2);
  assert.equal(f.dialogs.length, 0);
  assert.equal(await f.requestQuit(), 0);
  assert.equal(f.bridgeCloses, 1);
});

test("真实 main：壳只为后端选一个端口，不启动也不重启引擎", async () => {
  const f = mainFixture();
  f.shellReady.resolve();
  f.loadingReady.resolve();
  f.backendHealth.resolve();
  await f.startupTask;
  f.openAnotherInstance();
  assert.equal(f.calls.filter(call => call === "window.focus").length, 1);
  // One port, for the backend. The engine is the backend's own child and picks its own; the shell
  // never resolves, starts, waits for or supervises one.
  assert.equal(f.calls.filter(call => call === "port").length, 1);
  assert.equal(f.calls.filter(call => call === "backend.spawn").length, 1);
  assert.equal(f.calls.filter(call => call === "backend.health").length, 1);
  assert.equal(f.calls.filter(call => call === "supervisor.create").length, 1);
  assert.equal(f.calls.some(call => call.startsWith("engine.")), false);
  // This fixture's host is not Windows, so the shell names no Device at all: nothing asks it for a program.
  assert.equal(f.calls.includes("device.resolve"), false);
  assert.equal(await f.requestQuit(), 1);
  assert.ok(f.healthSignal?.aborted);
  await f.finishShutdown();
  assert.deepEqual(f.terminated, [f.backend]);
  assert.equal(f.dialogs.length, 0);
});

test("真实 main：loadFile 先失败 A，bridge 随后失败 B，错误框和取消首因均保留 A", async () => {
  const f = mainFixture({ bridgePending: true });
  f.shellReady.resolve();
  await flushUntil(() => f.calls.includes("bridge.start"), "bridge acquisition pending before first failure");
  const first = new Error("fixture first failure A: loading page");
  const second = new Error("fixture later failure B: browser bridge");
  f.loadingReady.reject(first);
  await flushUntil(() => f.shellSignal?.aborted === true, "loading failure becomes gate first cause");
  assert.equal(f.shellSignal?.reason, first);
  assert.equal(f.dialogs.length, 0, "pending resource acquisition must settle before startup catch");
  f.bridgeReady.reject(second);
  await flushUntil(() => f.dialogs.length === 1, "first cause shown after bridge rejection");
  assert.equal(f.dialogs[0].message, first.message);
  assert.equal(f.shellSignal?.reason, first);
  assert.ok(f.errors.some((args) => args.includes(first.message)));
  assert.ok(!f.errors.some((args) => args.includes(second.message)));
  f.assertNoServices();
  await f.startupTask;
  await f.finishShutdown();
  assert.equal(f.bridgeCloses, 0, "rejected bridge acquisition owns no bridge handle");
  assert.equal(f.calls.filter((call) => call === "guests.destroyAll").length, 1);
  assert.equal(f.dialogs.length, 1);
});

test("Windows first frame has themed native buttons before it is shown", async () => {
  const f = mainFixture({ platform: "win32" });
  await flushUntil(() => f.windows.length > 0, "window created");
  const { options, window } = f.windows[0]!;
  assert.equal(options.show, false);
  // The palette comes from the same source the splash uses (the fixture's stand-in answers a recognisable pair), so
  // the first frame and the splash cannot disagree; the caption buttons take the frame's own colours.
  const palette = { backgroundColor: "#111111", symbolColor: "#eeeeee" };
  assert.deepEqual({ backgroundColor: options.backgroundColor, symbolColor: options.titleBarOverlay.symbolColor }, palette);
  assert.equal(options.titleBarOverlay.color, options.backgroundColor, "the caption strip is painted in the frame's own surface colour");
  assert.ok(Number.isInteger(options.titleBarOverlay.height) && options.titleBarOverlay.height > 0, "the caption overlay reserves a strip for the native buttons");
  assert.ok(!f.calls.includes("window.show"));
  window.emit("ready-to-show");
  assert.ok(f.calls.includes("window.show"));
  await f.requestQuit();
  await f.startupTask;
  await f.finishShutdown();
});


test("Windows close hides without stopping the runtime; tray and relaunch restore it; explicit Quit tears down", async () => {
  const f = mainFixture({ platform: "win32" });
  f.shellReady.resolve();
  f.loadingReady.resolve();
  f.backendHealth.resolve();
  await f.startupTask;
  const window = f.windows[0]!.window;
  const tray = f.tray!;
  assert.ok(tray);
  // The one program the shell still names on Windows is the Device for the sandbox account commands.
  // It is handed over as a path, and nothing about an engine is.
  assert.equal(f.calls.filter(call => call === "device.resolve").length, 1);
  assert.equal(f.sandboxAccountArgs?.[3], path.join("/fixture", "engine", "bin", "anywhere-device.exe"));
  assert.equal(f.calls.some(call => call.startsWith("engine.")), false);
  let closePrevented = 0;
  const close = () => window.emit("close", { preventDefault() { closePrevented++; } });
  close();
  assert.equal(closePrevented, 1);
  assert.equal(f.calls.filter(call => call === "window.hide").length, 1);
  assert.equal(f.quits, 0);
  assert.deepEqual(f.terminated, []);
  tray.emit("click");
  tray.menu.find(item => item.label === "打开 Anywhere")?.click?.();
  f.openAnotherInstance();
  assert.equal(f.calls.filter(call => call === "window.focus").length, 3);
  assert.equal(f.calls.filter(call => call === "window.show").length, 3);
  assert.equal(f.calls.filter(call => call === "backend.spawn").length, 1);
  const quit = tray.menu.find(item => item.label === "退出 Anywhere");
  assert.ok(quit?.click);
  quit.click();
  assert.equal(f.quits, 1);
  // The fixture app doesn't emit Electron's lifecycle events on quit().
  assert.equal(await f.requestQuit(), 1);
  await f.finishShutdown();
  assert.deepEqual(f.terminated, [f.backend]);
  assert.equal(f.calls.filter(call => call === "tray.destroy").length, 1);
});

test("Windows desktop authenticates only its own product requests", async () => {
  const f = mainFixture({ platform: "win32" });
  f.shellReady.resolve();
  f.loadingReady.resolve();
  await flushUntil(() => f.calls.includes("backend.health"), "backend startup");
  f.backendHealth.resolve();
  const token = f.backendLoopbackToken;
  assert.match(token ?? "", /^[0-9a-f]{64}$/);
  const header = "x-anywhere-desktop-loopback";
  const request = (url: string, webContentsId: number) => {
    let headers: Record<string, string> | undefined;
    f.headerInterceptor!({ url, webContentsId, requestHeaders: { [header.toUpperCase()]: "foreign" } },
      result => { headers = result.requestHeaders; });
    return headers;
  };
  assert.deepEqual(request("http://127.0.0.1:39101/api/health", 1), { [header]: token });
  assert.deepEqual(request("http://127.0.0.1:39101/api/health", 2), {});
  // Another loopback port is another origin, whoever listens on it: the engine the backend starts,
  // or anything else. The token is for the product origin alone.
  assert.deepEqual(request("http://127.0.0.1:39102/api/health", 1), {});
  assert.deepEqual(request("https://example.com/", 1), {});
  assert.equal(await f.requestQuit(), 1);
  await f.startupTask;
  await f.finishShutdown();
});

test("Windows does not hide the only window when the tray cannot be created", async () => {
  const f = mainFixture({ platform: "win32", trayError: new Error("fixture shell failure") });
  await flushUntil(() => f.calls.includes("guests.create"), "window creation");
  await flushUntil(() => f.calls.includes("bridge.start"), "window handlers attached");
  assert.equal(f.tray, undefined);
  f.windows[0]!.window.emit("close", { preventDefault() { assert.fail("No restore route"); } });
  assert.equal(await f.requestQuit(), 1);
  await f.startupTask;
  await f.finishShutdown();
});

test("真实 main：窗口可以因未保存内容阻止退出；成功关闭之后才停服务", async () => {
  const f = mainFixture();
  f.shellReady.resolve(); f.loadingReady.resolve(); f.backendHealth.resolve();
  await f.startupTask;
  const { window } = f.windows[0]!;
  await f.closeForQuit(window);
  window.webContents.emit("will-prevent-unload", { preventDefault() { assert.fail("respect unsaved edits"); } });
  assert.equal(f.shellSignal?.aborted, false);
  assert.deepEqual(f.terminated, []);
  let hidden = false;
  window.emit("close", { preventDefault() { hidden = true; } });
  assert.ok(hidden && f.calls.includes("window.hide"), "ordinary macOS close still hides after a veto");
  f.activate();
  assert.equal(f.calls.at(-1), "window.focus");

  assert.equal(await f.requestQuit(), 1);
  const eventsAfterClose = f.calls.length;
  f.activate(); f.openAnotherInstance();
  assert.equal(f.calls.length, eventsAfterClose, "cannot reopen a closed window during cleanup");
  await flushUntil(() => f.bridgeCloses === 1, "both services stopped; bridge close pending");
  assert.deepEqual(f.terminated, [f.backend]);
  assert.equal(await f.requestQuit(), 1, "repeated quit cannot bypass cleanup");
  assert.equal(f.quits, 2);
  await f.finishShutdown();
  assert.equal(f.quits, 3, "only one final quit after two accepted close attempts");
});

for (const platform of ["darwin", "win32"] as const) {
  test(`${platform}: quit with active work asks once and cancelling keeps services running`, async () => {
    const decision = deferred<{ response: number }>();
    const f = mainFixture({ platform, working: 2, confirm: () => decision.promise });
    f.shellReady.resolve(); f.loadingReady.resolve(); f.backendHealth.resolve(); await f.startupTask;
    const win = f.windows[0]!.window;
    const close = () => {
      f.emitQuitEvent("before-quit");
      let prevented = false;
      win.emit("close", { preventDefault() { prevented = true; } });
      assert.ok(prevented);
    };
    close(); close();
    await flushUntil(() => f.confirmations.length > 0, "quit confirmation");
    assert.deepEqual(Array.from(f.confirmations[0].buttons!), ["暂不退出", "仍然退出"]);
    assert.equal(f.confirmations[0].message, "本机还有 2 个会话正在工作，仍要退出吗？");
    assert.equal(f.confirmations[0].detail, "下次打开 Anywhere 时，未超过运行时限的任务会自动继续。");
    assert.equal(f.confirmations[0].defaultId, 0);
    assert.equal(f.confirmations[0].cancelId, 0);
    decision.resolve({ response: 0 });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.calls.filter(c => c === "quit.status").length, 1);
    assert.equal(f.quits, 0); assert.deepEqual(f.terminated, []);
    assert.equal(f.healthSignal?.aborted, false);
  });
}

test("unknown status never passes as idle; explicit confirmation still takes the normal close path", async () => {
  const f = mainFixture({ working: null });
  f.shellReady.resolve(); f.loadingReady.resolve(); f.backendHealth.resolve(); await f.startupTask;
  assert.equal(await f.requestQuit(), 1);
  assert.equal(f.confirmations.length, 1);
  assert.match(f.confirmations[0].message, /无法确认/);
  await f.finishShutdown();
  assert.deepEqual(f.terminated, [f.backend]);
});
