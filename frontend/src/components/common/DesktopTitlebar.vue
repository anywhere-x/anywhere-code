<template>
  <!-- Native drag underlay: pointer events stay with the page's actual controls. Electron
       subtracts the explicit no-drag control/menu regions defined in common.css. -->
  <header v-if="windowEnv === 'win32'" class="windows-app-header desktop-titlebar" :class="{ 'with-navigation': route.name === 'chat' || route.name === 'home' }" data-testid="desktop-titlebar">
    <nav data-window-no-drag :aria-label="t('desktopMenu.title')">
      <button v-for="menu in menus" :key="menu" type="button" @click="openMenu(menu, $event)" :aria-label="t('desktopMenu.' + menu)">{{ t('desktopMenu.' + menu) }}</button>
    </nav>
  </header>
  <div v-else class="desktop-titlebar" :class="{ 'has-workspace-toggle': route.name === 'chat' }" data-testid="desktop-titlebar" aria-hidden="true"></div>
</template>

<script setup lang="ts">
import { onMounted, onBeforeUnmount } from 'vue'
import { useRoute } from 'vue-router'
import { windowEnv } from '../../utils/windowEnv'
import { useLocale } from '../../composables/useLocale'
import { handleDragRegionDoubleClick, isWindowDragSuspended } from '../../directives/dragRegion'

const route = useRoute()
const { t } = useLocale()
const menus = ["file", "edit", "view", "window", "help"] as const
function openMenu(menu: typeof menus[number], event: MouseEvent) {
  const rect = (event.currentTarget as HTMLElement).getBoundingClientRect()
  window.anywhereDesktop?.showApplicationMenu?.(menu, rect.left, rect.bottom)
}

function onDoubleClick(event: MouseEvent): void {
  const band = document.querySelector<HTMLElement>('.desktop-titlebar')
  if (!band || isWindowDragSuspended()) return
  const rect = band.getBoundingClientRect()
  if (
    event.clientY >= rect.top &&
    event.clientY < rect.bottom &&
    event.clientX >= rect.left &&
    event.clientX < rect.right
  ) {
    handleDragRegionDoubleClick(event)
  }
}

onMounted(() => document.addEventListener('dblclick', onDoubleClick))
onBeforeUnmount(() => document.removeEventListener('dblclick', onDoubleClick))
</script>

<style scoped>
.desktop-titlebar {
  position: fixed;
  top: 0;
  left: var(--window-caption-left);
  right: var(--tb-right, 0px);
  height: var(--titlebar-height);
  z-index: 0;
  pointer-events: none;
  -webkit-app-region: drag;
}
/* Native window hit testing must not include the fixed right-panel action, even when
   its no-drag rectangle is composited separately from this background strip. */
.desktop-titlebar.has-workspace-toggle {
  right: calc(var(--tb-right, 0px) + var(--space-11));
}
.windows-app-header {
  left: 0;
  right: var(--window-controls-right, 140px);
  padding: 0 8px;
  display: flex;
  align-items: center;
  z-index: 1000;
  background: var(--color-bg-secondary);
  color: var(--color-text-secondary);
  pointer-events: auto;
}
.windows-app-header.with-navigation {
  padding-left: calc(var(--tb-left) + 3 * var(--size-7) + 2 * var(--space-0-5) + var(--space-3));
}
.windows-app-header.with-navigation nav::before {
  content: "";
  width: 1px;
  height: 14px;
  margin-right: var(--space-1);
  background: var(--color-border-lighter);
}
.windows-app-header nav { display: flex; height: 100%; align-items: center; -webkit-app-region: no-drag; }
.windows-app-header button { height: 26px; padding: 0 8px; border: 0; border-radius: var(--radius-sm); font: inherit; font-size: 13px; color: inherit; background: transparent; cursor: pointer; -webkit-app-region: no-drag; }
.windows-app-header button:hover { background: var(--color-bg-hover); }
.windows-app-header button:focus-visible { outline: 2px solid var(--color-border-focus); outline-offset: -2px; }
</style>
