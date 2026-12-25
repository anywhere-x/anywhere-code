// Real app/router deep links. Browser bridge and all business APIs are fixtures.
import { fulfillSessionCatalog, isSessionCatalogRequest } from './fixtures/sessionCatalog.mjs';
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { createEngineConnectionFixture } from "./fixtures/engineContext.mjs";
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const origin = process.env.CHAT_TEST_URL || "http://127.0.0.1:9002";
const browser = await chromium.launch({ headless: true });
try {
  for (const desktop of [false, true]) {
    const page = await browser.newPage({locale: "zh-CN"});
    page.setDefaultTimeout(10000);
    const errors = [], routeWarnings = [], unexpected = [];
    const providerName = "Fixture Provider";
    const otherProviderName = "A Longer Fixture Provider Name";
    const usageNotes = { 0: "代码生成", 1: "文档", 27: "适合跨文件代码审查" };
    const modelCatalogue = Array.from({ length: 32 }, (_, index) => {
      const otherProvider = index === 1 || index === 2;
      return {
        id: `model-${index}`, model: `Model ${index}`,
        provider_id: otherProvider ? "other-fixture-provider" : "fixture-provider",
        provider_name: otherProvider ? otherProviderName : providerName,
        context_size: 200000, input_types: ["text/plain", "image/png"],
        definition: { usage_notes: usageNotes[index] },
      };
    });
    let modelScope = { mode: "selected", model_ids: ["model-0"] };
    const modelScopePuts = [];
    let modelScopePutGate;
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (/No match found|uncaught|navigation (?:failed|error)/i.test(message.text())) routeWarnings.push(message.text()); });
    if (desktop) await page.addInitScript(() => {
      window.anywhereDesktop = {
        platform: "darwin", getFullscreen: async () => false,
        onFullscreenChanged() {}, onNotifyClicked() {},
        browser: { guestSnapshot: async () => ({ states: [], intents: [], surfaceRequests: [] }), onBrowserEvent() {}, credentialList: async () => [] },
      };
    });
    await page.route("**/api/**", async route => {
      const url = new URL(route.request().url());
      if (!url.pathname.startsWith("/api/")) return route.continue();
      const json = value => route.fulfill({ contentType: "application/json", body: JSON.stringify(value) });
      if (url.pathname === "/api/auth/me") return json({ authEnabled: false, user: { userId: "local-user", username: "local-user", displayName: "Local" } });
      if (url.pathname === "/api/engine-connections") return json({ connections: [createEngineConnectionFixture("local-user")] });
      if (url.pathname === "/api/sessions/status") return json({ items: [], server_time: new Date().toISOString() });
      if (url.pathname === "/api/permission/presets") return json({ presets: [] });
      if (url.pathname === "/api/devices") return json({ items: [], default_device_id: null });
      if (url.pathname === "/api/devices/status") return json({ devices: [], engine_reachable: true });
      if (url.pathname === "/api/settings") return json({});
      if (url.pathname === "/api/settings/device-env") {
        if (route.request().method() === 'PUT') {
          assert.deepEqual(route.request().postDataJSON(), { scope: 'public', env: { COMMON: 'updated' } });
          return json({ public_env: { COMMON: { secret: false, value: 'updated' } }, devices: [] });
        }
        return json({ public_env: { COMMON: { secret: false, value: 'shared' } }, devices: [] });
      }
      if (url.pathname === "/api/models/model-policy") return json([]);
      if (url.pathname === "/api/subagents") return json({ items: [] });
      if (url.pathname === "/api/models/available") return json({ items: modelCatalogue });
      if (url.pathname === "/api/subagents/model-scope") {
        if (route.request().method() === "PUT") {
          modelScope = route.request().postDataJSON();
          modelScopePuts.push(modelScope);
          await modelScopePutGate;
        }
        return json(modelScope);
      }
      if (isSessionCatalogRequest(url.pathname)) return fulfillSessionCatalog(route, []);
      if (["/api/projects", "/api/providers", "/api/models", "/api/models/available", "/api/tools"].includes(url.pathname)) return json({ items: [], total: 0 });
      unexpected.push(url.pathname);
      return route.fulfill({ status: 501, body: "{}" });
    });
    await page.goto(`${origin}/#/settings/browser`);
    if (desktop) {
      await page.getByRole("heading", { name: "内置浏览器", exact: true }).waitFor();
      assert.equal(new URL(page.url()).hash, "#/settings/browser");
      assert.equal(await page.getByTestId("btn-settings-browser").getAttribute("class"), "nav-item active");
      await page.getByTestId("btn-settings-models").click();
    }
    await page.waitForURL(`${origin}/#/settings/models`);
    await page.getByRole("heading", { name: "模型", exact: true }).waitFor();
    await page.getByText("添加供应商，配置你的第一个模型", { exact: true }).waitFor();
    assert.ok((await page.locator("#app").innerText()).length > 20);
    assert.equal(await page.getByTestId("btn-settings-models").getAttribute("class"), "nav-item active");
    assert.equal(await page.getByTestId("btn-settings-browser").count(), desktop ? 1 : 0);
    if (desktop) {
      await page.getByTestId("btn-settings-browser").click();
      await page.getByRole("heading", { name: "内置浏览器", exact: true }).waitFor();
      assert.equal(new URL(page.url()).hash, "#/settings/browser");
    } else {
      await page.reload();
      await page.getByRole("heading", { name: "模型", exact: true }).waitFor();
      assert.equal(new URL(page.url()).hash, "#/settings/models");
    }
    await page.getByTestId('btn-settings-environment').click();
    await page.waitForURL(`${origin}/#/settings/environment`);
    await page.getByRole('heading', { name: '公共环境变量', exact: true }).waitFor();
    assert.equal(await page.getByRole('dialog').count(), 0, 'public environment is an inline settings page');
    const publicValue = page.getByRole('textbox', { name: '第 1 个变量值', exact: true });
    await publicValue.fill('updated');
    await page.getByRole('button', { name: '保存', exact: true }).click();
    await page.getByText('环境变量已保存', { exact: true }).waitFor();
    await page.reload();
    await page.getByRole('heading', { name: '公共环境变量', exact: true }).waitFor();
    assert.equal(await page.getByTestId('btn-settings-environment').getAttribute('aria-current'), 'page');
    assert.equal(await page.getByRole('dialog').count(), 0);
    await page.getByRole('textbox', { name: '第 1 个变量值', exact: true }).waitFor();
    await page.getByTestId("btn-settings-subagents").click();
    await page.setViewportSize({ width: 1440, height: 900 });
    const scopeTitle = "子代理可用模型配置";
    const scope = page.getByRole("region", { name: scopeTitle, exact: true });
    const scopeToggle = scope.getByRole("button", { name: scopeTitle, exact: true });
    await scopeToggle.getByText("子代理模型设为自动选择时可用的模型列表", { exact: true }).waitFor();
    const catalogue = scope.getByRole("group", { name: scopeTitle, exact: true });
    const rows = catalogue.getByRole("listitem");
    const providerList = name => catalogue.getByRole("list", { name, exact: true });
    const providerSelectAll = name => catalogue.getByRole("checkbox", { name: `全选 ${name} 的模型`, exact: true });
    const modelRow = name => rows.filter({ has: page.getByText(name, { exact: true }) });
    const modelCheckbox = (name, provider) =>
      modelRow(name).getByRole("checkbox", { name: `${name} · ${provider}`, exact: true });
    const selected = modelCheckbox("Model 0", providerName);
    const option = modelRow("Model 27");
    const candidate = modelCheckbox("Model 27", providerName);
    const search = scope.getByRole("textbox", { name: "搜索模型", exact: true });
    const allModeLabel = "全部模型";
    const selectedModeLabel = "指定模型";
    const allMode = scope.getByRole("radio", { name: allModeLabel, exact: true });
    const selectedMode = scope.getByRole("radio", { name: selectedModeLabel, exact: true });
    const assertNoSaveStatus = async () => {
      for (const text of ["已保存", "正在保存…"]) {
        assert.equal(await scope.getByText(text, { exact: true }).count(), 0, `the scope does not render ${text}`);
      }
    };
    const assertInlineAutoSave = async () => {
      assert.equal(await page.getByRole("dialog").count(), 0, "model scope is inline");
      for (const name of ["保存", "取消", "选择模型"]) {
        assert.equal(await scope.getByRole("button", { name, exact: true, includeHidden: true }).count(), 0);
      }
      const disclosures = scope.locator('button[aria-expanded], [role="button"][aria-expanded], summary');
      assert.equal(await disclosures.count(), 1, "the scope card has exactly one disclosure control");
      assert.equal(await disclosures.and(scopeToggle).count(), 1, "only the outer card button toggles disclosure");
      await assertNoSaveStatus();
    };
    const openScope = async () => {
      await scopeToggle.waitFor();
      await scope.getByRole("radio", { includeHidden: true }).first().waitFor({ state: "attached" });
      assert.equal(await scopeToggle.getAttribute("aria-expanded"), "false", "the scope card starts collapsed");
      for (const control of [allMode, selectedMode, search, catalogue]) {
        await control.waitFor({ state: "hidden" });
      }
      await assertInlineAutoSave();
      const panelId = await scopeToggle.getAttribute("aria-controls");
      assert.match(panelId ?? "", /^\S+$/, "the card button identifies its controlled panel");
      const panel = scope.locator(`[id=${JSON.stringify(panelId)}]`);
      await panel.waitFor({ state: "attached" });
      await panel.waitFor({ state: "hidden" });
      await scopeToggle.press("Enter");
      assert.equal(await scopeToggle.getAttribute("aria-expanded"), "true");
      assert.equal(await scopeToggle.getAttribute("aria-controls"), panelId);
      await panel.waitFor();
      for (const mode of [allMode, selectedMode]) {
        await panel.getByRole("radio").and(mode).waitFor();
      }
    };
    const persistScope = async (action, expected) => {
      const putCount = modelScopePuts.length;
      // Hold the PUT response so the absence of saving copy is checked while saving.
      let releasePut;
      modelScopePutGate = new Promise(resolve => { releasePut = resolve; });
      const [response] = await Promise.all([
        page.waitForResponse(response =>
          new URL(response.url()).pathname === "/api/subagents/model-scope" && response.request().method() === "PUT"),
        (async () => {
          try {
            await action();
            await scope.and(page.locator('[aria-busy="true"]')).waitFor();
            await assertNoSaveStatus();
          } finally {
            releasePut();
            modelScopePutGate = undefined;
          }
        })(),
      ]);
      assert.ok(response.ok());
      assert.deepEqual(await response.json(), expected, "the PUT response confirms the saved scope");
      await scope.and(page.locator('[aria-busy="false"]')).waitFor();
      assert.deepEqual(modelScopePuts.slice(putCount), [expected], "the interaction immediately persists the scope");
      assert.equal(await scopeToggle.getAttribute("aria-expanded"), "true", "scope changes leave the card expanded");
      await assertInlineAutoSave();
    };
    const assertAllMode = async () => {
      await allMode.waitFor();
      assert.equal(await allMode.isChecked(), true);
      assert.equal(await scope.getByRole("textbox", { name: "搜索模型", exact: true, includeHidden: true }).count(), 0);
      assert.equal(await scope.getByRole("group", { name: scopeTitle, exact: true, includeHidden: true }).count(), 0);
      assert.equal(await scope.getByRole("list", { includeHidden: true }).count(), 0);
      assert.equal(await scope.getByRole("button", { name: "查看可用模型", exact: true }).count(), 0);
      const [cardBox, modeBox] = await Promise.all([
        scope.boundingBox(), scope.getByRole("radiogroup", { name: scopeTitle, exact: true }).boundingBox(),
      ]);
      assert.ok(cardBox && modeBox);
      const spaceBelowModes = cardBox.y + cardBox.height - modeBox.y - modeBox.height;
      assert.ok(spaceBelowModes > 0 && spaceBelowModes <= 12,
        `all-model mode leaves only compact padding below the radio group (got ${spaceBelowModes}px)`);
      await assertInlineAutoSave();
    };

    await scope.getByText(scopeTitle, { exact: true }).waitFor();
    await openScope();
    await scope.getByText("已选 1 个模型", { exact: true }).waitFor();
    await search.waitFor();
    await modelRow("Model 31").waitFor();
    await assertInlineAutoSave();

    const putsBeforeToggle = modelScopePuts.length;
    await scopeToggle.scrollIntoViewIfNeeded();
    const [scopeBox, toggleBox] = await Promise.all([scope.boundingBox(), scopeToggle.boundingBox()]);
    assert.ok(scopeBox && toggleBox);
    // Click well to the right of the title, away from the end of the header row.
    await scope.click({ position: { x: scopeBox.width * 0.75, y: toggleBox.y - scopeBox.y + toggleBox.height / 2 } });
    await openScope();
    await search.waitFor();
    await modelRow("Model 31").waitFor();
    assert.equal(modelScopePuts.length, putsBeforeToggle, "collapsing and reopening the card do not save the scope");

    assert.equal(await selectedMode.isChecked(), true);
    assert.equal(await rows.count(), modelCatalogue.length, "all candidates are listed without paging");
    assert.equal(await rows.getByRole("checkbox").count(), modelCatalogue.length);
    assert.equal(await catalogue.getByRole("list").count(), 2, "each provider has its own model list");
    for (const [provider, modelNames, rowCount] of [
      [providerName, ["Model 0"], modelCatalogue.length - 2],
      [otherProviderName, ["Model 1", "Model 2"], 2],
    ]) {
      const heading = catalogue.getByRole("heading", { name: provider, exact: true });
      await heading.waitFor();
      const list = providerList(provider);
      const providerRows = list.getByRole("listitem");
      assert.equal(await providerRows.count(), rowCount);
      for (const modelName of modelNames) {
        assert.equal(await providerRows.and(modelRow(modelName)).count(), 1, `${modelName} belongs to ${provider}`);
        await modelCheckbox(modelName, provider).waitFor();
      }
      const selectAll = providerSelectAll(provider);
      await selectAll.waitFor();
      const card = catalogue.getByRole("region", { name: provider, exact: true });
      assert.equal(await card.getByRole("list").count(), 1, `${provider} has its own card`);
      assert.equal(await card.getByRole("list").and(list).count(), 1, `${provider}'s card contains its model list`);
      assert.equal(await card.locator('input[type="checkbox"]').and(selectAll).count(), 1,
        `${provider} has a native select-all checkbox in its card`);
      assert.equal(await list.getByRole("checkbox").and(selectAll).count(), 0,
        `${provider}'s select-all checkbox is outside its model list`);
      await card.getByText("全选", { exact: true }).waitFor();
      const [groupBox, modelBox, headingBox] = await Promise.all([
        selectAll.boundingBox(), modelCheckbox(modelNames[0], provider).boundingBox(), heading.boundingBox(),
      ]);
      assert.ok(groupBox && modelBox && headingBox);
      assert.ok(groupBox.x < headingBox.x && Math.abs(groupBox.x - modelBox.x) <= 1,
        `${provider}'s select-all checkbox aligns on the left with the model checkboxes`);
      assert.deepEqual([groupBox.width, groupBox.height], [modelBox.width, modelBox.height],
        `${provider}'s group and model checkboxes have the same size`);
    }
    assert.equal(await selected.isChecked(), true);
    assert.equal(await candidate.isChecked(), false);

    const assertRowLayout = async viewport => {
      const candidateBox = await option.boundingBox();
      assert.ok(candidateBox && candidateBox.height >= 44, `${viewport}: the candidate row is at least 44 CSS px tall`);
      const columns = await Promise.all([0, 1, 2].map(async index => {
        const name = `Model ${index}`;
        const row = modelRow(name);
        const texts = [name, usageNotes[index] ?? "—", "200K", "多模态"];
        const boxes = await Promise.all(texts.map(text => row.getByText(text, { exact: true }).boundingBox()));
        assert.ok(boxes.every(Boolean), `${viewport}: all columns are visible for ${name}`);
        const centerY = box => box.y + box.height / 2;
        for (let i = 1; i < boxes.length; i++) {
          assert.ok(boxes[i - 1].x < boxes[i].x, `${viewport}: ${name} follows the expected column order`);
          assert.ok(Math.abs(centerY(boxes[0]) - centerY(boxes[i])) <= 2,
            `${viewport}: ${name} displays every column on the same line`);
        }
        return boxes;
      }));
      for (let i = 0; i < columns[0].length; i++) {
        assert.ok(Math.abs(columns[0][i].x - columns[1][i].x) <= 1,
          `${viewport}: column ${i + 1} aligns across providers`);
      }
      const noNotes = modelRow("Model 2");
      assert.equal(await noNotes.getByText("—", { exact: true }).getAttribute("title"), "未填写适用场景");
      assert.equal(await noNotes.getByText("未填写适用场景", { exact: true }).count(), 0,
        "missing notes display only a dash");
    };
    const assertCatalogueHeight = async viewport => {
      const [cardBox, searchBox, catalogueBox] = await Promise.all([
        scope.boundingBox(), search.boundingBox(), catalogue.boundingBox(),
      ]);
      assert.ok(cardBox && searchBox && catalogueBox);
      assert.ok(catalogueBox.height > 0 && catalogueBox.height <= 300,
        `${viewport}: the model list is at most 300 CSS px tall`);
      assert.ok(cardBox.height > 300, `${viewport}: the card has room for the header above the capped list`);
      assert.ok(searchBox.y + searchBox.height <= catalogueBox.y,
        `${viewport}: search stays above the scrolling list`);
      const listCanScroll = await catalogue.evaluate(group =>
        ["auto", "scroll"].includes(getComputedStyle(group).overflowY) && group.scrollHeight > group.clientHeight);
      assert.ok(listCanScroll, `${viewport}: models scroll inside the list`);
    };
    await assertRowLayout("wide viewport");
    await assertCatalogueHeight("wide viewport");

    await page.setViewportSize({ width: 480, height: 520 });
    await search.waitFor();
    await assertRowLayout("narrow viewport");
    await assertCatalogueHeight("narrow viewport");

    await search.fill("跨文件代码审查");
    await rows.nth(1).waitFor({ state: "hidden" });
    await option.waitFor();
    assert.equal(await rows.count(), 1, "search matches usage_notes across all candidates");
    assert.equal(await providerList(providerName).getByRole("listitem").and(option).count(), 1,
      "the search result stays under its provider");
    for (const text of [usageNotes[27], "200K", "多模态"]) {
      await option.getByText(text, { exact: true }).waitFor();
    }
    assert.equal(await option.getByText("200K", { exact: true }).getAttribute("title"), "上下文窗口 200K");
    assert.equal(modelScopePuts.length, 0, "opening settings and searching do not change the scope");
    const chosenScope = { mode: "selected", model_ids: ["model-0", "model-27"] };
    const unrestrictedScope = { mode: "all" };
    const readCandidateBackground = () => candidate.evaluate(input => {
      const row = input.closest('li, [role="listitem"]');
      const label = input.closest("label");
      return [row, label].map(element => {
        const style = getComputedStyle(element);
        const hasBorder = [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth]
          .some(width => parseFloat(width) > 0);
        return {
          background: [style.backgroundColor, style.backgroundImage],
          hasBorder,
          hasOutline: style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0,
        };
      });
    });
    await search.hover();
    assert.equal(await candidate.isChecked(), false);
    const name = option.getByText("Model 27", { exact: true });
    const uncheckedTextColor = await name.evaluate(element => getComputedStyle(element).color);
    const beforeCandidateClick = await readCandidateBackground();
    await persistScope(() => name.click(), chosenScope);
    await scope.getByText("已选 2 个模型", { exact: true }).waitFor();
    assert.equal(await candidate.isChecked(), true, "clicking the row content checks the model");
    await search.hover();
    assert.notEqual(await name.evaluate(element => getComputedStyle(element).color), uncheckedTextColor);
    const afterCandidateClick = await readCandidateBackground();
    assert.deepEqual(afterCandidateClick.map(style => style.background), beforeCandidateClick.map(style => style.background),
      "checking the model does not add a row background");
    for (const style of afterCandidateClick) {
      assert.equal(style.hasBorder || style.hasOutline, false, "the selected row has no border or outline after clicking");
    }
    await page.reload();
    await openScope();
    await scope.getByText("已选 2 个模型", { exact: true }).waitFor();
    assert.equal(await selectedMode.isChecked(), true);
    assert.equal(await selected.isChecked(), true);
    assert.equal(await candidate.isChecked(), true);

    await persistScope(() => scope.getByText(allModeLabel, { exact: true }).click(), unrestrictedScope);
    await assertAllMode();
    await persistScope(() => scope.getByText(selectedModeLabel, { exact: true }).click(), chosenScope);
    await catalogue.waitFor();
    await search.waitFor();
    assert.equal(await selectedMode.isChecked(), true);
    await scope.getByText("已选 2 个模型", { exact: true }).waitFor();
    assert.equal(await selected.isChecked(), true);
    assert.equal(await candidate.isChecked(), true, "mode changes retain the last selection within the open page");

    const modelZeroScope = { mode: "selected", model_ids: ["model-0"] };
    await persistScope(() => candidate.uncheck(), modelZeroScope);
    await page.reload();
    await openScope();
    await scope.getByText("已选 1 个模型", { exact: true }).waitFor();
    assert.equal(await selected.isChecked(), true);
    assert.equal(await candidate.isChecked(), false);
    await persistScope(() => scope.getByText(allModeLabel, { exact: true }).click(), unrestrictedScope);
    await page.reload();
    await openScope();
    await assertAllMode();

    const emptySelectedScope = { mode: "selected", model_ids: [] };
    const partialProviderScope = { mode: "selected", model_ids: ["model-0", "model-1"] };
    const fullProviderScope = { mode: "selected", model_ids: ["model-0", "model-1", "model-2"] };
    await persistScope(() => scope.getByText(selectedModeLabel, { exact: true }).click(), emptySelectedScope);
    await persistScope(() => selected.check(), modelZeroScope);

    const selectAll = providerSelectAll(otherProviderName);
    const firstProviderModel = modelCheckbox("Model 1", otherProviderName);
    const secondProviderModel = modelCheckbox("Model 2", otherProviderName);
    const assertSelectAllState = async (checked, indeterminate) => {
      assert.deepEqual(await selectAll.evaluate(input => ({
        checked: input.checked, indeterminate: input.indeterminate,
      })), { checked, indeterminate });
    };
    const assertProviderModels = async checked => {
      assert.equal(await firstProviderModel.isChecked(), checked);
      assert.equal(await secondProviderModel.isChecked(), checked);
      assert.equal(await selected.isChecked(), true, "the other provider's selection is preserved");
    };

    await assertSelectAllState(false, false);
    await assertProviderModels(false);
    await persistScope(() => selectAll.click(), fullProviderScope);
    await assertSelectAllState(true, false);
    await assertProviderModels(true);
    await scope.getByText("已选 3 个模型", { exact: true }).waitFor();

    await persistScope(() => selectAll.click(), modelZeroScope);
    await assertSelectAllState(false, false);
    await assertProviderModels(false);
    await scope.getByText("已选 1 个模型", { exact: true }).waitFor();

    await persistScope(() => firstProviderModel.check(), partialProviderScope);
    await assertSelectAllState(false, true);
    await search.fill(usageNotes[1]);
    await modelRow("Model 2").waitFor({ state: "hidden" });
    await firstProviderModel.waitFor();
    assert.equal(await rows.count(), 1, "only one model from the provider matches the search");
    await assertSelectAllState(false, true);
    await persistScope(() => selectAll.click(), fullProviderScope);
    await assertSelectAllState(true, false);
    await scope.getByText("已选 3 个模型", { exact: true }).waitFor();
    await search.fill("");
    await secondProviderModel.waitFor();
    await assertProviderModels(true);

    assert.deepEqual(modelScopePuts, [chosenScope, unrestrictedScope, chosenScope, modelZeroScope, unrestrictedScope,
      emptySelectedScope, modelZeroScope, fullProviderScope, modelZeroScope, partialProviderScope, fullProviderScope]);
    assert.deepEqual(unexpected, []);
    assert.deepEqual(errors, []);
    assert.deepEqual(routeWarnings, []);
    await page.close();
  }
  console.log("PASS real settings deep link: Web browser route replaces with visible Models and survives reload without unmatched-route warnings; desktop bridge keeps browser settings reachable and sidebar selection follows navigation; API/bridge fixtures only");
} finally { await browser.close(); }
