<template>
  <!-- Context usage ring + hover detail popover. The trigger and the popover are coupled inside one
       component, shared by the ChatInput bottom bar and the subagent detail status bar. -->
  <button
    ref="triggerRef"
    type="button"
    class="cw-ring-btn"
    :class="{ 'is-empty': !hasData }"
    :aria-label="accessibleLabel"
    :aria-describedby="visible ? tooltipId : undefined"
    @click="dismiss(); $emit('open-debug')"
    @mouseenter="show"
    @mouseleave="hide"
    @focus="show"
    @blur="hide"
  >
    <span class="cw-ring" :style="ringStyle"></span>
  </button>

  <!--
    The popover teleports to body and positions fixed:
    any ancestor with overflow(auto|hidden|scroll) clips absolutely positioned descendants. In the
    subagent detail panel .sa-detail-footer is overflow-y:auto and .sa-detail is overflow:hidden, so a
    popover expanding upwards would be clipped entirely (only the 1px hugging the ring's top edge
    remains), which reads as "covered by the conversation above".
    Once teleported to body it is free of any ancestor clipping and stacking context.
  -->
  <teleport to="body">
    <div
      v-if="visible"
      ref="popoverRef"
      :id="tooltipId"
      class="cw-popover"
      :class="{ 'is-below': placement === 'below', 'is-ready': positioned }"
      :style="popoverStyle"
      role="tooltip"
      @mouseenter="show"
      @mouseleave="hide"
    >
      <section class="cw-window" :aria-label="$t('chat.context.window')">
        <div class="cw-popover-header">
          <span class="cw-popover-label">{{ $t('chat.context.window') }}<ContextDistributionStatus :loading="distributionLoading" :refreshing="Boolean(distribution)" /></span>
          <strong>{{ displayWindow?.used == null ? $t('chat.context.usageUnknown') : formatTokens(displayWindow.used) }} / {{ displayWindow ? formatTokens(displayWindow.total) : $t('chat.context.windowUnknown') }}</strong>
          <span v-if="percent !== null" class="cw-popover-pct">{{ $t('chat.context.percentUsed', { percent }) }}</span>
        </div>
        <ContextDistribution :distribution="distribution" :loading="distributionLoading" :error="distributionError" @resize="updatePosition" />
      </section>
      <section v-if="totals" class="cw-session-usage" :aria-label="$t('chat.usage.session')">
        <strong>{{ $t('chat.usage.session') }}</strong>
        <dl>
          <div>
            <dt>{{ $t('chat.context.metric.input') }}</dt>
            <dd>{{ totals.promptTokens == null ? '—' : formatTokens(totals.promptTokens) }}</dd>
          </div>
          <div>
            <dt>{{ $t('chat.context.metric.output') }}</dt>
            <dd>{{ totals.completionTokens == null ? '—' : formatTokens(totals.completionTokens) }}</dd>
          </div>
          <div>
            <dt>{{ $t('chat.context.metric.cacheHit') }}</dt>
            <dd>{{ formatHitRate(totals.cacheHitRate) }}</dd>
          </div>
        </dl>
      </section>
    </div>
  </teleport>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, ref, useId, watch } from "vue";
import { formatHitRate } from "../../services/timeline/usage";
import { t } from "../../composables/useLocale";
import type { ContextWindowSnapshot } from "../../api";
import ContextDistribution from "./ContextDistribution.vue";
import ContextDistributionStatus from "./ContextDistributionStatus.vue";
import { useContextDistribution } from "../../composables/useContextDistribution";
import {
  buildRingStyle,
  formatTokens,
  hasContextData,
} from "./contextWindowRing";

const props = defineProps<{
  /**Live context window snapshot; with no data an empty grey ring is rendered as the debug-entry fallback. */
  contextWindow: ContextWindowSnapshot | null;
  /**
   * Popover stacking. Default 2000: after teleporting to body it must cover ordinary page content but
   * stay below the ContextPanel drawer (inside the subagent detail the caller passes 3100 explicitly),
   * otherwise the main composer's popover would paint over the drawer. Callers inside the detail pass
   * a higher value.
   */
  zIndex?: number;
}>();

defineEmits<{ "open-debug": [] }>();

const POPOVER_WIDTH = 300;
  /**Gap between the popover and the ring. */
const GAP = 8;
  /**Minimum edge padding so the popover never presses against the viewport edge. */
const VIEWPORT_MARGIN = 8;

const tooltipId = `context-usage-${useId()}`;
let hideTimer: ReturnType<typeof setTimeout> | undefined;
const triggerRef = ref<HTMLElement | null>(null);
const popoverRef = ref<HTMLElement | null>(null);
const visible = ref(false);
  /**The first frame has no real height yet, so it stays hidden to avoid a positioning jump. */
const positioned = ref(false);
const placement = ref<"above" | "below">("above");
const left = ref(0);
const top = ref(0);

const { distribution, loading: distributionLoading, error: distributionError } = useContextDistribution(
  () => props.contextWindow?.identity, () => visible.value,
);
// The pushed snapshot is the sole owner of the total; opening details must not change the ring.
const displayWindow = computed(() => props.contextWindow && props.contextWindow.total > 0 ? props.contextWindow : null);
const totals = computed(() => props.contextWindow?.sessionUsage);
watch(totals, () => { if (visible.value) updatePosition(); }, { flush: "post" });
const hasData = computed(() => hasContextData(displayWindow.value));
const ringStyle = computed(() => buildRingStyle(displayWindow.value));
const percent = computed(() => {
  const snap = displayWindow.value;
  if (!snap || snap.used === null || snap.total <= 0) return null;
  return Math.round(Math.max(0, snap.used / snap.total) * 100);
});
const accessibleLabel = computed(() => {
  const snap = displayWindow.value;
  const used = snap?.used == null ? t("chat.context.usageUnknown") : formatTokens(snap.used);
  const total = snap ? formatTokens(snap.total) : t("chat.context.windowUnknown");
  return [t("chat.context.window"), `${used} / ${total}`,
    percent.value === null ? "" : t("chat.context.percentUsed", { percent: percent.value }),
    snap?.basis === "estimate" ? t("chat.context.estimateBasis") : "",
    snap?.complete === false ? t("chat.context.distributionPartial") : "",
  ].filter(Boolean).join(" · ");
});

const popoverStyle = computed(() => ({
  left: `${left.value}px`,
  top: `${top.value}px`,
  width: `min(${POPOVER_WIDTH}px, 100vw - ${2 * VIEWPORT_MARGIN}px)`,
  maxHeight: `calc(100vh - ${2 * VIEWPORT_MARGIN}px)`,
  zIndex: String(props.zIndex ?? 2000),
}));

  /**
   * Positions the popover from the trigger's viewport rect: expands upwards by default, flips below
   * when there is not enough room above, and is clamped horizontally to the viewport. After
   * teleporting to body no ancestor affects visibility, so only the coordinates matter.
   */
function updatePosition(): void {
  const trigger = triggerRef.value;
  if (!trigger) return;
  const rect = trigger.getBoundingClientRect();
  const height = popoverRef.value?.offsetHeight ?? 0;
  const spaceAbove = rect.top;
  const spaceBelow = window.innerHeight - rect.bottom;
  // Flip only when the space above is insufficient and the space below is roomier, avoiding frequent jitter.
  const below = height > 0 && spaceAbove < height + GAP + VIEWPORT_MARGIN && spaceBelow > spaceAbove;
  placement.value = below ? "below" : "above";
  const desired = below ? rect.bottom + GAP : rect.top - GAP - height;
  top.value = Math.max(VIEWPORT_MARGIN, Math.min(desired, window.innerHeight - height - VIEWPORT_MARGIN));
  const centered = rect.left + rect.width / 2 - POPOVER_WIDTH / 2;
  const maxLeft = window.innerWidth - POPOVER_WIDTH - VIEWPORT_MARGIN;
  left.value = Math.max(VIEWPORT_MARGIN, Math.min(centered, Math.max(VIEWPORT_MARGIN, maxLeft)));
}

function show(): void {
  clearTimeout(hideTimer);
  visible.value = true;
}

function dismiss(): void {
  clearTimeout(hideTimer);
  visible.value = false;
}

function hide(): void {
  clearTimeout(hideTimer);
  // Keep the tooltip mounted while the pointer crosses the gap to its teleported surface.
  hideTimer = setTimeout(() => {
    if (triggerRef.value?.contains(document.activeElement)) return;
    dismiss();
  }, 150);
}

// Follow the trigger on scroll/zoom: container scrolling is only received in the capture phase (scroll does not bubble).
function onViewportChange(): void {
  if (!visible.value) return;
  updatePosition();
}

function onEscape(event: KeyboardEvent): void {
  if (event.key !== "Escape" || !visible.value) return;
  event.stopPropagation();
  dismiss();
}

watch(visible, async (open) => {
  if (!open) {
    positioned.value = false;
    window.removeEventListener("keydown", onEscape, true);
    window.removeEventListener("scroll", onViewportChange, true);
    window.removeEventListener("resize", onViewportChange);
    return;
  }
  window.addEventListener("keydown", onEscape, true);
  window.addEventListener("scroll", onViewportChange, true);
  window.addEventListener("resize", onViewportChange);
  // Mount the popover to measure its height first, then position.
  await nextTick();
  if (!visible.value) return;
  updatePosition();
  positioned.value = true;
});

onBeforeUnmount(() => {
  clearTimeout(hideTimer);
  window.removeEventListener("keydown", onEscape, true);
  window.removeEventListener("scroll", onViewportChange, true);
  window.removeEventListener("resize", onViewportChange);
});
</script>

<style scoped>
/* Ring trigger: a solid-colour progress ring (thin line); grows and reveals details on hover. */
.cw-ring-btn {
  position: relative;
  width: var(--size-5-5);
  height: var(--size-5-5);
  flex: 0 0 auto;
  padding: 0;
  border: none;
  background: transparent;
  cursor: pointer;
  transition: transform 0.14s ease;
}
.cw-ring-btn:hover { transform: scale(1.12); }
.cw-ring {
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  width: var(--size-4);
  height: var(--size-4);
  border-radius: var(--radius-full);
  /* The solid progress is driven by --ring-pct (integer percent, arc length = used/total, single
     colour, no distribution), written directly on this drawing element by buildRingStyle because
     the registered property does not inherit. Sub-percent token jitter (estimate↔usage flips,
     partial/complete recalcs) reuses the identical inline value, so it cannot restart a transition.
     @property registers --ring-pct as a <number> so whole-percent steps transition smoothly instead
     of snapping (static fallback: no registration, no transition, still correct).
     The base ring must be clearly visible (the conic arc starts at 12 o'clock and the bright part
     concentrates in the upper half; with a too-faint base ring all the visual mass sits in the top
     half and the ring "looks shifted upwards") — use 45% of the same colour so the whole circle
     stays readable. */
  background:
    conic-gradient(
      var(--color-text-secondary, #6e6860) calc(var(--ring-pct, 0) * 1%),
      transparent calc(var(--ring-pct, 0) * 1% + 1.5%)
    ),
    color-mix(in srgb, var(--color-text-secondary, #6e6860) 45%, transparent);
  transition: --ring-pct 0.35s ease;
  /* mask truly hollows out the centre (2px thin ring width): a hollow thin ring on any background/theme */
  -webkit-mask: radial-gradient(closest-side, transparent calc(100% - 2.5px), #000 calc(100% - 1.5px));
  mask: radial-gradient(closest-side, transparent calc(100% - 2.5px), #000 calc(100% - 1.5px));
}
/* Register --ring-pct as an animatable <number> (scoped styles cannot carry @property). No-op when
   the browser lacks support: the ring then just snaps between whole-percent steps. */
@property --ring-pct {
  syntax: "<number>";
  inherits: false;
  initial-value: 0;
}
/* Empty grey ring when there is no data (debug-entry fallback). */
.cw-ring-btn.is-empty .cw-ring {
  background: color-mix(in srgb, var(--color-text-secondary, #6e6860) 38%, transparent);
}

/* Popover: teleported to body, positioned with fixed + JS coordinates. */
.cw-popover {
  position: fixed;
  box-sizing: border-box;
  overflow-y: auto;
  border: 1px solid var(--color-border, #ddd6c9);
  border-radius: var(--radius-medium);
  background: var(--color-bg-primary, #faf8f4);
  color: var(--color-text-secondary, #6e6860);
  text-align: left;
  box-shadow: 0 8px 22px rgba(0, 0, 0, 0.1);
  /* Invisible on the first frame before positioning, fades in once the height is measured, avoiding a jump from a wrong position. */
  opacity: 0;
  transform: translateY(4px);
  transition: opacity 0.15s ease, transform 0.15s ease;
}
.cw-popover.is-below { transform: translateY(-4px); }
.cw-popover.is-ready {
  opacity: 1;
  transform: translateY(0);
}
.cw-window, .cw-session-usage {
  padding: var(--space-3);
}
.cw-window {
  display: flex;
  flex-direction: column;
  gap: var(--space-2-5);
}
.cw-session-usage {
  border-top: 1px solid var(--color-border);
  background: var(--color-bg-secondary);
  font-size: var(--font-size-caption);
}
.cw-session-usage dl {
  display: grid;
  grid-template-columns: repeat(3, minmax(0, 1fr));
  gap: var(--space-2);
  margin: var(--space-2) 0 0;
}
.cw-session-usage dl > div:nth-child(2) { text-align: center; }
.cw-session-usage dl > div:last-child { text-align: right; }
.cw-session-usage dt { color: var(--color-text-tertiary); }
.cw-session-usage dd {
  margin: var(--space-0-5) 0 0;
  font-size: var(--font-size-sm);
  font-variant-numeric: tabular-nums;
  font-weight: 600;
  color: var(--color-text-primary);
}
.cw-popover-header {
  display: flex;
  align-items: baseline;
  gap: var(--space-1-5);
  flex-wrap: wrap;
}
.cw-popover-header strong {
  color: var(--color-text-primary, #2d2a26);
  font-size: var(--font-size-sm);
  font-weight: 700;
}
.cw-popover-pct { font-size: var(--font-size-caption); }
.cw-popover-label {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  color: var(--color-text-secondary, #6e6860);
  font-size: var(--font-size-caption);
  font-weight: 700;
  margin-right: auto;
}
/* Dark mode */
:global(.dark) .cw-popover {
  background: var(--color-bg-primary, #1a1a1a);
}
</style>
