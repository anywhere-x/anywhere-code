<template>
  <div class="chat-status-bar">
    <div class="status-left">
      <slot />
    </div>
    <slot name="end" />
  </div>
</template>

<style scoped>
.chat-status-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  min-height: var(--size-7);
  user-select: none;
  flex-wrap: wrap;
  gap: var(--space-2) var(--space-3);
  margin-bottom: var(--space-2);
  padding: 0 var(--space-2);
  text-align: left;
}
.status-left {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: var(--space-2) var(--space-3);
  min-width: 0;
  flex: 1 1 auto;
}
</style>
