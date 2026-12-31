import { expect, test } from "@playwright/test";
// Real permission picker interaction; API interception never reaches a model or user service.
import assert from "node:assert/strict";
test.use({"locale":"zh-CN"});
test("permissionPicker", async ({ page }) => {
  const origin = test.info().project.use.baseURL;
  const calls = [], errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("requestfailed", request => console.error("fixture request failed", request.url(), request.failure()?.errorText));
  page.on("response", response => { if (response.status() >= 400) console.error("fixture response", response.status(), response.url()); });
  await page.route(`${origin}/permission-picker-fixture`, route => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }));
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (!path.startsWith("/api/")) return route.continue();
    calls.push(path);
    if (path === "/api/permission/presets") return route.fulfill({ contentType: "application/json", body: JSON.stringify({ presets: [
      { name: "workspace_default", label: "默认权限", description: "工作区内直接执行，出界需确认", tags: ["workspace"] },
      { name: "ai_review", label: "AI审批", description: "通过 AI 自动帮你完成审批", tags: ["workspace"] },
      { name: "full_access", label: "完全访问", description: "完全访问：全盘直接执行，只有红线级操作会问", tags: ["full_disk"] },
      { name: "readonly_deny", label: "只读·无人值守", description: "后端中文说明", tags: ["readonly"] },
      { name: "custom-team", label: "团队中文权限", description: "自定义中文说明", tags: [] },
    ] }) });
    return route.fulfill({ status: 501, body: "{}" });
  });
  await page.goto(`${origin}/permission-picker-fixture`);
  await page.addStyleTag({ url: `${origin}/node_modules/element-plus/dist/index.css` });
  await page.evaluate(async () => {
    const { createApp, h, ref } = await import("/node_modules/.vite/deps/vue.js");
    const { ElPopover, ElIcon } = await import("/node_modules/.vite/deps/element-plus.js");
    await import("/src/styles/common.css");
    await import("/src/utils/focusNavigation.ts");
    const { default: Picker } = await import("/src/components/chat/PermissionSelect.vue");
    const { permissionForGroup, permissionSelectionId } = await import("/src/utils/permissionGroup.ts");
    (await import("/src/utils/userScope.ts")).adoptUserScope("permission-fixture");
    const selection = ref("workspace_default"), disabled = ref(false);
    const app = createApp({ setup: () => () => h(Picker, { modelValue: selection.value, disabled: disabled.value, "onUpdate:modelValue": value => selection.value = value }) });
    app.component("el-popover", ElPopover); app.component("el-icon", ElIcon);
    app.use((await import("/src/i18n/index.ts")).i18n).mount("#root");
    window.__permissionFixture = { selection, disabled, permissionForGroup, permissionSelectionId };
  });
  const trigger = page.getByRole("button", { name: "默认权限", exact: true });
  await trigger.click();
  const listbox = page.getByRole("group", { name: "权限模式", exact: true });
  await listbox.waitFor();
  assert.deepEqual(await listbox.locator(".permission-option").locator("strong").allTextContents(), ["默认权限", "AI审批", "完全访问"]);
  assert.equal(await page.getByText("更多模式", { exact: true }).count(), 0);
  assert.equal(await page.getByText("已接受规则", { exact: true }).count(), 0);
  for (const tag of ["工作区", "可问用户", "沙箱隔离", "全盘访问", "跳过安全检查"]) {
    assert.equal(await listbox.getByText(tag, { exact: true }).count(), 0, "permission options show only their title and description");
  }
  assert.equal(await listbox.getByText("通过 AI 自动帮你完成审批").count(), 1);
  assert.equal(await listbox.getByRole("button").count(), 3);
  const selected = listbox.getByRole("button", { pressed: true });
  await expect(selected).toBeFocused();
  assert.equal(await selected.evaluate(el => getComputedStyle(el).outlineStyle), "none");
  assert.equal(await selected.locator("svg").count(), 1, "only the permission icon remains");
  assert.notEqual(await selected.evaluate(el => getComputedStyle(el).backgroundColor), "rgba(0, 0, 0, 0)");
  await page.keyboard.press("ArrowDown");
  assert.equal(await listbox.getByRole("button", { name: /AI审批/ }).evaluate(el => el === document.activeElement), true);
  await page.keyboard.press("Escape");
  await listbox.waitFor({ state: "hidden" });
  await trigger.click();
  await listbox.getByRole("button", { name: /AI审批/ }).click();
  await listbox.waitFor({ state: "hidden" });
  const aiTrigger = page.getByRole("button", { name: "AI审批", exact: true });
  await aiTrigger.waitFor();
  const triggerColor = () => aiTrigger.evaluate(element => getComputedStyle(element).color);
  await page.waitForFunction(() => getComputedStyle(document.querySelector(".permission-trigger")).color === "rgb(91, 33, 182)");
  const lightAiColor = await triggerColor();
  await aiTrigger.hover();
  assert.equal(await triggerColor(), lightAiColor);
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await page.waitForFunction(() => getComputedStyle(document.querySelector(".permission-trigger")).color === "rgb(221, 214, 254)");
  const darkAiColor = await triggerColor();
  await aiTrigger.click();
  await listbox.waitFor();
  assert.equal(await triggerColor(), darkAiColor);
  assert.equal(await listbox.getByRole("button", { pressed: true }).locator("strong").evaluate(element => getComputedStyle(element).color), "rgb(221, 214, 254)");
  await aiTrigger.click();
  await listbox.waitFor({ state: "hidden" });
  await page.evaluate(() => document.documentElement.classList.remove("dark"));
  const ai = await page.evaluate(() => window.__permissionFixture.permissionForGroup(window.__permissionFixture.selection.value));
  assert.equal(ai.attitude, "ai_review"); assert.equal(ai.name, "ai_review"); assert.equal(ai.preset, "workspace_default");
  for (const field of ["paths", "rules", "presence"]) assert.equal(field in ai, false);
  assert.match(ai.description, /Workspace default permissions/);
  assert.equal(await page.evaluate(permission => window.__permissionFixture.permissionSelectionId(permission), ai), "ai_review");
  // Rehydrate a normalized engine snapshot: preset alone must not hide explicit AI markers.
  await page.evaluate(permission => window.__permissionFixture.selection.value = window.__permissionFixture.permissionSelectionId({ ...permission, presence: "attended", paths: { write: { allow: ["{workspace}", "{tmp}"] } } }), ai);
  await page.getByRole("button", { name: "AI审批", exact: true }).click();
  await listbox.waitFor();
  assert.equal(await listbox.getByRole("button", { pressed: true }).count(), 1);
  await listbox.getByRole("button", { pressed: true }).getByText("通过 AI 自动帮你完成审批").waitFor();
  await listbox.getByRole("button", { name: /默认权限/ }).click();
  assert.deepEqual(await page.evaluate(() => window.__permissionFixture.permissionForGroup(window.__permissionFixture.selection.value)), { preset: "workspace_default" });
  const oldAI = { name: "ai_review", attitude: "ai_review", presence: "attended", paths: { write: { allow: ["*"] } } };
  await page.evaluate(permission => window.__permissionFixture.selection.value = window.__permissionFixture.permissionSelectionId(permission), oldAI);
  await page.getByRole("button", { name: "未选择权限", exact: true }).waitFor();
  // A previously selected historical engine preset is echoed without silently changing its identity.
  await page.evaluate(() => window.__permissionFixture.selection.value = "readonly_deny");
  await page.getByRole("button", { name: "只读·无人值守", exact: true }).click();
  await listbox.waitFor();
  assert.equal(await listbox.locator(".permission-option").count(), 3);
  assert.equal(await listbox.getByRole("button", { pressed: true }).count(), 0);
  assert.equal(await page.evaluate(() => window.__permissionFixture.selection.value), "readonly_deny");
  await listbox.getByRole("button", { name: /完全访问/ }).click();
  const fullTrigger = page.getByRole("button", { name: "完全访问", exact: true });
  await fullTrigger.waitFor();
  await page.mouse.move(0, 0);
  await page.waitForFunction(() => getComputedStyle(document.querySelector(".permission-trigger")).color === "rgb(154, 110, 40)");
  const fullColor = await fullTrigger.evaluate(element => getComputedStyle(element).color);
  await fullTrigger.hover();
  assert.equal(await fullTrigger.evaluate(element => getComputedStyle(element).color), fullColor);
  await fullTrigger.click();
  await listbox.waitFor();
  assert.equal(await fullTrigger.evaluate(element => getComputedStyle(element).color), fullColor);
  await fullTrigger.click();
  await listbox.waitFor({ state: "hidden" });
  await page.evaluate(() => window.__permissionFixture.disabled.value = true);
  assert.equal(await page.getByRole("button", { name: "完全访问", exact: true }).isDisabled(), true);
  // Cached API copy is Chinese: both the open menu and current selection must switch live.
  await page.evaluate(async () => {
    window.__permissionFixture.disabled.value = false;
    (await import("/src/composables/useLocale.ts")).setLocale("en");
  });
  await page.getByRole("button", { name: "Full access", exact: true }).click();
  const englishList = page.getByRole("group");
  await englishList.waitFor();
  const popover = page.locator(".permission-picker-popper:visible");
  const naturalWidth = () => popover.evaluate(el => el.offsetWidth);
  const englishWidth = await naturalWidth();
  for (const option of await englishList.locator(".permission-option").all()) {
    const icon = await option.locator(".permission-symbol").boundingBox();
    const title = await option.locator("strong").boundingBox();
    const description = await option.locator("small").boundingBox();
    assert.equal(description.x, icon.x, "description aligns with the icon without a text indent");
    assert.ok(description.y >= title.y + title.height, "description sits below the heading");
  }
  assert.deepEqual(await englishList.locator(".permission-option").locator("strong").allTextContents(), ["Default permissions", "AI approval", "Full access"]);
  assert.equal(await englishList.getByRole("button").count(), 3);
  assert.deepEqual(await englishList.locator(".permission-option").locator("small").allTextContents(), [
    "Ask before writing outside the authorized folders",
    "AI automatically handles approvals for you",
    "Read, write and run across the disk. High risk.",
  ]);
  const viewport = page.viewportSize();
  await page.setViewportSize({ width: 320, height: 540 });
  assert.ok(await naturalWidth() <= 296, "leave room on both sides on narrow screens");
  assert.ok(await popover.evaluate(el => el.scrollWidth <= el.clientWidth), "long descriptions wrap inside the menu");
  await page.setViewportSize(viewport);
  await page.evaluate(async () => (await import("/src/composables/useLocale.ts")).setLocale("zh-CN"));
  assert.deepEqual(await englishList.locator(".permission-option").locator("strong").allTextContents(), ["默认权限", "AI审批", "完全访问"]);
  assert.ok(await naturalWidth() < englishWidth, "the open menu shrinks with the shorter locale");
  await page.getByRole("button", { name: "完全访问", exact: true }).click();
  await page.evaluate(async () => {
    (await import("/src/composables/useLocale.ts")).setLocale("en");
    window.__permissionFixture.selection.value = "readonly_deny";
  });
  await page.getByRole("button", { name: "Read-only · unattended", exact: true }).waitFor();
  await page.evaluate(() => window.__permissionFixture.selection.value = "custom-team");
  await page.getByRole("button", { name: "团队中文权限", exact: true }).waitFor();
  await page.evaluate(async () => (await import("/src/composables/useLocale.ts")).setLocale("zh-CN"));
  await page.getByRole("button", { name: "团队中文权限", exact: true }).waitFor();
  assert.ok(!calls.includes("/api/permission/ai-review-model"), "chat menus do not load the approval model");
  assert.ok(calls.includes("/api/permission/presets"));
  assert.ok(!calls.some(path => path.includes("accepted-rules")));
  assert.deepEqual(errors, []);
  console.log("PASS permission picker: exactly three tiers, workspace preset AI overrides and restored echo, legacy AI and preset echo, disabled state and no retired-rule API");
});

test("pointer focus on a conversation tool card stays quiet after keyboard navigation", async ({ page }) => {
  const origin = test.info().project.use.baseURL;
  await page.route(origin + "/tool-focus", route => route.fulfill({ contentType: "text/html", body: '<main id="root"></main>' }));
  await page.goto(origin + "/tool-focus");
  await page.evaluate(async () => {
    await import("/src/styles/common.css");
    await import("/src/styles/theme/light.css");
    await import("/src/utils/focusNavigation.ts");
    const { createApp, h } = await import("/node_modules/.vite/deps/vue.js");
    // Use the same Vite dependency instance as the tool card's app store.
    const source = await (await fetch("/src/stores/app.ts")).text();
    const { createPinia } = await import(source.match(/from "([^"]*pinia\.js[^"]*)"/)[1]);
    const { default: Tool } = await import("/src/components/chat/ToolCallItem.vue");
    const toolCall = { id: "read", name: "Read", source: "builtin", title: "Read", serverName: "",
      status: "done", args: JSON.stringify({ path: "/sample.txt" }), result: "sample" };
    const app = createApp({ render: () => h(Tool, { toolCall }) });
    app.use(createPinia()).use((await import("/src/i18n/index.ts")).i18n).mount("#root");
  });
  const tool = page.locator(".tool-row").first();
  await tool.waitFor({ timeout: 5000 });
  await page.keyboard.press("Tab");
  assert.equal(await tool.evaluate(el => el === document.activeElement && getComputedStyle(el).outlineStyle !== "none"), true);
  await tool.click();
  assert.equal(await tool.getAttribute("aria-expanded"), "true");
  assert.equal(await tool.evaluate(el => getComputedStyle(el).outlineStyle), "none");
});
