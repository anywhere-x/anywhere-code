// Real FileBrowserPanel + shared useFileTabs + production API error decoding.
// Every API request is intercepted: this test never reads a real file or backend.
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const origin = process.env.CHAT_TEST_URL;
assert.ok(origin, "CHAT_TEST_URL must explicitly name this run's isolated Vite service");
const browser = await chromium.launch({ headless: true, channel: "chrome" });
const rawMessage = "Filesystem operation failed";
const copy = {
  "zh-CN": {
    PATH_NOT_FOUND: "文件不存在或已被删除",
    PERMISSION_DENIED: "没有权限读取此文件",
    NOT_A_FILE: "目标不是文件，无法读取",
    NOT_A_DIRECTORY: "文件路径中的目录不存在或不是目录",
    retry: "重新读取",
  },
  en: {
    PATH_NOT_FOUND: "The file does not exist or has been deleted",
    PERMISSION_DENIED: "You do not have permission to read this file",
    NOT_A_FILE: "The selected path is not a file",
    NOT_A_DIRECTORY: "A directory in the file path does not exist or is not a directory",
    retry: "Read again",
  },
};

try {
  for (const locale of Object.keys(copy)) {
    const context = await browser.newContext({ locale, viewport: { width: 1100, height: 700 } });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const errors = [], unexpected = [], requests = [];
    const fixtures = new Map();
    const fixture = (name, value) => fixtures.set(`/work/${name}`, value);
    fixture("deleted.txt", { statError: "PATH_NOT_FOUND" });
    fixture("deleted.png", { statError: "PATH_NOT_FOUND" });
    fixture("race.txt", { readError: "PATH_NOT_FOUND" });
    fixture("denied.txt", { statError: "PERMISSION_DENIED" });
    fixture("denied.png", { statError: "PERMISSION_DENIED" });
    fixture("read-denied.txt", { readError: "PERMISSION_DENIED" });
    fixture("not-file.txt", { statError: "NOT_A_FILE" });
    fixture("not-directory.txt", { statError: "NOT_A_DIRECTORY" });
    fixture("unknown.txt", { readError: "UNRECOGNIZED_NATIVE_ERROR", message: "Native driver diagnostic 987" });
    fixture("legacy.txt", { readError: "", message: "Legacy read diagnostic" });
    fixture("stat-fallback.txt", { statError: "UNRECOGNIZED_STAT_ERROR", content: "STAT FALLBACK CONTENT" });
    fixture("retry.txt", { statError: "PATH_NOT_FOUND" });
    fixtures.set("/outside/allowed.txt", { content: "OUTSIDE WORKSPACE CONTENT" });
    page.on("pageerror", error => errors.push(error.message));
    page.on("requestfailed", request => console.error(`Failed request: ${request.url()} ${request.failure()?.errorText}`));
    page.on("response", response => {
      if (response.status() >= 400 && !new URL(response.url()).pathname.startsWith("/api/")) {
        console.error(`Module response: ${response.status()} ${response.url()}`);
      }
    });
    await page.route("**/file-read-errors-fixture", route => route.fulfill({
      contentType: "text/html",
      body: '<!doctype html><html><body><div id="fixture" style="height:680px"></div></body></html>',
    }));
    await page.route("**/api/**", async route => {
      const request = route.request(), url = new URL(request.url());
      if (!url.pathname.startsWith("/api/")) return route.continue();
      const body = request.method() === "GET" ? {} : request.postDataJSON();
      const json = (value, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(value) });
      const entriesOf = () => [...fixtures.keys()].filter(path => path.startsWith("/work/")).map(path => ({
        name: path.split("/").pop(), type: "file", size: 20, modified_at: 0,
      }));
      if (url.pathname === "/api/files/list") return json({ deviceId: body.deviceId, path: body.path, entries: entriesOf() });
      // The panel is mounted active so its first load runs; an active panel also refreshes the tree every 4s through the
      // batch endpoint (useFileTree.silentRefreshTree). Answer it with the same entries as the single-directory list, per
      // requested path, so the periodic refresh never changes what the error cases observe.
      if (url.pathname === "/api/files/batch-list") {
        if (body.deviceId !== "local" || !Array.isArray(body.paths)) {
          unexpected.push({ endpoint: url.pathname, location: { deviceId: body.deviceId, paths: body.paths } });
          return json({ error: { code: "UNEXPECTED_FIXTURE_REQUEST", message: "Unexpected isolated fixture request" } }, 501);
        }
        return json({ results: body.paths.map(path => ({ path, entries: entriesOf() })) });
      }
      const location = request.method() === "GET"
        ? { deviceId: url.searchParams.get("deviceId"), path: url.searchParams.get("path") }
        : body.location;
      requests.push({ endpoint: url.pathname, location });
      const item = fixtures.get(location?.path);
      if (!item || location?.deviceId !== "local") {
        unexpected.push({ endpoint: url.pathname, location });
        return json({ error: { code: "UNEXPECTED_FIXTURE_REQUEST", message: "Unexpected isolated fixture request" } }, 501);
      }
      const failure = code => json({ error: { code, message: item.message || rawMessage, retryable: false } }, code === "PERMISSION_DENIED" ? 403 : 404);
      if (url.pathname === "/api/files/stat") {
        if (item.statError) return failure(item.statError);
        return json({ path: location.path, type: "file", size: 20, modified_at: 0, content_hash: "fixture" });
      }
      if (url.pathname === "/api/files/read") {
        if (Object.hasOwn(item, "readError")) return failure(item.readError);
        return route.fulfill({ contentType: "text/plain", body: item.content || "FILE CONTENT" });
      }
      if (url.pathname === "/api/files/get") {
        // Stat/read race: sniff succeeds, and the subsequent read is the failing operation.
        return route.fulfill({ contentType: "text/plain", body: item.content || "FILE CONTENT" });
      }
      unexpected.push({ endpoint: url.pathname, location });
      return json({ error: "Unexpected isolated fixture request" }, 501);
    });
    await page.goto(`${origin}/file-read-errors-fixture`);
    await page.evaluate(async locale => {
      const vue = await import("/node_modules/.vite/deps/vue.js");
      const { default: Panel } = await import("/src/components/workspace/FileBrowserPanel.vue");
      const { default: ElementPlus } = await import("/node_modules/.vite/deps/element-plus.js");
      // Vite appends HMR timestamps to component dependencies. Reuse the dependency URL
      // actually loaded by Panel, so this fixture observes the same shared module instance.
      const loadedModule = path => [...performance.getEntriesByType("resource")].reverse()
        .find(entry => new URL(entry.name).pathname === path)?.name || path;
      const { i18n, setI18nLocale } = await import(loadedModule("/src/i18n/index.ts"));
      await import("/node_modules/element-plus/dist/index.css");
      await import("/src/styles/tokens.css");
      (await import(loadedModule("/src/utils/userScope.ts"))).adoptUserScope(`file-read-errors-${locale}`);
      setI18nLocale(locale);
      const tabs = (await import(loadedModule("/src/composables/useFileTabs.ts"))).useFileTabs();
      tabs.closeAll();
      const panel = vue.ref();
      // Active: FileBrowserPanel only loads its tree while active (useFilePanelActivity gates on props.active), and these
      // cases click real file nodes in that tree. The batch endpoint above serves the active panel's periodic refresh.
      vue.createApp({ setup: () => () => vue.h(Panel, {
        ref: panel, deviceId: "local", rootPath: "/work", sharedTabs: true,
        sessionId: `file-read-errors-${locale}`, active: true,
      }) }).use(ElementPlus).use(i18n).mount("#fixture");
      window.__fileReadPanel = panel;
      window.__fileReadTabs = tabs;
    }, locale);
    const messages = () => page.locator(".el-message__content");
    const editor = () => page.locator('.cm-content[contenteditable="true"]');
    const reset = async () => {
      await page.evaluate(async () => {
        window.__fileReadTabs.closeAll();
        (await import("/node_modules/.vite/deps/element-plus.js")).ElMessage.closeAll();
        await (await import("/node_modules/.vite/deps/vue.js")).nextTick();
      });
      // Wait for the real toast leave lifecycle so an earlier identical error cannot satisfy the next case.
      await page.waitForFunction(() => document.querySelectorAll(".el-message").length === 0);
    };
    const snapshot = () => page.evaluate(() => ({
      files: window.__fileReadTabs.files.value.map(f => ({ path: f.path, category: f.category, loaded: f.loaded,
        loadError: f.loadError, loadErrorCode: f.loadErrorCode })),
      active: window.__fileReadTabs.activeLocation.value,
    }));
    async function fails(name, expected, stage) {
      await reset();
      const start = requests.length;
      await page.getByText(name, { exact: true }).click();
      await messages().filter({ hasText: expected }).waitFor();
      assert.equal(await messages().filter({ hasText: expected }).isVisible(), true, `${locale}: visible ${name} error`);
      assert.deepEqual(await snapshot(), { files: [], active: null }, `${name}: failed opens must not create or activate blank/large tabs`);
      assert.equal(await editor().count(), 0);
      if (expected !== rawMessage) assert.equal(await messages().filter({ hasText: rawMessage }).count(), 0);
      const calls = requests.slice(start).filter(r => r.location?.path === `/work/${name}`);
      assert.equal(calls[0]?.endpoint, "/api/files/stat");
      if (stage === "stat") assert.deepEqual(calls.map(r => r.endpoint), ["/api/files/stat"], `${name}: exact stat failure must stop before content/image requests`);
      else assert.ok(calls.some(r => r.endpoint === "/api/files/read"), `${name}: exercises a real read failure after successful stat`);
    }
    for (const name of ["deleted.txt", "deleted.png"]) await fails(name, copy[locale].PATH_NOT_FOUND, "stat");
    await fails("race.txt", copy[locale].PATH_NOT_FOUND, "read");
    for (const name of ["denied.txt", "denied.png"]) await fails(name, copy[locale].PERMISSION_DENIED, "stat");
    await fails("read-denied.txt", copy[locale].PERMISSION_DENIED, "read");
    await fails("not-file.txt", copy[locale].NOT_A_FILE, "stat");
    await fails("not-directory.txt", copy[locale].NOT_A_DIRECTORY, "stat");
    await fails("unknown.txt", "Native driver diagnostic 987", "read");
    await fails("legacy.txt", "Legacy read diagnostic", "read");

    // Unknown metadata failures retain the existing text-read fallback.
    await reset();
    await page.getByText("stat-fallback.txt", { exact: true }).click();
    await page.waitForFunction(() => document.querySelector(".cm-content")?.textContent === "STAT FALLBACK CONTENT");
    assert.equal((await snapshot()).files[0].category, "editable");

    // Restore a lazy tab via the real shared composable, then let its selected read fail.
    await reset();
    await page.evaluate(() => {
      window.__fileReadTabs.openLazy("local", "/work/retry.txt");
      window.__fileReadTabs.selectFile({ deviceId: "local", path: "/work/retry.txt" });
    });
    const retry = page.getByRole("button", { name: copy[locale].retry, exact: true });
    await retry.waitFor();
    await page.getByText(new RegExp(copy[locale].PATH_NOT_FOUND)).waitFor();
    assert.equal(await editor().count(), 0, "lazy failure stays non-editable");
    assert.deepEqual((await snapshot()).files, [{ path: "/work/retry.txt", category: "editable", loaded: false,
      loadError: rawMessage, loadErrorCode: "PATH_NOT_FOUND" }], "retain the raw diagnostic and structured code for lazy errors");
    fixtures.set("/work/retry.txt", { content: "RECOVERED FILE CONTENT" });
    await retry.click();
    await page.waitForFunction(() => document.querySelector(".cm-content")?.textContent === "RECOVERED FILE CONTENT");
    assert.equal(await retry.count(), 0);
    const recovered = (await snapshot()).files[0];
    assert.equal(recovered.loaded, true);
    assert.equal(recovered.loadError, undefined);
    assert.equal(recovered.loadErrorCode, undefined);
    assert.equal(await page.getByText(new RegExp(copy[locale].PATH_NOT_FOUND)).count(), 0);

    // An authorized absolute path outside the tree root still goes through the real file APIs.
    await reset();
    await page.evaluate(async () => window.__fileReadPanel.value.openPath("/outside/allowed.txt", "allowed.txt", "local"));
    await page.waitForFunction(() => document.querySelector(".cm-content")?.textContent === "OUTSIDE WORKSPACE CONTENT");
    assert.deepEqual((await snapshot()).active, { deviceId: "local", path: "/outside/allowed.txt" });
    assert.ok(requests.some(r => r.endpoint === "/api/files/read" && r.location?.path === "/outside/allowed.txt"));
    assert.deepEqual(unexpected, [], `${locale}: all API traffic remains isolated`);
    assert.deepEqual(errors, [], `${locale}: no browser runtime errors`);
    await context.close();
    console.log(`fileReadErrors: ${locale} passed`);
  }
} finally {
  await browser.close();
}
