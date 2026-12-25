<template>
  <button
    type="button"
    class="scroll-bottom-btn"
    :title="$t('chat.backToLatest')"
    :aria-label="$t('chat.backToLatest')"
    @click="$emit('click')"
  >
    <ChatIcon name="arrow-down" />
  </button>
</template>

<script setup lang="ts">
import ChatIcon from "./ChatIcon.vue";
defineEmits<{ click: [] }>();
</script>

<style scoped>
.scroll-bottom-btn {
  position: absolute;
  left: 50%;
  transform: translateX(-50%);
  width: var(--size-9);
  height: var(--size-9);
  box-sizing: border-box;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  border: 1px solid var(--color-border, #ddd6c9);
  background: var(--color-bg-primary, #faf8f4);
  color: var(--color-text-secondary, #6e6860);
  box-shadow: 0 2px 8px rgb(0 0 0 / 12%);
  cursor: pointer;
  transition: border-color 0.15s ease, color 0.15s ease;
}
.scroll-bottom-btn:hover {
  border-color: var(--color-primary, #3d7a6e);
  color: var(--color-primary, #3d7a6e);
}
.scroll-bottom-btn .chat-icon { width: var(--size-4); height: var(--size-4); }
</style>
