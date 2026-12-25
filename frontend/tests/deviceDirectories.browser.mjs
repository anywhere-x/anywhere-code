// Real settings/router/device UI. Isolated API fixtures use the direct Device directory facts shape.
import { createDeviceStatusFixture } from './fixtures/deviceStatus.mjs';
import { checkSshDeviceSettings } from './sshDeviceSettingsChecks.browser.mjs';
import { fulfillSessionCatalog, isSessionCatalogRequest } from './fixtures/sessionCatalog.mjs';
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createEngineConnectionFixture } from "./fixtures/engineContext.mjs";
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const origin = process.env.CHAT_TEST_URL || "http://127.0.0.1:9002";
const browser = await chromium.launch({ headless: true });
const calls = [], errors = [], unexpected = [], folderRequests = [];
const rows = [
  { id: "builtin:local", device_id: "local", name: "本机", type: "local", managed_by: "builtin", enabled: true, config: { root_path: "/fixture/local" }, directory_permissions: { write: ["downloads"], deny: ["documents"] } },
  { id: "remote", device_id: "remote", name: "远程设备", type: "http", enabled: true, base_url: "https://device.example", directory_permissions: { write: ["desktop"], deny: [] } },
];
const legacyRow = { id: "ssh-row", device_id: "legacySsh123", type: "ssh", name: "旧 SSH 设备", enabled: true, updated_at: "historical" };
rows.push(legacyRow);
let failSave = true, remoteOnline = true, holdSave = false, releaseSave, failInitialStatus = true;
try {
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1100, height: 850 } });
  page.setDefaultTimeout(10000);
  page.on("pageerror", error => errors.push(error.message));
  await page.route("**/api/**", async route => {
    const request = route.request(), path = new URL(request.url()).pathname;
    if (!path.startsWith("/api/")) return route.continue();
    const body = request.method() === "GET" ? null : request.postDataJSON();
    const json = (value, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(value) });
    if (path === "/api/auth/me") return json({ authEnabled: false, user: { userId: "local-user", username: "local-user", displayName: "Local" } });
    if (path === "/api/engine-connections") return json({ connections: [createEngineConnectionFixture("local-user")] });
    if (path === "/api/sessions/status") return json({ items: [], server_time: new Date().toISOString() });
    if (path === "/api/permission/presets") return json({ presets: [] });
    if (path === "/api/devices") return json({ items: rows, default_device_id: "local", ssh_devices_available: true });
    if (path === "/api/devices/status" && failInitialStatus) return json({ error: "设备状态请求失败", code: "DEVICE_UNAVAILABLE" }, 503);
    if (path === "/api/devices/status") return json(createDeviceStatusFixture([
      { device_id: "local", type: "local", capabilities: { directories: { downloads: "/fixture/downloads", documents: "/fixture/documents" } } },
      { device_id: "remote", online: remoteOnline, capabilities: remoteOnline ? { directories: { desktop: "/remote/desktop" } } : {} },
    ]));
    if (path === "/api/devices/test" && body?.id === "remote") return json({ ok: true, capabilities: { shell: true } });
    if (path === "/api/devices/delete" && body?.id === legacyRow.id) {
      assert.deepEqual(body, { id: legacyRow.id });
      rows.splice(rows.indexOf(legacyRow), 1);
      return json({ ok: true });
    }
    if (path === "/api/devices/directory-permissions") {
      calls.push(body);
      if (failSave) return json({ code: "VALIDATION_FAILED", error: "保存失败测试" }, 400);
      if (holdSave) await new Promise(resolve => { releaseSave = resolve; });
      const { device_id, write, deny } = body;
      const row = rows.find(item => item.device_id === device_id);
      row.directory_permissions = { write, deny };
      return json({ device_id, directory_permissions: row.directory_permissions, updated: true });
    }
    if (path === "/api/files/browser-roots" || path === "/api/files/list") {
      folderRequests.push({ path, body });
      if (body.deviceId === "remote" && !remoteOnline) return json({ error: "远程目录请求失败", code: "DEVICE_UNAVAILABLE" }, 503);
      assert.equal(body.deviceId, "local");
      if (path === "/api/files/browser-roots") return json({ deviceId: "local", os: "posix", user_home: "/fixture/local", roots: [{ name: "Root", path: "/fixture/local" }], locations: [
        { id: "home", name: "用户目录", path: "/fixture/local" },
        { id: "downloads", name: "下载", path: "/fixture/downloads" },
        { id: "documents", name: "文稿", path: "/fixture/documents" },
      ] });
      return json({ deviceId: "local", path: body.path, entries: body.path === "/fixture/local" ? [{ name: "projects", type: "directory", size: 0, modified_at: 0 }] : [] });
    }
    if (path === "/api/settings/device-env") return json({ public_env: {}, devices: rows.map(row => ({ device_id: row.device_id, env: {} })) });
    if (path === "/api/settings") return json({});
    if (path === "/api/models/model-policy") return json([]);
    if (isSessionCatalogRequest(path)) return fulfillSessionCatalog(route, []);
    if (["/api/projects", "/api/providers", "/api/models", "/api/models/available", "/api/tools"].includes(path)) return json({ items: [], total: 0 });
    unexpected.push(path);
    return json({ error: "Unexpected fixture request" }, 501);
  });
  await page.goto(`${origin}/#/settings/sandbox`);
  await page.waitForURL(`${origin}/#/settings/devices`);
  const navigation = page.getByRole("navigation", { name: "设置导航" });
  for (const name of ["常用", "能力扩展", "设备与环境", "会话记录"]) await navigation.getByRole("heading", { name, exact: true }).waitFor();
  assert.equal(await navigation.getByRole("button", { name: /沙箱/ }).count(), 0);
  assert.equal(await navigation.getByTestId("btn-settings-devices").getAttribute("aria-current"), "page");
  async function openPermissions(name) {
    const editor = page.getByRole("dialog", { name: "编辑设备", exact: true });
    if (await editor.isVisible()) { await editor.getByRole("button", { name: "取消", exact: true }).click(); await editor.waitFor({ state: "hidden" }); }
    await page.getByRole("button", { name: `${name}：更多操作`, exact: true }).click();
    await page.getByRole("menuitem", { name: "编辑设备", exact: true }).click();
    await editor.getByRole("tab", { name: "权限路径", exact: true }).click();
    return editor;
  }
  const group = (editor, side) => editor.getByRole("group", { name: side === "write" ? "额外允许写入" : "禁止访问", exact: true });
  async function save(editor, expected) {
    const done = page.waitForResponse(response => response.url().includes("/api/devices/directory-permissions"));
    await editor.getByRole("button", { name: "保存目录权限", exact: true }).click();
    await done;
    await editor.getByRole("button", { name: "保存目录权限", exact: true }).waitFor();
    await page.waitForFunction(() => !document.querySelector(".device-editor-dialog .el-button.is-loading"));
    assert.deepEqual(calls.at(-1), expected);
  }
  async function choose(editor, side, location, child) {
    const savesBefore = calls.length;
    await group(editor, side).getByRole("button", { name: "添加文件夹", exact: true }).click();
    const picker = page.getByRole("dialog", { name: "选择 本机 的文件夹", exact: true });
    await picker.waitFor();
    assert.equal(await picker.getByRole("button", { name: /选择设备/ }).count(), 0);
    await picker.getByRole("button", { name: location, exact: true }).click();
    if (child) {
      await picker.getByRole("button", { name: child, exact: true }).click();
      await picker.getByRole("navigation", { name: "目录导航" }).getByRole("button", { name: child, exact: true }).waitFor();
      assert.ok(folderRequests.some(call => call.path === "/api/files/list" && call.body.path.endsWith(`/${child}`)));
    }
    assert.equal(calls.length, savesBefore, "browsing must not save permissions");
    await picker.getByRole("button", { name: "使用当前文件夹", exact: true }).click();
    await picker.waitFor({ state: "hidden" });
  }
  let local = await openPermissions("本机");
  assert.equal(await local.getByRole("checkbox").count(), 0, "no special-case preset controls remain");
  await group(local, "write").getByText("下载", { exact: true }).waitFor();
  await group(local, "deny").getByText("文稿", { exact: true }).waitFor();
  await local.getByRole("button", { name: "重试", exact: true }).waitFor();
  assert.equal(await group(local, "write").getByRole("button", { name: "添加文件夹", exact: true }).isDisabled(), false);
  // Even a failed status refresh must not prevent direct folder browsing. Cancel preserves legacy tokens.
  await group(local, "write").getByRole("button", { name: "添加文件夹", exact: true }).click();
  const initialPicker = page.getByRole("dialog", { name: "选择 本机 的文件夹", exact: true });
  await initialPicker.getByRole("button", { name: "projects", exact: true }).waitFor();
  await initialPicker.getByRole("button", { name: "取消", exact: true }).click();
  await initialPicker.waitFor({ state: "hidden" });
  failInitialStatus = false;
  await local.getByRole("button", { name: "重试", exact: true }).click();
  await group(local, "write").getByText("/fixture/downloads", { exact: true }).waitFor();
  await group(local, "deny").getByText("/fixture/documents", { exact: true }).waitFor();
  await save(local, { device_id: "local", write: ["downloads"], deny: ["documents"] });
  await local.getByRole("alert").filter({ hasText: "保存失败测试" }).waitFor();
  assert.equal(await group(local, "write").getByText("/fixture/downloads", { exact: true }).count(), 1, "failed save retains draft");
  failSave = false;
  await save(local, { device_id: "local", write: ["downloads"], deny: ["documents"] });
  await page.reload(); local = await openPermissions("本机");
  await group(local, "write").getByText("/fixture/downloads", { exact: true }).waitFor();
  // Selecting the same resolved folder is deduplicated; moving it to the other group removes the old token.
  await choose(local, "write", "下载");
  assert.equal(await group(local, "write").getByRole("button", { name: /^移除 / }).count(), 1);
  await choose(local, "deny", "下载");
  assert.equal(await group(local, "write").getByRole("button", { name: /^移除 / }).count(), 0);
  await group(local, "deny").getByText("/fixture/downloads", { exact: true }).waitFor();
  await choose(local, "write", "下载");
  assert.equal(await group(local, "deny").getByText("/fixture/downloads", { exact: true }).count(), 0);
  await choose(local, "write", "用户目录", "projects");
  await group(local, "write").getByText("/fixture/local/projects", { exact: true }).waitFor();
  // Old named entries remain removable without rewriting their identity on ordinary saves.
  await group(local, "deny").getByRole("button", { name: /^移除 / }).click();
  await save(local, { device_id: "local", write: ["/fixture/downloads", "/fixture/local/projects"], deny: [] });
  await page.reload(); local = await openPermissions("本机");
  await group(local, "write").getByText("/fixture/local/projects", { exact: true }).waitFor();
  assert.equal(await local.getByRole("checkbox").count(), 0);
  for (const theme of ["dark", "light"]) {
    await page.evaluate(theme => document.documentElement.classList.toggle("dark", theme === "dark"), theme);
    await page.screenshot({ path: `/tmp/permission-paths-picker-only-${theme}.png` });
    assert.equal(await local.evaluate(element => element.scrollWidth > element.clientWidth + 1), false);
  }
  // Existing HTTP devices still expose their connection test on the card.
  await local.getByRole("button", { name: "取消", exact: true }).click();
  await local.waitFor({ state: "hidden" });
  const httpCard = page.getByRole("article").filter({ has: page.getByRole("heading", { name: "远程设备", exact: true }) });
  await httpCard.getByRole("button", { name: "远程设备：更多操作", exact: true }).click();
  await page.getByRole("menuitem", { name: "测试连接", exact: true }).click();
  const httpResult = page.getByRole("dialog", { name: "连接测试", exact: true });
  await httpResult.getByText("已连通", { exact: true }).waitFor();
  await httpResult.getByRole("button", { name: "完成", exact: true }).click();
  await httpResult.waitFor({ state: "hidden" });
  // Offline presets still appear by name, and opening/cancelling an unavailable picker retains their draft.
  remoteOnline = false; await page.reload();
  const offline = await openPermissions("远程设备");
  await group(offline, "write").getByText("桌面", { exact: true }).waitFor();
  await group(offline, "write").getByRole("button", { name: "添加文件夹", exact: true }).click();
  const offlinePicker = page.getByRole("dialog", { name: "选择 远程设备 的文件夹", exact: true });
  await offlinePicker.getByText("设备当前不可用，请检查设备连接后重试", { exact: true }).waitFor();
  await offlinePicker.getByRole("button", { name: "取消", exact: true }).click(); await offlinePicker.waitFor({ state: "hidden" });
  await group(offline, "write").getByText("桌面", { exact: true }).waitFor();
  await group(offline, "write").getByRole("button", { name: /^移除 / }).click();
  await save(offline, { device_id: "remote", write: [], deny: [] });
  // A response from an abandoned editor cannot overwrite a fresh editor's local deletion.
  local = await openPermissions("本机"); holdSave = true;
  await group(local, "write").getByRole("button", { name: "移除 /fixture/local/projects", exact: true }).click();
  await local.getByRole("button", { name: "保存目录权限", exact: true }).click();
  await page.waitForFunction(() => !!document.querySelector(".device-editor-dialog .el-button.is-loading"));
  await local.getByRole("button", { name: "取消", exact: true }).click(); await local.waitFor({ state: "hidden" });
  local = await openPermissions("本机");
  await group(local, "write").getByRole("button", { name: "移除 /fixture/downloads", exact: true }).click();
  const responseDone = page.waitForResponse(response => response.url().includes("/api/devices/directory-permissions"));
  releaseSave(); holdSave = false; await responseDone;
  assert.equal(await group(local, "write").getByText("/fixture/downloads", { exact: true }).count(), 0);
  assert.equal(await group(local, "write").getByText("/fixture/local/projects", { exact: true }).count(), 1, "late save cannot replace reopened draft");
  await page.evaluate(async () => { (await import("/src/utils/userScope.ts")).adoptUserScope("other-user"); });
  await page.getByRole("dialog", { name: "编辑设备", exact: true }).waitFor({ state: "hidden" });
  assert.ok(folderRequests.some(call => call.path === "/api/files/list" && call.body.path === "/fixture/downloads"), "common-location selection performs real fixture folder requests");
  await page.reload();
  await checkSshDeviceSettings(page, legacyRow);
  assert.deepEqual(errors, []); assert.deepEqual(unexpected, []);
  console.log("PASS picker-only permissions, account isolation, SSH installation entry and unsupported SSH record deletion");
} finally { await browser.close(); }
