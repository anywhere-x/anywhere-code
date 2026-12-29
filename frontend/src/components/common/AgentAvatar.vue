<template>
  <!-- One image to assistive tech: which icon, e.g. "烧杯". The strokes inside are decoration.
       The icon is only an icon: state is never drawn on it; the row's own text carries that. -->
  <svg
    class="agent-avatar"
    :style="{ color }"
    :width="size"
    :height="size"
    viewBox="0 0 24 24"
    role="img"
    :aria-label="t(`avatar.icon.${config.icon}`)"
    aria-hidden="false"
  >
    <rect class="agent-avatar-tile" x="0" y="0" width="24" height="24" rx="6.72" ry="6.72" />
    <!-- The icon sits inside a margin of the tile. At the approved 36px the margin is 20% a side (icon 60%).
         A 16px badge cannot spare that much: its strokes would be 8px of ink. The margin narrows with the size
         so the ink stays legible, and the stroke thickens slightly to keep its weight once scaled down.
         The body is one shipped icon file's markup, never task text or tool input. -->
    <g class="agent-avatar-icon" :transform="iconTransform" :stroke-width="strokeWidth" v-html="iconMarkup" />
  </svg>
</template>

<script setup lang="ts">
import { computed } from 'vue'
import type { AgentAvatarConfig } from '../../types/agentAvatar'
import { resolveAgentAvatar, AVATAR_COLOR_VALUES } from '../../utils/agentAvatar'
import { AVATAR_ICON_BODIES } from '../../assets/icons/avatar/bodies'
import { subagentsCache } from '../../caches/resources'
import { useLocale } from '../../composables/useLocale'

// `state` and `animated` are still accepted because every caller passes them; neither changes the drawing.
const props = withDefaults(defineProps<{
  identity?: string
  avatar?: AgentAvatarConfig | null
  state?: 'idle' | 'working' | 'waiting' | 'finished' | 'failed' | 'stopped'
  size?: number
  animated?: boolean
}>(), { identity: '', avatar: null, state: 'idle', size: 32, animated: true })

const { t } = useLocale()
const config = computed(() => props.avatar ?? resolveAgentAvatar(props.identity, subagentsCache.items.value))
const color = computed(() => AVATAR_COLOR_VALUES[config.value.color])
const iconMarkup = computed(() => AVATAR_ICON_BODIES[config.value.icon])

/** Share of the badge the icon occupies, by rendered size: (above this size, share). The last row is the floor.
 *  36px keeps the approved 20% margin (icon 60%); a 16px badge cannot spare it, so its margin narrows to 10%. */
const ICON_SHARE: ReadonlyArray<readonly [above: number, share: number]> = [[31, 0.6], [23, 0.66], [16, 0.78], [0, 0.8]]
const iconShare = computed(() => ICON_SHARE.find(([above]) => props.size > above)![1])
/** Centre the icon in the 24-unit badge and scale it to its share. */
const iconTransform = computed(() => {
  const unit = 24 * iconShare.value, offset = (24 - unit) / 2
  return `translate(${offset.toFixed(3)} ${offset.toFixed(3)}) scale(${iconShare.value.toFixed(4)})`
})
/** Lucide draws at stroke 2 in a 24-unit box, so the ink is 2 × share × size / 24 px wide once rendered.
 *  That falls under ~1px on the small badges and the line turns faint, so hold a floor: the stroke is whatever
 *  keeps the rendered line at `MIN_INK` px, and Lucide's own weight wherever that is already met. */
const MIN_INK = 1.15
const strokeWidth = computed(() => Math.max(2, (MIN_INK * 24) / (iconShare.value * props.size)).toFixed(3))
</script>

<style scoped>
.agent-avatar { display: block; flex: none; overflow: visible; }
.agent-avatar-tile { fill: color-mix(in srgb, currentColor 18%, transparent); }
.agent-avatar-icon { fill: none; stroke: currentColor; stroke-linecap: round; stroke-linejoin: round; }
</style>
