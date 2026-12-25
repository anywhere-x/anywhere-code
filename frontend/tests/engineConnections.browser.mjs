/** Full frontend workflow automation. Explicit authorization: isolated Playwright profiles, ephemeral fixture server, no real backend/profile. */
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, writeFile, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { closeFixturePage } from "./fixtures/browserPage.mjs";
const require = createRequire(import.meta.url);
const moduleName = process.env.PLAYWRIGHT_MODULE;
assert.ok(moduleName && process.env.PLAYWRIGHT_BROWSERS_PATH, "Set the matching Playwright module and browser cache declared in 验证说明.md");
assert.ok(process.env.CHAT_TEST_URL, "Set CHAT_TEST_URL to an unused http://127.0.0.1:PORT for the isolated dist fixture");
const fixtureUrl = new URL(process.env.CHAT_TEST_URL);
assert.ok(fixtureUrl.protocol === "http:" && fixtureUrl.hostname === "127.0.0.1" && fixtureUrl.port
  && ![9001, 9002].includes(Number(fixtureUrl.port)) && fixtureUrl.href === `${fixtureUrl.origin}/`, "CHAT_TEST_URL must be an isolated loopback origin");
const { chromium } = require(moduleName);
const playwrightVersion = require(`${moduleName}/package.json`).version;
const fixtureDist = process.env.ENGINE_FIXTURE_DIST;
const fixtureIndex = fixtureDist ? join(fixtureDist, "index.html") : new URL("../dist/index.html", import.meta.url);
const indexHash = createHash("sha256").update(await readFile(fixtureIndex)).digest("hex");
const output = await mkdtemp(join(tmpdir(), "anywhere-engine-ui-browser-"));
const child = spawn(process.execPath, [fileURLToPath(new URL("./engineConnections.fixture-server.mjs", import.meta.url))], {
  env: { ...process.env, ENGINE_FIXTURE_PORT: fixtureUrl.port }, stdio: ["ignore", "pipe", "pipe"],
});
let serverStderr = "";
child.stderr.on("data", chunk => { serverStderr += chunk; });
const childExit = once(child, "close");
let browser, origin;
const pageErrors = [], responses = [], external = [], observations = [], engineWrites = [];
const createPath = "/api/engine-connections";
const candidateTestPath = `${createPath}/test`;
const candidatePaths = [createPath, candidateTestPath];
const deviceHostPath = `${createPath}/device-host/selection`;
const selectPath = id => `${createPath}/${id}/select`;
const remoteASelectGate = "select:remote-a";
const remoteAReadyGate = "device-host-ready:remote-a";
const isCandidateRejection = response => candidatePaths.includes(response.path) && response.query === "" && response.status === 400;
const isCandidateSaveUnavailable = response => response.path === createPath && response.query === "" && response.status === 503;
const isIdentityRejection = response => [`${createPath}/remote-a/test`, selectPath("remote-a")].includes(response.path) && response.query === "" && response.status === 501;
const selectionRequests = audit => audit.requests.filter(request => request.path.startsWith(`${createPath}/`) && request.path.endsWith("/select"));
const sharingRequests = audit => audit.requests.filter(request => request.path.endsWith("/sharing"));
const disclosureTitle = "远程引擎会收到什么";
const chooseAgainMessage = "这台引擎尚不可用，请在首页输入框上方重新选择。";
const fixtureKeyLine = "fixture-only-secret-never-a-real-credential";
const fixtureDeviceToken = "fixture-only-local-device-token";
const registrationPath = "/api/devices/local-registration-credentials";
const localSharePath = "/api/devices/share/export-local";
const registrationTitle = "查看 WebSocket 凭据";
const redactFixtureSecrets = text => text.replaceAll(fixtureKeyLine, "[fixture-redacted]").replaceAll(fixtureDeviceToken, "[fixture-redacted]");
async function waitFor(predicate, label, timeout = 10000) {
  const until = Date.now() + timeout;
  while (Date.now() < until) { if (await predicate()) return; await new Promise(yes => setTimeout(yes, 30)); }
  throw new Error(`Timed out: ${label}`);
}
async function control(input = {}) {
  const response = await fetch(`${origin}/__fixture/control`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(input) });
  assert.equal(response.status, 200); return response.json();
}
async function instrument(page) {
  page.setDefaultTimeout(12000);
  page.on("pageerror", error => pageErrors.push(error.message));
  page.on("response", response => { const url = new URL(response.url()); if (url.pathname.startsWith("/api/")) responses.push({ path: url.pathname, query: url.search, status: response.status() }); });
  page.on("request", request => {
    const { pathname } = new URL(request.url());
    if (request.method() !== "GET" && pathname !== deviceHostPath && (pathname === createPath || pathname.startsWith(`${createPath}/`))) engineWrites.push(pathname);
  });
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) { external.push(`${url.origin}${url.pathname}`); return route.abort(); }
    return route.continue();
  });
}
async function screenshot(page, name) {
  assert.equal(await page.locator('[name="engine-private-key"]').count(), 0, "credential drafts must be closed before screenshots");
  assert.equal(await page.getByRole("dialog", { name: registrationTitle, exact: true }).count(), 0, "registration credentials must be closed before screenshots");
  await page.screenshot({ path: join(output, `${name}.png`), fullPage: true });
}
const enginePicker = page => page.getByRole("button", { name: /^切换引擎，当前为 / });
const engineMenu = page => page.getByRole("dialog", { name: "选择Harness运行位置", exact: true });
const manageEngines = page => engineMenu(page).getByRole("button", { name: "管理引擎…", exact: true });
const engineOption = (page, name) => engineMenu(page).getByRole("button").filter({ has: page.getByText(name, { exact: true }) });
async function assertHomeEngine(page, id, name = engineNames[id]) {
  await editor(page).waitFor();
  const button = page.getByRole("button", { name: `切换引擎，当前为 ${name}`, exact: true });
  await button.waitFor();
  const kind = id === "builtin" ? "builtin_local" : "manual_remote";
  await button.locator(`svg[data-engine-kind="${kind}"]`).waitFor();
  assert.equal((await button.innerText()).trim(), name);
  assert.equal(await enginePicker(page).count(), 1);
  assert.equal(new URL(page.url()).hash, "#/", "Home has no engine query");
}
async function sessionEngine(page, sessionId) {
  const identity = await page.waitForFunction(id => {
    const route = document.querySelector("#app").__vue_app__.config.globalProperties.$router.currentRoute.value;
    return route.name === "chat" && route.params.sessionId === id && route.meta.resolvedEngineSession?.identity.connection_id;
  }, sessionId);
  return identity.jsonValue();
}
async function goHome(page) {
  if (new URL(page.url()).hash.startsWith("#/settings/")) {
    await page.getByRole("button", { name: "回到会话", exact: true }).click();
    await page.waitForURL(url => !url.hash.startsWith("#/settings/"));
  }
  if (new URL(page.url()).hash !== "#/") await page.getByTestId("btn-new-session").click();
  await page.waitForURL("**/#/");
  await editor(page).waitFor();
}
async function activateAndReadResponse(page, button, path, { method = "POST", keyboard = false } = {}) {
  const [response] = await Promise.all([
    page.waitForResponse(response => new URL(response.url()).pathname === path && response.request().method() === method),
    keyboard ? page.keyboard.press("Enter") : button.click(),
  ]);
  return response;
}
async function assertNoSeparateAuthorization(page) {
  assert.equal(await page.getByRole("button", { name: /^(授权使用|撤销授权|添加并授权|保存并授权)$/ }).count(), 0);
  assert.equal(await page.getByRole("dialog", { name: disclosureTitle, exact: true }).count(), 0);
}
const engineNames = { builtin: "此电脑", "remote-a": "Remote A fixture", "remote-b": "Remote B fixture" };
const localDevicePath = id => `${createPath}/${id}/local-device`;
const localDeviceWrites = audit => audit.requests.filter(request => request.path.endsWith("/local-device"));
const localSwitch = card => card.getByRole("switch", { name: "此电脑接入该引擎", exact: true });
const localCopy = card => card.getByRole("button", { name: "复制连接信息", exact: true });
const localRetry = card => card.getByRole("button", { name: "重试设备连接", exact: true });
const localConnecting = "WebSocket · 连接中";
const localReady = "WebSocket · 已连接";
// The composer never names the transport: its chip reports the same plain connection state as any other device.
const chipConnecting = "连接中";
const chipReady = "已启用";
const localError = "本机设备连接失败。请重试连接，若仍失败，请检查引擎地址和网络。";
async function changeLocalDevice(page, id, allow, name = engineNames[id]) {
  const before = await control();
  const connection = before.connections.find(item => item.connection_id === id);
  const toggle = localSwitch(record(page, name));
  assert.equal(await toggle.getAttribute("aria-checked"), String(!allow));
  await toggle.focus();
  const response = await activateAndReadResponse(page, toggle, localDevicePath(id), { keyboard: true });
  assert.equal(response.status(), 200);
  assert.deepEqual(response.request().postDataJSON(), { allow, expected_revision: connection.connection_revision });
  const updated = { ...connection, local_device_allowed: allow, connection_revision: String(BigInt(connection.connection_revision) + 1n) };
  assert.deepEqual(await response.json(), updated);
  await waitFor(async () => await toggle.getAttribute("aria-checked") === String(allow), `local device ${id} = ${allow}`);
  return updated;
}
async function openEngines(page) {
  await goHome(page);
  await enginePicker(page).click();
  await manageEngines(page).click();
  await page.waitForURL("**/#/settings/engines");
  await page.getByRole("heading", { name: "引擎", exact: true }).waitFor();
}
async function assertManagementCard(page, name) {
  const card = record(page, name);
  await card.waitFor();
  const iconButton = card.getByRole("button", { name: `更改${name}的图标颜色`, exact: true });
  const kind = name === engineNames.builtin ? "builtin_local" : "manual_remote";
  await iconButton.locator(`svg[data-engine-kind="${kind}"]`).waitFor();
  assert.equal(await iconButton.locator("svg").count(), 1, "the color button shows only the engine glyph");
  assert.equal(await iconButton.locator("circle").count(), 0);
  if (kind === "builtin_local") await card.getByText("在当前电脑上运行", { exact: true }).waitFor();
  assert.equal(await card.getByRole("button", { name, exact: true }).count(), 0);
  assert.equal(await card.getByText("当前使用", { exact: true }).count(), 0);
  assert.equal(await enginePicker(page).count(), 0);
}
async function choose(page, id, { keyboard = false, name = engineNames[id] } = {}) {
  await goHome(page);
  const beforeUrl = page.url();
  const historyLength = await page.evaluate(() => history.length);
  const before = await control();
  const connection = before.connections.find(item => item.connection_id === id);
  assert.ok(connection);
  await enginePicker(page).click();
  const button = engineOption(page, name);
  const alreadySelected = await button.getAttribute("aria-pressed") === "true";
  let expectedRequests = [];
  if (connection.kind === "builtin_local" || (alreadySelected && connection.configuration_sharing_allowed)) {
    if (keyboard) await button.press("Enter");
    else await button.click();
  } else {
    if (keyboard) await button.focus();
    const path = selectPath(id);
    const response = await activateAndReadResponse(page, button, path, { keyboard });
    assert.equal(response.status(), 200);
    assert.deepEqual(await response.json(), {
      ...connection, configuration_sharing_allowed: true,
      connection_revision: connection.configuration_sharing_allowed ? connection.connection_revision : String(BigInt(connection.connection_revision) + 1n),
    });
    expectedRequests = [{ path, method: "POST", query: {}, body: { expected_revision: connection.connection_revision } }];
  }
  await assertHomeEngine(page, id, name);
  await engineMenu(page).waitFor({ state: "hidden" });
  assert.equal(page.url(), beforeUrl);
  assert.equal(await page.evaluate(() => history.length), historyLength, "choosing an engine does not add a history entry");
  await assertNoSeparateAuthorization(page);
  const audit = await control();
  assert.deepEqual(selectionRequests(audit).slice(selectionRequests(before).length), expectedRequests, "one activation commits at most one remote selection request");
  assert.deepEqual(sharingRequests(audit), sharingRequests(before));
  assert.deepEqual(localDeviceWrites(audit), localDeviceWrites(before), "picking a draft engine never authorizes this device");
  assert.deepEqual(audit.connections.filter(item => item.connection_id !== id), before.connections.filter(item => item.connection_id !== id));
}
const editor = page => page.locator('.home-view .cm-content[contenteditable="true"]');
const record = (page, name) => page.getByRole("group", { name: "引擎", exact: true }).locator("article").filter({ has: page.getByRole("heading", { name, exact: true }) });

async function checkOwnerProjects(page) {
  const trigger = page.getByRole("button", { name: /^选择项目：/ });
  const menu = page.getByRole("dialog", { name: "选择项目", exact: true });
  await trigger.click();
  for (const title of ["Only A fixture project", "Only B fixture project"]) await menu.getByText(title, { exact: true }).waitFor();
  await trigger.click();
  await menu.waitFor({ state: "hidden" });
}

async function setEngineIconColor(page, name, color) {
  const trigger = record(page, name).getByRole("button", { name: `更改${name}的图标颜色`, exact: true });
  const palette = record(page, name).getByRole("group", { name: "图标颜色", exact: true });
  await trigger.click();
  const option = palette.getByRole("button", { name: color, exact: true });
  await option.click();
  assert.equal(await option.getAttribute("aria-pressed"), "true");
  assert.equal(await trigger.getAttribute("aria-expanded"), "true");
  assert.equal(await trigger.locator("svg").count(), 1, "an expanded palette does not add a badge to the glyph");
  const stroke = await trigger.locator(".engine-icon-outline").evaluate(path => getComputedStyle(path).stroke);
  await option.press("Escape");
  await palette.waitFor({ state: "hidden" });
  assert.equal(await trigger.evaluate(button => document.activeElement === button), true);
  return stroke;
}

async function pickerGlyph(button, label, kind) {
  const icon = button.locator(`svg[data-engine-kind="${kind}"]`);
  await icon.waitFor();
  const [glyphBox, labelBox] = await Promise.all([icon.boundingBox(), button.getByText(label, { exact: true }).boundingBox()]);
  assert.ok(glyphBox.width > 0 && glyphBox.width <= 24 && glyphBox.x + glyphBox.width <= labelBox.x, `${label} has a compact leading icon`);
  assert.equal(await icon.getAttribute("aria-hidden"), "true");
  assert.equal(await icon.locator("circle").count(), 0, "picker icons do not carry a runtime ring");
  return icon.locator(".engine-icon-outline").evaluate(path => ({ shape: path.getAttribute("d"), stroke: getComputedStyle(path).stroke }));
}

async function checkEngineIcons(page, colors) {
  await goHome(page);
  await assertHomeEngine(page, "remote-b");
  const home = await pickerGlyph(enginePicker(page), engineNames["remote-b"], "manual_remote");
  const theme = await page.locator("html").evaluate(element => element.classList.contains("dark") ? "dark" : "light");
  await screenshot(page, `home-engine-${theme}-fixture`);
  await enginePicker(page).click();
  const local = await pickerGlyph(engineOption(page, engineNames.builtin), engineNames.builtin, "builtin_local");
  const remoteA = await pickerGlyph(engineOption(page, engineNames["remote-a"]), engineNames["remote-a"], "manual_remote");
  const remoteB = await pickerGlyph(engineOption(page, engineNames["remote-b"]), engineNames["remote-b"], "manual_remote");
  assert.notEqual(local.shape, home.shape, "the current computer and the remote cloud use distinct artwork");
  assert.deepEqual(home, remoteB, "the trigger matches the selected menu option");
  assert.equal(remoteA.stroke, colors.red);
  assert.equal(remoteB.stroke, colors.blue);
  await screenshot(page, `home-engine-menu-${theme}-fixture`);
  await enginePicker(page).click();
  await page.getByTestId("btn-settings").click();
  await page.waitForURL("**/#/settings/models");
  const entry = page.getByTestId("btn-settings-engines");
  const rocket = entry.locator('svg[viewBox="0 0 1024 1024"]').filter({ has: page.locator("path") });
  await rocket.waitFor();
  assert.equal(await rocket.evaluate(svg => {
    const paths = [...svg.querySelectorAll("path")];
    return paths.length >= 2 && paths.every(path => path.getAttribute("fill") === "currentColor"
      && getComputedStyle(path).fill === getComputedStyle(path).color && !path.isPointInFill(new DOMPoint(512, 454)))
      && paths.some(path => path.isPointInFill(new DOMPoint(512, 875)));
  }), true, "the settings category retains its monochrome navigation icon");
  await entry.click();
  await page.waitForURL("**/#/settings/engines");
}

async function fieldPaint(field) {
  return field.evaluate(input => {
    // The text control or any of its wrappers can paint the edge. The dialog frame is not part of it.
    const probe = document.createElement("span");
    input.parentElement.append(probe);
    const color = token => {
      probe.style.color = `var(${token})`;
      return getComputedStyle(probe).color;
    };
    const primary = color("--color-primary"), danger = color("--el-color-danger");
    probe.remove();
    const shadows = [], outlines = [], borders = [];
    for (let element = input; element && element !== input.form; element = element.parentElement) {
      const style = getComputedStyle(element);
      if (style.boxShadow !== "none") shadows.push(style.boxShadow);
      if (style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0) outlines.push(style.outline);
      for (const edge of ["Top", "Right", "Bottom", "Left"]) {
        const borderColor = style[`border${edge}Color`];
        if (parseFloat(style[`border${edge}Width`]) > 0 && borderColor !== "rgba(0, 0, 0, 0)") borders.push(borderColor);
      }
    }
    return { focused: input === document.activeElement, focusVisible: input.matches(":focus-visible"), primary, danger, shadows, outlines, borders };
  });
}
const insetEdge = color => `${color} 0px 0px 0px 1px inset`;
async function assertNormalFocus(field, label, keyboard = false) {
  let paint;
  await waitFor(async () => {
    paint = await fieldPaint(field);
    return paint.focused && paint.shadows.includes(insetEdge(paint.primary));
  }, `${label}: theme focus edge`);
  if (keyboard) assert.equal(paint.focusVisible, true, `${label}: keyboard focus is visible`);
  assert.deepEqual(paint.shadows, [insetEdge(paint.primary)], `${label}: one 1px inset edge`);
  assert.deepEqual(paint.outlines, [], `${label}: no outer outline`);
  assert.deepEqual(paint.borders, [], `${label}: no second border`);
}
async function assertInlineError(dialog, fields, invalidField, message) {
  const alert = dialog.getByRole("alert");
  await dialog.getByText(message, { exact: true }).waitFor();
  assert.equal(await alert.count(), 1, "only the field error is announced");
  assert.equal(await alert.innerText(), message);
  const errorId = await alert.getAttribute("id");
  assert.ok(errorId, "the visible error can be associated with the field");
  const [inputBox, errorBox] = await Promise.all([invalidField.boundingBox(), alert.boundingBox()]);
  assert.ok(inputBox && errorBox && errorBox.y >= inputBox.y + inputBox.height - 1 &&
    errorBox.x < inputBox.x + inputBox.width && errorBox.x + errorBox.width > inputBox.x, "the message sits below its input");
  await waitFor(async () => {
    const paint = await fieldPaint(invalidField);
    return paint.focused && paint.shadows.includes(insetEdge(paint.danger));
  }, `${message} focuses and highlights the affected field`);
  for (const field of fields) {
    const paint = await fieldPaint(field);
    assert.equal([...paint.shadows, ...paint.borders, ...paint.outlines].some(value => value.includes(paint.danger)), field === invalidField);
    assert.equal(await field.getAttribute("aria-invalid") === "true", field === invalidField);
    assert.equal((await field.getAttribute("aria-describedby") ?? "").split(/\s+/).includes(errorId), field === invalidField);
  }
}

async function assertConnectionNotice(dialog, action, { http = false, targetChanged = false } = {}) {
  const description = await action.getAttribute("aria-describedby");
  assert.ok(description, "the action references the inline connection notice");
  const notice = dialog.locator(`[id=${JSON.stringify(description)}]`);
  await notice.waitFor();
  const text = await notice.innerText();
  for (const term of ["消息", "附件", "模型密钥", "设备凭据", "环境变量", "配置", "解密"]) {
    assert.ok(text.includes(term), `the usage notice mentions ${term}`);
  }
  const warning = text.split("\n").find(line => /\bHTTP\b/.test(line));
  if (http) assert.match(warning ?? "", /(?:截取|拦截|篡改|未加密)/, "the inline notice explains the HTTP transport risk");
  else assert.equal(warning, undefined, "HTTPS has no HTTP-specific warning");
  if (targetChanged) assert.match(text, /(?:重新|再次)选择/, "changing the target requires an explicit new selection");
}

async function checkAddEngine(page, colors) {
  await assertHomeEngine(page, "remote-b");
  const dialog = page.getByRole("dialog", { name: "添加引擎", exact: true });
  const labels = ["名称", "连接地址", "产品编号", "产品认证私钥"];
  const fields = labels.map(label => dialog.getByLabel(label, { exact: true }));
  const [name, endpoint, product, key] = fields;
  const test = dialog.getByRole("button", { name: "测试连接", exact: true });
  const add = dialog.getByRole("button", { name: "添加", exact: true });
  const openAddDialog = async () => {
    await page.getByRole("button", { name: "添加引擎", exact: true }).click();
    await dialog.waitFor();
    await assertNoSeparateAuthorization(page);
  };
  for (const [theme, label] of [["light", "浅色"], ["dark", "深色"]]) {
    await page.goto(`${origin}/#/settings/appearance`);
    await page.getByRole("radio", { name: label, exact: true }).check();
    await waitFor(() => page.locator("html").evaluate((el, dark) => el.classList.contains("dark") === dark, theme === "dark"), `${label}主题已生效`);
    await checkEngineIcons(page, colors);
    await openAddDialog();
    assert.equal(await key.evaluate(input => input instanceof HTMLTextAreaElement && input.rows > 1), true);
    for (const [index, field] of fields.entries()) {
      await field.click();
      await assertNormalFocus(field, `${label} ${labels[index]} mouse`);
    }
    await page.mouse.move(0, 0);
    await page.keyboard.press("Tab");
    assert.equal(await test.evaluate(button => button === document.activeElement), true);
    for (const [index, field] of [...fields.entries()].reverse()) {
      await page.keyboard.press("Shift+Tab");
      await assertNormalFocus(field, `${label} ${labels[index]} keyboard`, true);
    }
    if (theme === "light") {
      await dialog.getByRole("button", { name: "取消", exact: true }).click();
      await dialog.waitFor({ state: "hidden" });
    }
  }
  observations.push("the real add-engine dialog uses one 1px theme inset edge for mouse and keyboard focus in light and dark, including its multiline key input");

  const engineName = "Added remote engine fixture", productId = "fixture-candidate-product";
  const httpEndpoint = "http://candidate.fixture.invalid:8080/engine-prefix";
  const invalidEndpoint = `${httpEndpoint}#fragment`;
  const keyDraft = `${fixtureKeyLine}\n${fixtureKeyLine}-second-line`;
  const settingsUrl = page.url();
  const before = await control({ invalidCandidateEndpoints: [invalidEndpoint] });
  const writeStart = engineWrites.length;
  const candidateRequests = audit => audit.requests.filter(r => r.method === "POST" && candidatePaths.includes(r.path));
  async function assertDirectoryUnchanged() {
    const audit = await control();
    assert.deepEqual(audit.connections, before.connections);
    assert.deepEqual(selectionRequests(audit), selectionRequests(before));
    assert.deepEqual(sharingRequests(audit), sharingRequests(before));
    assert.equal(await record(page, engineName).count(), 0);
  }
  await endpoint.fill(httpEndpoint);
  await product.fill(productId);
  await key.fill(keyDraft);
  await assertConnectionNotice(dialog, add, { http: true });
  for (const action of [test, add]) {
    await product.click();
    await action.click();
    await assertInlineError(dialog, fields, name, "请输入名称。");
    assert.deepEqual(engineWrites.slice(writeStart), [], "missing name makes no engine write or test request");
  }
  assert.equal(candidateRequests(await control()).length, 0, "required-field failures never reach the fixture");
  await name.fill(engineName);

  const expectedRequests = [];
  const verified = dialog.getByText("连接验证通过", { exact: true });
  async function submit(action, path, address, { status = 200, code, keyboard = false } = {}) {
    const response = await activateAndReadResponse(page, action, path, { keyboard });
    assert.equal(response.status(), status, `${path} with ${address}`);
    if (code) assert.equal((await response.json()).code, code);
    expectedRequests.push({ path, body: {
      name: engineName, endpoint: address, product_id: productId, private_key_pem: "[fixture-redacted]",
    } });
    return response;
  }
  async function assertDraft(address) {
    assert.equal(await name.inputValue(), engineName);
    assert.equal(await endpoint.inputValue(), address);
    assert.equal(await product.inputValue(), productId);
    assert.equal(await key.evaluate((input, value) => input.value === value, keyDraft), true, "private-key draft is retained verbatim");
  }
  await endpoint.fill(invalidEndpoint);
  for (const [action, path] of [[test, candidateTestPath], [add, createPath]]) {
    await submit(action, path, invalidEndpoint, { status: 400, code: "ENGINE_ENDPOINT_INVALID" });
    await assertInlineError(dialog, fields, endpoint, "请输入有效的 HTTP 或 HTTPS 地址，地址中不能包含用户名、密码、查询参数或片段。");
    assert.equal(await verified.count(), 0);
    await assertDraft(invalidEndpoint);
  }
  await assertDirectoryUnchanged();

  await endpoint.fill(httpEndpoint);
  await submit(test, candidateTestPath, httpEndpoint);
  await verified.waitFor();
  await dialog.getByRole("alert").waitFor({ state: "hidden" });
  assert.notEqual(await endpoint.getAttribute("aria-invalid"), "true");
  await assertDraft(httpEndpoint);
  await assertDirectoryUnchanged();

  await control({ unavailableCandidateSaveEndpoint: httpEndpoint });
  await submit(add, createPath, httpEndpoint, { status: 503, code: "ENGINE_UNAVAILABLE" });
  const saveError = dialog.getByRole("alert");
  await saveError.waitFor();
  assert.equal(await saveError.innerText(), "无法连接引擎，请检查网络和地址后重试。");
  await assertDraft(httpEndpoint);
  await assertDirectoryUnchanged();
  const beforeCancel = engineWrites.length;
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(engineWrites.length, beforeCancel, "cancelling a filled add form sends no write");
  await assertDirectoryUnchanged();

  await control({ unavailableCandidateSaveEndpoint: null });
  await openAddDialog();
  assert.equal(await key.inputValue(), "", "reopening the add dialog clears the cancelled key draft");
  await name.fill(engineName);
  await endpoint.fill(httpEndpoint);
  await product.fill(productId);
  await key.fill(keyDraft);
  await assertConnectionNotice(dialog, add, { http: true });
  await endpoint.press("Enter");
  await dialog.waitFor();
  await assertDirectoryUnchanged();
  assert.deepEqual(engineWrites.slice(writeStart), expectedRequests.map(({ path }) => path), "Enter in the address field does not add the engine");
  await test.focus();
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  assert.equal(await add.evaluate(button => button === document.activeElement), true, "Add is keyboard reachable");
  const added = await (await submit(add, createPath, httpEndpoint, { keyboard: true })).json();
  await dialog.waitFor({ state: "hidden" });
  await assertManagementCard(page, engineName);
  assert.equal(page.url(), settingsUrl, "adding keeps the current settings page");
  assert.equal(await localSwitch(record(page, engineName)).getAttribute("aria-checked"), "true");
  await assertNoSeparateAuthorization(page);
  assert.equal(added.configuration_sharing_allowed, true);
  assert.equal(added.local_device_allowed, true);
  assert.equal(added.connection_revision, "1");
  assert.equal(added.endpoint, httpEndpoint);
  assert.equal(added.product_id, productId);

  const audit = await control();
  const requests = candidateRequests(audit);
  assert.deepEqual(engineWrites.slice(writeStart), expectedRequests.map(({ path }) => path));
  assert.deepEqual(requests.map(({ path, body }) => ({ path, body })), expectedRequests);
  assert.deepEqual(selectionRequests(audit), selectionRequests(before), "adding never selects the new engine");
  assert.deepEqual(sharingRequests(audit), sharingRequests(before), "one add action registers a usable connection");
  assert.equal(JSON.stringify(audit).includes(fixtureKeyLine), false, "the fixture never exports the key draft");
  assert.deepEqual(audit.connections, [...before.connections, added]);
  await goHome(page);
  await assertHomeEngine(page, "remote-b");
  observations.push("the add dialog describes the data and HTTP risk. Both actions retain drafts after field errors. Testing, failures and cancellation leave the directory unchanged. One Add registers a usable connection and keeps the current draft engine. The Home chip and menu show the configured engine colors and computer/cloud artwork in both themes");
  return added;
}

async function checkAddedEngineActions(page, created) {
  const { connection_id: id, name, endpoint: originalEndpoint } = created;
  await choose(page, id, { name });
  await openEngines(page);
  const settingsUrl = page.url();
  const originalCard = record(page, name);
  await assertManagementCard(page, name);
  await originalCard.getByText(localReady, { exact: true }).waitFor();
  const originalObserver = (await control()).deviceHostSelections.findLast(entry => !entry.closedBy && entry.connection_id === id);
  assert.ok(originalObserver);

  const before = await control();
  const editPath = `${createPath}/${id}`;
  const edits = audit => audit.requests.filter(request => request.path === editPath && request.method === "PATCH");
  const dialog = page.getByRole("dialog", { name: "编辑引擎连接", exact: true });
  const save = dialog.getByRole("button", { name: "保存", exact: true });
  const renamed = `${name} renamed`;
  await record(page, name).getByRole("button", { name: "编辑", exact: true }).click();
  await dialog.getByLabel("名称", { exact: true }).fill(renamed);
  assert.equal(await save.getAttribute("aria-describedby"), null, "a name-only edit needs no target change notice");
  const rename = await activateAndReadResponse(page, save, editPath, { method: "PATCH" });
  assert.equal(rename.status(), 200);
  const renamedConnection = { ...created, name: renamed, connection_revision: "2" };
  assert.deepEqual(await rename.json(), renamedConnection);
  await dialog.waitFor({ state: "hidden" });
  await assertManagementCard(page, renamed);
  assert.equal(page.url(), settingsUrl);
  await goHome(page);
  await assertHomeEngine(page, id, renamed);
  await openEngines(page);

  const card = record(page, renamed);
  const editedEndpoint = "https://candidate.fixture.invalid:8443/engine-prefix";
  async function openAddressEdit() {
    await card.getByRole("button", { name: "编辑", exact: true }).click();
    const address = dialog.getByLabel("连接地址", { exact: true });
    assert.equal(await address.inputValue(), originalEndpoint);
    await address.fill(editedEndpoint);
    await assertConnectionNotice(dialog, save, { targetChanged: true });
    await assertNoSeparateAuthorization(page);
  }
  await openAddressEdit();
  await dialog.getByRole("button", { name: "取消", exact: true }).click();
  await dialog.waitFor({ state: "hidden" });
  let audit = await control();
  assert.equal(edits(audit).length, 1, "cancelling an edited address sends no patch");
  assert.deepEqual(audit.connections.find(connection => connection.connection_id === id), renamedConnection);

  await openAddressEdit();
  await save.focus();
  const edit = await activateAndReadResponse(page, save, editPath, { method: "PATCH", keyboard: true });
  assert.equal(edit.status(), 200);
  const changed = { ...renamedConnection, endpoint: editedEndpoint, configuration_sharing_allowed: false, connection_revision: "3" };
  assert.deepEqual(await edit.json(), changed);
  await dialog.waitFor({ state: "hidden" });
  await card.getByText(editedEndpoint, { exact: true }).waitFor();
  assert.equal(page.url(), settingsUrl);
  await assertManagementCard(page, renamed);
  await waitFor(async () => {
    const { deviceHostSelections: observers } = await control();
    return observers.find(entry => entry.id === originalObserver.id)?.closedBy &&
      observers.some(entry => entry.connection_id === id && entry.selection_revision === "3" && !entry.closedBy);
  }, "changing the target replaces the old status observation");
  await card.getByText(localReady, { exact: true }).waitFor();
  assert.equal(await localSwitch(card).getAttribute("aria-checked"), "true", "changing target preserves this connection's device grant");
  audit = await control();
  assert.deepEqual(sharingRequests(audit), sharingRequests(before));
  assert.deepEqual(selectionRequests(audit), selectionRequests(before), "saving a changed address never selects it yet");
  const [ordinaryEdit, addressEdit] = edits(audit).map(request => request.body);
  assert.equal(edits(audit).length, 2);
  assert.equal(ordinaryEdit.expected_revision, "1");
  assert.equal(ordinaryEdit.name, renamed);
  assert.equal(addressEdit.expected_revision, "2");
  assert.equal(addressEdit.endpoint, editedEndpoint);
  assert.ok([ordinaryEdit, addressEdit].every(body => !("private_key_pem" in body) && !("allow_configuration_snapshot" in body)));
  await goHome(page);
  await assertHomeEngine(page, id, renamed);
  await page.reload();
  await assertHomeEngine(page, id, renamed);
  assert.deepEqual(selectionRequests(await control()), selectionRequests(audit), "reload does not re-enable an edited target");
  await choose(page, id, { name: renamed });
  observations.push("renaming preserves the draft preference and grants. Saving a different address keeps the device grant and draft preference while resetting configuration sharing until the next explicit Home selection");

  await openEngines(page);
  await assertManagementCard(page, renamed);
  const stop = card.getByRole("button", { name: "停用", exact: true });
  const stopDialog = page.getByRole("dialog", { name: "停用", exact: true });
  const confirmStop = stopDialog.getByRole("button", { name: "停用", exact: true });
  const beforeStop = await control();
  await stop.click();
  await stopDialog.getByText(/已提交的数据.*运行中的任务/).waitFor();
  await stopDialog.getByRole("button", { name: "取消", exact: true }).click();
  await stopDialog.waitFor({ state: "hidden" });
  assert.deepEqual(sharingRequests(await control()), sharingRequests(beforeStop), "cancelling Stop leaves the engine usable");
  await stop.click();
  const sharingPath = `${editPath}/sharing`;
  const stopped = await activateAndReadResponse(page, confirmStop, sharingPath);
  assert.equal(stopped.status(), 200);
  assert.deepEqual(await stopped.json(), { ...changed, connection_revision: "5" });
  await stopDialog.waitFor({ state: "hidden" });
  await stop.waitFor({ state: "hidden" });
  await assertManagementCard(page, renamed);
  await assertNoSeparateAuthorization(page);
  await card.getByText(localReady, { exact: true }).waitFor();
  audit = await control();
  assert.deepEqual(audit.localChannels[id], { state: "ready" }, "stopping configuration sharing preserves the independent device grant");
  assert.deepEqual(localDeviceWrites(audit), localDeviceWrites(beforeStop));
  assert.deepEqual(sharingRequests(audit).slice(sharingRequests(beforeStop).length), [
    { path: sharingPath, method: "POST", query: {}, body: { expected_revision: "4", allow_configuration_snapshot: false } },
  ]);
  assert.deepEqual(selectionRequests(audit), selectionRequests(beforeStop));
  await goHome(page);
  await assertHomeEngine(page, id, renamed);
  await editor(page).fill("Stopped engine fixture cannot send");
  await page.getByRole("button", { name: "发送 (Enter)", exact: true }).click();
  await page.getByText(chooseAgainMessage, { exact: true }).waitFor();
  await assertHomeEngine(page, id, renamed);
  const sessionWrites = value => value.requests.filter(request => ["/api/sessions/create", "/api/sessions/chat"].includes(request.path));
  const blocked = await control();
  assert.deepEqual(sessionWrites(blocked), sessionWrites(audit), "a stopped engine sends or creates nothing");
  assert.deepEqual(selectionRequests(blocked), selectionRequests(audit));
  assert.deepEqual(sharingRequests(blocked), sharingRequests(audit));
  await choose(page, id, { name: renamed });
  assert.match(await editor(page).innerText(), /Stopped engine fixture cannot send/);
  await openEngines(page);
  const remove = card.getByRole("button", { name: "移除", exact: true });
  await remove.click();
  const confirmation = page.getByRole("dialog").filter({ hasText: /移除此连接后/ });
  const removed = await activateAndReadResponse(page, confirmation.getByRole("button", { name: "确认", exact: true }), editPath, { method: "DELETE" });
  assert.equal(removed.status(), 200);
  assert.deepEqual(removed.request().postDataJSON(), { expected_revision: "6" });
  await card.getByText("当前不可用", { exact: true }).waitFor();
  assert.equal(await localSwitch(card).count(), 0);
  const afterRemoval = await control();
  assert.equal(afterRemoval.connections.find(item => item.connection_id === id).state, "removed");
  assert.equal(afterRemoval.localChannels[id], undefined);
  await goHome(page);
  await enginePicker(page).click();
  await engineMenu(page).waitFor();
  assert.equal(await engineOption(page, renamed).count(), 0, "removed connections cannot be picked");
  await enginePicker(page).click();
  observations.push("Stop can be cancelled without a write. Confirming it preserves the draft and local device grant while blocking sending until explicit Home reselection. Removing the unreferenced connection excludes it from the picker");
}

async function assertNarrowLocalCard(page, local) {
  const viewport = page.viewportSize();
  assert.ok(viewport);
  const width = 320;
  const name = local.getByRole("heading", { name: "本地设备", exact: true });
  const type = local.getByText("本地设备", { exact: true }).and(local.locator("span"));
  const status = local.getByText("已启用", { exact: true });
  const menu = local.getByRole("button", { name: "本地设备：更多操作", exact: true });
  const textGeometry = locator => locator.evaluate(element => {
    const range = document.createRange();
    range.selectNodeContents(element);
    const box = rect => ({ x: rect.x, y: rect.y, width: rect.width, height: rect.height });
    const lines = Array.from(range.getClientRects(), box).filter(rect => rect.width > 0 && rect.height > 0);
    return { box: box(element.getBoundingClientRect()), lines };
  });
  const contains = (outer, inner) => inner && inner.width > 0 && inner.height > 0
    && inner.x >= outer.x - 1 && inner.x + inner.width <= outer.x + outer.width + 1
    && inner.y >= outer.y - 1 && inner.y + inner.height <= outer.y + outer.height + 1;
  try {
    await page.setViewportSize({ ...viewport, width });
    await page.evaluate(async () => { await document.fonts.ready; });
    const [card, nameText, typeText, statusBox, menuBox] = await Promise.all([
      local.boundingBox(), textGeometry(name), textGeometry(type), status.boundingBox(), menu.boundingBox(),
    ]);
    assert.ok(card && card.width < width && card.x >= 0 && card.x + card.width <= width + 1, "the local device row fits the narrow viewport");
    for (const [label, text] of [["name", nameText], ["type", typeText]]) {
      assert.equal(text.lines.length, 1, `the device ${label} fits on one line`);
      assert.ok(contains(text.box, text.lines[0]) && contains(card, text.lines[0]), `the device ${label} is fully readable: ${JSON.stringify(text)}`);
    }
    assert.ok(nameText.lines[0].y + nameText.lines[0].height <= typeText.lines[0].y + 1, "the name and type lines do not overlap");
    assert.ok(contains(card, statusBox), `the failure status fits inside the local device row: ${JSON.stringify({ card, statusBox })}`);
    assert.ok(contains(card, menuBox), `the action menu fits inside the local device row: ${JSON.stringify({ card, menuBox })}`);
  } finally {
    await page.setViewportSize(viewport);
  }
}

async function checkLocalDeviceStatus(page) {
  await page.addInitScript(() => {
    const copies = window.fixtureDeviceShareCopies = [];
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: {
      async write(items) { copies.push(await (await items[0].getType("text/plain")).text()); },
      async writeText(text) { copies.push(text); },
    } });
  });
  await page.goto(`${origin}/#/`);
  await assertHomeEngine(page, "builtin");
  await openEngines(page);
  const a = record(page, engineNames["remote-a"]), b = record(page, engineNames["remote-b"]);
  assert.equal(await localSwitch(record(page, engineNames.builtin)).count(), 0);
  const initial = await control({ hold: remoteAReadyGate });
  const enabled = await changeLocalDevice(page, "remote-a", true);
  assert.equal(enabled.configuration_sharing_allowed, initial.connections.find(item => item.connection_id === "remote-a").configuration_sharing_allowed);
  await a.getByText(localConnecting, { exact: true }).waitFor();
  assert.equal(await localCopy(a).count(), 0);
  await changeLocalDevice(page, "remote-b", true);
  await b.getByText(localReady, { exact: true }).waitFor();
  const observing = await control();
  assert.deepEqual(observing.localChannels, { "remote-a": { state: "connecting" }, "remote-b": { state: "ready" } });
  const live = observing.deviceHostSelections.filter(entry => !entry.closedBy);
  assert.deepEqual(live.map(entry => entry.connection_id).sort(), ["remote-a", "remote-b"]);
  assert.equal(live[0].window_id, live[1].window_id, "settings observes both channels from one window");
  assert.deepEqual(selectionRequests(observing), selectionRequests(initial));
  await control({ release: remoteAReadyGate });
  await a.getByText(localReady, { exact: true }).waitFor();

  assert.deepEqual((await control()).requests.filter(request => request.path === localSharePath), []);
  const copied = await activateAndReadResponse(page, localCopy(a), localSharePath);
  assert.equal(copied.status(), 200);
  assert.deepEqual(copied.request().postDataJSON(), { connection_id: "remote-a" });
  const copyHeaders = await copied.request().allHeaders();
  assert.equal(copyHeaders["x-anywhere-window-id"], undefined);
  assert.equal(copyHeaders["x-anywhere-selection-revision"], undefined);
  await page.waitForFunction(() => window.fixtureDeviceShareCopies.length === 1);
  const [portable] = await page.evaluate(() => window.fixtureDeviceShareCopies.map(text => JSON.parse(text)));
  const { device_token, ...copyDetails } = portable;
  assert.equal(device_token === fixtureDeviceToken, true);
  assert.deepEqual(copyDetails, { format: "anywhere-device", version: 1, type: "ws", name: "Local device", root_path: "/fixture-local-device",
    ws: { engine_url: "https://remote-a.fixture.invalid", product_id: "product-remote-a", endpoint: `dep_${"A".repeat(43)}` } });
  assert.ok(!(await page.locator("body").innerText()).includes(fixtureDeviceToken));

  await control({ failLocalChannel: "remote-a" });
  await a.getByText(localError, { exact: true }).waitFor();
  await b.getByText(localReady, { exact: true }).waitFor();
  assert.equal(await localCopy(a).count(), 0);
  await control({ hold: remoteAReadyGate });
  const retried = await activateAndReadResponse(page, localRetry(a), localDevicePath("remote-a"));
  assert.equal(retried.status(), 200);
  assert.deepEqual(retried.request().postDataJSON(), { allow: true, expected_revision: enabled.connection_revision });
  await a.getByText(localConnecting, { exact: true }).waitFor();
  await control({ release: remoteAReadyGate });
  await a.getByText(localReady, { exact: true }).waitFor();
  await changeLocalDevice(page, "remote-a", false);
  assert.equal(await localRetry(a).count(), 0);
  assert.equal(await localCopy(a).count(), 0);
  await b.getByText(localReady, { exact: true }).waitFor();
  const after = await control();
  assert.deepEqual(after.localChannels, { "remote-b": { state: "ready" } });
  assert.deepEqual(selectionRequests(after), selectionRequests(initial));
  assert.deepEqual(sharingRequests(after), sharingRequests(initial));

  await choose(page, "remote-b");
  await page.getByTestId("btn-settings").click();
  await page.getByTestId("btn-settings-devices").click();
  const card = name => page.getByRole("article").filter({ has: page.getByRole("heading", { name, exact: true }) });
  const local = card("本地设备"), http = card("Fixture workspace device");
  await local.getByText("已启用", { exact: true }).waitFor();
  await local.locator('svg[title="本地设备"]').waitFor();
  assert.equal(await local.getByText(/^WebSocket · |^WebSocket 设备$/).count(), 0);
  await http.getByText("HTTP 设备", { exact: true }).waitFor();
  await http.getByText("在线", { exact: true }).waitFor();
  await page.getByText(/2 个设备.*2 个在线$/).waitFor();
  await assertNarrowLocalCard(page, local);
  await local.getByRole("button", { name: "本地设备：更多操作", exact: true }).click();
  assert.equal(await page.getByRole("menuitem", { name: "复制连接信息", exact: true }).isVisible(), false);
  assert.equal(await page.getByRole("button", { name: registrationTitle, exact: true }).count(), 0);
  assert.equal(await page.getByRole("dialog", { name: registrationTitle, exact: true }).count(), 0);
  assert.equal(await page.getByLabel("设备访问令牌", { exact: true }).count(), 0);
  assert.equal(await enginePicker(page).count(), 0);
  assert.equal(await page.getByRole("combobox").count(), 0);
  observations.push("engine cards observe A and B independently from one window. A alone fails, retries, exports a ready connection and is turned off. Device settings remain in the built-in view with the existing narrow card layout");
}

try {
  origin = await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error("Fixture server startup timed out")), 5000); let stdout = "";
    child.once("error", error => { clearTimeout(timeout); reject(error); });
    child.once("close", code => { clearTimeout(timeout); reject(new Error(`Fixture server exited during startup: ${code}\n${serverStderr}`)); });
    child.stdout.on("data", chunk => { stdout += String(chunk); const match = stdout.match(/ENGINE_FIXTURE_URL=(http:\/\/127\.0\.0\.1:\d+)/); if (match) { clearTimeout(timeout); resolve(match[1]); } });
  });
  assert.equal(origin, fixtureUrl.origin, "the fixture must bind the explicitly requested origin");
  browser = await chromium.launch({ headless: true });
  const browserVersion = browser.version();
  const context = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce" });
  const page = await context.newPage(); await instrument(page);
  // app.title is the committed product brand heading rendered by HomeView (<h1 class="brand-title">).
  await page.goto(`${origin}/#/`); await page.getByRole("heading", { name: "Anywhere", exact: true }).waitFor();
  await assertHomeEngine(page, "builtin");
  assert.equal(await page.getByTestId("btn-engine-switcher").count(), 0);
  const pickerLayout = await enginePicker(page).evaluate(trigger => {
    const composer = trigger.closest(".chat-input-container");
    const card = composer?.querySelector(".chat-input-shell");
    const project = composer?.querySelector(".dw-project-chip");
    const entry = trigger.getBoundingClientRect();
    const projectBox = project?.getBoundingClientRect();
    const cardBox = card?.getBoundingClientRect();
    return {
      aboveCard: Boolean(cardBox && !card.contains(trigger) && entry.bottom <= cardBox.top),
      besideProject: Boolean(projectBox && entry.right <= projectBox.left && Math.abs(entry.top - projectBox.top) <= 1),
      compact: entry.height > 0 && entry.height <= 32 && entry.height === projectBox?.height,
    };
  });
  assert.deepEqual(pickerLayout, { aboveCard: true, besideProject: true, compact: true });
  await enginePicker(page).click();
  for (const [id, name] of Object.entries(engineNames)) assert.equal(await engineOption(page, name).getAttribute("aria-pressed"), String(id === "builtin"));
  await engineOption(page, engineNames.builtin).getByText("在当前电脑上运行", { exact: true }).waitFor();
  assert.equal(await engineOption(page, "Missing credentials fixture").count(), 0);
  assert.equal(await engineMenu(page).getByRole("button").count(), 4, "all active credentialed connections and one management entry");
  await manageEngines(page).click();
  await page.waitForURL("**/#/settings/engines");
  for (const name of Object.values(engineNames)) await assertManagementCard(page, name);
  const connectionWrites = () => engineWrites.filter(path => path !== deviceHostPath);
  const appearanceWrites = connectionWrites();
  const redEngine = await setEngineIconColor(page, engineNames["remote-a"], "红色");
  const blueEngine = await setEngineIconColor(page, engineNames["remote-b"], "蓝色");
  assert.notEqual(redEngine, blueEngine);
  assert.deepEqual(connectionWrites(), appearanceWrites, "changing an icon color does not write engine connection settings");
  observations.push("the sole engine picker sits beside the project control above the Home composer and includes the active credentialed connections and a management entry");
  const settingsUrl = page.url();
  const aRecord = record(page, "Remote A fixture");
  await aRecord.getByRole("button", { name: "编辑", exact: true }).click();
  const key = page.getByLabel("产品认证私钥", { exact: true });
  await key.waitFor();
  assert.equal(page.url(), settingsUrl, "editing A must not navigate to A's home");
  assert.equal(await key.inputValue(), ""); assert.equal(await key.isDisabled(), true);
  assert.equal(await page.getByLabel("产品编号", { exact: true }).getAttribute("readonly"), "");
  await control({ unsupportedTest: true });
  await page.getByRole("button", { name: "测试连接", exact: true }).click();
  await page.getByText("此引擎尚不支持所需的身份协议，请升级引擎后重试。", { exact: true }).waitFor();
  assert.equal(await page.getByText("连接验证通过", { exact: true }).count(), 0);
  await control({ unsupportedTest: false });
  await page.getByRole("button", { name: "测试连接", exact: true }).click();
  await page.getByText("连接验证通过", { exact: true }).waitFor();
  let audit = await control();
  assert.ok(audit.requests.filter(r => r.path === "/api/engine-connections/remote-a/test").every(r => !("private_key_pem" in r.body) && r.body.expected_revision === "1"));
  await page.getByText("替换已有密钥", { exact: true }).click();
  assert.equal(await page.getByRole("checkbox", { name: "替换已有密钥", exact: true }).isChecked(), true);
  await key.fill(fixtureKeyLine);
  await page.getByRole("button", { name: "取消", exact: true }).click();
  await aRecord.getByRole("button", { name: "编辑", exact: true }).click();
  assert.equal(await key.inputValue(), ""); assert.equal(await key.isDisabled(), true);
  await page.getByRole("button", { name: "取消", exact: true }).click();
  await key.waitFor({ state: "hidden" });
  assert.equal(page.url(), settingsUrl);
  await assertManagementCard(page, engineNames["remote-a"]);
  observations.push("stored-key test omits the key; unsupported identity is visible, recovery works, closing wipes replacement drafts");
  await assertNoSeparateAuthorization(page);
  await screenshot(page, "engine-choices-light-fixture");
  const beforeFirstSelection = await control({ unsupportedSelection: true });
  for (const id of ["remote-a", "remote-b"]) {
    const legacy = beforeFirstSelection.connections.find(connection => connection.connection_id === id);
    assert.equal(legacy.configuration_sharing_allowed, false);
    assert.equal(legacy.connection_revision, "1");
  }
  assert.deepEqual(selectionRequests(beforeFirstSelection), [], "loading, testing and editing never select a remote engine");
  await goHome(page);
  await enginePicker(page).click();
  const rejected = await activateAndReadResponse(page, engineOption(page, engineNames["remote-a"]), selectPath("remote-a"));
  assert.equal(rejected.status(), 501);
  assert.equal((await rejected.json()).code, "ENGINE_IDENTITY_UNSUPPORTED");
  await page.getByText("此引擎尚不支持所需的身份协议，请升级引擎后重试。", { exact: true }).waitFor();
  await assertHomeEngine(page, "builtin");
  audit = await control({ unsupportedSelection: false, hold: remoteASelectGate });
  assert.deepEqual(audit.connections, beforeFirstSelection.connections);
  assert.deepEqual(sharingRequests(audit), []);
  assert.deepEqual(audit.localChannels, {}, "passive settings observation and rejected selection open no channel");
  assert.deepEqual(selectionRequests(audit), [{ path: selectPath("remote-a"), method: "POST", query: {}, body: { expected_revision: "1" } }]);

  const inspectPendingSelection = async () => {
    try {
      await waitFor(async () => (await control()).pending[remoteASelectGate] === 1, "legacy engine identity check pending");
      await assertHomeEngine(page, "builtin");
      const pending = await control();
      assert.deepEqual(pending.connections, beforeFirstSelection.connections);
      assert.deepEqual(localDeviceWrites(pending), []);
      assert.deepEqual(pending.requests.filter(request => request.path === deviceHostPath), audit.requests.filter(request => request.path === deviceHostPath));
    } finally {
      await control({ release: remoteASelectGate });
    }
  };
  await Promise.all([choose(page, "remote-a", { keyboard: true }), inspectPendingSelection()]);
  const selectedA = await pickerGlyph(enginePicker(page), engineNames["remote-a"], "manual_remote");
  assert.equal(selectedA.stroke, redEngine, "the trigger uses A's configured color after selection is confirmed");
  observations.push("one keyboard activation in the Home picker selects the remote only after its identity receipt. An unsupported identity and a pending receipt preserve the prior draft preference");
  await page.getByRole("button", { name: /^选择项目：/ }).filter({ hasText: "Fixture workspace device · 无项目" }).waitFor();
  const remoteState = await page.evaluate(() => {
    const store = document.querySelector("#app").__vue_app__.config.globalProperties.$pinia._s.get("app");
    const device = store.managedDevices.find(row => row.device_id === store.currentDeviceId);
    return { device: store.currentDeviceId, path: store.currentWorkspace, address: device?.base_url };
  });
  assert.deepEqual(remoteState, { device: "fixture-workspace-device", path: "", address: "http://workspace-device.fixture.invalid" });
  // A separate renderer exercises simultaneous settings observers without changing this Home draft.
  const devicesContext = await browser.newContext({ locale: "zh-CN", viewport: { width: 1440, height: 1000 }, reducedMotion: "reduce" });
  const devicesPage = await devicesContext.newPage();
  await instrument(devicesPage);
  await control({ exposeBuiltinLocalDevice: true });
  try {
    await checkLocalDeviceStatus(devicesPage);
    await closeFixturePage(devicesPage);
  } finally {
    await devicesContext.close();
  }
  await page.reload();
  await assertHomeEngine(page, "remote-a");
  await openEngines(page);
  const aAccess = await changeLocalDevice(page, "remote-a", true);
  const responseFor = id => page.waitForResponse(response => new URL(response.url()).pathname === deviceHostPath
    && response.request().postDataJSON()?.connection_id === id);
  const [aHost] = await Promise.all([responseFor("remote-a"), goHome(page)]);
  assert.equal(aHost.status(), 200);
  assert.equal(await aHost.headerValue("content-type"), "application/x-ndjson");
  const aObservation = aHost.request().postDataJSON();
  assert.equal(aObservation.selection_revision, aAccess.connection_revision);
  const projectChip = page.getByRole("button", { name: /^选择项目：/ });
  await projectChip.click();
  await page.getByRole("button", { name: /^选择设备：/ }).click();
  await page.getByRole("dialog", { name: "选择设备", exact: true }).getByRole("button", { name: /^本地设备/ }).click();
  await projectChip.filter({ hasText: "本地设备" }).waitFor();
  await page.keyboard.press("Escape");
  if (await page.getByRole("dialog", { name: "选择项目", exact: true }).isVisible()) await projectChip.click();
  await control({ pauseLocalChannel: "remote-a", hold: "create:remote-a" });
  await projectChip.getByTitle(chipConnecting, { exact: true }).first().waitFor();
  await editor(page).fill("A fixture creation held during engine switch");
  const sendA = page.getByRole("button", { name: "发送 (Enter)", exact: true });
  await sendA.click();
  await page.getByText("正在将本机设备连接到此引擎，连接成功后即可发送。", { exact: true }).waitFor();
  assert.equal((await control()).requests.filter(r => r.path === "/api/sessions/create").length, 0);
  await control({ release: remoteAReadyGate });
  await projectChip.getByTitle(chipReady, { exact: true }).first().waitFor();
  assert.equal(await projectChip.getByTitle(/^WebSocket/).count(), 0, "the composer chip never names the transport");
  await sendA.click();
  await waitFor(async () => (await control()).pending["create:remote-a"] === 1, "held A creation");
  audit = await control(); const creation = audit.requests.find(r => r.path === "/api/sessions/create");
  for (const field of ["connection_id", "window_id", "selection_revision", "request_id"]) assert.ok(typeof creation.body[field] === "string" && creation.body[field]);
  assert.equal(creation.body.connection_id, "remote-a");
  assert.equal(creation.body.standalone_device_id, "local");
  assert.equal(creation.body.workspaces, undefined, "standalone allocation belongs to the backend");
  const activeA = audit.deviceHostSelections.findLast(entry => entry.connection_id === "remote-a" && !entry.closedBy);
  assert.ok(activeA);
  const [bHost] = await Promise.all([responseFor("remote-b"), choose(page, "remote-b")]);
  assert.equal(bHost.status(), 200);
  await waitFor(async () => (await control()).deviceHostSelections.find(entry => entry.id === activeA.id)?.closedBy, "Home releases its old view observation");
  const afterSwitch = await control();
  assert.deepEqual(afterSwitch.localChannels, audit.localChannels, "navigation and observation cleanup leave both channels ready");
  assert.deepEqual(localDeviceWrites(afterSwitch), localDeviceWrites(audit));
  observations.push("Home waits for A’s local channel to become ready before creating. Switching the draft to B changes view observation and leaves both connections authorized and ready");
  await editor(page).fill("B fixture draft must survive late A result");
  await control({ release: "create:remote-a" });
  await waitFor(async () => (await control()).requests.some(r => r.path === "/api/sessions/chat"), "original A chat after creation");
  audit = await control(); const createdA = audit.sessions.find(s => s.title === creation.body.title);
  const chat = audit.requests.find(r => r.path === "/api/sessions/chat");
  assert.equal(chat.body.session_id, createdA.id);
  for (const field of ["connection_id", "engine_url", "endpoint"]) assert.equal(field in chat.body, false);
  assert.equal(createdA.connection_id, "remote-a");
  assert.equal(chat.body.content, "A fixture creation held during engine switch");
  await assertHomeEngine(page, "remote-b");
  assert.match(await editor(page).innerText(), /B fixture draft must survive late A result/);
  const sidebar = page.locator(".sidebar");
  const sharedProject = sidebar.locator(".project-group").filter({ has: page.getByRole("button", { name: "查看项目详情：Only A fixture project", exact: true }) });
  const historyRow = name => sharedProject.getByRole("button").filter({ has: page.getByText(name, { exact: true }) });
  const alice = "Only A fixture history", bob = "Only B fixture history";
  await sharedProject.getByRole("button", { name: "查看全部 · Only A fixture project", exact: true }).click();
  await historyRow(alice).waitFor();
  await historyRow(bob).waitFor();
  assert.equal(await sidebar.getByRole("button", { name: "按项目分组", exact: true }).count(), 0);
  assert.equal(await sidebar.getByRole("combobox", { name: "筛选引擎", exact: true }).count(), 0);
  const assertHistoryColors = async () => {
    for (const [title, stroke] of [[alice, redEngine], [bob, blueEngine]]) {
      const row = historyRow(title);
      const icon = row.locator("svg[data-engine-kind=manual_remote]");
      await icon.waitFor();
      const mark = icon.locator(".engine-icon-outline");
      assert.equal(await mark.evaluate(path => getComputedStyle(path).stroke), stroke);
    }
    await historyRow("Local fixture history").locator("svg[data-engine-kind=builtin_local]").waitFor();
    for (const name of Object.values(engineNames)) assert.equal(await sidebar.getByText(name, { exact: true }).filter({ visible: true }).count(), 0, "the sidebar uses an icon instead of an engine-name badge");
  };
  await assertHistoryColors();
  observations.push("the late A creation and first message keep A's binding and leave B's Home draft intact; the sidebar aggregates both histories");
  const beforeSessionRestore = await control();
  await historyRow(alice).click();
  await page.waitForURL("**/#/chat/a-history");
  await page.locator(".chat-view-root .cm-content").waitFor();
  assert.equal(await sessionEngine(page, "a-history"), "remote-a");
  assert.equal(await enginePicker(page).count(), 0);
  await historyRow(bob).click();
  await page.waitForURL("**/#/chat/b-history");
  assert.equal(await sessionEngine(page, "b-history"), "remote-b");
  await page.reload();
  await page.locator(".chat-view-root .cm-content").waitFor();
  assert.equal(await sessionEngine(page, "b-history"), "remote-b");
  await assertHistoryColors();
  observations.push("per-engine colors chosen on the cards appear on the correct sidebar icons and survive a reload");
  await historyRow(alice).click();
  await page.waitForURL("**/#/chat/a-history");
  assert.equal(await sessionEngine(page, "a-history"), "remote-a");
  await goHome(page);
  await assertHomeEngine(page, "remote-b");
  assert.match(await editor(page).innerText(), /B fixture draft must survive late A result/);
  await page.goBack();
  await page.waitForURL("**/#/chat/a-history");
  assert.equal(await sessionEngine(page, "a-history"), "remote-a");
  await page.goForward();
  await assertHomeEngine(page, "remote-b");
  assert.match(await editor(page).innerText(), /B fixture draft must survive late A result/);
  const afterSessionRestore = await control();
  assert.deepEqual(selectionRequests(afterSessionRestore), selectionRequests(beforeSessionRestore), "history navigation never reselects a connection");
  assert.deepEqual(localDeviceWrites(afterSessionRestore), localDeviceWrites(beforeSessionRestore));
  for (const id of ["a-history", "b-history"]) {
    assert.ok(afterSessionRestore.requests.slice(beforeSessionRestore.requests.length).some(r => r.path === "/api/sessions/metadata" && r.query.id === id));
  }
  observations.push("sidebar navigation, refresh and back/forward retain authoritative A/B session ownership and B's separate Home preference and draft");
  // A rejected session open must retain the live page, selection and draft, with only a short toast.
  await page.route("**/api/sessions/metadata?id=unavailable-session", route => route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ error: "fixture private session error", code: "SESSION_NOT_FOUND" }) }));
  const previousUrl = page.url();
  await page.evaluate(() => document.querySelector("#app").__vue_app__.config.globalProperties.$router.push({ name: "chat", params: { sessionId: "unavailable-session" } }));
  await page.getByText("暂时无法打开会话，请稍后重试", { exact: true }).waitFor();
  assert.equal(page.url(), previousUrl);
  await assertHomeEngine(page, "remote-b");
  assert.match(await editor(page).innerText(), /B fixture draft must survive late A result/);
  assert.equal(await page.getByText("fixture private session error", { exact: true }).count(), 0);
  assert.equal(await page.locator(".engines-settings").count(), 0);
  // Also retain an existing A session when B's authoritative metadata cannot be opened.
  await page.evaluate(id => document.querySelector("#app").__vue_app__.config.globalProperties.$router.push({ name: "chat", params: { sessionId: id } }), createdA.id);
  await page.locator(".chat-view-root .cm-content").waitFor();
  const previousChatUrl = page.url();
  await page.evaluate(() => document.querySelector("#app").__vue_app__.config.globalProperties.$router.push({ name: "chat", params: { sessionId: "unavailable-session" } }));
  assert.equal(page.url(), previousChatUrl);
  assert.equal(await sessionEngine(page, createdA.id), "remote-a");
  await page.unroute("**/api/sessions/metadata?id=unavailable-session");
  await goHome(page);
  await assertHomeEngine(page, "remote-b");
  observations.push("failed session navigation shows only a generic toast and preserves the prior page, connection, ownership and draft");
  await checkOwnerProjects(page);
  await control({ hold: "list:owner" });
  try {
    await page.reload();
    await assertHomeEngine(page, "remote-b");
    await waitFor(async () => (await control()).pending["list:owner"] > 0, "held owner sidebar catalog");
    await choose(page, "remote-a");
    await checkOwnerProjects(page);
    await choose(page, "remote-b");
    await checkOwnerProjects(page);
  } finally {
    await control({ release: "list:owner" });
  }
  await historyRow(alice).waitFor();
  await historyRow(bob).waitFor();
  await assertHomeEngine(page, "remote-b");
  assert.match(await editor(page).innerText(), /B fixture draft must survive late A result/);
  await screenshot(page, "late-owner-catalog-B-light-fixture");
  observations.push("the owner-wide session response can arrive after two Home engine choices without replacing B's draft. Both owner projects stay available while the session catalog is held");
  const desktop = await browser.newContext({ locale: "zh-CN", viewport: { width: 1100, height: 800 }, reducedMotion: "reduce" });
  await desktop.addInitScript(() => { window.anywhereDesktop = { platform: "darwin", getFullscreen: async () => false, onFullscreenChanged() {}, onNotifyClicked() {}, setNativeTheme() {},
    storageGet: key => localStorage.getItem(key), storageSet: (key, value) => { localStorage.setItem(key, value); return { status: "persisted" }; }, storageRemove: key => { localStorage.removeItem(key); return { status: "persisted" }; },
    browser: { guestSnapshot: async () => ({ states: [], intents: [], surfaceRequests: [] }), onBrowserEvent() {}, credentialList: async () => [] } }; });
  const mac = await desktop.newPage(); await instrument(mac);
  await mac.goto(`${origin}/#/chat/${createdA.id}`); await mac.locator(".chat-view-root .cm-content").waitFor();
  // A new flat terminal owns no PTY and must not enumerate this session's unrelated terminals.
  const workspaceToggle = mac.getByRole("button", { name: /^(收起侧栏|展开侧栏)$/, exact: true });
  if (await workspaceToggle.getAttribute("aria-expanded") !== "true") await workspaceToggle.click();
  await mac.getByRole("button", { name: "终端", exact: true }).click();
  const workspacePicker = mac.getByRole("heading", { name: "选择工作目录", exact: true });
  await workspacePicker.waitFor({ state: "visible" });
  assert.equal((await control()).requests.filter(r => r.path.startsWith("/api/terminals/")).length, 0, "a new terminal panel performs no PTY API work before directory selection");
  // Give this actual UI instance an expired persisted locator. Only restoration may query the
  // session directory; an empty authoritative result must clear the locator without opening a PTY.
  const fixtureOwner = (await control()).connections.find(c => c.connection_id === createdA.connection_id).owner_user_id;
  const terminalBinding = await mac.evaluate(({ session, owner }) => {
    const scope = JSON.stringify([owner, session.connection_id, session.product_id, session.id]);
    const board = JSON.parse(localStorage.getItem(`anywhere.workbench.v1.${scope}`));
    const panels = board.panels.filter(panel => panel.kind === "terminal");
    if (panels.length !== 1) throw new Error("Expected the real terminal panel's persisted identity");
    const terminalId = "expired-fixture-terminal";
    const registryKey = `terminal.instances.${encodeURIComponent(owner)}`;
    const bindingKey = JSON.stringify([session.id, `${scope}:${panels[0].id}`]);
    localStorage.setItem(registryKey, JSON.stringify({ [bindingKey]: {
      id: `interactive:${session.id}:${terminalId}`, sessionId: session.id, kind: "interactive", observeRequested: true,
      terminalId, deviceId: session.workspaces[0].device_id, cwd: session.workspaces[0].path, label: "Expired fixture terminal",
    } }));
    return { registryKey, bindingKey };
  }, { session: createdA, owner: fixtureOwner });
  const terminalDirectory = mac.waitForResponse(response => {
    const url = new URL(response.url());
    return url.pathname === "/api/terminals/list" && url.searchParams.get("session_id") === createdA.id;
  });
  await mac.reload();
  assert.equal((await terminalDirectory).status(), 200);
  await workspacePicker.waitFor({ state: "visible" });
  assert.equal(await mac.evaluate(({ registryKey, bindingKey }) => Object.hasOwn(JSON.parse(localStorage.getItem(registryKey)), bindingKey), terminalBinding), false, "the server's empty directory discards the expired PTY binding");
  assert.equal((await control()).requests.filter(r => r.path.startsWith("/api/terminals/") && r.path !== "/api/terminals/list").length, 0, "restoring a missing terminal never opens, observes or terminates a PTY");
  observations.push("a fresh terminal instance makes no PTY requests; restoring its expired locator reads only its product session directory and returns to workspace selection without reviving a PTY");
  await workspaceToggle.click();
  assert.equal(await workspaceToggle.getAttribute("aria-expanded"), "false");
  // 旧引擎入口已移除；底部用户和设置入口可见、互不遮挡且无水平溢出。
  async function layout() { return mac.evaluate(() => {
    const rect = selector => {
      const el = document.querySelector(selector);
      if (!el || !el.getClientRects().length) return null;
      const { left, right, top, bottom, width, height } = el.getBoundingClientRect();
      return { left, right, top, bottom, width, height };
    };
    return {
      oldEntryCount: document.querySelectorAll('[data-testid="btn-engine-switcher"]').length,
      user: rect('[data-testid="sidebar-user"]'), settings: rect('[data-testid="btn-settings"]'),
      titleLeft: rect(".statusbar-title-wrap")?.left ?? null,
      overflow: document.documentElement.scrollWidth > innerWidth, env: document.documentElement.dataset.windowEnv,
    };
  }); }
  let metrics = await layout(); assert.equal(metrics.env, "darwin");
  assert.equal(metrics.oldEntryCount, 0);
  await mac.getByTestId("sidebar-user").waitFor({ state: "visible" });
  await mac.getByTestId("btn-settings").waitFor({ state: "visible" });
  metrics = await layout();
  assert.ok(metrics.user?.width > 0 && metrics.user?.height > 0 && metrics.settings?.width > 0 && metrics.settings?.height > 0, JSON.stringify(metrics));
  const { user, settings } = metrics;
  assert.ok(user.right <= settings.left || settings.right <= user.left || user.bottom <= settings.top || settings.bottom <= user.top, JSON.stringify(metrics));
  assert.ok([user, settings].every(rect => rect.left >= 0 && rect.right <= 1100 && rect.top >= 0 && rect.bottom <= 800) && !metrics.overflow, JSON.stringify(metrics));
  await mac.getByRole("button", { name: "收起侧边栏", exact: true }).click();
  await mac.getByTestId("btn-settings").waitFor({ state: "hidden" });
  metrics = await layout();
  // 折叠后状态栏标题让位于左上悬浮控制行。
  assert.equal(metrics.oldEntryCount, 0); assert.ok(metrics.titleLeft >= 84 && !metrics.overflow);
  // The collapse click leaves the pointer on the toggle. Reenter it to open the hover flyout.
  await mac.mouse.move(700, 150);
  await mac.getByRole("button", { name: "展开侧边栏", exact: true }).hover();
  const flyout = mac.locator(".sidebar-flyout");
  const projectDisclosure = flyout.getByRole("button", { name: /^(查看全部|收起) · Only A fixture project$/ });
  await projectDisclosure.waitFor();
  if (await projectDisclosure.getAttribute("aria-expanded") !== "true") await projectDisclosure.click();
  const historyIcon = flyout.locator(".session-item").filter({ hasText: alice }).locator(".session-engine-mark");
  await historyIcon.hover();
  const engineTip = flyout.getByRole("tooltip").filter({ hasText: engineNames["remote-a"] });
  await engineTip.waitFor();
  const tipBounds = await engineTip.boundingBox(), flyoutBounds = await flyout.boundingBox();
  assert.ok(tipBounds && flyoutBounds && tipBounds.x >= flyoutBounds.x
    && tipBounds.x + tipBounds.width <= flyoutBounds.x + flyoutBounds.width);
  await engineTip.hover();
  assert.equal(await sessionEngine(mac, createdA.id), "remote-a", "reading engine information does not select the history row");
  await mac.mouse.move(700, 150);
  await flyout.waitFor({ state: "hidden" });
  await engineTip.waitFor({ state: "hidden" });
  await mac.goto(`${origin}/#/settings/appearance`); await mac.getByRole("radio", { name: "深色", exact: true }).check();
  await mac.goto(`${origin}/#/chat/${createdA.id}`); await mac.locator(".chat-view-root .cm-content").waitFor();
  assert.equal(await mac.locator("html").evaluate(el => el.classList.contains("dark")), true);
  metrics = await layout(); assert.equal(metrics.oldEntryCount, 0); assert.ok(metrics.titleLeft >= 84 && !metrics.overflow);
  await screenshot(mac, "mac-bridge-narrow-dark-no-overlap-fixture");
  observations.push("actual desktop bridge fixture sets darwin before startup; the removed engine switcher stays absent, sidebar user/settings entries remain visible without overlap, and expanded/collapsed sidebar plus the 1100px dark layout keep the traffic-light reservation without overflow");
  await closeFixturePage(mac);
  await desktop.close();
  const added = await checkAddEngine(page, { red: redEngine, blue: blueEngine });
  await checkAddedEngineActions(page, added);
  await closeFixturePage(page);
  await context.close();
  await waitFor(async () => (await control()).deviceHostSelections.every(entry => entry.closedBy), "all window selection streams released");
  audit = await control();
  assert.equal(audit.requests.filter(r => r.path === "/api/sessions/create").length, 1);
  const projectRequests = audit.requests.filter(request => request.path === "/api/projects" || request.path.startsWith("/api/projects/"));
  assert.ok(projectRequests.some(request => request.path === "/api/projects"));
  assert.ok(projectRequests.every(request => !Object.hasOwn(request.query, "connection_id")), "project requests are owner-wide");
  const sessionLists = audit.requests.filter(request => request.path === "/api/sessions" && request.method === "GET");
  assert.ok(sessionLists.some(({ query }) => query.paging === "cursor" && !query.unresolved_only));
  assert.ok(sessionLists.every(({ query }) => !("connection_id" in query) && !("include_legacy" in query)), "session lists are owner-wide");
  assert.deepEqual(audit.unexpected, []);
  assert.deepEqual(external, []);
  assert.deepEqual(pageErrors, []);
  assert.equal(responses.filter(r => r.status >= 400 && !isCandidateRejection(r) && !isCandidateSaveUnavailable(r) && !isIdentityRejection(r) && !(r.path === "/api/sessions/metadata" && r.query === "?id=unavailable-session" && r.status === 404)).length, 0);
  const identityRejections = responses.filter(isIdentityRejection);
  assert.deepEqual(identityRejections.map(r => r.path), [`${createPath}/remote-a/test`, selectPath("remote-a")]);
  assert.deepEqual(sharingRequests(audit), [{
    path: `${createPath}/${added.connection_id}/sharing`, method: "POST", query: {}, body: { expected_revision: "4", allow_configuration_snapshot: false },
  }], "only the deliberate Stop action uses the sharing endpoint");
  const candidateRejections = responses.filter(isCandidateRejection);
  assert.deepEqual(candidateRejections.map(r => r.path), [candidateTestPath, createPath]);
  assert.equal(responses.filter(isCandidateSaveUnavailable).length, 1);
  assert.ok(audit.requests.some(r => r.path === "/api/terminals/list"));
  assert.deepEqual(audit.requests.filter(request => request.path === registrationPath), [], "the devices UI uses the window-bound copy route");
  assert.deepEqual(audit.requests.filter(request => request.path === localSharePath).map(request => request.body), [{ connection_id: "remote-a" }]);
  assert.equal(audit.requests.filter(r => /\/(stop|interrupt|terminate|register)(\/|$)/.test(r.path)).length, 0);
  for (const c of audit.connections) for (const field of ["private_key_pem", "private_key", "ciphertext", "credential_ref"]) assert.equal(field in c, false);
  const report = { fixtureOnly: true, realDeploymentAcceptance: false, tool: "independent Playwright automation explicitly authorized after builtin MCP interruption", playwrightVersion, browserVersion, origin, distIndexSHA256: indexHash, observations, unexpectedApis: audit.unexpected, unexpectedExternalRequests: external, pageErrors, responses, requests: audit.requests, deviceHostSelections: audit.deviceHostSelections };
  await writeFile(join(output, "audit.json"), redactFixtureSecrets(JSON.stringify(report, null, 2)));
  await writeFile(join(output, "report.md"), `# Engine UI fixture automation\n\nFixture only. Uses a temporary browser profile and synthetic credentials.\n\n- Playwright: ${playwrightVersion}\n- Chromium: ${browserVersion}\n- Origin: ${origin}\n- Frontend index.html SHA256: ${indexHash}\n- Unexpected API/external requests: 0/0\n- Page errors: 0\n- Expected identity-negative 501: ${identityRejections.length} (stored test and explicit selection)\n- Expected candidate endpoint 400: ${candidateRejections.length} (test and add with an address containing a fragment)\n- Terminal list fixture reads: ${audit.requests.filter(r => r.path === "/api/terminals/list").length}\n\n${observations.map(value => `- PASS: ${value}`).join("\n")}\n\nScreenshots contain fixture identities only and are captured with credential editors closed. See audit.json for the redacted API ledger.\n`);
  console.log(`PASS Engine UI fixture automation; Playwright ${playwrightVersion}; Chromium ${browserVersion}; unexpected API=0, external=0, page errors=0`);
  console.log(`ENGINE_BROWSER_EVIDENCE=${output}`);
} catch (error) {
  const diagnostic = redactFixtureSecrets(String(error.stack ?? error));
  await writeFile(join(output, "failure.txt"), `${diagnostic}\n`);
  if (origin) await writeFile(join(output, "failure-audit.json"), redactFixtureSecrets(JSON.stringify(await control(), null, 2)));
  if (browser) {
    const pages = browser.contexts().flatMap(context => context.pages());
    await writeFile(join(output, "failure-pages.json"), redactFixtureSecrets(JSON.stringify(await Promise.all(pages.map(async page => ({ url: page.url(), text: await page.locator("body").innerText() }))), null, 2)));
  }
  console.error(`ENGINE_BROWSER_FAILURE=${output}`);
  const safeError = new Error("Engine UI fixture automation failed");
  safeError.stack = diagnostic;
  throw safeError;
} finally {
  if (browser) await browser.close();
  if (origin) {
    for (const release of [remoteASelectGate, remoteAReadyGate, "create:remote-a", "list:owner"]) await control({ release }).catch(() => {});
  }
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  const [exitCode, exitSignal] = await childExit;
  await writeFile(join(output, "cleanup.json"), JSON.stringify({ fixtureOrigin: origin, fixturePid: child.pid, fixtureExited: true, exitCode, exitSignal, browserConnected: browser ? browser.isConnected() : false, persistentProfileUsed: false }, null, 2));
}
