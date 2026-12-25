<template>
  <svg
    v-if="props.active && layout"
    class="side-chat-source-link"
    :class="{ 'side-chat-source-link--fading': props.fading }"
    :style="overlayStyle"
    :viewBox="`0 0 ${layout.bounds.width} ${layout.bounds.height}`"
    preserveAspectRatio="none"
    aria-hidden="true"
    focusable="false"
  >
    <path class="side-chat-source-link__path" :d="layout.path" fill="none" />
    <g class="side-chat-source-link__dots">
      <circle
        class="side-chat-source-link__dot-outer"
        :cx="layout.from.x"
        :cy="layout.from.y"
        r="7"
      />
      <circle
        class="side-chat-source-link__dot-inner"
        :cx="layout.from.x"
        :cy="layout.from.y"
        r="3"
      />
      <circle class="side-chat-source-link__dot-outer" :cx="layout.to.x" :cy="layout.to.y" r="7" />
      <circle class="side-chat-source-link__dot-inner" :cx="layout.to.x" :cy="layout.to.y" r="3" />
    </g>
  </svg>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, shallowRef, watch } from 'vue'
import {
  sideChatSourceGeometry,
  sideChatSourceOverlayBounds,
  sideChatSourcePointVisible,
  sideChatSourceRectVisible,
  type SideChatSourceGeometry,
  type SideChatSourceRect,
} from '../../composables/sideChatSource'

const props = defineProps<{
  /** The side-panel source button/anchor. */
  from: HTMLElement | null
  /** The committed source card in the left timeline. */
  to: HTMLElement | null
  /** Common workbench element used as the visibility clip. */
  container?: HTMLElement | null
  /** The parent owns the click/positioning state and turns the connector on after navigation. */
  active: boolean
  /** Fade only on expiry; invalidated navigation hides immediately through active/from/to. */
  fading?: boolean
}>()

type RenderedLayout = SideChatSourceGeometry & { bounds: SideChatSourceRect }
const layout = shallowRef<RenderedLayout | null>(null)
const animationTracking = { value: false }
let frame: number | null = null
let frameIsTimeout = false
let resizeObserver: ResizeObserver | null = null
let mutationObservers: MutationObserver[] = []
const cleanupListeners: Array<() => void> = []

const overlayStyle = computed(() => {
  const bounds = layout.value?.bounds
  return {
    position: (props.container?.isConnected ? 'absolute' : 'fixed') as 'absolute' | 'fixed',
    pointerEvents: 'none' as const,
    ...(bounds
      ? {
          left: `${bounds.left - (props.container?.isConnected ? props.container.getBoundingClientRect().left : 0)}px`,
          top: `${bounds.top - (props.container?.isConnected ? props.container.getBoundingClientRect().top : 0)}px`,
          width: `${bounds.width}px`,
          height: `${bounds.height}px`,
        }
      : {}),
  }
})

function asRect(element: HTMLElement): SideChatSourceRect {
  const rect = element.getBoundingClientRect()
  return {
    left: rect.left,
    top: rect.top,
    width: rect.width,
    height: rect.height,
    right: rect.right,
    bottom: rect.bottom,
  }
}

function viewportRect(): SideChatSourceRect {
  return {
    left: 0,
    top: 0,
    width: window.innerWidth,
    height: window.innerHeight,
    right: window.innerWidth,
    bottom: window.innerHeight,
  }
}

function relevant(target: EventTarget | null): boolean {
  const from = props.from
  const to = props.to
  if (!(target instanceof Node)) return false
  return Boolean(
    (from && (target === from || from.contains(target))) ||
    (to && (target === to || to.contains(target))),
  )
}

function scrollAncestors(element: HTMLElement | null): HTMLElement[] {
  const parents: HTMLElement[] = []
  for (let parent = element?.parentElement ?? null; parent; parent = parent.parentElement) {
    const style = getComputedStyle(parent)
    if (/(auto|scroll|overlay|hidden|clip)/.test(`${style.overflowX} ${style.overflowY}`)) parents.push(parent)
  }
  return parents
}

function intersectRects(left: SideChatSourceRect, right: SideChatSourceRect): SideChatSourceRect {
  const leftRight = left.right ?? left.left + left.width
  const leftBottom = left.bottom ?? left.top + left.height
  const rightRight = right.right ?? right.left + right.width
  const rightBottom = right.bottom ?? right.top + right.height
  const nextLeft = Math.max(left.left, right.left)
  const nextTop = Math.max(left.top, right.top)
  const nextRight = Math.min(leftRight, rightRight)
  const nextBottom = Math.min(leftBottom, rightBottom)
  return {
    left: nextLeft,
    top: nextTop,
    width: Math.max(0, nextRight - nextLeft),
    height: Math.max(0, nextBottom - nextTop),
    right: nextRight,
    bottom: nextBottom,
  }
}

/** The actual visible clip for one endpoint, including every overflow ancestor and the viewport. */
function clipFor(element: HTMLElement, viewport: SideChatSourceRect): SideChatSourceRect {
  return scrollAncestors(element).reduce((clip, ancestor) => intersectRects(clip, asRect(ancestor)), viewport)
}

function clearFrame(): void {
  if (frame === null) return
  if (frameIsTimeout) window.clearTimeout(frame)
  else window.cancelAnimationFrame(frame)
  frame = null
}

function measure(): void {
  frame = null
  if (!props.active || !props.from?.isConnected || !props.to?.isConnected || document.hidden) {
    layout.value = null
    return
  }
  const fromRect = asRect(props.from)
  const toRect = asRect(props.to)
  const viewport = viewportRect()
  const fromClip = props.container?.isConnected
    ? intersectRects(clipFor(props.from, viewport), asRect(props.container))
    : clipFor(props.from, viewport)
  const toClip = props.container?.isConnected
    ? intersectRects(clipFor(props.to, viewport), asRect(props.container))
    : clipFor(props.to, viewport)
  // Each endpoint is checked against its own complete clipping stack. The two panes have
  // different overflow ancestors, so their clip rectangles must not be intersected with each other.
  if (
    !sideChatSourceRectVisible(fromRect, fromClip) ||
    !sideChatSourceRectVisible(toRect, toClip)
  ) {
    layout.value = null
    return
  }
  const absolute = sideChatSourceGeometry(fromRect, toRect)
  if (
    !sideChatSourcePointVisible(absolute.from, fromClip) ||
    !sideChatSourcePointVisible(absolute.to, toClip)
  ) {
    layout.value = null
    return
  }
  const bounds = sideChatSourceOverlayBounds(absolute.from, absolute.to)
  const geometry = sideChatSourceGeometry(fromRect, toRect, bounds)
  layout.value = { ...geometry, bounds }
  if (animationTracking.value && props.active) schedule()
}

function schedule(): void {
  if (!props.active || frame !== null || typeof window === 'undefined') return
  if (typeof window.requestAnimationFrame === 'function') {
    frameIsTimeout = false
    frame = window.requestAnimationFrame(measure)
  } else {
    frameIsTimeout = true
    frame = window.setTimeout(measure, 16)
  }
}

function onAnimationStart(event: Event): void {
  if (!relevant(event.target)) return
  animationTracking.value = true
  schedule()
}

function onAnimationEnd(event: Event): void {
  if (!relevant(event.target)) return
  animationTracking.value = false
  schedule()
}

function clearListeners(): void {
  clearFrame()
  for (const cleanup of cleanupListeners.splice(0)) cleanup()
  resizeObserver?.disconnect()
  resizeObserver = null
  for (const observer of mutationObservers) observer.disconnect()
  mutationObservers = []
  animationTracking.value = false
}

function bindListeners(): void {
  clearListeners()
  if (typeof window === 'undefined') return
  const onScroll = () => schedule()
  const onResize = () => schedule()
  const onVisibility = () => schedule()
  window.addEventListener('scroll', onScroll, { capture: true, passive: true })
  window.addEventListener('resize', onResize, { passive: true })
  document.addEventListener('visibilitychange', onVisibility, { passive: true })
  for (const type of ['transitionrun', 'transitionstart', 'animationstart'] as const) {
    window.addEventListener(type, onAnimationStart, true)
  }
  for (const type of [
    'transitionend',
    'transitioncancel',
    'animationend',
    'animationcancel',
  ] as const) {
    window.addEventListener(type, onAnimationEnd, true)
  }
  cleanupListeners.push(
    () => window.removeEventListener('scroll', onScroll, true),
    () => window.removeEventListener('resize', onResize),
    () => document.removeEventListener('visibilitychange', onVisibility),
    ...(['transitionrun', 'transitionstart', 'animationstart'] as const).map(
      (type) => () => window.removeEventListener(type, onAnimationStart, true),
    ),
    ...(['transitionend', 'transitioncancel', 'animationend', 'animationcancel'] as const).map(
      (type) => () => window.removeEventListener(type, onAnimationEnd, true),
    ),
  )

  const observed = new Set<HTMLElement>()
  const observe = (element: HTMLElement | null) => {
    if (!element || observed.has(element)) return
    observed.add(element)
    resizeObserver?.observe(element)
  }
  const parents = new Set([
    ...scrollAncestors(props.from),
    ...scrollAncestors(props.to),
    ...scrollAncestors(props.container ?? null),
  ])
  const scrollTargets = new Set([...parents, props.from, props.to, props.container ?? null])
  for (const parent of scrollTargets) {
    if (!parent) continue
    parent.addEventListener('scroll', onScroll, { passive: true })
    cleanupListeners.push(() => parent.removeEventListener('scroll', onScroll))
  }
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => schedule())
    observe(props.from)
    observe(props.to)
    observe(props.container ?? null)
    for (const parent of parents) observe(parent)
  }
  if (typeof MutationObserver !== 'undefined') {
    const mutationParents = new Set([
      props.from?.parentElement,
      props.to?.parentElement,
      props.container,
    ])
    for (const parent of mutationParents) {
      if (!parent) continue
      const observer = new MutationObserver(() => schedule())
      observer.observe(parent, { childList: true, subtree: true })
      mutationObservers.push(observer)
    }
  }
  schedule()
}

watch(
  () => [props.from, props.to, props.container, props.active],
  () => {
    bindListeners()
    schedule()
  },
  { flush: 'post' },
)

onMounted(bindListeners)
onBeforeUnmount(clearListeners)
</script>

<style scoped>
.side-chat-source-link {
  position: fixed;
  z-index: 1;
  display: block;
  overflow: visible;
  width: var(--side-chat-source-width);
  height: var(--side-chat-source-height);
  pointer-events: none;
  color: var(--color-primary, #3d7a6e);
  opacity: 0.96;
  transition: opacity 400ms ease;
  contain: layout paint style;
}
.side-chat-source-link--fading {
  opacity: 0;
}
.side-chat-source-link__path {
  stroke: currentColor;
  stroke-width: 1.8;
  stroke-linecap: round;
  stroke-linejoin: round;
  stroke-dasharray: 6 5;
  opacity: 0.72;
  vector-effect: non-scaling-stroke;
}
.side-chat-source-link__dot-outer {
  fill: currentColor;
  opacity: 0.24;
}
.side-chat-source-link__dot-inner {
  fill: currentColor;
  opacity: 0.95;
}
@media (prefers-reduced-motion: reduce) {
  .side-chat-source-link {
    transition: none;
  }
}
</style>
