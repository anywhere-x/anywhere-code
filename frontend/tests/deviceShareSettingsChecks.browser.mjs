// Exercised by devicesDataRoot.browser.mjs with the real settings component and Chromium clipboard.
import assert from "node:assert/strict";

const ndjsonPath = "/api/engine-connections/device-host/selection";
const sharePath = "/api/devices/share/";
const localId = "builtin:local";
const sourceId = "cloud-connection";
const builtinEngineId = "fixture-local";
const sourceAddress = "https://cloud.example.com/deployment";
const productId = "fixture-product";
const localToken = "synthetic-local-share-device-token";
export const shareLocalRow = { id: localId, device_id: "local", name: "本机", type: "local", managed_by: "builtin", enabled: true,
  config: { root_path: "/fixture/local" }, updated_at: "2026-04-02T12:00:00.000Z" };

export function createDeviceShareFixture(tokenFor) {
  const requests = [];
  const receipts = new Map();
  const gates = new Map();
  let loseReceipt = false;
  let rootUnavailable = false;
  let next = 0;
  function configuration(row) {
    const common = { format: "anywhere-device", version: 1, name: row.name, root_path: row.config.root_path };
    if (row.type === "ws") return { ...common, type: "ws", ws: row.ws, device_token: tokenFor(row.id) };
    return { ...common, type: "http", base_url: row.base_url, ...(row.tls_ca_pem ? { tls_ca_pem: row.tls_ca_pem } : {}),
      ...(row.https_installed ? { runtime_device_id: row.device_id } : {}), device_token: tokenFor(row.id) };
  }
  function engines(owner) {
    const cloud = { owner_user_id: owner, connection_id: sourceId, name: "云端引擎", endpoint: sourceAddress,
      product_id: productId, kind: "manual_remote", state: "active", credential_configured: true, configuration_sharing_allowed: true,
      // The local-device grant is on by default at creation and backfilled for active manual remote
      // connections by the v3 upgrade; without it the remote channel is never observed.
      local_device_allowed: true,
      connection_revision: "1", product_auth_version: "1", product_key_version: "1", created_at: "", updated_at: "" };
    return [{ ...cloud, connection_id: builtinEngineId, name: "桌面引擎", kind: "builtin_local", endpoint: "http://127.0.0.1:9010" }, cloud];
  }
  async function waitAtGate(kind) {
    const gate = gates.get(kind);
    if (!gate) return;
    gates.delete(kind);
    gate.enter();
    await gate.wait;
  }
  return {
    configuration,
    requests,
    dropNextReceipt() { loseReceipt = true; },
    rejectNextRoot() { rootUnavailable = true; },
    hold(kind) {
      let enter, release;
      const entered = new Promise(resolve => { enter = resolve; });
      const wait = new Promise(resolve => { release = resolve; });
      gates.set(kind, { enter, wait });
      return { entered, release };
    },
    async handle({ path, body, route, request, rows, account, includeBuiltin, json }) {
      if (path === "/api/engine-connections") return json({ connections: engines(account).filter(connection => includeBuiltin || connection.kind !== "builtin_local") });
      if (path === ndjsonPath) {
        // Read-only per-connection channel status (design.md:59). It no longer selects an Engine and no
        // window claim is derived from it: the local-device export is addressed by its body connection_id.
        assert.deepEqual(Object.keys(body).sort(), ["connection_id", "selection_revision", "window_id"]);
        assert.equal(body.connection_id, sourceId);
        return route.fulfill({ contentType: "application/x-ndjson", body: '{"state":"ready"}\n' });
      }
      assert.equal(request.method(), "POST");
      const kind = path.slice(sharePath.length);
      requests.push({ kind, body, account });
      if (kind === "export") {
        assert.deepEqual(Object.keys(body).sort(), ["expected_updated_at", "id"]);
        const row = rows.find(item => item.id === body.id);
        assert.ok(row?.device_token_configured && !row.managed_by, "only the owner's saved token is read");
        if (row.updated_at !== body.expected_updated_at) return json({ code: "DEVICE_SETTINGS_CHANGED", error: "Opaque stale result" }, 409);
        const result = configuration(row);
        await waitAtGate(kind);
        return json(result);
      }
      assert.equal(kind, "import");
      const { configuration: input, connection_id, request_id, description } = body;
      const keys = ["configuration", "connection_id", "expected_connection_revision", "request_id"];
      if (description !== undefined) {
        keys.splice(2, 0, "description");
        assert.equal(typeof description, "string");
        assert.ok(description.trim());
      }
      assert.deepEqual(Object.keys(body).sort(), keys);
      assert.equal(body.expected_connection_revision, "1");
      assert.match(request_id, /^[a-f0-9-]{36}$/);
      assert.equal(connection_id, input.type === "ws" ? sourceId : builtinEngineId);
      if (rootUnavailable) {
        rootUnavailable = false;
        return json({ code: "DEVICE_SHARE_ROOT_UNAVAILABLE", error: `Opaque root failure ${input.device_token}` }, 422);
      }
      const key = `${account}:${request_id}`;
      const replay = receipts.get(key);
      if (replay) {
        assert.deepEqual(replay.input, body, "a retry must use the original connection, identity and configuration");
        return json(replay.receipt);
      }
      const exists = rows.find(row => row.type === input.type && (input.type === "ws" ? row.ws?.endpoint === input.ws.endpoint : row.base_url === input.base_url));
      const receipt = exists ? { id: exists.id, device_id: exists.device_id, created: false }
        : { id: `import-row-${++next}`, device_id: `share-dev-${next}`, created: true };
      if (!exists) {
        const { name, root_path, type } = input;
        rows.push({ id: receipt.id, device_id: receipt.device_id, name, type, description, enabled: true, device_token_configured: true,
          config: { root_path }, updated_at: "2026-04-02T12:04:00.000Z",
          ...(type === "ws" ? { ws: input.ws } : { base_url: input.base_url, tls_ca_pem: input.tls_ca_pem }) });
      }
      receipts.set(key, { input: body, receipt });
      if (loseReceipt) { loseReceipt = false; return route.abort("failed"); }
      return json(receipt);
    },
  };
}

export async function checkDeviceShareSettings({ page, origin, rows, fixtureCatalogues, owner, share, loadFixtureAccount,
  sourceRow, wsRow, manualRow, legacy, assertTokenAbsent, selectEngine, navigate, failList, countDeviceCreates }) {
  await page.context().grantPermissions(["clipboard-read", "clipboard-write"], { origin });
  const button = (root, name) => root.getByRole("button", { name, exact: true });
  const item = name => page.getByRole("menuitem", { name, exact: true });
  const card = name => page.getByRole("article").filter({ has: page.getByRole("heading", { name, exact: true }) });
  const more = name => button(card(name), `${name}：更多操作`);
  const add = button(page, "添加设备");
  const dialog = page.getByRole("dialog", { name: "添加设备", exact: true });
  const field = label => dialog.getByLabel(label, { exact: true });
  const pasteConfiguration = button(dialog, "粘贴配置信息");
  const editor = page.getByRole("textbox", { name: "连接信息（JSON）", exact: true });
  const apply = button(page, "确认");
  const save = button(dialog, "添加设备");
  const cancel = async () => { await button(dialog, "取消").click(); await dialog.waitFor({ state: "hidden" }); };
  const clipboard = () => page.evaluate(() => navigator.clipboard.readText());
  const editorFocused = () => editor.evaluate(node => node === document.activeElement);
  const imports = () => share.requests.filter(request => request.kind === "import");
  const writes = () => [imports().length, countDeviceCreates()];
  async function openPastePopover() {
    await pasteConfiguration.click();
    const editorElement = await editor.elementHandle();
    try { await page.waitForFunction(node => document.activeElement === node, editorElement); }
    finally { await editorElement.dispose(); }
    const bounds = await editor.boundingBox();
    assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= page.viewportSize().width);
    assert.equal(await button(page, "从剪贴板粘贴").count(), 0);
  }
  async function pasteIntoEditor(text) {
    await page.evaluate(value => navigator.clipboard.writeText(value), text);
    await editor.press("ControlOrMeta+a");
    await page.keyboard.press("ControlOrMeta+v");
  }
  async function applyConfiguration() {
    const before = writes();
    await apply.click();
    await editor.waitFor({ state: "hidden" });
    assert.deepEqual(writes(), before, "the popover Confirm only fills the form");
  }
  async function assertMasked(label, token) {
    const credential = field(label);
    assert.equal(await credential.getAttribute("type"), "password");
    assert.equal(await credential.inputValue(), token);
    assert.equal((await dialog.innerText()).includes(token), false);
  }
  const selectCurrent = () => page.evaluate(async () => (await import("/src/services/engineSelection.ts")).currentEngine.value?.connection_id);
  const copyItem = item("复制连接信息");
  const narrowViewport = { width: 430, height: 760 };
  await page.setViewportSize(narrowViewport);
  rows.push({ ...shareLocalRow }, { ...manualRow, id: "unshareable", device_id: "unshareable", name: "无设备令牌", device_token_configured: false });
  await loadFixtureAccount(owner, true, true);
  assert.equal(await add.count(), 1);
  // This card was installed earlier in the run, so it carries its Runtime action next to "more actions". How
  // many buttons it has follows from the device; what the narrow layout owes is that "more actions" is there
  // and stays inside the card.
  assert.equal(await more(sourceRow.name).count(), 1);
  const rowBounds = await card(sourceRow.name).boundingBox();
  const menuBounds = await more(sourceRow.name).boundingBox();
  assert.ok(menuBounds.x >= rowBounds.x && menuBounds.x + menuBounds.width <= rowBounds.x + rowBounds.width);
  assert.equal(await selectCurrent(), builtinEngineId);
  for (const name of [legacy.name, "无设备令牌", shareLocalRow.name]) {
    await more(name).click();
    await item("编辑设备").waitFor();
    assert.equal(await copyItem.count(), 0, `${name} cannot be copied`);
    await more(name).click();
    await item("编辑设备").waitFor({ state: "hidden" });
  }
  assert.equal(share.requests.length, 0);

  async function copy(row, { keyboard = false } = {}) {
    const trigger = more(row.name);
    if (keyboard) {
      await trigger.focus();
      await trigger.press("ArrowDown");
    } else await trigger.click();
    const menuId = await trigger.getAttribute("aria-controls");
    const command = page.getByRole("menu").and(page.locator(`[id="${menuId}"]`)).getByRole("menuitem", { name: "复制连接信息", exact: true });
    await command.waitFor();
    assert.equal(await command.getAttribute("aria-disabled"), "false");
    if (keyboard) await command.focus();
    const [request] = await Promise.all([
      page.waitForRequest(request => new URL(request.url()).pathname === `${sharePath}export`),
      keyboard ? command.press("Enter") : command.click(),
    ]).catch(error => { throw new Error(`The ${row.name} copy action did not send an export request`, { cause: error }); });
    await command.waitFor({ state: "hidden" });
    if (keyboard) assert.equal(await trigger.evaluate(node => node === document.activeElement), true);
    assert.deepEqual(request.postDataJSON(), { id: row.id, expected_updated_at: row.updated_at });
    await page.getByText("已复制连接信息。内容含设备访问凭据，请妥善保管。", { exact: true }).last().waitFor();
    const expected = share.configuration(row);
    await page.waitForFunction(async token => (await navigator.clipboard.readText()).includes(token), expected.device_token);
    const text = await clipboard();
    const parsed = JSON.parse(text);
    assert.deepEqual(parsed, expected);
    assert.equal(text.replace(/\r\n/g, "\n"), JSON.stringify(parsed, null, 2));
    assert.equal(await page.getByRole("dialog").count(), 0);
    await assertTokenAbsent(share.configuration(row).device_token);
    return text;
  }

  const httpsText = await copy(sourceRow, { keyboard: true });
  const wsText = await copy(wsRow);
  const copiedText = await copy(rows.find(row => row.id === manualRow.id));
  assert.equal(share.requests.length, 3);
  // copiedText is the last successful copy. Later checks compare against it to prove that an abandoned
  // or rejected copy leaves the clipboard untouched.

  // Device settings keep the builtin connection's view (design.md:19). Like the real app, only arriving
  // at the home route makes the home preference the device view. This fixture directory does contain a
  // builtin connection, so leaving home must resolve the device view back to it, not to no engine, while
  // the saved home preference itself is untouched. Every hand-written wait below is bounded.
  const bounded = (promise, label, ms = 15000) => Promise.race([
    promise, new Promise((_, reject) => setTimeout(() => reject(new Error(`Fixture wait "${label}" timed out`)), ms)),
  ]);
  const engineValue = name => page.evaluate(async name => (await import("/src/services/engineSelection.ts"))[name].value?.connection_id, name);
  const hostState = () => page.evaluate(async () => (await import("/src/services/engineSelection.ts")).deviceHostState.value.state);
  const view = {};
  await navigate("home");
  // Before the home picker chooses, the fixture directory has selected its one available builtin
  // connection (engineConnections.ts setConnections default), and that is the device view on every route.
  view.beforeChoice = await selectCurrent();
  await selectEngine(sourceId);
  // Only on the home route does the home preference become the device view (engineNavigation.ts:63).
  // Off that route the same picker choice would leave the device view on the builtin connection, so
  // the device view following it here is itself the proof that the home route was reached.
  await bounded(page.waitForFunction(async connectionId =>
    (await import("/src/services/engineSelection.ts")).currentEngine.value?.connection_id === connectionId, sourceId),
  "home route made the home preference the device view");
  view.remoteOnHome = await selectCurrent();
  // With the remote connection chosen on home, its own channel is observed there: a read-only status
  // stream keyed by connection_id (design.md:59).
  await bounded(page.waitForFunction(async () =>
    (await import("/src/services/engineSelection.ts")).deviceHostState.value.state === "ready"), "home remote channel became ready on the page");
  view.onHome = await hostState();
  // Leaving home for settings, exactly as a user would: the device view reverts to the builtin connection
  // although the saved home preference still names the remote connection.
  await navigate("settings-devices");
  await bounded(page.waitForFunction(async connectionId =>
    (await import("/src/services/engineSelection.ts")).currentEngine.value?.connection_id !== connectionId, sourceId),
  "settings route reverted the device view");
  view.inSettings = await hostState();
  // Two different things: the saved home preference (what the user chose on home) and the device view
  // the settings page actually resolves to. Label them precisely so the evidence cannot be misread.
  view.homePreference = await engineValue("homeEngine");
  view.deviceView = await selectCurrent();
  console.log(`DEVICE_SHARE_SETTINGS_VIEW ${JSON.stringify(view)}`);
  assert.equal(view.beforeChoice, builtinEngineId, "the device view starts on the builtin connection");
  assert.equal(view.remoteOnHome, sourceId, "on the home route the home preference is the device view");
  assert.equal(view.onHome, "ready", "the home route observes the chosen remote channel as ready");
  // The builtin connection has no remote channel, so the device-host state there is idle by definition
  // (engineSelection.ts:165). That is the builtin connection's view, not a lost claim: the local-device
  // export lives on the engines settings page and is addressed by its explicit connection_id, never by
  // a window selection (design.md:59/:60/:73; covered on the real engines page by
  // engineConnections.browser.mjs).
  assert.equal(view.inSettings, "idle");
  assert.equal(view.homePreference, sourceId, "leaving home does not change the saved home preference");
  assert.equal(view.deviceView, builtinEngineId, "device settings resolve to the builtin connection's view");
  // The settings page still shows the builtin view: no local-device export is issued for the device
  // view, and the builtin local row keeps offering no copy action (its copy lives on the engines page).
  assert.equal(share.requests.filter(request => request.kind === "export-local").length, 0);
  await more(shareLocalRow.name).click();
  await item("编辑设备").waitFor();
  assert.equal(await copyItem.count(), 0);
  await more(shareLocalRow.name).click();
  await item("编辑设备").waitFor({ state: "hidden" });

  // A→B→A while the credential read is unresolved must not paste stale data.
  const hold = share.hold("export");
  const pendingExport = page.waitForRequest(request => new URL(request.url()).pathname === `${sharePath}export`);
  await more(sourceRow.name).click();
  await copyItem.click();
  const oldRequest = await pendingExport;
  const abandoned = page.waitForEvent("requestfailed", request => request === oldRequest);
  try {
    await bounded(hold.entered, "export credential read reached the fixture");
    await selectEngine(builtinEngineId);
    await selectEngine(sourceId);
    assert.equal((await abandoned).failure()?.errorText, "net::ERR_ABORTED");
  } finally { hold.release(); }
  assert.equal(await clipboard(), copiedText);

  // A server revision change leaves the clipboard and visible UI free of the old secret.
  const newer = { ...sourceRow, updated_at: "2026-04-02T12:02:00.000Z" };
  rows[rows.findIndex(row => row.id === sourceRow.id)] = newer;
  await more(sourceRow.name).click();
  await copyItem.click();
  await page.getByText("设备设置已变更。请刷新列表后重试。", { exact: true }).waitFor();
  assert.equal(await clipboard(), copiedText);

  const recipient = "device-share-recipient";
  await loadFixtureAccount(recipient, true, true);
  const destination = fixtureCatalogues.get(recipient);
  assert.deepEqual(destination, []);
  assert.equal(await add.count(), 1, "the empty catalog has the same single header entry");
  const httpsConfiguration = JSON.parse(httpsText);
  const initialWrites = writes();
  await add.click();
  await field("设备名称").waitFor();
  assert.equal(await field("设备名称").inputValue(), "");
  assert.equal(await editor.count(), 0, "the header action directly opens the device form");
  await openPastePopover();
  assert.equal(await apply.isDisabled(), true);
  await pasteIntoEditor(httpsText);
  await editor.getByText(httpsConfiguration.device_token, { exact: false }).waitFor();
  assert.equal(await apply.isEnabled(), true);
  assert.equal(await editorFocused(), true, "pasting retains the CodeMirror caret");
  await editor.press("Escape");
  await editor.waitFor({ state: "hidden" });
  assert.equal(await field("设备名称").inputValue(), "");
  assert.deepEqual(writes(), initialWrites);
  await assertTokenAbsent(httpsConfiguration.device_token);

  await openPastePopover();
  assert.equal(await apply.isDisabled(), true, "the popover opens with an empty document");
  const pasted = { ...httpsConfiguration, name: "通过粘贴配置的 HTTPS 设备" };
  await pasteIntoEditor(JSON.stringify(pasted, null, 2).slice(0, -1));
  await page.getByRole("alert").getByText("连接信息无效。请检查 JSON 格式和设备连接字段。", { exact: true }).waitFor();
  assert.equal(await apply.isDisabled(), true, "an unfinished JSON edit must disable Confirm");
  assert.deepEqual(writes(), initialWrites);
  await page.keyboard.insertText("}");
  await page.getByRole("alert").getByText(/连接信息无效/).waitFor({ state: "hidden" });
  assert.equal(await editorFocused(), true, "validation must retain the CodeMirror caret");
  await applyConfiguration();
  assert.equal(await dialog.getByRole("tab", { name: "HTTP(S) 设备", exact: true }).getAttribute("aria-selected"), "true");
  assert.equal(await field("设备名称").inputValue(), pasted.name);
  assert.equal(await field("设备服务地址").inputValue(), pasted.base_url);
  if (!await field("CA 证书（可选）").isVisible()) await button(dialog, "高级设置").click();
  assert.equal(await field("数据根目录").inputValue(), pasted.root_path);
  // An HTTPS device calls its credential an access token; "device token" is the WebSocket device's word for it.
  await assertMasked("访问令牌", pasted.device_token);
  assert.equal(await field("CA 证书（可选）").inputValue(), pasted.tls_ca_pem);
  await dialog.getByText(/通过\s*桌面引擎.*验证设备/).waitFor();
  const edited = { ...pasted, name: "粘贴后改名的 HTTPS 设备", root_path: "/srv/shared-device-data" };
  const description = "通过分享配置添加的测试设备";
  await field("设备名称").fill(edited.name);
  await field("数据根目录").fill(edited.root_path);
  await field("备注（可选）").fill(description);
  share.dropNextReceipt();
  await save.click();
  await dialog.getByRole("alert").getByText(/未收到添加结果/).waitFor();
  assert.equal(destination.length, 1);
  failList();
  await button(dialog, "重试").click();
  await dialog.getByRole("alert").getByText(/设备已添加，但未能刷新设备列表/).waitFor();
  assert.deepEqual(imports()[0].body, imports()[1].body);
  assert.deepEqual(imports()[0].body.configuration, edited);
  assert.equal(imports()[0].body.description, description);
  await assertTokenAbsent(edited.device_token);
  await button(dialog, "刷新设备列表").click();
  await dialog.waitFor({ state: "hidden" });
  await card(edited.name).getByText("HTTPS 设备", { exact: true }).waitFor();
  await card(edited.name).getByText(description, { exact: true }).waitFor();
  assert.equal(imports().length, 2);
  assert.equal(destination.length, 1);
  assert.notEqual(destination[0].device_id, sourceRow.device_id);
  await assertTokenAbsent(edited.device_token);

  // A pasted credential belongs to its original connection target.
  const beforeTargetEdit = writes();
  await add.click();
  await openPastePopover();
  await pasteIntoEditor(httpsText);
  await applyConfiguration();
  await assertMasked("访问令牌", httpsConfiguration.device_token);
  await field("设备服务地址").fill("https://another-device.example.com:9443");
  assert.equal(await field("访问令牌").inputValue(), "");
  await dialog.getByText("请重新填写这台设备的访问令牌。", { exact: true }).waitFor();
  assert.equal(await save.isDisabled(), true);
  await cancel();
  assert.deepEqual(writes(), beforeTargetEdit);
  await assertTokenAbsent(httpsConfiguration.device_token);

  const wsConfiguration = JSON.parse(wsText);
  await add.click();
  await openPastePopover();
  await pasteIntoEditor(wsText);
  await applyConfiguration();
  assert.equal(await dialog.getByRole("tab", { name: "WebSocket 设备", exact: true }).getAttribute("aria-selected"), "true");
  assert.equal(await field("设备名称").inputValue(), wsConfiguration.name);
  // The Engine is chosen, not typed: its address and product come with the choice, so neither can be read as a
  // field. That the pasted configuration led to the cloud Engine is what the "verified through" line below says.
  for (const label of ["云端引擎地址", "产品编号"]) assert.equal(await field(label).count(), 0, `${label} is not typed in: the chosen Engine supplies it`);
  assert.equal(await field("Endpoint").inputValue(), wsConfiguration.ws.endpoint);
  await assertMasked("设备令牌", wsConfiguration.device_token);
  await dialog.getByText(/通过\s*云端引擎.*验证设备/).waitFor();
  assert.equal(await selectCurrent(), builtinEngineId);
  share.rejectNextRoot();
  await save.click();
  const rootError = dialog.getByRole("alert").getByText(/无法读取设备的数据根目录/);
  await rootError.waitFor();
  assert.equal((await rootError.innerText()).includes(wsConfiguration.device_token), false);
  assert.equal(destination.filter(row => row.type === "ws").length, 0);
  await save.click();
  await dialog.waitFor({ state: "hidden" });
  // A WS device issued by the cloud Engine is read from the cloud Engine's view, so it has a state of its own
  // on this page — not just the name of its owner. The fixture's cloud Engine does not reach it, so it is
  // offline. The card still says which Engine issued it, and it is tested through that Engine.
  const importedWs = card(wsRow.name);
  await importedWs.getByText("离线", { exact: true }).waitFor();
  assert.equal(await importedWs.locator(".device-engine-name").innerText(), "云端引擎");
  assert.equal(await importedWs.locator(".is-online").count(), 0);
  assert.equal(await importedWs.getByText("属于 云端引擎", { exact: true }).count(), 0, "a readable device shows its state, not an owner label");
  await more(wsRow.name).click();
  await item("编辑设备").waitFor();
  await item("测试连接").waitFor();
  await more(wsRow.name).click();
  await item("编辑设备").waitFor({ state: "hidden" });
  assert.deepEqual(imports().at(-1).body.configuration, wsConfiguration);
  assert.equal(imports().at(-1).body.connection_id, sourceId);
  assert.equal(await selectCurrent(), builtinEngineId);
  await assertTokenAbsent(wsConfiguration.device_token);

  await add.click();
  await openPastePopover();
  await pasteIntoEditor(wsText);
  await applyConfiguration();
  await save.click();
  await dialog.waitFor({ state: "hidden" });
  await page.getByText("设备已在列表中。", { exact: true }).last().waitFor();
  assert.equal(destination.filter(row => row.type === "ws").length, 1);

  await add.click();
  await openPastePopover();
  const missing = JSON.parse(wsText);
  missing.ws.product_id = "unowned-product-for-same-engine-url";
  await pasteIntoEditor(JSON.stringify(missing, null, 2));
  await applyConfiguration();
  // No connected Engine issues that product at that address, so none can be chosen for the device. The product
  // is not a field to read back; what the user gets is the way to an Engine that can.
  await dialog.getByRole("link", { name: "前往引擎设置", exact: true }).waitFor();
  assert.ok(await save.isDisabled());
  assert.equal(await dialog.getByRole("link", { name: "前往引擎设置" }).getAttribute("href"), "/settings/engines");
  const beforeCancel = writes();
  await cancel();
  assert.deepEqual(writes(), beforeCancel);
  await assertTokenAbsent(wsConfiguration.device_token);

  // The desktop bridge also uses direct paste. Changing type drops the pasted credential.
  await page.evaluate(() => { window.anywhereDesktop = {}; });
  await add.click();
  await openPastePopover();
  assert.equal(await apply.isDisabled(), true);
  await pasteIntoEditor(wsText);
  await applyConfiguration();
  await assertMasked("设备令牌", wsConfiguration.device_token);
  await dialog.getByRole("tab", { name: "HTTP(S) 设备", exact: true }).click();
  await assertTokenAbsent(wsConfiguration.device_token);
  await cancel();
  await page.evaluate(() => { delete window.anywhereDesktop; });
  await assertTokenAbsent(httpsConfiguration.device_token);
  assert.equal(await page.evaluate(tokens => [localStorage, sessionStorage].some(storage => Object.values(storage).some(value => tokens.some(token => value.includes(token)))),
    [httpsConfiguration.device_token, wsConfiguration.device_token, localToken]), false);
}
