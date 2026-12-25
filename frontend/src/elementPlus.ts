import type { App } from "vue";
import {
  ElAlert, ElAutocomplete, ElAvatar, ElButton, ElCheckbox, ElCheckboxGroup,
  ElDialog, ElDrawer, ElDropdown, ElDropdownItem, ElDropdownMenu, ElForm, ElFormItem,
  ElIcon, ElImage, ElInput, ElInputNumber, ElOption, ElPopover, ElRadioButton,
  ElRadioGroup, ElSelect, ElSlider, ElStep, ElSteps, ElSwitch, ElTabPane, ElTable,
  ElTableColumn, ElTabs, ElTag, ElTooltip, ElUpload, ElMessage, ElMessageBox,
  ElLoading, messageConfig, provideGlobalConfig,
} from "element-plus/es/components/index.mjs";

/** The application's global template components. Keep registration explicit so unused
 * Element Plus features (date pickers, trees, calendars, etc.) can be tree-shaken.
 * Programmatic services are installed too: they need the same app context as templates.
 */
export function installElementPlus(app: App): void {
  for (const component of [
    ElAlert, ElAutocomplete, ElAvatar, ElButton, ElCheckbox, ElCheckboxGroup,
    ElDialog, ElDrawer, ElDropdown, ElDropdownItem, ElDropdownMenu, ElForm, ElFormItem,
    ElIcon, ElImage, ElInput, ElInputNumber, ElOption, ElPopover, ElRadioButton,
    ElRadioGroup, ElSelect, ElSlider, ElStep, ElSteps, ElSwitch, ElTabPane, ElTable,
    ElTableColumn, ElTabs, ElTag, ElTooltip, ElUpload,
  ]) app.component(component.name!, component);
  // Some secondary components have a deliberately noop installer (RadioButton,
  // RadioGroup, Step, etc.), so register templates by name rather than app.use.
  for (const service of [ElMessage, ElMessageBox, ElLoading]) app.use(service);
  messageConfig.showClose = true;
  // Same global context as the full installer, including programmatic/micro-app overlays.
  provideGlobalConfig({ zIndex: 5000 }, app, true);
}
