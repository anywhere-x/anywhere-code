import type { Directive } from 'vue'

/**
 * v-drag-region — directive for the desktop merged title bar's drag hot zone.
 *
 * Gives an element window-drag capability (-webkit-app-region: drag; browsers ignore it in plain web, so there are no side effects),
 * and provides double-click maximize/restore (a macOS habit, forwarded to the main process through the preload bridge).
 *
 * Usage: <div v-drag-region>…</div>
 * Interactive child elements inside (button/input/a etc.) automatically get no-drag from global styles,
 * so clicks are unaffected; suited to blank areas such as the page's top bar and title row.
 */

/** Shared exclusion contract for native controls, accessible custom actions, and popups. */
const NO_DRAG_SELECTOR = [
  'button',
  'input',
  'a',
  'select',
  'textarea',
  'summary',
  'label',
  '[contenteditable]',
  '[role="button"]',
  '[role="tab"]',
  '[role="menuitem"]',
  '[role="menu"]',
  '[role="listbox"]',
  '[role="combobox"]',
  '[role="slider"]',
  '[tabindex]:not([tabindex="-1"])',
  '[data-window-no-drag]',
  '.window-no-drag',
  '.el-select',
  '.el-switch',
  '.el-dropdown',
  '.el-popper',
  '.el-overlay',
  '[role="dialog"]',
  '.sidebar-flyout',
].join(',')

export function isWindowDragSuspended(): boolean {
  return document.body.matches(
    '.el-popup-parent--hidden, .el-message-box-parent--hidden, .el-dialog-parent--hidden, .el-drawer-parent--hidden',
  )
}

export function handleDragRegionDoubleClick(event: MouseEvent): void {
  if (event.defaultPrevented || isWindowDragSuspended()) return
  if (event.target instanceof Element && event.target.closest(NO_DRAG_SELECTOR)) return
  const toggle = window.anywhereDesktop?.toggleMaximize
  if (!toggle) return
  event.preventDefault()
  toggle()
}

export const vDragRegion: Directive<HTMLElement> = {
  mounted(el) {
    el.classList.add('anywhere-drag-region')
    el.addEventListener('dblclick', handleDragRegionDoubleClick)
  },
  unmounted(el) {
    el.removeEventListener('dblclick', handleDragRegionDoubleClick)
  },
}
