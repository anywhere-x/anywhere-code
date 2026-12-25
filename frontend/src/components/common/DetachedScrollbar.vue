<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref, useId, watch } from 'vue'
import { useLocale } from '../../composables/useLocale'

const props = defineProps<{
  container: HTMLElement | null
  ariaLabel?: string
}>()
const { t } = useLocale()

const emit = defineEmits<{
  'scroll-start': []
  'scroll-end': [allowFollow: boolean]
}>()

const track = ref<HTMLElement | null>(null)
const viewportHeight = ref(0)
const contentHeight = ref(0)
const trackHeight = ref(0)
const scrollTop = ref(0)
const controlsId = ref('')
const active = ref(false)
const generatedId = `detached-scrollbar-${useId()}`
const maxScroll = computed(() => Math.max(0, contentHeight.value - viewportHeight.value))
const visible = computed(() => viewportHeight.value > 0 && maxScroll.value > 0)
const thumbHeight = computed(() =>
  Math.min(
    trackHeight.value,
    Math.max(
      24,
      contentHeight.value > 0
        ? (trackHeight.value * viewportHeight.value) / contentHeight.value
        : 0,
    ),
  ),
)
const travel = computed(() => Math.max(0, trackHeight.value - thumbHeight.value))
const thumbTop = computed(() =>
  maxScroll.value > 0
    ? (Math.min(maxScroll.value, Math.max(0, scrollTop.value)) / maxScroll.value) * travel.value
    : 0,
)

let viewport: HTMLElement | null = null
let resizeObserver: ResizeObserver | null = null
let mutationObserver: MutationObserver | null = null
let frame: number | null = null
let assignedId = false
let mounted = false
let interactionAllowsFollow = true
let wheelTimer: ReturnType<typeof setTimeout> | null = null
let drag: { pointerId: number; y: number; anchorY: number; anchorScroll: number } | null = null
const heldKeys = new Set<string>()
const roots = new Set<Element>()
const overflowNodes = new Set<Element>()
const overflowSelector = '[data-hv="conversation"], [data-hv="pin"]'

function beginInteraction(allowFollow?: boolean) {
  if (allowFollow !== undefined) interactionAllowsFollow = allowFollow
  if (active.value) return
  active.value = true
  // This must run synchronously before assigning scrollTop: the owner releases follow here.
  emit('scroll-start')
}

function clearWheelTimer() {
  if (wheelTimer !== null) clearTimeout(wheelTimer)
  wheelTimer = null
}

function finishInteraction() {
  clearWheelTimer()
  const pointerId = drag?.pointerId
  drag = null
  heldKeys.clear()
  if (pointerId !== undefined && track.value?.hasPointerCapture(pointerId)) {
    track.value.releasePointerCapture(pointerId)
  }
  if (!active.value) return
  active.value = false
  const allowFollow = interactionAllowsFollow
  interactionAllowsFollow = true
  emit('scroll-end', allowFollow)
}

function measure() {
  if (!viewport) return
  const nextViewport = viewport.clientHeight
  const nextContent = viewport.scrollHeight
  const nextTrack = track.value?.getBoundingClientRect().height ?? 0
  const resized =
    nextViewport !== viewportHeight.value ||
    nextContent !== contentHeight.value ||
    nextTrack !== trackHeight.value
  viewportHeight.value = nextViewport
  contentHeight.value = nextContent
  trackHeight.value = nextTrack
  scrollTop.value = viewport.scrollTop
  controlsId.value = viewport.id
  // Rebase at the last pointer position so streamed content/track resizing cannot jump a drag.
  if (resized && drag) {
    drag.anchorY = drag.y
    drag.anchorScroll = viewport.scrollTop
  }
}

function scheduleMeasure() {
  if (frame !== null) return
  frame = requestAnimationFrame(() => {
    frame = null
    measure()
  })
}

function observeContentRoots() {
  if (!viewport || !resizeObserver) return
  const next = new Set<Element>([viewport, ...viewport.children])
  for (const element of roots) {
    if (next.has(element)) continue
    if (!overflowNodes.has(element)) resizeObserver.unobserve(element)
    roots.delete(element)
  }
  for (const element of next) {
    if (roots.has(element)) continue
    if (!overflowNodes.has(element)) resizeObserver.observe(element)
    roots.add(element)
  }
}

function updateOverflowNodes(node: Node) {
  if (!(node instanceof Element) || !viewport || !resizeObserver) return
  // Scan once on attach, then only added/removed subtrees, never the full conversation per token.
  const candidates = node.matches(overflowSelector) ? [node] : []
  candidates.push(...node.querySelectorAll(overflowSelector))
  for (const element of candidates) {
    if (viewport.contains(element)) {
      if (overflowNodes.has(element)) continue
      if (!roots.has(element)) resizeObserver.observe(element)
      overflowNodes.add(element)
    } else if (overflowNodes.delete(element) && !roots.has(element)) {
      resizeObserver.unobserve(element)
    }
  }
}

function onMutations(records: MutationRecord[]) {
  let rootsChanged = false
  for (const record of records) {
    if (record.type !== 'childList') continue
    if (record.target === viewport) rootsChanged = true
    for (const node of record.removedNodes) updateOverflowNodes(node)
    for (const node of record.addedNodes) updateOverflowNodes(node)
  }
  if (rootsChanged) observeContentRoots()
  scheduleMeasure()
}

function detach() {
  finishInteraction()
  if (frame !== null) cancelAnimationFrame(frame)
  frame = null
  viewport?.removeEventListener('scroll', scheduleMeasure)
  resizeObserver?.disconnect()
  mutationObserver?.disconnect()
  resizeObserver = null
  mutationObserver = null
  roots.clear()
  overflowNodes.clear()
  if (assignedId && viewport?.id === generatedId) viewport.removeAttribute('id')
  assignedId = false
  viewport = null
  controlsId.value = ''
  viewportHeight.value = contentHeight.value = trackHeight.value = scrollTop.value = 0
}

function attach(element: HTMLElement | null) {
  detach()
  viewport = element
  if (!viewport) return
  if (!viewport.id) {
    viewport.id = generatedId
    assignedId = true
  }
  viewport.addEventListener('scroll', scheduleMeasure, { passive: true })
  resizeObserver = new ResizeObserver(scheduleMeasure)
  if (track.value) resizeObserver.observe(track.value)
  observeContentRoots()
  updateOverflowNodes(viewport)
  mutationObserver = new MutationObserver(onMutations)
  mutationObserver.observe(viewport, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
  })
  measure()
  // v-show may have hidden the track while the container was absent/non-scrollable.
  scheduleMeasure()
}

function setScroll(value: number) {
  if (!viewport) return
  beginInteraction()
  // Instant assignment also overrides a viewport's CSS scroll-behavior: smooth.
  viewport.scrollTo({ top: Math.min(maxScroll.value, Math.max(0, value)), behavior: 'instant' })
  scrollTop.value = viewport.scrollTop
}

function onPointerDown(event: PointerEvent) {
  if (event.button !== 0 || !event.isPrimary || drag || !viewport) return
  measure()
  if (!visible.value || travel.value <= 0) return
  event.preventDefault()
  finishInteraction()
  track.value?.focus({ preventScroll: true })
  beginInteraction(true)
  track.value?.setPointerCapture(event.pointerId)
  const rect = track.value!.getBoundingClientRect()
  const offset = event.clientY - rect.top
  if (offset < thumbTop.value || offset > thumbTop.value + thumbHeight.value) {
    setScroll(((offset - thumbHeight.value / 2) / travel.value) * maxScroll.value)
  }
  drag = {
    pointerId: event.pointerId,
    y: event.clientY,
    anchorY: event.clientY,
    anchorScroll: viewport.scrollTop,
  }
}

function onPointerMove(event: PointerEvent) {
  if (!drag || event.pointerId !== drag.pointerId) return
  event.preventDefault()
  measure()
  drag.y = event.clientY
  if (travel.value <= 0) return
  setScroll(drag.anchorScroll + ((event.clientY - drag.anchorY) / travel.value) * maxScroll.value)
}

function onPointerEnd(event: PointerEvent) {
  if (drag?.pointerId === event.pointerId) finishInteraction()
}

function isScrollKey(key: string) {
  return ['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(key)
}

function onKeyDown(event: KeyboardEvent) {
  if (!isScrollKey(event.key) || event.altKey || event.ctrlKey || event.metaKey) return
  if (!viewport || drag) return
  measure()
  if (!visible.value) return
  event.preventDefault()
  clearWheelTimer()
  heldKeys.add(event.key)
  beginInteraction(['ArrowDown', 'PageDown', 'End'].includes(event.key))
  const page = viewportHeight.value * 0.9
  const targets: Record<string, number> = {
    ArrowUp: scrollTop.value - 40,
    ArrowDown: scrollTop.value + 40,
    PageUp: scrollTop.value - page,
    PageDown: scrollTop.value + page,
    Home: 0,
    End: maxScroll.value,
  }
  setScroll(targets[event.key]!)
}

function onKeyUp(event: KeyboardEvent) {
  if (!heldKeys.delete(event.key)) return
  event.preventDefault()
  if (heldKeys.size === 0) finishInteraction()
}

function onWheel(event: WheelEvent) {
  event.preventDefault()
  if (drag || !viewport || event.deltaY === 0) return
  measure()
  if (!visible.value) return
  if (heldKeys.size > 0) finishInteraction()
  clearWheelTimer()
  const lineHeight = Number.parseFloat(getComputedStyle(viewport).lineHeight) || 16
  const unit = event.deltaMode === 1 ? lineHeight : event.deltaMode === 2 ? viewportHeight.value : 1
  beginInteraction(event.deltaY > 0)
  setScroll(scrollTop.value + event.deltaY * unit)
  wheelTimer = setTimeout(finishInteraction, 120)
}

function onBlur() {
  if (!drag) finishInteraction()
}

function onWindowBlur() {
  finishInteraction()
}

watch(
  () => props.container,
  (element) => {
    if (mounted) attach(element)
  },
  { flush: 'post' },
)

onMounted(() => {
  mounted = true
  attach(props.container)
  window.addEventListener('blur', onWindowBlur)
})

onBeforeUnmount(() => {
  mounted = false
  window.removeEventListener('blur', onWindowBlur)
  detach()
})
</script>

<template>
  <div
    v-show="visible"
    ref="track"
    class="detached-scrollbar"
    :class="{ 'is-active': active }"
    role="scrollbar"
    tabindex="0"
    aria-orientation="vertical"
    :aria-label="ariaLabel ?? t('chat.messageScroll')"
    :aria-controls="controlsId || undefined"
    :aria-valuemin="0"
    :aria-valuemax="maxScroll"
    :aria-valuenow="Math.round(Math.min(maxScroll, Math.max(0, scrollTop)))"
    @pointerdown="onPointerDown"
    @pointermove="onPointerMove"
    @pointerup="onPointerEnd"
    @pointercancel="onPointerEnd"
    @lostpointercapture="onPointerEnd"
    @keydown="onKeyDown"
    @keyup="onKeyUp"
    @wheel="onWheel"
    @blur="onBlur"
  >
    <div
      class="detached-scrollbar__thumb"
      :style="{ height: `${thumbHeight}px`, transform: `translateY(${thumbTop}px)` }"
    />
  </div>
</template>

<style scoped>
.detached-scrollbar {
  position: absolute;
  top: 0;
  right: 0;
  bottom: 0;
  z-index: 2;
  width: 12px;
  touch-action: none;
  user-select: none;
  cursor: pointer;
  border-radius: var(--radius-sm);
}

.detached-scrollbar:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: -2px;
}

.detached-scrollbar__thumb {
  position: absolute;
  top: 0;
  left: 3px;
  right: 3px;
  border-radius: var(--radius-sm);
  background: var(--color-text-tertiary);
  opacity: 0.45;
  pointer-events: none;
}

.detached-scrollbar:hover .detached-scrollbar__thumb,
.detached-scrollbar:focus-visible .detached-scrollbar__thumb,
.detached-scrollbar.is-active .detached-scrollbar__thumb {
  background: var(--color-text-secondary);
  opacity: 0.8;
}
</style>
