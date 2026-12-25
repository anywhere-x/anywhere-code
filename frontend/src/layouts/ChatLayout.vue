<template>
  <div class="chat-layout" :class="{ dark: store.resolvedTheme === 'dark', 'is-resizing-sidebar': resizing }" :style="{ '--sidebar-width': `${sidebarWidth}px` }">
    <!-- Top-left navigation uses the shared no-drag control policy. The desktop-only
         titlebar underlay fills the remaining top strip; platform offsets reserve native controls. -->
    <div class="titlebar-controls" data-window-no-drag>
      <button
        class="tbc-btn sidebar-toggle-btn"
        :class="{ 'is-collapsed': !sidebarOpen }"
        :title="sidebarOpen ? t('layouts.chatLayout.collapseSidebar') : t('layouts.chatLayout.expandSidebarHint')"
        :aria-label="sidebarOpen ? t('layouts.chatLayout.collapseSidebar') : t('layouts.chatLayout.expandSidebar')"
        @click="toggleSidebar"
        @mouseenter="openFlyout"
        @mouseleave="scheduleCloseFlyout"
      >
        <span class="sidebar-toggle-icon" aria-hidden="true"></span>
      </button>
      <button class="tbc-btn" :disabled="!canBack" :title="t('layouts.chatLayout.back')" @click="router.back()">
        <NavArrowIcon direction="left" :size="15" />
      </button>
      <button class="tbc-btn" :disabled="!canFwd" :title="t('layouts.chatLayout.forward')" @click="router.forward()">
        <NavArrowIcon direction="right" :size="15" />
      </button>
    </div>

    <!-- Collapsed-state flyout menu: moving onto the expand icon pops up a temporary sidebar that stays usable; moving out (icon included) collapses it -->
    <transition name="flyout">
      <div
        v-if="!sidebarOpen && flyoutOpen"
        class="sidebar-flyout"
        @mouseenter="cancelCloseFlyout"
        @mouseleave="scheduleCloseFlyout"
      >
        <Sidebar />
      </div>
    </transition>

    <Sidebar v-if="sidebarOpen" />
    <div v-if="sidebarOpen" class="sidebar-resizer" role="separator" tabindex="0"
      aria-orientation="vertical" :aria-label="t('common.splitPane.resizeAria')"
      :aria-valuemin="SIDEBAR_MIN_WIDTH" :aria-valuemax="SIDEBAR_MAX_WIDTH" :aria-valuenow="sidebarWidth"
      @pointerdown="startResize" @keydown="resizeByKey" @dblclick="resetWidth" />
    <main class="chat-main">
      <router-view v-slot="{ Component }"><component :is="Component" :key="contentKey" /></router-view>
    </main>
  </div>
</template>

<script setup lang="ts">
/**
 * Chat root layout — global session sidebar + session content.
 *
 * Merged title bar: the control row (sidebar collapse/expand + forward/back) floats in the top-left corner,
 * with its left offset branched per platform (web/win flush, darwin clears the traffic lights, see common.css --tb-left);
 * the shared DesktopTitlebar supplies top-strip dragging and explicitly excludes interactive controls.
 */
import { ref, computed, onMounted, onUnmounted, provide } from "vue";
import { appStorage } from '../utils/appStorage';
import { SIDEBAR_DEFAULT_WIDTH, SIDEBAR_MIN_WIDTH, SIDEBAR_MAX_WIDTH, SIDEBAR_NARROW_WINDOW, sidebarIsOpen, sidebarResizeResult } from '../utils/sidebarResize';
import { useAppStore } from "../stores/app";
import { router } from "../router";
import Sidebar from "../components/sidebar/Sidebar.vue";
import NavArrowIcon from "../components/common/NavArrowIcon.vue";
import { useLocale } from "../composables/useLocale";

const { t } = useLocale();
const store = useAppStore();
const contentKey = computed(() => JSON.stringify([router.currentRoute.value.name, router.currentRoute.value.params.sessionId ?? ""]));

// The macOS fullscreen subscription moved up to App.vue (the root component never unmounts): keeping it here would lose the
// subscription on route switches such as going to the settings page, dropping leave-full-screen so <html data-fullscreen> stuck at true,
// and the control row's reserved offset could not be reclaimed and covered the traffic lights (this happened once).

// Sidebar collapsed state (persisted in the store — ChatView and others make room for the control row based on it).
const viewportWidth = ref(window.innerWidth);
const autoCollapsed = computed(() => viewportWidth.value < SIDEBAR_NARROW_WINDOW);
const sidebarOpen = computed(() => sidebarIsOpen(store.sidebarCollapsed, viewportWidth.value));
provide('chat-sidebar-collapsed', computed(() => !sidebarOpen.value));
function updateViewport() { viewportWidth.value = window.innerWidth; }
onMounted(() => window.addEventListener('resize', updateViewport));
onUnmounted(() => window.removeEventListener('resize', updateViewport));
const WIDTH_KEY = 'anywhere.sidebar.width';
const sidebarWidth = ref((() => {
  try {
    const stored = appStorage.getItem(WIDTH_KEY);
    return stored ? sidebarResizeResult(Number(stored)).width : SIDEBAR_DEFAULT_WIDTH;
  } catch { return SIDEBAR_DEFAULT_WIDTH; }
})());
const resizing = ref(false);
let resizeCleanup: (() => void) | undefined;
function persistWidth() {
  try { appStorage.setItem(WIDTH_KEY, String(sidebarWidth.value)); } catch { /* Layout stays usable without persistence. */ }
}
function resetWidth() { sidebarWidth.value = SIDEBAR_DEFAULT_WIDTH; persistWidth(); }
function resizeByKey(event: KeyboardEvent) {
  if (event.key === 'Home') { event.preventDefault(); sidebarWidth.value = SIDEBAR_MIN_WIDTH; }
  else if (event.key === 'End') { event.preventDefault(); sidebarWidth.value = SIDEBAR_MAX_WIDTH; }
  else if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
    event.preventDefault();
    const result = sidebarResizeResult(sidebarWidth.value + (event.key === 'ArrowLeft' ? -1 : 1) * (event.shiftKey ? 48 : 16));
    if (result.collapsed) store.setSidebarCollapsed(true);
    else sidebarWidth.value = result.width;
  } else return;
  persistWidth();
}
function startResize(event: PointerEvent) {
  if (!event.isPrimary || event.button !== 0) return;
  event.preventDefault();
  resizeCleanup?.();
  const initial = sidebarWidth.value;
  const startX = event.clientX;
  let collapsed = false;
  resizing.value = true;
  const move = (next: PointerEvent) => {
    if (next.pointerId !== event.pointerId) return;
    const result = sidebarResizeResult(initial + next.clientX - startX);
    collapsed = result.collapsed;
    if (store.sidebarCollapsed !== collapsed) store.setSidebarCollapsed(collapsed);
    sidebarWidth.value = collapsed ? initial : result.width;
  };
  const finish = (next: PointerEvent) => {
    if (next.pointerId !== event.pointerId) return;
    if (next.type === 'pointercancel') { sidebarWidth.value = initial; store.setSidebarCollapsed(false); }
    else if (collapsed) { flyoutOpen.value = false; }
    resizeCleanup?.();
    persistWidth();
  };
  resizeCleanup = () => {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', finish);
    window.removeEventListener('pointercancel', finish);
    resizing.value = false;
    resizeCleanup = undefined;
  };
  window.addEventListener('pointermove', move);
  window.addEventListener('pointerup', finish);
  window.addEventListener('pointercancel', finish);
}
onUnmounted(() => { resizeCleanup?.(); cancelCloseFlyout(); removeHistoryHook(); });
function toggleSidebar() {
  if (autoCollapsed.value) {
    flyoutOpen.value = !flyoutOpen.value;
    cancelCloseFlyout();
    return;
  }
  // Forcibly close the flyout menu when collapsing by click: the pointer is still over the button at that moment (mouseenter already fired),
  // so without clearing it the flyout pops up again the instant it collapses and looks "not closed".
  flyoutOpen.value = false;
  cancelCloseFlyout();
  store.setSidebarCollapsed(sidebarOpen.value);
}

// ── Collapsed-state flyout menu (move onto the expand icon → temporary sidebar; move out to collapse) ──
const flyoutOpen = ref(false);
let flyoutCloseTimer: ReturnType<typeof setTimeout> | null = null;
function openFlyout() {
  cancelCloseFlyout();
  flyoutOpen.value = true;
}
function scheduleCloseFlyout() {
  cancelCloseFlyout();
  // 120ms: there is a 6px gap between the overlay's top edge (40px) and the control row's bottom edge (34px), ensuring that when
  // moving "icon→panel" across the gap, mouseenter runs before the close (even slow aiming at ~100px/s needs ~60ms for 6px).
  flyoutCloseTimer = setTimeout(() => {
    flyoutOpen.value = false;
  }, 120);
}
function cancelCloseFlyout() {
  if (flyoutCloseTimer) {
    clearTimeout(flyoutCloseTimer);
    flyoutCloseTimer = null;
  }
}

// Forward/back availability: based on the browser history stack (vue-router writes history.state.back/forward).
const canBack = ref(false);
const canFwd = ref(false);
function refreshHistoryState() {
  const state = (window.history.state ?? {}) as { back?: unknown; forward?: unknown };
  canBack.value = Boolean(state.back);
  canFwd.value = Boolean(state.forward);
}
onMounted(refreshHistoryState);
const removeHistoryHook = router.afterEach(() => refreshHistoryState());
</script>

<style scoped>
.chat-layout {
  position: relative;
  display: flex;
  height: var(--app-content-height, 100vh);
  width: 100vw;
  background: var(--color-bg-primary);
  color: var(--color-text-primary);
  font-family: var(--font-family, -apple-system, sans-serif);
  font-size: var(--font-size-md);
  overflow: hidden;
}
/* Merged title bar control row (floating, takes no layout). The left offset is branched by environment:
   web/win flush at 8px; darwin 84px (right of the traffic lights); darwin fullscreen back to 8px —
   see the --tb-left rule group in common.css. */
.titlebar-controls {
  position: absolute;
  /* Same centre line as the status bar title: status bar height 40 → centre y=20; row height 28 → top 6
     (trafficLightPosition y:14, centre also 20) */
  top: 6px;
  left: var(--tb-left, 8px);
  z-index: 50;
  display: flex;
  align-items: center;
  gap: var(--space-0-5);
  height: var(--size-7);
}
.tbc-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: var(--size-7);
  height: var(--size-7);
  border: 0;
  border-radius: var(--radius-compact);
  background: transparent;
  color: var(--color-text-secondary);
  font-size: var(--font-size-body);
  cursor: pointer;
  transition: background 0.12s ease, color 0.12s ease;
}
.tbc-btn:hover:not(:disabled) {
  background: var(--color-bg-hover);
  color: var(--color-text-primary);
}
.tbc-btn:disabled {
  color: var(--color-text-disabled);
  cursor: default;
}
.sidebar-toggle-btn {
  color: var(--color-text-secondary);
}
.sidebar-toggle-btn.is-collapsed {
  color: var(--color-text-tertiary);
}
.sidebar-toggle-icon {
  --toggle-border-width: 1.4px;
  --toggle-divider-width: 1.4px;
  --toggle-divider-right: 3.4px;
  position: relative;
  display: block;
  flex-shrink: 0;
  width: var(--size-4-5);
  height: var(--size-3-5);
  box-sizing: border-box;
  border: var(--toggle-border-width) solid currentColor;
  border-radius: var(--radius-xs);
}
.sidebar-toggle-icon::after {
  content: "";
  position: absolute;
  top: 3px;
  right: var(--toggle-divider-right);
  bottom: 3px;
  width: var(--toggle-divider-width);
  border-radius: var(--radius-hairline);
  background: currentColor;
  transition:
    right var(--transition-fast, 0.1s cubic-bezier(0.4, 0, 0.2, 1)),
    background var(--transition-fast, 0.1s cubic-bezier(0.4, 0, 0.2, 1));
}
.sidebar-toggle-btn:not(.is-collapsed) .sidebar-toggle-icon::after {
  background: var(--color-text-primary);
}
.sidebar-toggle-btn.is-collapsed .sidebar-toggle-icon::after {
  right: calc(
    100% - var(--toggle-divider-right) - var(--toggle-divider-width)
  );
}
/* Collapsed-state flyout menu: a temporary sidebar (hugging the left edge, top-aligned to the status bar's bottom edge at 40px — it does not cover the status bar;
   the 6px gap to the control row (bottom edge 34px) is covered by the 120ms delayed close, so moving the mouse down never breaks) */
.sidebar-flyout {
  position: absolute;
  top: 40px;
  left: 0;
  bottom: 0;
  width: var(--sidebar-width);
  z-index: 40;
  border-right: 1px solid var(--color-border-lighter);
  background: var(--color-bg-primary);
  overflow: hidden;
}
/* Sidebar inside the overlay: height hugs the overlay (the usual 100vh does not apply), and the overlay owns the border to avoid a double border */
.sidebar-flyout :deep(.sidebar) {
  height: 100%;
  border-right: none;
}
/* Sidebar content inside the overlay: top-aligned to the status bar's bottom edge means no top offset is needed, so the first row lines up exactly with the expanded state (y=44) */
.sidebar-flyout :deep(.sidebar-content) {
  padding-top: 0;
}
/* Flyout menu transition: fade in + a slight slide out from the left */
.flyout-enter-active,
.flyout-leave-active {
  transition: opacity 0.18s ease, transform 0.18s ease;
}
.flyout-enter-from,
.flyout-leave-to {
  opacity: 0;
  transform: translateX(-10px);
}
.sidebar-resizer {
  position: absolute;
  top: 40px;
  bottom: 0;
  left: calc(var(--sidebar-width) - 3px);
  width: 6px;
  z-index: 45;
  cursor: col-resize;
  touch-action: none;
  background: transparent;
  outline: none;
}
.sidebar-resizer::after {
  content: "";
  position: absolute;
  top: 0;
  bottom: 0;
  left: 3px;
  width: 1px;
  background: transparent;
  pointer-events: none;
}
.sidebar-resizer:hover::after,
.is-resizing-sidebar .sidebar-resizer::after {
  background: color-mix(in srgb, var(--color-text-secondary) 40%, transparent);
}
.sidebar-resizer:focus-visible::after {
  background: var(--color-primary);
}
.is-resizing-sidebar { cursor: col-resize; user-select: none; }
.chat-main {
  flex: 1;
  min-width: 0; /* 防止 flex 子项溢出 */
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--color-bg-primary);
}
</style>
