import assert from "node:assert/strict";
import test from "node:test";
import { createApp, inject, type Ref } from "vue";
import ElementPlus from "element-plus";
import { ElLoading, ElMessage, ElMessageBox, configProviderContextKey, provideGlobalConfig } from "element-plus/es/components/index.mjs";
import zhCN from "element-plus/es/locale/lang/zh-cn.mjs";
import { installElementPlus } from "../src/elementPlus";

test("real Vue app retains loading directive/service, programmatic context and all global template components", () => {
  const app = createApp({ render: () => null });
  installElementPlus(app);
  for (const name of `ElAlert ElAutocomplete ElAvatar ElButton ElCheckbox ElCheckboxGroup ElDialog ElDrawer
ElDropdown ElDropdownItem ElDropdownMenu ElForm ElFormItem ElIcon ElImage ElInput ElInputNumber ElOption
ElPopover ElRadioButton ElRadioGroup ElSelect ElSlider ElStep ElSteps ElSwitch ElTabPane ElTable
ElTableColumn ElTabs ElTag ElTooltip ElUpload`.split(/\s+/)) assert.ok(app.component(name), name);
  assert.ok(app.directive("loading"));
  assert.equal(app.config.globalProperties.$loading, ElLoading.service);
  assert.equal(app.config.globalProperties.$message, ElMessage);
  assert.equal(app.config.globalProperties.$msgbox, ElMessageBox);
  assert.equal(ElMessage._context, app._context);
  assert.equal(ElMessageBox._context, app._context);
  const config = app.runWithContext(() => inject(configProviderContextKey));
  assert.equal(config?.value.zIndex, 5000);
  provideGlobalConfig({ zIndex: 5000, locale: zhCN }, app, true);
  const localized = app.runWithContext(() => inject(configProviderContextKey)) as Ref<{ locale: { name: string }; zIndex: number }>;
  assert.equal(localized.value.locale.name, "zh-cn");
  assert.equal(localized.value.zIndex, 5000);
});

test("the official root default installer remains available to browser fixtures and third parties", () => {
  assert.equal(typeof ElementPlus.install, "function");
  const app = createApp({ render: () => null });
  app.use(ElementPlus, { zIndex: 5000 });
  assert.ok(app.component("ElDatePicker"));
  assert.ok(app.component("ElCalendar"));
  assert.ok(app.directive("loading"));
  assert.equal(app.config.globalProperties.$message, ElMessage);
});
