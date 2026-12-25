import assert from "node:assert/strict";

export async function checkSshDeviceSettings(page, legacyRow) {
  const dialog = name => page.getByRole("dialog", { name, exact: true });
  const button = (root, name) => root.getByRole("button", { name, exact: true });
  const setLocale = locale => page.evaluate(async locale => {
    const { setLocale } = await import("/src/composables/useLocale.ts");
    setLocale(locale);
  }, locale);
  const create = dialog("添加设备");
  await page.getByTestId("btn-create").click();
  const manualHttp = create.getByRole("tab", { name: "HTTP(S) 设备", exact: true });
  await manualHttp.waitFor();
  assert.equal(await manualHttp.getAttribute("aria-selected"), "true");
  assert.ok(await create.getByRole("tab", { name: "WebSocket 设备", exact: true }).isEnabled());
  await create.getByRole("tab", { name: "通过 SSH 安装", exact: true }).click();
  assert.equal(await create.getByRole("tab").count(), 3);
  assert.equal(await create.getByLabel("SSH 密码", { exact: true }).count(), 0);
  await setLocale("en");
  const sshOption = dialog("Add device").getByRole("tab", { name: "Install over SSH", exact: true });
  await sshOption.waitFor();
  assert.equal(await sshOption.getAttribute("aria-selected"), "true");
  await setLocale("zh-CN");
  await button(create, "取消").click();
  await create.waitFor({ state: "hidden" });

  const card = page.getByRole("article").filter({ has: page.getByRole("heading", { name: legacyRow.name, exact: true }) });
  await card.getByText("不支持的设备（SSH）", { exact: true }).waitFor();
  const more = button(card, `${legacyRow.name}：更多操作`);
  await more.click();
  const menu = page.getByRole("menu", { exact: true }).filter({ visible: true });
  await menu.getByRole("menuitem", { name: "删除设备", exact: true }).waitFor();
  assert.deepEqual(await menu.getByRole("menuitem").allTextContents(), ["删除设备"]);
  await menu.getByRole("menuitem", { name: "删除设备", exact: true }).click();
  const confirm = dialog("删除确认");
  await confirm.waitFor();
  await confirm.getByRole("button", { name: /^(OK|确定)$/ }).click();
  await card.waitFor({ state: "hidden" });
}
