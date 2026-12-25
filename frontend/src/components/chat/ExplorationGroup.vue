<template>
  <section
    class="exploration-group"
    :class="{ passthrough: !collapsible }"
  >
    <!-- Height reservation moved up to the skeleton layer (FoldPanel's [data-hv="pin"]): this
         component only owns the header visuals and the body transition and no longer carries its
         own .exploration-floor placeholder block. -->
    <button
      v-if="showHeader"
      type="button"
      class="exploration-header"
      :aria-expanded="expanded"
      @click="emit('toggle')"
    >
      <span class="exploration-icon" aria-hidden="true" />
      <span class="exploration-title"><span class="exploration-action">{{ titleLead }}</span><span v-if="summary" class="exploration-summary">{{ summary }}</span></span>
      <ChatIcon
        class="exploration-arrow"
        :class="{ expanded }"
        name="arrow-right"
        aria-hidden="true"
      />
    </button>
    <!-- body expand/collapse transition: clicking the header expands the history instead of popping it in/out in one frame. -->
    <Transition
      name="panel-collapse"
      @enter="onPanelCollapseEnter"
      @after-enter="onPanelCollapseSettled"
      @leave="onPanelCollapseLeave"
    >
    <div
      v-if="showBody && $slots.default"
      class="exploration-body"
    >
      <slot :expanded="expanded" />
    </div>
    </Transition>
  </section>
</template>

<script setup lang="ts">
import { computed, onBeforeUnmount, ref, watch } from "vue";
import ChatIcon from "./ChatIcon.vue";
/** Whether the fold group's body stays mounted (formerly runExploration.shouldMountExplorationBody, a plain boolean). */
function shouldMountExplorationBody(flags: {
  collapsible: boolean;
  expanded: boolean;
  active: boolean;
  trailing: boolean;
  hold: boolean;
}): boolean {
  return !flags.collapsible || flags.expanded || flags.active || flags.trailing || flags.hold;
}
import {
  onPanelCollapseEnter,
  onPanelCollapseLeave,
  onPanelCollapseSettled,
} from "../../utils/panelCollapse";
import { t } from "../../composables/useLocale";

export interface ExplorationCount {
  label: string;
  count: number;
}

const props = defineProps<{
  collapsible: boolean;
  counts: ExplorationCount[];
  expanded: boolean;
  /**Entries of the group (data facts; the host derives them from entries): the body stays mounted
   * while any entry is active — in the collapsed form, entry enter/leave transitions stay visible
   * outside the group instead of unmounting instantly on collapse. Once everything is final the
   * body collapses with the group. */
  active?: boolean;
  /**Last work group (nothing follows it): it sits in the active observation slot — between a tool
   * finishing and the next round starting the group may temporarily have no active entry, and the
   * body must still stay mounted, otherwise TransitionGroup and every card DOM are destroyed during
   * that gap and the whole group remounts next round. */
  trailing?: boolean;
}>();

const emit = defineEmits<{ toggle: [] }>();

/** Teardown grace window: after the last item finishes (a final answer/notification appears after
 * it) the body stays one more beat before unmounting — the same length as the FLIP leave fade, so
 * the entry leave animation is not cut off by the unmount. */
const BODY_HOLD_AFTER_TRAILING_MS = 340;
const holdBody = ref(false);
let holdTimer = 0;
watch(() => props.trailing, (trailing, wasTrailing) => {
  if (!wasTrailing || trailing) return;
  holdBody.value = true;
  clearTimeout(holdTimer);
  holdTimer = window.setTimeout(() => {
    holdBody.value = false;
  }, BODY_HOLD_AFTER_TRAILING_MS);
});
onBeforeUnmount(() => clearTimeout(holdTimer));

const showHeader = computed(() => Boolean(props.collapsible));
const showBody = computed(() => shouldMountExplorationBody({
  collapsible: Boolean(props.collapsible),
  expanded: Boolean(props.expanded),
  active: Boolean(props.active),
  trailing: Boolean(props.trailing),
  hold: holdBody.value,
}));

const summary = computed(() => props.counts
  .map((item) => t("chat.exploration.item", { count: item.count, label: item.label }))
  .join(" · "));
const titleLead = computed(() => {
  return summary.value
    ? t("chat.exploration.summaryWithDetail", { detail: "" })
    : t("chat.exploration.summary");
});
</script>

<style scoped>
.exploration-group {
  position: relative;
  width: 100%;
  color: var(--color-text-tertiary, #9e978d);
}
/* The height reservation bar moved up to the skeleton layer ([data-hv="pin"]), so .exploration-floor no longer exists here. */
.exploration-header {
  display: inline-flex;
  max-width: 100%;
  align-items: center;
  gap: var(--space-1-25);
  padding: var(--space-0-5) 0;
  border: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  font-size: var(--font-size-xs);
  line-height: 1.5;
  opacity: 0.85;
  cursor: pointer;
  user-select: none;
  transition: color 0.2s, opacity 0.2s;
}
.exploration-header:hover {
  color: var(--color-text-secondary, #6e6860);
  opacity: 1;
}
.exploration-header:focus-visible {
  outline: 2px solid color-mix(in srgb, var(--color-primary, #3d7a6e) 45%, transparent);
  outline-offset: 2px;
  border-radius: var(--radius-tight);
}
.exploration-icon,
.exploration-arrow {
  width: var(--size-3-25);
  height: var(--size-3-25);
  flex: none;
}
.exploration-icon {
  color: var(--color-text-secondary, #6e6860);
  width: var(--size-4);
  height: var(--size-4);
  transform: translateY(-1px);
  background-color: currentColor;
  -webkit-mask: url("../../assets/icons/ui/work_process.svg") center / contain no-repeat;
  mask: url("../../assets/icons/ui/work_process.svg") center / contain no-repeat;
}
.exploration-action { color: var(--color-text-secondary, #6e6860); }
.exploration-summary { color: var(--color-text-tertiary, #9e978d); }
.exploration-title {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.exploration-arrow {
  opacity: 0.6;
  transition: transform 0.25s cubic-bezier(0.4, 0, 0.2, 1), opacity 0.2s;
}
.exploration-header:is(:hover, :focus-visible) .exploration-arrow { opacity: 1; }
.exploration-arrow.expanded {
  transform: rotate(90deg);
}
.exploration-body {
  position: relative;
  display: flex;
  flex-direction: column;
  width: 100%;
  box-sizing: border-box;
  /* Line spacing is handled by the inner .exploration-slots, avoiding a doubled gap with slots. */
  gap: 0;
  margin-top: var(--space-2);
  padding-left: var(--space-4-25);
  /* The collapse/expand transition declaration (height+opacity, triggered by .panel-collapse-*)
     lives here permanently: transition is a shorthand property, so with several class declarations
     on the same element only one wins — declaring it in the transition class would be overridden by
     the body's own declaration and the animation would jump. height is not triggered for auto
     content. */
  transition:
    height 0.32s cubic-bezier(0.33, 1, 0.68, 1),
    opacity 0.32s cubic-bezier(0.33, 1, 0.68, 1);
}
.exploration-group.passthrough .exploration-body {
  margin-top: 0;
  padding-left: 0;
}
@media (prefers-reduced-motion: reduce) {
  .exploration-header,
  .exploration-arrow,
  .exploration-body {
    transition: none;
  }
}
</style>
