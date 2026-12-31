<template>
  <DesktopTitlebar v-if="isDesktop" />
  <PageFind />
  <div class="app-content"><router-view /></div>
  <BrowserGuestSurfaceHost v-if="isDesktop" />
</template>

<script setup lang="ts">
import { computed, onMounted, watch } from "vue";
import { useAuthStore } from "./stores/auth";
import { useAppStore } from "./stores/app";
import { sessionsCache, projectsCache } from "./caches/resources";
import { selectedProjectScopeKey } from "./services/projectScope";
import { useSessionStatus } from "./composables/useSessionStatus";
import { refreshBrowserEnabled } from "./caches/browserSettings";
import { refreshAiReviewModel } from "./caches/aiReviewModel";
import { router } from "./router";
import { applyWindowEnvToRoot, windowEnv } from "./utils/windowEnv";
import BrowserGuestSurfaceHost from "./components/workspace/BrowserGuestSurfaceHost.vue";
import { loadEngineDirectory } from "./services/engineSelection";
import { titlebarOverlayColors } from "./utils/titlebarTheme";
import PageFind from "./components/common/PageFind.vue";
import DesktopTitlebar from "./components/common/DesktopTitlebar.vue";

const store = useAppStore();
const auth = useAuthStore();
const isDesktop = computed(() => typeof window !== "undefined" && !!window.anywhereDesktop);

// 环境标记和主题在首个子组件渲染前应用，供全局样式使用。
applyWindowEnvToRoot();
store.initTheme();

// 会话状态（5s 轮询 + 查看即已读）在根组件初始化：绑定在 Sidebar 挂载上时，
// 应用以折叠态启动（Sidebar v-if 未挂载）会导致整个运行期无轮询/无 on-read
// ——绿点点不掉、重启又好的根因。根组件永不卸载，与侧栏折叠无关。
useSessionStatus(() => store.activeSessionId);

// 目录属于明确登录的账号；首次登录和账号切换都在身份清理之后重新加载。
watch(() => auth.user?.userId, async (userId) => {
  if (!userId) return;
  await loadEngineDirectory();
  if (auth.user?.userId !== userId) return;
  void Promise.all([
    sessionsCache.get(true).catch((error) => { if (error?.name !== "AbortError") console.error("加载会话失败:", error); }),
    refreshBrowserEnabled(),
    refreshAiReviewModel(),
  ]);
}, { immediate: true });

watch(selectedProjectScopeKey, (scopeKey) => {
  if (scopeKey) void projectsCache.get(true).catch(() => { /* The project menu can retry the current catalog. */ });
}, { immediate: true });

// Windows：WCO（右上系统窗口控件）颜色跟随主题。主题最终落到
// <html class="dark">，观察 class 变化可同时覆盖手动切换与跟随系统两条路径。
function syncTitlebarOverlay() {
  if (windowEnv !== "win32" || !window.anywhereDesktop) return;
  const colors = titlebarOverlayColors(getComputedStyle(document.documentElement));
  window.anywhereDesktop.setTitleBarOverlayColors(colors.color, colors.symbolColor);
}

onMounted(async () => {
  // macOS 全屏态：红绿灯隐藏 → <html data-fullscreen> 驱动顶栏让位收回。
  // 订阅必须放根组件（永不卸载）：放 ChatLayout 时切到设置页等路由即失联，
  // leave-full-screen 丢失会让标记永远卡在 true，控制行压住红绿灯（曾踩）。
  // 启动先查一次真实状态，覆盖"退出时在全屏、重启直接恢复全屏"的冷启动。
  document.documentElement.dataset.fullscreen = String(
    (await window.anywhereDesktop?.getFullscreen?.()) ?? false,
  );
  window.anywhereDesktop?.onFullscreenChanged?.((v) => {
    document.documentElement.dataset.fullscreen = String(v);
  });
  // 桌面通知点击 → 直达对应会话页（根组件订阅，与路由无关、永不失效）。
  window.anywhereDesktop?.onNotifyClicked((sessionId) => {
    if (typeof sessionId === "string" && sessionId) {
      void router.push({ name: "chat", params: { sessionId } });
    }
  });
  new MutationObserver(syncTitlebarOverlay).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["class"],
  });
  syncTitlebarOverlay();
});
</script>
