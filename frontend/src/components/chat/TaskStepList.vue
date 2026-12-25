<template>
  <section v-if="tasks.length" class="task-step-list composer-entry-frame" :class="{ open }" :aria-label="$t('chat.task.listAria')">
    <header
      ref="headerEl"
      class="task-step-header composer-entry-trigger"
      role="button"
      tabindex="0"
      :title="`${$t('chat.task.heading')} (${processedCount}/${tasks.length})`"
      :aria-label="`${$t('chat.task.heading')} (${processedCount}/${tasks.length})`"
      :aria-expanded="open"
      @click="toggleCollapse"
      @keydown.enter.prevent="toggleCollapse"
      @keydown.space.prevent="toggleCollapse"
    >
      <ChatIcon class="composer-entry-icon" name="task-list" />
      <span class="composer-entry-count task-progress"><span class="task-progress-done">{{ processedCount }}</span><span class="task-progress-divider">/</span><span class="task-progress-total">{{ tasks.length }}</span></span>
    </header>
    <!-- Main view: the section does not create a positioning context; .composer-panels aligns it
         with the full row's left edge. floating (inside a detail panel): teleported to body and
         positioned fixed from the anchor's left edge, clamped to the viewport. -->
    <Teleport to="body" :disabled="!floating">
      <div
        v-if="open"
        ref="popoverRef"
        class="task-step-popover composer-panel-popover"
        :class="{ 'is-floating': floating }"
        :style="floating ? popoverStyle : undefined"
        role="dialog"
        :aria-label="$t('chat.task.detailAria')"
      >
        <div class="task-popover-title">{{ $t('chat.task.detail') }}</div>
        <p v-if="!tasks.length" class="panel-empty-hint">{{ $t('chat.task.emptyHint') }}</p>
        <div v-else class="task-step-items">
        <div
          v-for="task in tasks"
          :key="task.id"
          class="task-step-item"
          :class="[`state-${task.state}`, { active: task.state === 'in_progress' }]"
        >
          <TaskStateIcon class="task-row-state" :state="task.state" :size="15" :title="stateLabel(task.state)" />
          <span class="task-text" :class="{ 'only-subject': !(task.description?.trim() && task.subject?.trim()) }">
            <span class="task-subject" :class="`state-${task.state}`" :title="taskLabel(task)">{{ taskLabel(task) }}</span>
            <!-- The description is only shown separately when a subject exists; with an empty subject the label already falls back to the description, avoiding duplication. -->
            <span
              v-if="task.description?.trim() && task.subject?.trim()"
              class="task-desc"
              :title="task.description.trim()"
            >{{ task.description.trim() }}</span>
          </span>
          <el-tooltip
            v-if="task.description?.trim() && task.subject?.trim()"
            :content="task.description.trim()"
            placement="top"
            :show-after="250"
            :hide-after="0"
            popper-class="task-detail-tooltip"
          >
            <button type="button" class="task-more" :aria-label="$t('chat.task.viewDetailAria')">
              <el-icon :size="12"><MoreFilled /></el-icon>
            </button>
          </el-tooltip>
        </div>
      </div>
      </div>
    </Teleport>
  </section>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { MoreFilled } from "../../icons/element";
import ChatIcon from "./ChatIcon.vue";
import TaskStateIcon, { type TaskState } from "./TaskStateIcon.vue";
import { useFloatingPopover } from "./useFloatingPopover";
import { t } from "../../composables/useLocale";

export interface TaskItem {
  id: string;
  subject: string;
  description?: string;
  state: TaskState;
  created_at?: string;
}

const props = defineProps<{
  tasks: TaskItem[];
  open: boolean;
  /**Floating mode inside a detail panel: the popover teleports to body and is positioned from the anchor rect (see useFloatingPopover). */
  floating?: boolean;
}>();
const emit = defineEmits<{ "update:open": [open: boolean] }>();

// Handled/total includes in-progress tasks and historical terminal states.
const PROCESSED_STATES = new Set<TaskState>([
  "in_progress",
  "completed",
  "cancelled",
  "failed",
  "abandoned",
]);
const processedCount = computed(
  () => props.tasks.filter((task) => PROCESSED_STATES.has(task.state)).length,
);

const headerEl = ref<HTMLElement | null>(null);
const { panelEl: popoverRef, style: popoverStyle } = useFloatingPopover({
  anchor: headerEl,
  open: () => props.open,
  enabled: () => props.floating === true,
  align: "start",
});

function taskLabel(task: TaskItem): string {
  const subject = task.subject?.trim();
  if (subject) return subject;
  const description = task.description?.trim();
  if (description) return description;
  return t("chat.task.titleWithId", { id: task.id });
}

// The expanded state is controlled centrally by the parent (openPanel); only one panel may be open at a time.
function toggleCollapse() {
  emit("update:open", !props.open);
}

function stateLabel(state: TaskState): string {
  switch (state) {
    case "pending":
      return t("chat.task.statePending");
    case "in_progress":
      return t("chat.task.stateInProgress");
    case "completed":
      return t("chat.task.stateCompleted");
    case "cancelled":
      return t("chat.task.stateCancelled");
    case "failed":
      return t("chat.task.stateFailed");
    case "abandoned":
      return t("chat.task.stateAbandoned");
    default:
      return state;
  }
}
</script>

<style scoped src="./composerEntry.css"></style>

<style scoped>
/* Keep the processed count distinct from the quiet separator and total in both hosts. */
.task-progress { display: block; word-spacing: 0; }
.task-progress-divider { margin-inline: 1px; }
.task-progress-done { color: var(--color-primary); }
.task-progress-divider { color: var(--color-text-tertiary); font-weight: 400; }
.task-progress-total { color: var(--color-text-secondary); font-weight: 400; }

/* Popover: aligned with the left edge of the nearest positioned ancestor (.composer-panels). */
.task-step-popover {
  position: absolute;
  z-index: 40;
  bottom: calc(100% + 8px);
  left: 0;
  width: var(--size-95);
  max-width: min(100%, calc(100vw - var(--size-6)));
  padding: var(--space-2-5);
  transform: none;
  border: 1px solid var(--color-border, #ddd6c9);
  border-radius: var(--radius-md);
  background: var(--color-bg-primary, #fbfbfa);
  box-shadow: 0 12px 30px rgba(15, 23, 42, 0.16);
  text-align: left;
  box-sizing: border-box;
}
/* floating (inside a detail panel): after teleporting to body, useFloatingPopover positions it with
   inline fixed styles; stacking uses the detail sublayer 3100. */
.task-step-popover.is-floating {
  position: fixed;
  z-index: 3100;
  bottom: auto;
  transform: none;
}
.task-popover-title {
  padding: var(--space-0-5) var(--space-1) var(--space-2);
  color: var(--color-text-secondary, #6e6860);
  font-size: var(--font-size-caption);
  font-weight: 700;
}
.panel-empty-hint {
  margin: 0;
  padding: var(--space-3-5) var(--space-1) var(--space-2-5);
  text-align: center;
  color: var(--color-text-tertiary, #9e978d);
  font-size: var(--font-size-xs);
}
.task-step-items {
  max-height: var(--size-55);
  overflow-y: auto;
  padding: var(--space-0-5);
}
.task-step-item {
  display: flex;
  align-items: center;
  gap: var(--space-2);
  min-height: var(--size-8);
  padding: var(--space-1) var(--space-2);
  border-radius: var(--radius-sm);
  transition: background 0.16s ease;
}
.task-step-item:hover {
  background: color-mix(in srgb, var(--color-primary, #3d7a6e) 6%, transparent);
}
/* The current item (in progress) row is distinguished only by the concentric-circle icon and bold text, with no extra pointer arrow. */
/* Title + description on one line: the title keeps its normal colour, the description follows in a muted colour, and the whole ellipsizes when overflowing */
.task-text {
  display: flex;
  align-items: baseline;
  gap: var(--space-1-5);
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
}
.task-subject {
  flex-shrink: 0;
  max-width: 60%;
  overflow: hidden;
  color: var(--color-text-primary, #292724);
  font-size: var(--font-size-xs);
  line-height: 1.45;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* A row without a description: the title fills the row; with a description the title is capped at 60% and the muted description follows. */
.task-text.only-subject .task-subject { max-width: 100%; }
.task-desc {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  color: var(--color-text-tertiary, #b3ada2);
  font-size: var(--font-size-caption);
  line-height: 1.45;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* Status icons (single source of truth in TaskStateIcon.vue): pending hollow circle, in_progress
   circled dot, completed circle with check; failed/abandoned (historical data only) use Element Plus
   icons. */
.task-subject.state-in_progress { color: var(--color-text-primary, #292724); font-weight: 650; }
.task-subject.state-pending { color: var(--color-text-secondary, #6e6860); }
.task-subject.state-completed { color: var(--color-text-tertiary, #9e978d); text-decoration: line-through; }
.task-subject.state-cancelled { color: var(--color-text-tertiary, #9e978d); text-decoration: line-through; }
.task-subject.state-failed { color: var(--color-danger); font-weight: 650; }
.task-subject.state-abandoned { color: var(--color-text-tertiary, #9e978d); text-decoration: line-through; }
/* Row-end detail button: muted by default, revealed and highlighted when the row is hovered */
.task-more {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: var(--size-5);
  height: var(--size-5);
  padding: 0;
  border: 0;
  border-radius: var(--radius-compact);
  background: transparent;
  color: var(--color-text-tertiary, #9e978d);
  opacity: 0;
  cursor: pointer;
  transition: opacity 0.15s ease, background 0.15s ease, color 0.15s ease;
}
.task-step-item:hover .task-more,
.task-more:focus-visible {
  opacity: 1;
}
.task-more:hover {
  background: color-mix(in srgb, var(--color-primary, #3d7a6e) 12%, transparent);
  color: var(--color-primary, #3d7a6e);
}
.task-more:focus-visible {
  outline: 2px solid color-mix(in srgb, var(--color-primary, #3d7a6e) 50%, transparent);
  outline-offset: -1px;
}
</style>
