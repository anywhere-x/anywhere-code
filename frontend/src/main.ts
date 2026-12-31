import { createApp } from "vue";
import { createPinia } from "pinia";
import { installElementPlus } from "./elementPlus";
import "element-plus/dist/index.css";
import "element-plus/theme-chalk/dark/css-vars.css";
import * as ElementPlusIconsVue from "./icons/element";
import App from "./App.vue";
import { setAppContext, setRenderPinia } from "./view/vueRender";
import { setModuleRecoveryAppContext } from "./utils/moduleRecoveryDialog";
import "./styles/common.css";
import "./utils/focusNavigation";
import "./styles/theme/light.css";
import "./styles/theme/dark.css";
import "./styles/appearance.css";
import { router } from "./router";
import { i18n } from "./i18n";
import { initLocale } from "./composables/useLocale";
import { initAppearance } from "./composables/useAppearance";
import "./composables/terminalInputRecovery";
import { setUnauthorizedHandler } from "./api";
import { useAuthStore } from "./stores/auth";
import { vDragRegion } from "./directives/dragRegion";
import { vScan } from "./directives/scan";

const app = createApp(App);
const pinia = createPinia();
app.use(pinia);
// i18n before the first render: the appearance panel and anything migrated later resolve keys
// through this single instance. initLocale() also mirrors the resolved language onto <html lang>
// and never rewrites the stored preference.
app.use(i18n);
initLocale();
initAppearance();
setAppContext(app._context);
setModuleRecoveryAppContext(app._context);
setRenderPinia(pinia);
// Element Plus 弹层（确认框/对话框/下拉/tooltip）基线抬到自定义全屏层之上：
// 自定义层级刻度——composer 悬浮 40 / 全屏弹窗（斜杠面板）3000 /
// 详情子层 3100-3200 / 导航轨 4000 / Element 弹层 5000+。否则 3000 层以上的
// 浮层会盖住 ElMessageBox 确认框与 el-dialog（默认 2000 起跳）。
installElementPlus(app);
app.use(router);
// 桌面融合标题栏拖拽热区指令：<div v-drag-region>。
app.directive("drag-region", vDragRegion);
// 工作过程标题扫光：<span v-scan> / <div v-scan="!done">。
app.directive("scan", vScan);

// 注册所有 Element Plus 图标。
for (const [key, component] of Object.entries(ElementPlusIconsVue)) {
  app.component(key, component);
}

// 认证开关由服务端声明。免登录模式的 401 是本次请求失败，不能清空本机用户或进入登录页。
// 开启认证后才按登录失效处理；已在登录页时不重复跳转。
setUnauthorizedHandler(() => {
  const auth = useAuthStore();
  if (!auth.authEnabled) return;
  auth.onUnauthorized();
  if (router.currentRoute.value.name !== "login") {
    void router.push({ name: "login" });
  }
});

app.mount("#app");
