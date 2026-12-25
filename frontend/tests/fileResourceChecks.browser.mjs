import assert from "node:assert/strict";

// Mounted by fileTabsSave.browser.mjs; all file APIs are memory fixtures.
export async function checkFileResources(browser, origin) {
  const page = await browser.newPage({locale: "zh-CN", viewport: { width: 1100, height: 700 } });
  page.setDefaultTimeout(15000);
  const errors = [], unexpected = [], uploads = [], mutations = [], lists = [];
  const contents = new Map([["local:/work/config.txt", "A EXISTING"], ["remote:/work/config.txt", "B EXISTING"], ["local:/work/lazy.txt", "LAZY EXISTING"]]);
  let failRead = true, failUpload = false, heldUpload = null, heldList = null;
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/file-resources-fixture", (route) => route.fulfill({ contentType: "text/html", body: '<div id="fixture" style="height:680px"></div>' }));
  await page.route("**/api/**", async (route) => {
    const request = route.request(), url = new URL(request.url());
    if (!url.pathname.startsWith("/api/")) return route.continue();
    const body = request.method() === "GET" || url.pathname.endsWith("/upload") ? {} : request.postDataJSON();
    const json = (value, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(value) });
    const entriesFor = (deviceId, path) => path.endsWith("/src") ? [{ name: `${deviceId}-child.txt`, type: "file" }] : [
      { name: "config.txt", type: "file" }, { name: "sensitive.txt", type: "file" }, { name: "src", type: "directory" }, { name: `${deviceId}-owner.txt`, type: "file" },
    ];
    if (url.pathname === "/api/files/list") {
      lists.push(body);
      if (heldList && body.deviceId === heldList.deviceId) { const held = heldList; heldList = null; held.started(); await held.gate; }
      return json({ path: body.path, entries: entriesFor(body.deviceId, body.path) });
    }
    // The panel is mounted active so its first load runs; an active panel also refreshes the tree every 4s through the
    // batch endpoint (useFileTree.silentRefreshTree). It is a separate read from the single-directory list: it never
    // counts towards `lists` and never releases a held list, so the exact list-count assertions below keep their meaning.
    // Each requested path answers with the same entries the list would, so the periodic refresh changes nothing.
    if (url.pathname === "/api/files/batch-list") {
      if (typeof body.deviceId !== "string" || !Array.isArray(body.paths)) {
        unexpected.push(url.pathname); return json({ error: "unexpected file fixture" }, 501);
      }
      return json({ results: body.paths.map((path) => ({ path, entries: entriesFor(body.deviceId, path) })) });
    }
    if (url.pathname === "/api/files/stat") return json({ type: "file", size: 32 });
    if (url.pathname === "/api/files/get") return route.fulfill({ contentType: "text/plain", body: "peek" });
    if (url.pathname === "/api/files/read") {
      if (failRead) { failRead = false; return json({ error: "fixture read offline" }, 503); }
      return route.fulfill({ contentType: "text/plain", body: contents.get(`${body.location.deviceId}:${body.location.path}`) || "EXISTING" });
    }
    if (url.pathname === "/api/files/upload") {
      const form = await new Request(request.url(), { method: "POST", headers: request.headers(), body: request.postDataBuffer() }).formData();
      const file = form.get("file"), upload = { deviceId: form.get("deviceId"), path: form.get("path"), name: file.name, overwrite: form.get("overwrite"), bytes: Buffer.from(await file.arrayBuffer()).toString("hex") };
      uploads.push(upload);
      if (heldUpload) { const held = heldUpload; heldUpload = null; held.started(); await held.gate; }
      if (failUpload) { failUpload = false; return json({ error: "fixture upload denied" }, 503); }
      contents.set(`${upload.deviceId}:${upload.path}`, Buffer.from(upload.bytes, "hex").toString("utf8"));
      return json({ saved: true });
    }
    if (["/api/files/delete", "/api/files/move", "/api/files/mkdir"].includes(url.pathname)) { mutations.push({ endpoint: url.pathname, ...body }); return json({ deleted: true }); }
    unexpected.push(url.pathname); return json({ error: "unexpected file fixture" }, 501);
  });
  try {
    await page.goto(`${origin}/file-resources-fixture`);
    await page.evaluate(async () => {
      const vue = await import("/node_modules/.vite/deps/vue.js");
      const { default: Panel } = await import("/src/components/workspace/FileBrowserPanel.vue");
      const { installElementPlus: ElementPlus } = await import("/src/elementPlus.ts");
      await import("/node_modules/element-plus/dist/index.css");
      await import("/src/styles/tokens.css");
      (await import("/src/utils/userScope.ts")).adoptUserScope("file-resource-a");
      // Active: FileBrowserPanel only loads its tree while active (useFilePanelActivity gates on props.active), and these
      // cases open files by clicking real nodes in that tree. The batch endpoint above serves the active panel's refresh.
      const props = vue.reactive({ deviceId: "local", rootPath: "/work", sharedTabs: true, sessionId: "files-main", active: true });
      const panel = vue.ref(), show = vue.ref(true);
      const app = vue.createApp({ setup: () => () => show.value ? vue.h(Panel, { ...props, ref: panel }) : null });
      app.use(ElementPlus); app.mount("#fixture");
      window.__resourcePanel = panel; window.__resourceProps = props; window.__resourceShow = show;
    });
    const tree = page.locator(".wp-tree"), config = () => tree.getByText("config.txt", { exact: true });
    const editor = () => page.locator(".cm-content[contenteditable='true']");
    const contentIs = (text) => page.waitForFunction((text) => document.querySelector(".cm-content")?.textContent === text, text);
    const dialog = (name) => page.getByRole("dialog", { name, exact: true });
    async function context(action) { await config().click({ button: "right" }); await page.getByRole("button", { name: action, exact: true }).click(); }
    async function device(id) { await page.evaluate((id) => { window.__resourceProps.deviceId = id; }, id); await config().waitFor(); await page.waitForLoadState("networkidle"); }
    await config().click();
    await page.getByLabel("文件内容", { exact: true }).getByText(/读取文件失败.*fixture read offline/).waitFor();
    assert.equal(await editor().count(), 0); await config().press("ControlOrMeta+s"); assert.equal(uploads.length, 0);
    await config().click(); await contentIs("A EXISTING");
    await page.getByPlaceholder("搜索文件名").click(); failRead = true; await editor().click();
    await page.getByText(/刷新文件失败.*fixture read offline/).waitFor(); await contentIs("A EXISTING");
    await editor().fill("A DRAFT");
    const saved = page.waitForResponse((response) => response.url().endsWith("/files/upload")); await editor().press("ControlOrMeta+s"); await (await saved).finished();
    assert.equal(uploads[0].bytes, Buffer.from("A DRAFT").toString("hex"));

    // A failed restored tab stays unloaded and offers an explicit retry.
    failRead = true;
    await page.evaluate(async () => {
      (await import("/src/utils/openTabsCache.ts")).writeOpenTabsPayload("files-restored", JSON.stringify({ files: [{ deviceId: "local", path: "/work/lazy.txt" }], activeLocation: { deviceId: "local", path: "/work/lazy.txt" } }));
      window.__resourceProps.sessionId = "files-restored";
    });
    await page.getByRole("button", { name: "重新读取", exact: true }).waitFor(); assert.equal(await editor().count(), 0);
    await page.getByRole("button", { name: "重新读取", exact: true }).click(); await contentIs("LAZY EXISTING");

    // Prompt/confirmation operations cancel when their original device/root no longer owns the tree.
    for (const [action, title] of [["删除", "删除"], ["重命名", "重命名"], ["新建文件", "新建文件"], ["新建目录", "新建目录"]]) {
      await device("local"); const before = mutations.length + uploads.length;
      await context(action); await dialog(title).waitFor(); await device("remote"); await dialog(title).waitFor({ state: "hidden" });
      assert.equal(mutations.length + uploads.length, before);
    }
    await device("local"); await context("重命名");
    await dialog("重命名").getByRole("textbox").fill("renamed.txt");
    const moved = page.waitForResponse((response) => response.url().endsWith("/files/move")); await dialog("重命名").getByRole("button", { name: "重命名", exact: true }).click(); await (await moved).finished();
    assert.deepEqual(mutations.at(-1), { endpoint: "/api/files/move", location: { deviceId: "local", path: "/work/config.txt" }, dest: "/work/renamed.txt" });

    // Native file chooser passes memory File bytes; no text conversion occurs.
    const binaries = [Buffer.from([0x89,0x50,0x4e,0x47,0,0xff]), Buffer.from([0x50,0x4b,3,4,0,0xff]), Buffer.from("中文\u0000é😀")];
    for (const [i, bytes] of binaries.entries()) {
      const chooser = page.waitForEvent("filechooser"); await context("上传文件");
      const response = page.waitForResponse((response) => response.url().endsWith("/files/upload"));
      await (await chooser).setFiles({ name: `raw-${i}.bin`, mimeType: "application/octet-stream", buffer: bytes }); await (await response).finished();
      assert.deepEqual(uploads.at(-1), { deviceId: "local", path: `/work/raw-${i}.bin`, name: `raw-${i}.bin`, overwrite: "true", bytes: bytes.toString("hex") });
    }
    failUpload = true; const failedChooser = page.waitForEvent("filechooser"); await context("上传文件");
    await (await failedChooser).setFiles({ name: "failure.bin", mimeType: "application/octet-stream", buffer: Buffer.from([0xff]) });
    await page.getByText(/上传失败.*fixture upload denied/).waitFor();

    const chooser = page.waitForEvent("filechooser"); await context("上传文件"); const oldChooser = await chooser;
    const beforeChooser = uploads.length; await device("remote");
    await oldChooser.setFiles({ name: "must-not-upload.bin", mimeType: "application/octet-stream", buffer: Buffer.from([0xff]) }); await page.waitForLoadState("networkidle"); assert.equal(uploads.length, beforeChooser);

    await device("local"); let startUpload, releaseUpload;
    const uploading = new Promise((resolve) => { startUpload = resolve; }); heldUpload = { started: startUpload, gate: new Promise((resolve) => { releaseUpload = resolve; }) };
    const activeChooser = page.waitForEvent("filechooser"); await context("上传文件"); await (await activeChooser).setFiles({ name: "pending.bin", mimeType: "application/octet-stream", buffer: Buffer.from([0,0xff]) }); await uploading;
    await device("remote"); const beforeFinish = lists.length;
    const done = page.waitForResponse((response) => response.url().endsWith("/files/upload")); releaseUpload(); await (await done).finished(); await page.waitForLoadState("networkidle"); assert.equal(lists.length, beforeFinish);

    // An in-flight A refresh cannot replace the B tree after a device switch.
    await device("local"); let startList, releaseList;
    const listing = new Promise((resolve) => { startList = resolve; }); heldList = { deviceId: "local", started: startList, gate: new Promise((resolve) => { releaseList = resolve; }) };
    await page.evaluate(() => { window.__oldTreeRefresh = window.__resourcePanel.value.refresh(); }); await listing; await device("remote");
    releaseList(); await page.evaluate(() => window.__oldTreeRefresh); await page.waitForLoadState("networkidle");
    await tree.getByText("remote-owner.txt", { exact: true }).waitFor();
    assert.equal(await tree.getByText("local-owner.txt", { exact: true }).count(), 0);
    await tree.getByText("src", { exact: true }).click(); await tree.getByText("remote-child.txt", { exact: true }).waitFor();
    assert.equal(await tree.getByText("local-child.txt", { exact: true }).count(), 0);

    // Account reset and unmount cancel outstanding confirmations without borrowing a new identity.
    await context("删除"); await dialog("删除").waitFor(); const beforeReset = mutations.length;
    await page.evaluate(async () => { (await import("/src/utils/userScope.ts")).adoptUserScope("file-resource-b"); });
    await dialog("删除").waitFor({ state: "hidden" }); assert.equal(mutations.length, beforeReset);
    assert.equal(await config().count(), 0, "旧账号树在reset时同步清空");
    await page.evaluate(async () => {
      window.__resourceShow.value = false;
      await (await import("/node_modules/.vite/deps/vue.js")).nextTick();
      window.__resourceProps.sessionId = "files-new-owner";
      window.__resourceShow.value = true;
    });
    await config().waitFor(); await context("重命名"); await dialog("重命名").waitFor();
    await page.evaluate(() => { window.__resourceShow.value = false; }); await dialog("重命名").waitFor({ state: "hidden" }); assert.equal(mutations.length, beforeReset);
    assert.deepEqual(unexpected, []); assert.deepEqual(errors, []);
    console.log("PASS file resources: read errors and explicit retry, unloaded editor protection, loaded reload preservation, exact PNG/ZIP/UTF8 upload bytes and failure, device/root/account/unmount command cancellation, captured rename target, stale refresh isolation, ordinary directory expansion.");
  } finally { await page.close(); }
}
