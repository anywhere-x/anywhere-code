import { test } from "@playwright/test";
// Real permission picker interaction; API interception never reaches a model or user service.
import assert from "node:assert/strict";
test.use({"locale":"zh-CN"});
test("permissionPicker", async ({ page }) => {
  const origin = test.info().project.use.baseURL;
  const calls = [], errors = [], reviewerWrites = [];
  let failNextReviewerRead = false;
  let reviewer = { model_id: null, available: [{ id: "judge-a", model: "judge-a" }, { id: "judge-b", model: "judge-b" }] };
  page.on("pageerror", error => errors.push(error.message));
  page.on("requestfailed", request => console.error("fixture request failed", request.url(), request.failure()?.errorText));
  page.on("response", response => { if (response.status() >= 400) console.error("fixture response", response.status(), response.url()); });
  await page.route(`${origin}/permission-picker-fixture`, route => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }));
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (!path.startsWith("/api/")) return route.continue();
    calls.push(path);
    if (path === "/api/permission/ai-review-model") {
      if (route.request().method() === "GET" && failNextReviewerRead) {
        failNextReviewerRead = false;
        return route.fulfill({ status: 503, json: { error: "Unavailable", code: "INTERNAL_ERROR" } });
      }
      if (route.request().method() === "PUT") {
        const body = route.request().postDataJSON();
        reviewerWrites.push(body);
        if (body.model_id !== null && !reviewer.available.some(model => model.id === body.model_id)) {
          return route.fulfill({ status: 400, contentType: "application/json", body: JSON.stringify({ error: "Model not found", code: "MODEL_NOT_FOUND", retryable: false }) });
        }
        reviewer = { ...reviewer, model_id: body.model_id };
      }
      return route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(reviewer) });
    }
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
  await page.evaluate(async () => {
    const { createApp, h, ref } = await import("/node_modules/.vite/deps/vue.js");
    const { ElPopover, ElIcon } = await import("/node_modules/.vite/deps/element-plus.js");
    const { default: Picker } = await import("/src/components/chat/PermissionSelect.vue");
    const { permissionForGroup, permissionSelectionId } = await import("/src/utils/permissionGroup.ts");
    (await import("/src/utils/userScope.ts")).adoptUserScope("permission-fixture");
    await (await import("/src/caches/aiReviewModel.ts")).refreshAiReviewModel();
    const selection = ref("workspace_default"), disabled = ref(false);
    const app = createApp({ setup: () => () => h(Picker, { modelValue: selection.value, disabled: disabled.value, "onUpdate:modelValue": value => selection.value = value }) });
    app.component("el-popover", ElPopover); app.component("el-icon", ElIcon);
    app.use((await import("/src/i18n/index.ts")).i18n).mount("#root");
    window.__permissionFixture = { selection, disabled, permissionForGroup, permissionSelectionId };
  });
  const trigger = page.getByRole("button", { name: "默认权限", exact: true });
  await trigger.click();
  const listbox = page.getByRole("listbox", { name: "权限模式", exact: true });
  await listbox.waitFor();
  assert.deepEqual(await listbox.getByRole("option").locator("strong").allTextContents(), ["默认权限", "AI审批", "完全访问"]);
  assert.equal(await page.getByText("更多模式", { exact: true }).count(), 0);
  assert.equal(await page.getByText("已接受规则", { exact: true }).count(), 0);
  for (const tag of ["工作区", "可问用户", "沙箱隔离", "全盘访问", "跳过安全检查"]) {
    assert.equal(await listbox.getByText(tag, { exact: true }).count(), 0, "permission options show only their title and description");
  }
  // The AI approval option carries the account's approval model under its description, and nothing else changed.
  const reviewerToggle = listbox.getByRole("button", { name: "审批模型", exact: true });
  await reviewerToggle.waitFor();
  assert.match(await listbox.innerText(), /审批模型：跟随会话模型/);
  assert.equal(await listbox.getByRole("listbox", { name: "审批模型", exact: true }).count(), 0, "the model list is closed until asked for");
  // The outer listbox still offers exactly three options; the reviewer row is not a fourth permission.
  assert.equal(await listbox.getByRole("option").count(), 3);
  await reviewerToggle.click();
  const reviewerList = listbox.getByRole("listbox", { name: "审批模型", exact: true });
  await reviewerList.waitFor();
  assert.deepEqual(await reviewerList.getByRole("option").locator("strong").allTextContents(), ["跟随会话模型", "judge-a", "judge-b"]);
  assert.equal(await reviewerList.getByRole("option", { selected: true }).locator("strong").innerText(), "跟随会话模型");
  // Only a model is chosen: the picker offers no thinking tier anywhere.
  assert.equal(await reviewerList.getByText(/思考|档位|强度/).count(), 0);
  await reviewerList.getByRole("option", { name: "judge-b", exact: true }).click();
  await page.waitForFunction(() => document.querySelector(".permission-reviewer-value")?.textContent?.trim() === "judge-b");
  assert.deepEqual(reviewerWrites, [{ model_id: "judge-b" }]);
  assert.equal(await reviewerList.getByRole("option", { selected: true }).locator("strong").innerText(), "judge-b");
  assert.match(await listbox.innerText(), /审批模型：judge-b/);
  await reviewerToggle.click();
  await reviewerList.waitFor({ state: "hidden" });
  await listbox.getByRole("option", { name: /AI审批/ }).click();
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
  assert.equal(await listbox.getByRole("option", { selected: true }).locator("strong").evaluate(element => getComputedStyle(element).color), "rgb(221, 214, 254)");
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
  assert.equal(await listbox.getByRole("option", { selected: true }).count(), 1);
  assert.match(await listbox.getByRole("option", { selected: true }).innerText(), /通过 AI 自动帮你完成审批/);
  await listbox.getByRole("option", { name: /默认权限/ }).click();
  assert.deepEqual(await page.evaluate(() => window.__permissionFixture.permissionForGroup(window.__permissionFixture.selection.value)), { preset: "workspace_default" });
  const oldAI = { name: "ai_review", attitude: "ai_review", presence: "attended", paths: { write: { allow: ["*"] } } };
  await page.evaluate(permission => window.__permissionFixture.selection.value = window.__permissionFixture.permissionSelectionId(permission), oldAI);
  await page.getByRole("button", { name: "未选择权限", exact: true }).waitFor();
  // A previously selected historical engine preset is echoed without silently changing its identity.
  await page.evaluate(() => window.__permissionFixture.selection.value = "readonly_deny");
  await page.getByRole("button", { name: "只读·无人值守", exact: true }).click();
  await listbox.waitFor();
  assert.equal(await listbox.getByRole("option").count(), 3);
  assert.equal(await listbox.getByRole("option", { selected: true }).count(), 0);
  assert.equal(await page.evaluate(() => window.__permissionFixture.selection.value), "readonly_deny");
  await listbox.getByRole("option", { name: /完全访问/ }).click();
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
  const englishList = page.getByRole("listbox");
  await englishList.waitFor();
  assert.deepEqual(await englishList.getByRole("option").locator("strong").allTextContents(), ["Default permissions", "AI approval", "Full access"]);
  assert.equal(await englishList.getByRole("button", { name: "Approval model", exact: true }).count(), 1, "only AI approval carries the model row");
  assert.match(await englishList.innerText(), /Approval model: judge-b/);
  // Each option keeps its description; AI approval alone adds one more line naming the approval model in force.
  assert.deepEqual(await englishList.getByRole("option").locator("small").allTextContents(), [
    "Covers all configured project or session roots on the target device. Writes outside the allowed scope require approval.",
    "AI automatically handles approvals for you",
    "Approval model: judge-b",
    "Read, write and run across the disk. High risk.",
  ]);
  await page.evaluate(async () => (await import("/src/composables/useLocale.ts")).setLocale("zh-CN"));
  assert.deepEqual(await englishList.getByRole("option").locator("strong").allTextContents(), ["默认权限", "AI审批", "完全访问"]);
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
  // A saved model that can no longer be selected stays visible as unavailable instead of quietly showing the default.
  reviewer = { model_id: "judge-gone", available: reviewer.available };
  await page.evaluate(async () => {
    await (await import("/src/caches/aiReviewModel.ts")).refreshAiReviewModel();
    window.__permissionFixture.selection.value = "ai_review";
  });
  await page.getByRole("button", { name: "AI审批", exact: true }).click();
  await listbox.waitFor();
  assert.match(await listbox.innerText(), /审批模型：所选模型已不可用/);
  await listbox.getByRole("button", { name: "审批模型", exact: true }).click();
  const staleList = listbox.getByRole("listbox", { name: "审批模型", exact: true });
  await staleList.waitFor();
  assert.match(await staleList.innerText(), /judge-gone/);
  assert.match(await staleList.innerText(), /已不可用/);
  await staleList.getByRole("option", { name: "跟随会话模型" }).click();
  await page.waitForFunction(() => document.querySelector(".permission-reviewer-value")?.textContent?.trim() === "跟随会话模型");
  assert.deepEqual(reviewerWrites.at(-1), { model_id: null });
  assert.match(await listbox.innerText(), /审批模型：跟随会话模型/);
  // Opening the list again retries a failed read even when the last good catalogue is cached.
  await reviewerToggle.click();
  failNextReviewerRead = true;
  await reviewerToggle.click();
  await reviewerList.getByText("审批模型暂时无法读取").waitFor({ timeout: 5000 });
  await reviewerToggle.click();
  await reviewerToggle.click();
  await reviewerList.getByRole("option", { name: "judge-a", exact: true }).waitFor({ timeout: 5000 });
  assert.deepEqual(reviewerWrites, [{ model_id: "judge-b" }, { model_id: null }]);
  assert.ok(calls.includes("/api/permission/presets"));
  assert.ok(!calls.some(path => path.includes("accepted-rules")));
  assert.deepEqual(errors, []);
  console.log("PASS permission picker: exactly three tiers, workspace preset AI overrides and restored echo, legacy AI and preset echo, disabled state and no retired-rule API");
});
