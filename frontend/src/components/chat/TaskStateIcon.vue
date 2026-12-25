<template>
  <!--
    Todo state icon (single source of truth): pending = hollow circle, in_progress = circled dot,
    completed = circle with check, shared by the todo panel and the "update todo" card in the
    conversation so both use the same icon language.
    failed/abandoned only appear in historical data and use Element Plus icons.
  -->
  <span
    class="task-state-icon"
    :class="`state-${state}`"
    :style="{ fontSize: `${size}px` }"
    aria-hidden="true"
  >
    <ChatIcon v-if="state === 'pending'" class="state-svg" name="task-pending" />
    <ChatIcon v-else-if="state === 'in_progress'" class="state-svg" name="task-in-progress" />
    <ChatIcon v-else-if="state === 'completed'" class="state-svg" name="task-completed" />
    <el-icon v-else-if="state === 'failed'" class="state-el"><CircleClose /></el-icon>
    <el-icon v-else-if="state === 'cancelled' || state === 'abandoned'" class="state-el"><Remove /></el-icon>
  </span>
</template>

<script setup lang="ts">
import ChatIcon from "./ChatIcon.vue";
import { CircleClose, Remove } from "../../icons/element";

  /** Todo/task state: the four active states are the current model; failed/abandoned only exist in historical data. */
export type TaskState =
  | "pending"
  | "in_progress"
  | "completed"
  | "cancelled"
  | "failed"
  | "abandoned";

withDefaults(defineProps<{ state: TaskState; size?: number }>(), { size: 15 });
</script>

<style scoped>
.task-state-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex-shrink: 0;
  line-height: 1;
}
.state-svg { width: 1em; height: 1em; }
.state-el { font-size: 0.93em; }
.task-state-icon.state-pending { color: var(--color-text-tertiary, #9e978d); }
.task-state-icon.state-in_progress { color: var(--color-text-primary, #292724); }
/* The completed state uses neutral grey (not green): the same tone as the strikethrough text, so it recedes. */
.task-state-icon.state-completed { color: var(--color-text-tertiary, #9e978d); }
.task-state-icon.state-failed { color: var(--color-danger); }
.task-state-icon.state-cancelled,
.task-state-icon.state-abandoned { color: var(--color-text-tertiary, #9e978d); }
</style>
