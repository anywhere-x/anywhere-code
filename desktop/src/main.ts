import {
  app,
  BrowserWindow,
  clipboard,
  ClipboardItem,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  nativeImage,
  shell,
  Tray,
} from "electron";
import { createRequire } from "node:module";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ChildProcess } from "node:child_process";
import { randomFreePort } from "./ports";
import { writeEngineConfig } from "./desktop-config";
import { createWebStorage, initializeWebStorage, setupWebStorageIpc } from "./web-storage";
import { createDraftMedia, setupDraftMediaIpc } from "./draft-media";
import { configureDesktopProfile, PRODUCT_NAME } from "./profile";
import { appIcon, backendEntry, resolveEngineExecutable } from "./paths";
import { setupWindowsSandboxAccountIpc } from "./windows-sandbox-account";
import {
  spawnEngine,
  spawnBackend,
  waitEngine,
  waitBackend,
  DESKTOP_LOOPBACK_HEADER,
  rejectOnEarlyExit,
  prepareChildEnvironment,
  terminate,
} from "./lifecycle";
import { readWorkingCount } from "./quit-status";
import { writeLoadingPage, resolveLoadingAppearance, resolveLoadingLocale } from "./loading-page";
import { installMainWindowGuards, isExternalBrowserUrl } from "./navigation-guard";
import { initFileLogging } from "./logger";
import { ChildSupervisor } from "./supervisor";
import { BrowserGuestManager } from "./browser/guest-manager";
import { localHtmlTarget } from "./browser/navigableUrl";
import { installWebviewGuestHooks } from "./browser/webview-guest-security";
import { startBrowserBridge, type BrowserBridge } from "./browser/bridge";
import { setupBrowserIpc } from "./browser/ipc";
import {
  createCredentialVault,
  performAutofill,
  setupCredentialIpc,
} from "./browser/credentials";
import { importChromePasswords } from "./browser/chrome-import";
import { installPermissionHandlers } from "./browser/permissions";
import { setupDesktopNotify } from "./notify";
import { StartupTimings } from "./startup-timings";
import { StartupCancelledError, StartupGate } from "./startup-gate";

const startupTimings = new StartupTimings();
const startupGate = new StartupGate();
let startupStarted = false;

/**
 * Anywhere desktop app entry point.
 *
 * Startup sequence: allocate random ports -> the host generates the engine config from the current
 * deployment fields (userData) -> always spawn this app's own engine (never reuse an external
 * instance) -> wait until ready -> spawn the product backend -> wait until ready -> loadURL(the
 * backend, which serves the built frontend dist in production mode).
 * On exit, SIGTERM both child processes (the engine holds a SQLite flock and must release it).
 *
 * When the engine/backend exits immediately, the real captured child output goes into the error
 * dialog — never a guessed cause.
 */

let engineProc: ChildProcess | undefined;
let backendProc: ChildProcess | undefined;
// Runtime supervision: an unexpected exit after the engine/backend is ready -> backoff restart; when retries are exhausted a restart / quit dialog appears.
let engineSupervisor: ChildSupervisor | undefined;
let backendSupervisor: ChildSupervisor | undefined;
let mainWindow: BrowserWindow | null = null;
let windowsTray: Tray | undefined;
let desktopStorage: ReturnType<typeof createWebStorage> | undefined;
// Built-in browser (desktop mode only): GuestManager is the sole owner of pages, CDP and lifecycle.
let browserGuestManager: BrowserGuestManager | undefined;
let browserBridge: BrowserBridge | undefined;

// Source uses ~/.anywhere-code-dev; packaged App uses ~/.anywhere-code unless explicitly isolated.
configureDesktopProfile(app);

// The lock request notifies the existing window. A secondary process owns no services to drain.
const isPrimaryInstance = app.requestSingleInstanceLock();
if (!isPrimaryInstance) app.exit(0);

/**
 * Minimal application menu in Chinese (replacing Electron's default English menu).
 * macOS cannot remove the menu bar entirely; keeping the "Edit" role is a hard requirement — the
 * system shortcuts Cmd+C/V/X/A work through menu roles, so dropping it breaks copy/paste in inputs.
 */
function setupApplicationMenu(): void {
  const template: Electron.MenuItemConstructorOptions[] = [
    {
      id: "file",
      label: process.platform === "win32" ? "文件" : PRODUCT_NAME,
      submenu: [
        // No role:about — the macOS key-equivalent path would misfire it (users reported Ctrl popping
        // the Electron version panel); when an about page is needed, draw it with a custom menu item.
        { type: "separator" },
        { role: "hide", label: `隐藏 ${PRODUCT_NAME}` },
        { role: "hideOthers", label: "隐藏其他" },
        { role: "unhide", label: "全部显示" },
        { type: "separator" },
        { role: "quit", label: `退出 ${PRODUCT_NAME}` },
      ],
    },
    {
      id: "edit",
      label: "编辑",
      submenu: [
        { role: "undo", label: "撤销" },
        { role: "redo", label: "重做" },
        { type: "separator" },
        { role: "cut", label: "剪切" },
        { role: "copy", label: "复制" },
        { role: "paste", label: "粘贴" },
        { role: "selectAll", label: "全选" },
      ],
    },
    {
      id: "window",
      label: "窗口",
      submenu: [
        { role: "minimize", label: "最小化" },
        { role: "zoom", label: "缩放" },
        { type: "separator" },
        { role: "close", label: "关闭窗口" },
      ],
    },
  ];
  if (process.platform === "win32") {
    template[0]!.submenu = [{ role: "close", label: "关闭窗口" }, { type: "separator" }, { role: "quit", label: `退出 ${PRODUCT_NAME}` }];
    template.splice(2, 0, { id: "view", label: "视图", role: "viewMenu" });
    template.push({ id: "help", label: "帮助", submenu: [{ label: `关于 ${PRODUCT_NAME}`, click: () => { void dialog.showMessageBox({ type: "info", title: PRODUCT_NAME, message: PRODUCT_NAME, detail: app.getVersion() }); } }] });
  }
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}
function showMainWindow(): void {
  if (!mainWindow || appQuitting) return;
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

function createWindowsTray(): Tray | undefined {
  let tray: Tray | undefined;
  try {
    const icon = nativeImage.createFromPath(appIcon());
    if (icon.isEmpty()) throw new Error("Windows tray icon is unavailable");
    tray = new Tray(icon);
    tray.setToolTip(PRODUCT_NAME);
    tray.setContextMenu(Menu.buildFromTemplate([
      { label: `打开 ${PRODUCT_NAME}`, click: showMainWindow },
      { type: "separator" },
      { label: `退出 ${PRODUCT_NAME}`, click: () => app.quit() },
    ]));
    tray.on("click", showMainWindow);
    return tray;
  } catch (error) {
    tray?.destroy();
    console.warn("[desktop] Windows tray unavailable; close will quit the app", error);
    return undefined;
  }
}

app.on("second-instance", showMainWindow);

const startupTask = app.whenReady().then(async () => {
  if (!isPrimaryInstance || appQuitting) return;
  startupStarted = true;
  try {
  if (process.platform === "darwin") app.dock?.setIcon(nativeImage.createFromPath(appIcon()));
  initFileLogging();
  const environmentReady = startupTimings.measure("shell_environment", () => prepareChildEnvironment(startupGate.signal));
  if (process.platform === "win32") app.setAppUserModelId("com.anywhere.code");
  setupApplicationMenu();
  // Double-click drag region (v-drag-region directive) -> maximise/restore; window controls (self-drawn three dots for close/minimise).
  ipcMain.on("anywhere:toggle-maximize", (event) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;
    if (win.isMaximized()) win.unmaximize();
    else win.maximize();
  });
  ipcMain.on("anywhere:window-control", (event, action: unknown) => {
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win) return;
    if (action === "close") win.close();
    else if (action === "minimize") win.minimize();
    else if (action === "toggle-maximize") {
      if (win.isMaximized()) win.unmaximize();
      else win.maximize();
    }
  });
  // Sync the Chromium/OS-level theme with the in-app theme choice: nativeTheme.themeSource drives
  // prefers-color-scheme, native scrollbars and native form controls inside the renderer, so a manual
  // light/dark pick no longer leaves native UI on the OS theme. "system" restores OS-following.
  ipcMain.on("anywhere:set-native-theme", (_e, value: unknown) => {
    if (value === "dark" || value === "light" || value === "system") {
      nativeTheme.themeSource = value;
    }
  });
  ipcMain.on("anywhere:application-menu", (event, menu: unknown, x: unknown, y: unknown) => {
    if (process.platform !== "win32" || typeof menu !== "string" || !["file", "edit", "view", "window", "help"].includes(menu)) return;
    if (typeof x !== "number" || typeof y !== "number" || !Number.isFinite(x) || !Number.isFinite(y)) return;
    const win = BrowserWindow.fromWebContents(event.sender);
    if (!win || win !== mainWindow) return;
    const bounds = win.getContentBounds();
    Menu.getApplicationMenu()?.getMenuItemById(menu)?.submenu?.popup({ window: win, x: Math.max(0, Math.min(bounds.width, Math.round(x))), y: Math.max(0, Math.min(bounds.height, Math.round(y))) });
  });
  // Windows: the WCO overlay (system caption buttons top right) follows the frontend theme (light/dark switches sync live).
  ipcMain.on("anywhere:set-titlebar-overlay", (event, color: unknown, symbolColor: unknown) => {
    if (process.platform !== "win32") return;
    if (typeof color !== "string" || typeof symbolColor !== "string") return;
    const win = BrowserWindow.fromWebContents(event.sender);
    win?.setTitleBarOverlay({ color, symbolColor });
  });
  // Query the current fullscreen state: the frontend initialises <html data-fullscreen> at startup (covering
  // the cold start of "restart straight into fullscreen", where no enter-full-screen event fires).
  ipcMain.handle("anywhere:get-fullscreen", (event) =>
    BrowserWindow.fromWebContents(event.sender)?.isFullScreen() ?? false);

  // ── Desktop KV storage (userData/web-storage.sqlite) ──
  // One canonical owner serves IPC and the loading theme; ordinary startup reads only requested keys.
  const webStorage = await startupTimings.measure("desktop_storage", () => createWebStorage(initializeWebStorage(app.getPath("userData"))));
  desktopStorage = webStorage;
  startupGate.assertActive();
  setupWebStorageIpc(ipcMain, webStorage);
  setupDraftMediaIpc(ipcMain, createDraftMedia(path.join(app.getPath("userData"), "draft-images")));
  // The sandboxed preload cannot require node:fs, so the main process does the directory check on its behalf (synchronous sendSync semantics).
  ipcMain.on("anywhere:fs-is-dir", (event, p: unknown) => {
    let isDir = false;
    if (typeof p === "string" && p) {
      try {
        isDir = fs.statSync(p).isDirectory();
      } catch {
        /* A path that cannot be stat'ed (e.g. deleted) is treated as a file. */
      }
    }
    event.returnValue = isDir;
  });

  // Open a page in the system default browser: http/https goes to the system browser; a local HTML
  // document goes to the system default app (same shell.openPath semantics as "open in associated app").
  // Every other protocol is rejected, so no arbitrary scheme reaches the OS handler.
  ipcMain.handle("anywhere:open-external", async (_e, url: unknown) => {
    if (typeof url !== "string" || !url) return "无效网址";
    if (isExternalBrowserUrl(url)) {
      return shell.openExternal(url).then(() => "").catch((err: unknown) =>
        err instanceof Error ? `系统浏览器打开失败：${err.message}` : `系统浏览器打开失败：${String(err)}`,
      );
    }
    const localHtml = localHtmlTarget(url);
    if (localHtml) {
      // Try the system open as a file URL first (so fragments like `#/act2/2` survive), then fall back to
      // opening by path through the default app — openExternal on file: is incomplete on some platforms.
      return shell.openExternal(localHtml.url)
        .then(() => "")
        .catch(() => shell.openPath(localHtml.path));
    }
    return "仅支持在系统浏览器中打开 http/https 网页或本地 HTML 文件";
  });

  // File panel "open in Finder/Explorer" and "open in associated app":
  // reveal selects the entry (mac Finder / win Explorer); open hands it to the system default app.
  // The path must exist on the local disk (the frontend only shows the entry for local devices); on
  // failure an error string is returned for display.
  ipcMain.handle("anywhere:shell-reveal", (_e, p: unknown) => {
    if (typeof p !== "string" || !p) return "无效路径";
    return shell.showItemInFolder(p);
  });
  ipcMain.handle("anywhere:shell-open", (_e, p: unknown) => {
    if (typeof p !== "string" || !p) return Promise.resolve("无效路径");
    return shell.openPath(p);
  });

  // File copy (Ctrl+C): write the file in the system "file clipboard" format (mac NSFilenamesPboardType /
  // win FileNameW); pasting into Finder/Explorer copies the file, and pasting back into a Anywhere
  // input is captured by preload's paste handler (clipboardData.files) and restored as an @file reference.
  // Note: Electron's clipboard.write replaces the whole clipboard on every call, so only the file format is
  // written here — no text/html marker on top (matching Finder's copy behaviour).
  ipcMain.handle("anywhere:clipboard-write-files", async (_e, paths: unknown) => {
    if (!Array.isArray(paths) || !paths.every((p) => typeof p === "string" && p)) {
      return "无效路径";
    }
    const list = paths as string[];
    if (process.platform === "darwin") {
      const items = list.map((p) => `<string>${p.replace(/&/g, "&amp;").replace(/</g, "&lt;")}</string>`).join("");
      const plist =
        `<?xml version="1.0" encoding="UTF-8"?>` +
        `<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">` +
        `<plist version="1.0"><array>${items}</array></plist>`;
      await clipboard.write([
        new ClipboardItem({
          'electron application/osclipboard;format="NSFilenamesPboardType"':
            new Blob([Uint8Array.from(Buffer.from(plist, "utf-8"))]),
        }),
      ]);
      return "";
    }
    // Windows: FileNameW = UTF-16LE path + null terminator (single file; multiple files would need CF_HDROP, not supported yet).
    if (list.length === 1) {
      await clipboard.write([
        new ClipboardItem({
          'electron application/osclipboard;format="FileNameW"':
            new Blob([Uint8Array.from(Buffer.from(`${list[0]}\0`, "utf-16le"))]),
        }),
      ]);
      return "";
    }
    return "Windows 暂不支持一次复制多个文件";
  });

  // Desktop system notifications (task done / decision needed): the interruption gate and anti-flood limits live in the main process in notify.ts.
  setupDesktopNotify(() => mainWindow);

  // Port policy: random high free port (25000~45000). Every desktop service is self-contained: it never
    // takes a common dev port and never reuses a service already on an external port; storage is decoupled
    // from the source (appStorage -> userData), so a port change has no side effects.
    startupGate.assertActive();
    const backendPort = await startupGate.wait(randomFreePort());

    const isWin = process.platform === "win32";
    const loopbackToken = isWin ? randomBytes(32).toString("hex") : undefined;
    const productOrigin = `http://127.0.0.1:${backendPort}`;
    const appearance = resolveLoadingAppearance(webStorage);
    const savedTheme = webStorage.get("anywhere.theme");
    nativeTheme.themeSource = savedTheme === "light" || savedTheme === "dark" ? savedTheme : "system";
    mainWindow = new BrowserWindow({
      width: 1440,
      height: 900,
      title: PRODUCT_NAME,
      backgroundColor: appearance.backgroundColor,
      show: false,
      icon: appIcon(),
      // Fused title bar (multi-platform policy; the frontend common.css branches on the bridge platform):
      //   macOS — hiddenInset: hide the native title bar, the traffic lights float inside the top-left content;
      //   Windows — hidden + titleBarOverlay: the system draws WCO (─ □ ✕) top right, and the frontend yields
      //     space automatically through env(titlebar-area-*) (common.css --tb-right).
      // The drag region is provided by the frontend (-webkit-app-region, see Sidebar.css / SettingsLayout.vue).
      titleBarStyle: isWin ? "hidden" : "hiddenInset",
      ...(!isWin && { trafficLightPosition: { x: 14, y: 14 } }),
      ...(isWin && {
        titleBarOverlay: {
          // Initial colours come from the saved/system loading theme before the first frame; after startup
          // the frontend syncs it for the current theme through anywhere:set-titlebar-overlay.
          color: appearance.backgroundColor,
          symbolColor: appearance.symbolColor,
          height: 36, // matches the Windows app menu strip; the conversation header is separate
        },
        autoHideMenuBar: true, // hide the menu bar strip (Alt reveals it), fitting the fused title bar
      }),
      webPreferences: {
        preload: path.join(__dirname, "preload.js"),
        contextIsolation: true,
        nodeIntegration: false,
        // Enables the tag capability only; every guest still has to pass the will-attach fail-closed gate below.
        webviewTag: true,
      },
    });
    if (loopbackToken) {
      const contents = mainWindow.webContents;
      contents.session.webRequest.onBeforeSendHeaders((details, reply) => {
        const requestHeaders = details.requestHeaders;
        // Never send this header to a different origin, including after a redirect.
        for (const name of Object.keys(requestHeaders)) {
          if (name.toLowerCase() === DESKTOP_LOOPBACK_HEADER) delete requestHeaders[name];
        }
        if (details.webContentsId === contents.id && new URL(details.url).origin === productOrigin) {
          requestHeaders[DESKTOP_LOOPBACK_HEADER] = loopbackToken;
        }
        reply({ requestHeaders });
      });
    }
    mainWindow.once("ready-to-show", () => { if (!appQuitting) mainWindow?.show(); });
    browserGuestManager = new BrowserGuestManager(() => mainWindow);
    installWebviewGuestHooks(mainWindow, browserGuestManager);
    if (process.platform === "win32") {
      windowsTray = createWindowsTray();
      // Keep the normal shutdown path on actual logoff/restart, not on window close.
      mainWindow.on("session-end", () => { quitApproved = true; app.quit(); });
    }
    // Hide without tearing down the session. Only hide if the OS has a way to reopen it.
    mainWindow.on("close", (event) => {
      if (!appQuitting && (process.platform === "darwin" || windowsTray)) {
        event.preventDefault();
        mainWindow?.hide();
      } else if (!quitApproved && engineProc && !startupGate.signal.aborted && !gaveUpDialogShown) {
        event.preventDefault();
        appQuitting = false;
        if (!quitCheckPending) {
          quitCheckPending = true;
          void confirmQuitWithLocalWork().catch(() => console.error("[desktop] 退出确认失败，保留窗口")).finally(() => { quitCheckPending = false; });
        }
      }
    });
    mainWindow.webContents.on("will-prevent-unload", () => {
      // An unsaved edit vetoed the close. Keep the app usable, including macOS close-to-hide.
      appQuitting = false;
      quitApproved = false;
    });
    mainWindow.once("closed", () => { mainWindow = null; });
    // Deny-by-default permissions: the main window session and the browser partition session share one
    // policy — with no handler installed Electron auto-approves sensitive permissions such as clipboard-read/
    // geolocation/media, letting third-party scripts injected into the frontend page read the clipboard
    // silently. Only clipboard-sanitized-write is allowed (needed by the copy button).
    installPermissionHandlers(mainWindow.webContents.session, "app-main");
    // Navigation guard: the preload bridge (credential vault / browser control) may only serve this app's
    // backend origin. window.open/target=_blank never opens a new Electron window (by default the new window
    // inherits webPreferences, i.e. preload) — http(s) goes to the system browser, everything else is refused;
    // page-initiated top-level navigation is pinned to the backend origin, the only file:// exception being the
    // loading transition page. Must be installed before the first loadFile (the guard does not intercept
    // programmatic main-process loads).
    const loadingPagePath = writeLoadingPage(app.getPath("userData"), webStorage);
    installMainWindowGuards(mainWindow.webContents, { backendPort, loadingPagePath });
    // Loading the transition page must not postpone service startup. Settle failures immediately
    // (without an unhandled rejection), then join before navigating to the product origin.
    const loadingPageReady = startupGate.wait(startupTimings.measure("loading_page", () => mainWindow!.loadFile(loadingPagePath)));
    // Failure cancels service-health waits immediately; join this promise before product navigation.
    void loadingPageReady.catch(() => {});

    // Forward renderer console to the main-process log (diagnosing preload/frontend problems)
    mainWindow.webContents.on("console-message", (_e, _level, message) => {
      console.log(`[renderer] ${message}`);
    });
    // Fullscreen state sync (macOS hides the traffic lights in fullscreen, so the frontend control row must reclaim
    // the offset; win's caption buttons live in the top-right WCO and are unrelated to fullscreen, so no event fires).
    mainWindow.on("enter-full-screen", () =>
      mainWindow?.webContents.send("anywhere:fullscreen-changed", true));
    mainWindow.on("leave-full-screen", () =>
      mainWindow?.webContents.send("anywhere:fullscreen-changed", false));

    // ── Built-in browser (desktop only): secure webview guest + engine control bridge ──
    const credentialVault = createCredentialVault();
    browserBridge = await startupTimings.measure("browser_bridge", () => startBrowserBridge(browserGuestManager!, credentialVault, {
      userDataDir: app.getPath("userData"),
    }));
    startupGate.assertActive();
    setupBrowserIpc(browserGuestManager, () => mainWindow);
    setupCredentialIpc(
      credentialVault,
      (sid, credId) => performAutofill(credentialVault, browserGuestManager!, sid, credId),
      () => importChromePasswords(credentialVault),
    );
    // Background idle reclaim: instances that are hidden and untouched for 5 hours are destroyed automatically to free memory.
    browserGuestManager.startIdleSweep();
    console.log(`[desktop] 浏览器桥: http://127.0.0.1:${browserBridge.port}`);

    // The desktop app owns both the executable choice and its loopback port for this launch.
    const engineExecutable = await resolveEngineExecutable(app.isPackaged);
    if (isWin) setupWindowsSandboxAccountIpc(ipcMain, mainWindow.webContents, productOrigin, engineExecutable);
    let enginePort: number;
    do {
      enginePort = await startupGate.wait(randomFreePort());
    } while (enginePort === backendPort);
    const { configPath: engineConfig, sqlitePath, env: backendRegistrationEnv } = await startupTimings.measure("engine_config", () => writeEngineConfig(
      app.getPath("userData"),
      enginePort,
    ));
    console.log(`[desktop] 引擎配置: ${engineConfig} (port ${enginePort})`);
    const backendEnvExtra: Record<string, string> = {
      ...(loopbackToken ? { ANYWHERE_DESKTOP_LOOPBACK_TOKEN: loopbackToken } : {}),
      // Only the backend receives the browser signing key. The engine reads its own keys from private JSON.
      ANYWHERE_DESKTOP_BROWSER_BRIDGE: `http://127.0.0.1:${browserBridge.port}`,
      ANYWHERE_DESKTOP_BROWSER_TOKEN: browserBridge.token,
      ...backendRegistrationEnv,
      // The source backend locates the matching Local Device beside the resolved Engine.
      ...(!app.isPackaged ? { ANYWHERE_ENGINE_BIN: engineExecutable } : {}),
      // Source backend also runs with NODE_ENV=production: pin it to the desktop profile.
      ANYWHERE_PRODUCT_DATA_ROOT: app.getPath("userData"),
      ANYWHERE_LOCAL_DATA_ROOT: path.join(app.getPath("userData"), "devices", "local"),
    };
    await startupGate.wait(environmentReady);
    startupGate.assertActive();
    // The packaged SDK is owned by the backend. Resolve the same copy in source and installed layouts.
    const { upgradeEngineDatabase } = createRequire(backendEntry())("@anywhere-x/engine-runtime") as {
      upgradeEngineDatabase(options: { executablePath: string; dataDir: string; sqlitePath: string }): Promise<void>;
    };
    await startupTimings.measure("engine_database", () => upgradeEngineDatabase({
      executablePath: engineExecutable, dataDir: path.dirname(engineConfig), sqlitePath,
    }));
    startupGate.assertActive();
    const launchEngine = () => {
      const child = spawnEngine(engineExecutable, engineConfig, enginePort);
      engineProc = child.proc;
      return { ...child, ready: waitEngine(child, enginePort, startupGate.signal) };
    };
    const engine = await startupTimings.measure("engine_spawn", launchEngine);
    await startupGate.wait(startupTimings.measure("engine_health", () => engine.ready));
    console.log("[desktop] 引擎就绪");

    // Attach supervision before backend bootstrap. Every replacement uses the same executable,
    // config and fixed port, and must also publish the matching stdout readiness line.
    engineSupervisor = new ChildSupervisor({
      label: "engine",
      respawn: () => {
        const replacement = launchEngine();
        void replacement.ready.catch(async (error: unknown) => {
          if (startupGate.signal.aborted) return;
          console.error("[desktop] 引擎重启未就绪:", error);
          await terminate(replacement.proc);
        }).catch(error => console.error("[desktop] 引擎重启清理失败:", error));
        return replacement.proc;
      },
      onGiveUp: (info) => handleChildGaveUp("引擎", info),
    });
    engineSupervisor.watch(engine.proc);

    const backend = await startupTimings.measure("backend_spawn", () => spawnBackend(enginePort, backendPort, backendEnvExtra));
    backendProc = backend.proc;
    startupGate.assertActive();
    await startupGate.wait(startupTimings.measure("backend_health", () => Promise.race([waitBackend(backendPort, startupGate.signal, loopbackToken), rejectOnEarlyExit(backend, "产品后端")])));
    console.log("[desktop] 产品后端就绪");

    // ── Runtime supervision (immediate startup exits are already covered by rejectOnEarlyExit above)──
    // Unexpected exit -> restart with 2s/4s/8s backoff (the counter resets after 60s of stable running); when
    // retries are exhausted auto-restart stops and a restart / quit dialog appears (see handleChildGaveUp).
    backendSupervisor = new ChildSupervisor({
      label: "backend",
      respawn: () => {
        const s = spawnBackend(enginePort, backendPort, backendEnvExtra);
        backendProc = s.proc;
        return s.proc;
      },
      onGiveUp: (info) => handleChildGaveUp("产品后端", info),
    });
    backendSupervisor.watch(backend.proc);

    await loadingPageReady;
    startupGate.assertActive();
    await startupGate.wait(startupTimings.measure("product_page", () => mainWindow!.loadURL(productOrigin)));
    console.log(`[desktop] 窗口已加载 http://127.0.0.1:${backendPort}`);
    // ANYWHERE_DEVTOOLS=1 opens DevTools for the main window.
    if (process.env.ANYWHERE_DEVTOOLS === "1") {
      mainWindow.webContents.openDevTools({ mode: "detach" });
      console.log("[desktop] 主窗口 DevTools 已打开（ANYWHERE_DEVTOOLS=1）");
    }

    // Diagnostics: confirm the preload bridge was injected (dragging OS files depends on it)
    try {
      const bridgeType = await startupGate.wait(mainWindow.webContents.executeJavaScript(
        "typeof window.anywhereDesktop",
      ));
      console.log(`[desktop] preload 桥(anywhereDesktop): ${bridgeType}`);
    } catch (e) {
      console.error("[desktop] preload 桥检查失败:", e);
    }
  } catch (err) {
    startupGate.stop(err);
    const failure = startupGate.signal.reason as unknown;
    if (appQuitting || failure instanceof StartupCancelledError) {
      void ensureShutdown();
      return;
    }
    const message =
      failure instanceof Error ? failure.message : typeof failure === "string" ? failure : String(failure);
    console.error("[desktop] 启动失败:", message);
    if (failure instanceof Error && failure.stack) {
      console.error(failure.stack);
    }
    void ensureShutdown();
    dialog.showErrorBox(`${PRODUCT_NAME} 启动失败`, message);
    app.quit();
  }
});

/**Show the restart / quit dialog after supervision of a child process gives up. */
let gaveUpDialogShown = false;
function handleChildGaveUp(
  component: string,
  info: { code: number | null; signal: NodeJS.Signals | null; restarts: number },
): void {
  console.error(
    `[desktop] ${component}进程反复退出（自动重启 ${info.restarts} 次仍失败，` +
      `code=${info.code} signal=${info.signal}），已停止自动重启`,
  );
  // One side giving up is terminal: the other side stops restarting too (the dialog then guides a restart/quit of the whole app).
  engineSupervisor?.stop();
  backendSupervisor?.stop();
  // Main-process dialog fallback: the change surface stays contained (the frontend is outside this desktop shell
  // repo) and the user always has a clear action; when both processes give up one after the other, it shows once.
  if (gaveUpDialogShown) return;
  gaveUpDialogShown = true;
  void dialog
    .showMessageBox({
      type: "error",
      title: PRODUCT_NAME,
      message: `${component}已停止`,
      detail: `${component}进程反复退出，自动重启 ${info.restarts} 次后仍失败。\n可选择重启整个应用或退出。`,
      buttons: ["重启应用", "退出"],
      defaultId: 0,
      noLink: true,
    })
    .then(({ response }) => {
      if (response === 0) app.relaunch();
      app.quit();
    });
}

/**
 * Exit cleanup (idempotent): stop supervision first (so an exit is not mistaken for a crash and restarted), then
 * SIGTERM -> wait 5s -> SIGKILL both child processes, and finally shut the browser bridge down.
 */
let shutdownPromise: Promise<void> | null = null;
function ensureShutdown(): Promise<void> {
  if (!shutdownPromise) shutdownPromise = shutdown();
  return shutdownPromise;
}

async function shutdown(): Promise<void> {
  startupGate.stop();
  engineSupervisor?.stop();
  backendSupervisor?.stop();
  // In-flight acquisitions record their handles before observing cancellation. Wait
  // for that boundary before collecting resources, so a late bridge/child cannot escape.
  if (startupStarted) await startupTask;
  await browserGuestManager?.destroyAll();
  await Promise.all([terminate(backendProc), terminate(engineProc)]);
  browserBridge?.close();
  await browserBridge?.closed;
  browserGuestManager?.stopIdleSweep();
  desktopStorage?.close();
  windowsTray?.destroy();
  windowsTray = undefined;
}

let quitCheckPending = false;
let quitApproved = false;

async function confirmQuitWithLocalWork(): Promise<void> {
  const backend = backendProc;
  const count = await readWorkingCount(backend);
  const working = backend === backendProc ? count : null;
  if (working !== 0) {
    const zh = resolveLoadingLocale(desktopStorage!) === "zh-CN";
    const options: Electron.MessageBoxOptions = {
      type: "question", title: PRODUCT_NAME,
      message: working === null
        ? (zh ? "暂时无法确认本机会话的状态，仍要退出吗？" : "Local session status is unavailable. Quit anyway?")
        : (zh ? `本机还有 ${working} 个会话正在工作，仍要退出吗？` : `${working} local ${working === 1 ? "session is" : "sessions are"} still working. Quit anyway?`),
      detail: zh ? "下次打开 Anywhere 时，未超过运行时限的任务会自动继续。" : "Tasks still within their time limit will resume the next time you open Anywhere.",
      buttons: zh ? ["暂不退出", "仍然退出"] : ["Stay", "Quit anyway"], defaultId: 0, cancelId: 0, noLink: true,
    };
    const decision = mainWindow?.isVisible() ? await dialog.showMessageBox(mainWindow, options) : await dialog.showMessageBox(options);
    if (decision.response !== 1) return;
  }
  quitApproved = true;
  app.quit();
}

// before-quit is only an intent: let Electron close the window normally (including draft guards).
// will-quit means the windows are gone. Only then can service disconnects no longer reach the UI.
let appQuitting = false;
let quitAfterShutdown: Promise<void> | undefined;
let shutdownDone = false;
app.on("before-quit", () => { appQuitting = true; });
app.on("will-quit", (event) => {
  if (shutdownDone) return;
  event.preventDefault();
  quitAfterShutdown ??= ensureShutdown().finally(() => {
    shutdownDone = true;
    app.quit();
  });
});
app.on("quit", () => {
  void ensureShutdown();
});
app.on("window-all-closed", () => {
  // Normally reached only where close does not hide the window.
  if (process.platform !== "darwin") {
    app.quit();
  }
});
app.on("activate", showMainWindow);
