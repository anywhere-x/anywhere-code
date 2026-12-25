<template>
  <button
    type="button"
    class="user-msg-action"
    :class="{ 'is-copied': active }"
    :title="active ? activeTitle : title"
    :aria-label="active ? activeTitle : title"
    @click="$emit('action')"
  >
    <span class="user-msg-action-icon" aria-hidden="true">
      <el-icon :size="14"><component :is="icon" /></el-icon>
    </span>
  </button>
</template>

<script setup lang="ts">
/**
 * Icon action button for the user message action row: the same shape as the
 * `.run-action` button at the tail of a run block (a 28x28 icon-only small
 * square) instead of the previous wide "icon + text" button — the action row is
 * a hover-revealed secondary action, so icon-only is lighter and matches the
 * fork/copy buttons at the tail of a reply.
 *
 * `active` covers transient feedback states such as a successful copy (icon
 * swaps to a check, title changes) and is driven by the host via
 * useCopyFeedback.
 */
import type { Component } from "vue";

defineProps<{
  icon: Component;
  title: string;
  /** Feedback state (e.g. "Copied"): swaps the title and tweaks the style. */
  active?: boolean;
  activeTitle?: string;
}>();

defineEmits<{ action: [] }>();
</script>

<style scoped>
.user-msg-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: var(--size-7);
  height: var(--size-7);
  padding: 0;
  border: none;
  border-radius: var(--radius-compact);
  background: transparent;
  color: var(--color-text-tertiary, #9e978d);
  cursor: pointer;
  transition:
    color 0.15s ease,
    background 0.15s ease;
}
.user-msg-action:hover,
.user-msg-action:focus-visible {
  color: var(--color-primary, #3d7a6e);
  background: var(--color-bg-secondary, #f2eee6);
}
.user-msg-action:focus-visible {
  outline: 2px solid var(--color-primary, #3d7a6e);
  outline-offset: 1px;
}
.user-msg-action.is-copied {
  color: var(--color-primary, #3d7a6e);
}
.user-msg-action-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: var(--font-size-md);
}
</style>
