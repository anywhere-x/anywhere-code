import { test } from "@playwright/test";
// Real FileBrowserPanel, memory-only file APIs: no request reaches a backend or real file.
import assert from "node:assert/strict";
import { checkFileResources } from "./fileResourceChecks.helper.mjs";
import { checkMarkdownWorkspace } from "./markdownWorkspaceChecks.helper.mjs";
const path = "/work/config.txt";
const disk = new Map([["local", "LOCAL DISK"], ["remote", "REMOTE DISK"]]);
const uploads = [], unexpected = [], errors = [];
let releaseUpload;
let heldStat = null;
let holdUpload = true;
let markUploadStarted;
let uploadStarted = new Promise((resolve) => { markUploadStarted = resolve; });
test.use({"locale":"zh-CN","viewport":{"width":1100,"height":700}});
test("fileTabsSave", async ({ page, browser }) => {
  const origin = test.info().project.use.baseURL;
  page.setDefaultTimeout(15000);
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/filetabs-fixture", (route) => route.fulfill({ contentType: "text/html", body: '<!doctype html><html><body><div id="fixture" style="height:680px;display:flex;flex-direction:column"></div></body></html>' }));
  await page.route("**/api/**", async (route) => {
    const request = route.request(), url = new URL(request.url());
    if (!url.pathname.startsWith("/api/")) return route.continue();
    const body = request.method() === "GET" || url.pathname.endsWith("/upload") ? {} : request.postDataJSON();
    const json = (value, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(value) });
    if (url.pathname === "/api/files/list") return json({ path: body.path, entries: [{ name: "config.txt", type: "file", size: 10 }] });
    // The panel is mounted active so its first load runs; an active panel also refreshes the tree every 4s through the
    // batch endpoint (useFileTree.silentRefreshTree). Answer each requested path with the same entries as the single
    // directory list, so the periodic refresh never changes what the save cases observe.
    if (url.pathname === "/api/files/batch-list") {
      if (typeof body.deviceId !== "string" || !Array.isArray(body.paths)) {
        unexpected.push(url.pathname); return json({ error: "unexpected isolated fixture request" }, 501);
      }
      return json({ results: body.paths.map((path) => ({ path, entries: [{ name: "config.txt", type: "file", size: 10 }] })) });
    }
    if (url.pathname === "/api/files/stat") {
      if (heldStat) {
        const stat = heldStat; heldStat = null; stat.started(); await stat.gate;
        return json({ type: "file", size: 100 * 1024 * 1024 });
      }
      return json({ type: "file", size: disk.get(body.location.deviceId).length });
    }
    if (url.pathname === "/api/files/read") return route.fulfill({ contentType: "text/plain", body: disk.get(body.location.deviceId) });
    if (url.pathname === "/api/files/get") return route.fulfill({ contentType: "text/plain", body: disk.get(url.searchParams.get("deviceId")) });
    if (url.pathname === "/api/files/upload") {
      const form = await new Request(request.url(), { method: "POST", headers: request.headers(), body: request.postDataBuffer() }).formData();
      const upload = { deviceId: form.get("deviceId"), path: form.get("path"), content: await form.get("file").text() };
      uploads.push(upload);
      if (holdUpload) { holdUpload = false; await new Promise((resolve) => { releaseUpload = resolve; markUploadStarted(); }); }
      disk.set(upload.deviceId, upload.content);
      return json({ saved: true });
    }
    unexpected.push(url.pathname); return json({ error: "unexpected isolated fixture request" }, 501);
  });
  async function mount(sharedTabs = true) {
    await page.goto(`${origin}/filetabs-fixture`);
    await page.evaluate(async (sharedTabs) => {
      const vue = await import("/node_modules/.vite/deps/vue.js");
      const { default: Panel } = await import("/src/components/workspace/FileBrowserPanel.vue");
      const { default: Find } = await import("/src/components/common/PageFind.vue");
      const { installElementPlus: ElementPlus } = await import("/src/elementPlus.ts");
      await import("/node_modules/element-plus/dist/index.css");
      await import("/src/styles/tokens.css");
      (await import("/src/utils/userScope.ts")).adoptUserScope("account-a");
      // Active: FileBrowserPanel only loads its tree while active (useFilePanelActivity gates on props.active), and this
      // case opens files by clicking real nodes in that tree.
      const props = vue.reactive({ deviceId: "local", rootPath: "/work", sharedTabs, sessionId: "filetabs-fixture", active: true });
      const panel = vue.ref();
      const show = vue.ref(true);
      const app = vue.createApp({ setup: () => () => [vue.h(Find), show.value ? vue.h(Panel, { ...props, ref: panel }) : null] });
      app.use(ElementPlus); app.use((await import("/src/i18n/index.ts")).i18n).mount("#fixture");
      window.__filePanel = panel; window.__fileProps = props; window.__showFilePanel = show;
    }, sharedTabs);
  }
  const local = () => page.locator(`[title="local：${path}"]`);
  const remote = () => page.locator(`[title="remote：${path}"]`);
  const editor = () => page.locator(".cm-content[contenteditable='true']");
  const contentIs = (text) => page.waitForFunction((text) => document.querySelector(".cm-content")?.textContent === text, text);
  async function edit(text) { await editor().fill(text); await contentIs(text); }
  await mount();
  await page.getByText("config.txt", { exact: true }).click(); await contentIs("LOCAL DISK");
  await page.evaluate(async () => { await window.__filePanel.value.openPath("/work/config.txt", "config.txt", "remote"); });
  await contentIs("REMOTE DISK"); assert.equal(await local().count(), 1); assert.equal(await remote().count(), 1);
  await edit("REMOTE DRAFT");
  await editor().press("Meta+f");
  const find = page.getByRole("searchbox", { name: "文件内查找" });
  await find.fill("Draft");
  await page.getByText("1 / 1", { exact: true }).waitFor();
  await find.press("Escape");
  await contentIs("REMOTE DRAFT");
  assert.equal(await remote().getByTitle("未保存的更改", { exact: true }).count(), 1);
  assert.equal(await local().getByTitle("未保存的更改", { exact: true }).count(), 0);
  await local().click(); await contentIs("LOCAL DISK");
  await remote().click(); await contentIs("REMOTE DRAFT");
  await remote().getByTitle("关闭", { exact: true }).click();
  const confirm = page.getByRole("dialog", { name: "关闭文件", exact: true });
  await confirm.waitFor(); await confirm.getByRole("button", { name: "取消", exact: true }).click();
  await confirm.waitFor({ state: "hidden" }); await contentIs("REMOTE DRAFT");
  assert.equal(await page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }))), true);
  await edit("FIRST");
  const firstUpload = page.waitForRequest((request) => request.url().endsWith("/api/files/upload"));
  await editor().press("ControlOrMeta+s"); await firstUpload;
  await edit("SECOND");
  // Change the tree's device while an upload for the remote tab is still pending.
  await page.evaluate(() => { window.__fileProps.deviceId = "third"; });
  await uploadStarted;
  const firstSaved = page.waitForResponse((response) => response.url().endsWith("/api/files/upload"));
  releaseUpload(); await (await firstSaved).finished();
  await remote().getByTitle("未保存的更改", { exact: true }).waitFor();
  await local().click(); await contentIs("LOCAL DISK"); await remote().click(); await contentIs("SECOND");
  assert.equal(disk.get("remote"), "FIRST"); assert.equal(disk.get("local"), "LOCAL DISK");
  const secondSaved = page.waitForResponse((response) => response.url().endsWith("/api/files/upload"));
  await editor().press("ControlOrMeta+s"); await (await secondSaved).finished();
  await page.waitForFunction(() => !document.querySelector('[title="remote：/work/config.txt"] [title="未保存的更改"]'));
  assert.deepEqual(uploads, [{ deviceId: "remote", path, content: "FIRST" }, { deviceId: "remote", path, content: "SECOND" }]);
  assert.equal(await page.evaluate(() => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }))), false);
  // Refresh metadata preserves which device's same-path tab was active.
  await mount(); await contentIs("SECOND");
  await local().click(); await contentIs("LOCAL DISK"); await remote().click(); await contentIs("SECOND");
  await page.evaluate(async () => {
    (await import("/src/utils/openTabsCache.ts")).writeOpenTabsPayload("filetabs-fixture", JSON.stringify({ files: [
      { deviceId: "local", path: "/work/config.txt" }, { deviceId: "remote", path: "/work/config.txt" },
    ], activePath: "/work/config.txt" }));
  });
  await mount(); await page.getByText("选择一个文件以查看或编辑", { exact: true }).waitFor();
  assert.equal(await local().count(), 1); assert.equal(await remote().count(), 1);
  assert.equal(await editor().count(), 0, "缺设备的旧激活元数据不猜选设备");
  await remote().click(); await contentIs("SECOND");
  await edit("UNSAVED"); await remote().getByTitle("关闭", { exact: true }).click();
  await confirm.waitFor(); await confirm.getByRole("button", { name: "丢弃更改并关闭", exact: true }).click();
  await confirm.waitFor({ state: "hidden" }); await contentIs("LOCAL DISK"); assert.equal(await remote().count(), 0);
  assert.equal(await local().count(), 1);
  // A pending save and close prompt cannot retain account A's editor after scope reset.
  await page.evaluate(async () => { await window.__filePanel.value.openPath("/work/config.txt", "config.txt", "remote"); });
  await contentIs("SECOND"); await edit("ACCOUNT A DRAFT");
  holdUpload = true; uploadStarted = new Promise((resolve) => { markUploadStarted = resolve; });
  await editor().press("ControlOrMeta+s"); await uploadStarted;
  await remote().getByTitle("关闭", { exact: true }).click(); await confirm.waitFor();
  await page.evaluate(async () => {
    (await import("/src/utils/userScope.ts")).adoptUserScope("account-b");
    window.__fileProps.sessionId = "filetabs-account-b";
  });
  await page.getByText("选择一个文件以查看或编辑", { exact: true }).waitFor();
  await confirm.waitFor({ state: "hidden" });
  assert.equal(await remote().count(), 0);
  await page.evaluate(async () => { await window.__filePanel.value.openPath("/work/config.txt", "config.txt", "local"); });
  await contentIs("LOCAL DISK");
  const oldSaved = page.waitForResponse((response) => response.url().endsWith("/api/files/upload"));
  releaseUpload(); await (await oldSaved).finished();
  await page.evaluate(async () => { await (await import("/node_modules/.vite/deps/vue.js")).nextTick(); });
  assert.equal(await page.getByText(/保存失败/).count(), 0);
  await contentIs("LOCAL DISK"); assert.equal(await remote().count(), 0);
  // Independent skill preview panels own their tabs: scope reset and unmount retire pending queues.
  await mount(false);
  const independentDisk = disk.get("local");
  await page.getByText("config.txt", { exact: true }).click(); await contentIs(independentDisk);
  await edit("INDEPENDENT FIRST");
  const scopeUploads = uploads.length;
  holdUpload = true; uploadStarted = new Promise((resolve) => { markUploadStarted = resolve; });
  await editor().press("ControlOrMeta+s"); await uploadStarted;
  await edit("INDEPENDENT SECOND"); await editor().press("ControlOrMeta+s");
  await page.evaluate(async () => { (await import("/src/utils/userScope.ts")).adoptUserScope("independent-b"); });
  await page.getByText("选择一个文件以查看或编辑", { exact: true }).waitFor();
  assert.equal(await editor().count(), 0);
  assert.equal(await page.getByText("config.txt", { exact: true }).count(), 0, "旧账号目录同步清理");
  // Normal login/navigation teardown and mount load the new owner's directory.
  await page.evaluate(async () => {
    window.__showFilePanel.value = false;
    await (await import("/node_modules/.vite/deps/vue.js")).nextTick();
    window.__fileProps.sessionId = "independent-owner-b";
    window.__showFilePanel.value = true;
  });
  await page.getByText("config.txt", { exact: true }).click(); await contentIs(independentDisk);
  await edit("B EDIT");
  const bSaved = page.waitForResponse((response) => response.url().endsWith("/api/files/upload"));
  await editor().press("ControlOrMeta+s"); await (await bSaved).finished();
  const aSaved = page.waitForResponse((response) => response.url().endsWith("/api/files/upload"));
  releaseUpload(); await (await aSaved).finished();
  await page.waitForLoadState("networkidle"); await contentIs("B EDIT");
  assert.deepEqual(uploads.slice(scopeUploads).map((item) => item.content), ["INDEPENDENT FIRST", "B EDIT"]);

  // A real editor focus starts stat; user edits before it reports a large file.
  await mount(false);
  const focusDisk = disk.get("local");
  await page.getByText("config.txt", { exact: true }).click(); await contentIs(focusDisk);
  await page.getByPlaceholder("搜索文件名").click();
  let statStarted, releaseStat;
  const statStart = new Promise((resolve) => { statStarted = resolve; });
  heldStat = { started: statStarted, gate: new Promise((resolve) => { releaseStat = resolve; }) };
  await editor().click(); await statStart;
  await edit("LATE STAT UNSAVED EDIT");
  const lateStat = page.waitForResponse((response) => response.url().endsWith("/api/files/stat"));
  releaseStat(); await (await lateStat).finished(); await page.waitForLoadState("networkidle");
  await contentIs("LATE STAT UNSAVED EDIT");
  await local().getByTitle("未保存的更改", { exact: true }).waitFor();
  await local().getByTitle("关闭", { exact: true }).click(); await confirm.waitFor();
  await confirm.getByRole("button", { name: "取消", exact: true }).click(); await confirm.waitFor({ state: "hidden" });
  await contentIs("LATE STAT UNSAVED EDIT");

  // Unmount an independent panel while FIRST uploads and SECOND waits, then mount a new panel.
  await edit("UNMOUNT FIRST");
  const unmountUploads = uploads.length;
  holdUpload = true; uploadStarted = new Promise((resolve) => { markUploadStarted = resolve; });
  await editor().press("ControlOrMeta+s"); await uploadStarted;
  await edit("UNMOUNT SECOND"); await editor().press("ControlOrMeta+s");
  await page.evaluate(async () => {
    window.__showFilePanel.value = false;
    await (await import("/node_modules/.vite/deps/vue.js")).nextTick();
    window.__showFilePanel.value = true;
  });
  await page.getByText("选择一个文件以查看或编辑", { exact: true }).waitFor();
  await page.getByText("config.txt", { exact: true }).click(); await contentIs(focusDisk);
  await edit("NEW PANEL EDIT");
  const unmountedSaved = page.waitForResponse((response) => response.url().endsWith("/api/files/upload"));
  releaseUpload(); await (await unmountedSaved).finished(); await page.waitForLoadState("networkidle");
  await contentIs("NEW PANEL EDIT");
  assert.deepEqual(uploads.slice(unmountUploads).map((item) => item.content), ["UNMOUNT FIRST"]);
  // The editor renders just its viewport. The second occurrence starts far outside it.
  await editor().fill("find-probe\n" + "other line\n".repeat(600) + "FIND-PROBE");
  await editor().press("Control+f");
  await find.fill("find-probe");
  await page.getByText("1 / 2", { exact: true }).waitFor();
  await find.press("Enter");
  await page.getByText("2 / 2", { exact: true }).waitFor();
  await page.waitForFunction(() => {
    const current = document.querySelector(".cm-content .find-current");
    const rect = current?.getBoundingClientRect();
    const scroller = current?.closest(".cm-scroller");
    return current?.textContent === "FIND-PROBE" && rect.top > 0 && rect.bottom < innerHeight
      && scroller.scrollHeight > scroller.clientHeight && scroller.scrollTop > 0;
  });
  await find.press("Escape");
  await checkActiveFileActions(browser, origin);
  await checkFileResources(browser, origin);
  await checkMarkdownWorkspace(browser, origin);
  await checkMarkdownWorkspace(browser, origin, true);
  assert.deepEqual(unexpected, []); assert.deepEqual(errors, []);
  console.log("PASS real FileBrowserPanel: same-path device identity, edit/select/close confirmation, unload protection, FIRST/SECOND save race, tree device changes, second upload, metadata refresh restoration, shared and independent panel scope reset, queued save isolation, unmount retirement, late large stat preserves draft/editor/confirmation, remote/local selection references and HTML browser actions, memory-only file APIs.");
});

// `origin` used to be a module-level constant this function closed over; the runner's baseURL is known only inside
// the test, so it is passed in the same way the sibling helpers below receive it.
async function checkActiveFileActions(browser, origin) {
  const page = await browser.newPage({locale: "zh-CN", viewport: { width: 1100, height: 700 } });
  page.setDefaultTimeout(15000);
  page.on("pageerror", (error) => errors.push(error.message));
  await page.addInitScript(() => {
    window.__fileBrowserOpens = [];
    window.__fileBrowserFocus = [];
    window.__fileShellCalls = [];
    let owner = null;
    let browserIntents = [];
    let browserStates = [];
    window.anywhereDesktop = { platform: "darwin",
      storageGet: key => localStorage.getItem(key),
      storageSet: (key, value) => { localStorage.setItem(key, value); return { status: "persisted" }; },
      storageRemove: key => { localStorage.removeItem(key); return { status: "persisted" }; },
      shellReveal: async path => { window.__fileShellCalls.push({ kind: "reveal", path }); return ""; },
      shellOpen: async path => {
        window.__fileShellCalls.push({ kind: "open", path });
        if (window.__holdShellResult) { window.__holdShellResult = false; return new Promise(resolve => { window.__releaseShellResult = resolve; }); }
        return "";
      },
      browser: {
        onBrowserEvent() {},
        guestUserScope: async (userId) => {
          if (owner !== userId) { browserIntents = []; browserStates = []; }
          owner = userId;
          return { userId, scopeId: `scope-${owner}` };
        },
        guestSnapshot: async () => ({ scopeId: `scope-${owner}`, intents: browserIntents, states: browserStates, surfaceRequests: [] }),
        tabNew: async (sessionId, url) => {
          window.__fileBrowserOpens.push({ sessionId, url });
          const sequence = window.__fileBrowserOpens.length;
          const tabId = `fixture-tab-${sequence}`, guestId = `fixture-guest-${sequence}`;
          browserIntents.push({ scopeId: `scope-${owner}`, sessionId: guestId, productSessionId: sessionId, tabId, guestId,
            generation: 1, partition: "memory-fixture", src: "about:blank" });
          browserStates.push({ sessionId: guestId, generation: 1, phase: "ready", requestId: 1, url,
            title: "Fixture HTML", favicon: null, loading: false, canGoBack: false, canGoForward: false, devtools: false });
          return { sessionId, tabId, guestId, url, title: "Fixture HTML", favicon: null };
        },
      },
    };
  });
  await page.route("**/filetabs-actions-fixture", (route) => route.fulfill({ contentType: "text/html", body: '<div id="fixture" style="height:680px;display:flex;flex-direction:column"></div>' }));
  await page.route("**/api/**", async (route) => {
    const request = route.request(), url = new URL(request.url());
    if (!url.pathname.startsWith("/api/")) return route.continue();
    const body = request.method() === "GET" ? {} : request.postDataJSON();
    const json = (value) => route.fulfill({ contentType: "application/json", body: JSON.stringify(value) });
    if (url.pathname === "/api/files/list") return json({ path: body.path, entries: [
      { name: "config.txt", type: "file", size: 32 }, { name: "index.html", type: "file", size: 32 },
    ] });
    // Mounted active: the panel's first load runs, and an active panel refreshes the tree every 4s through the batch
    // endpoint (useFileTree.silentRefreshTree). Serve the same entries per requested path so the refresh is a no-op.
    if (url.pathname === "/api/files/batch-list") {
      if (typeof body.deviceId !== "string" || !Array.isArray(body.paths)) {
        unexpected.push(url.pathname); return route.fulfill({ status: 501, body: "{}" });
      }
      return json({ results: body.paths.map((path) => ({ path, entries: [
        { name: "config.txt", type: "file", size: 32 }, { name: "index.html", type: "file", size: 32 },
      ] })) });
    }
    if (url.pathname === "/api/files/stat") return json({ type: "file", size: 32 });
    if (url.pathname === "/api/files/read" || url.pathname === "/api/files/get") {
      const location = body.location || { deviceId: url.searchParams.get("deviceId"), path: url.searchParams.get("path") };
      const label = location.deviceId === "remote" ? "REMOTE" : "LOCAL";
      return route.fulfill({ contentType: "text/plain", body: location.path.endsWith(".html") ? `<h1>${label} HTML</h1>` : `${label} ONLY CONTENT` });
    }
    unexpected.push(url.pathname); return route.fulfill({ status: 501, body: "{}" });
  });
  try {
    await page.goto(`${origin}/filetabs-actions-fixture`);
    await page.evaluate(async () => {
      const vue = await import("/node_modules/.vite/deps/vue.js");
      const { default: Panel } = await import("/src/components/workspace/FileBrowserPanel.vue");
      const { default: Find } = await import("/src/components/common/PageFind.vue");
      const { installElementPlus: ElementPlus } = await import("/src/elementPlus.ts");
      await import("/node_modules/element-plus/dist/index.css");
      await import("/src/styles/tokens.css");
      const { provideSessionBus, SESSION_BUS_EVENTS } = await import("/src/composables/useSessionBus.ts");
      (await import("/src/utils/userScope.ts")).adoptUserScope("file-action-owner");
      const panel = vue.ref(); window.__fileReferenceEvents = [];
      // Active: the panel only loads its tree while active, and this case right-clicks real nodes in that tree.
      const props = vue.reactive({ deviceId: "local", currentDeviceId: "local", rootPath: "/work", sessionId: "file-action-session", sharedTabs: false, active: true });
      const app = vue.createApp({ setup() {
        const bus = provideSessionBus();
        bus.on(SESSION_BUS_EVENTS.contentRefPicked, (event) => window.__fileReferenceEvents.push(event));
        bus.on(SESSION_BUS_EVENTS.focusDockBrowser, (event) => window.__fileBrowserFocus.push(event));
        return () => [vue.h(Find), vue.h(Panel, { ...props, ref: panel })];
      } });
      app.use(ElementPlus); app.use((await import("/src/i18n/index.ts")).i18n).mount("#fixture"); window.__actionPanel = panel; window.__actionProps = props; window.__actionApp = app;
      await panel.value.openPath("/work/config.txt", "config.txt", "remote");
    });
    const editor = page.locator(".cm-content[contenteditable='true']");
    const contentIs = (text) => page.waitForFunction((text) => document.querySelector(".cm-content")?.textContent === text, text);
    async function referenceSelection() {
      await editor.click(); await editor.press("ControlOrMeta+a");
      await editor.dispatchEvent("mouseup", { bubbles: true, clientX: 500, clientY: 200 });
      await page.getByTitle("引用选中内容到输入框", { exact: true }).click();
    }
    await contentIs("REMOTE ONLY CONTENT");
    await page.evaluate(() => window.__actionPanel.value.openPath("/work/preview.md", "preview.md", "remote"));
    await page.locator(".wp-md-preview").getByText("REMOTE ONLY CONTENT").click();
    await page.keyboard.press("Control+f");
    const find = page.getByRole("searchbox", { name: "文件内查找" });
    await find.fill("only");
    await page.getByText("1 / 1", { exact: true }).waitFor();
    await find.press("Escape");
    await page.evaluate(() => window.__actionPanel.value.openPath("/work/config.txt", "config.txt", "remote"));
    await contentIs("REMOTE ONLY CONTENT"); await referenceSelection();
    const remoteReference = await page.evaluate(() => window.__fileReferenceEvents.at(-1));
    assert.equal(remoteReference.deviceId, "remote"); assert.equal(remoteReference.path, "/work/config.txt");
    await page.evaluate(async () => {
      window.__actionProps.deviceId = "remote"; window.__actionProps.currentDeviceId = "remote";
      await window.__actionPanel.value.openPath("/work/config.txt", "config.txt", "local");
    });
    await contentIs("LOCAL ONLY CONTENT"); await referenceSelection();
    const localReference = await page.evaluate(() => window.__fileReferenceEvents.at(-1));
    assert.equal(localReference.deviceId, "local"); assert.equal(localReference.path, "/work/config.txt");
    await page.evaluate(async () => {
      window.__actionProps.deviceId = "local";
      await window.__actionPanel.value.openPath("/work/index.html", "index.html", "remote");
    });
    await contentIs("<h1>REMOTE HTML</h1>");
    const open = page.getByRole("button", { name: "在浏览器里打开", exact: true });
    assert.equal(await open.count(), 0, "本机树不能让远端HTML获得本机浏览器入口");
    await page.evaluate(async () => {
      window.__actionProps.deviceId = "remote";
      await window.__actionPanel.value.openPath("/work/index.html", "index.html", "local");
    });
    await contentIs("<h1>LOCAL HTML</h1>"); await open.click();
    await page.waitForFunction(() => window.__fileBrowserFocus.length === 1);
    assert.deepEqual(await page.evaluate(() => window.__fileBrowserOpens), [{ sessionId: "file-action-session", url: "file:///work/index.html" }]);
    assert.deepEqual(await page.evaluate(() => window.__fileBrowserFocus), [{
      sessionId: "file-action-session", tabId: "fixture-tab-1", guestId: "fixture-guest-1",
    }]);
    // A queued click from the former local button must recheck the active file's device.
    await open.evaluate((element) => { window.__staleLocalFileButton = element; });
    await page.evaluate(async () => {
      await window.__actionPanel.value.openPath("/work/index.html", "index.html", "remote");
      window.__staleLocalFileButton.click();
    });
    await contentIs("<h1>REMOTE HTML</h1>");
    assert.equal(await open.count(), 0);
    const browserActions = await page.evaluate(() => ({ opens: window.__fileBrowserOpens.length, focuses: window.__fileBrowserFocus.length }));
    assert.deepEqual(browserActions, { opens: 1, focuses: 1 }, "动作本身也必须拒绝远端文件");
    // System actions belong to the active file, independent of the tree's current device.
    await page.evaluate(async () => {
      window.__actionProps.deviceId = "local";
      await window.__actionPanel.value.openPath("/work/same.pdf", "same.pdf", "remote");
    });
    await page.getByText("该文件类型暂不支持预览编辑", { exact: true }).waitFor();
    const reveal = page.getByRole("button", { name: "在访达中打开", exact: true });
    const systemOpen = page.getByRole("button", { name: "在关联应用中打开", exact: true });
    assert.equal(await reveal.count(), 0, "local tree must not expose local system actions for a remote PDF");
    assert.equal(await systemOpen.count(), 0);
    assert.deepEqual(await page.evaluate(() => window.__fileShellCalls), []);
    // The local tree's own context action stays local even while the active tab is remote.
    await page.locator(".wp-tree").getByText("config.txt", { exact: true }).click({ button: "right" });
    await page.locator(".wp-ctx-menu").getByRole("button", { name: "在访达中打开", exact: true }).click();
    assert.deepEqual(await page.evaluate(() => window.__fileShellCalls), [{ kind: "reveal", path: "/work/config.txt" }]);
    await page.evaluate(async () => {
      window.__actionProps.deviceId = "remote";
      await window.__actionPanel.value.openPath("/work/same.pdf", "same.pdf", "local");
    });
    await reveal.waitFor(); await systemOpen.waitFor();
    await page.locator(".wp-tree").getByText("config.txt", { exact: true }).click({ button: "right" });
    assert.equal(await page.locator(".wp-ctx-menu").getByRole("button", { name: "在访达中打开", exact: true }).count(), 0, "remote tree actions cannot borrow a local tab's capability");
    await page.getByText("该文件类型暂不支持预览编辑", { exact: true }).click();
    await reveal.click(); await systemOpen.click();
    assert.deepEqual((await page.evaluate(() => window.__fileShellCalls)).slice(1), [{ kind: "reveal", path: "/work/same.pdf" }, { kind: "open", path: "/work/same.pdf" }]);
    // Capture the previously rendered DOM handler before Vue replaces it for another tab.
    async function retainClick(button, key) {
      await button.evaluate((element, key) => {
        const events = Reflect.ownKeys(element).map(property => element[property]).find(value => value && typeof value === "object" && value.onClick?.value);
        if (typeof events?.onClick.value !== "function") throw new Error("Fixture cannot capture the installed click callback");
        window[key] = events.onClick.value;
      }, key);
    }
    await retainClick(reveal, "__oldLocalReveal");
    await page.evaluate(async () => {
      await window.__actionPanel.value.openPath("/work/another.pdf", "another.pdf", "local");
      window.__oldLocalReveal(new MouseEvent("click"));
    });
    assert.equal(await page.evaluate(() => window.__fileShellCalls.length), 3, "an old callback cannot open the newly active local file");
    await reveal.click();
    assert.deepEqual(await page.evaluate(() => window.__fileShellCalls.at(-1)), { kind: "reveal", path: "/work/another.pdf" });
    await retainClick(systemOpen, "__beforeScopeOpen");
    await page.evaluate(() => { window.__holdShellResult = true; });
    await systemOpen.click();
    await page.waitForFunction(() => typeof window.__releaseShellResult === "function");
    const beforeScope = await page.evaluate(() => window.__fileShellCalls.length);
    await page.evaluate(async () => {
      (await import("/src/utils/userScope.ts")).adoptUserScope("file-action-next-owner");
      window.__beforeScopeOpen(new MouseEvent("click"));
      window.__releaseShellResult("fixture stale shell failure");
      await (await import("/node_modules/.vite/deps/vue.js")).nextTick();
    });
    assert.equal(await page.evaluate(() => window.__fileShellCalls.length), beforeScope);
    assert.equal(await page.getByText(/fixture stale shell failure/).count(), 0, "late errors from the previous account stay retired");
    await page.evaluate(async () => { await window.__actionPanel.value.openPath("/work/another.pdf", "another.pdf", "local"); });
    await reveal.waitFor(); await retainClick(reveal, "__beforeUnmountReveal");
    await page.evaluate(() => { window.__actionApp.unmount(); window.__beforeUnmountReveal(new MouseEvent("click")); });
    assert.equal(await page.evaluate(() => window.__fileShellCalls.length), beforeScope, "unmounted controls cannot call the local bridge");
  } finally { await page.close(); }
}
