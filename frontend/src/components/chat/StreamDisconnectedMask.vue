<template>
  <!-- Stream disconnect mask: after 10 failed retries it covers the page; clicking reconnects and recovers manually. -->
  <div class="stream-disconnected-mask">
    <div class="stream-disconnected-card">
      <el-icon class="stream-disconnected-icon"><WarningFilled /></el-icon>
      <p class="stream-disconnected-title">{{ $t('chat.stream.disconnected') }}</p>
      <p class="stream-disconnected-desc">{{ error || $t('chat.stream.disconnectedHint') }}</p>
      <button type="button" class="stream-disconnected-btn" @click="$emit('reconnect')">
        <el-icon><Refresh /></el-icon>
        <span>{{ $t('chat.stream.reconnect') }}</span>
      </button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { WarningFilled, Refresh } from "../../icons/element";

defineProps<{
  /** Reason for the disconnect (an empty string falls back to the default copy). */
  error: string;
}>();

defineEmits<{
  (e: "reconnect"): void;
}>();
</script>

<style scoped>
/* Full-page mask for a disconnected stream */
.stream-disconnected-mask {
  position: absolute;
  inset: 0;
  z-index: 100;
  display: flex;
  align-items: center;
  justify-content: center;
  background: var(--overlay-color, rgba(37, 39, 42, 0.36));
  backdrop-filter: blur(2px);
}
.stream-disconnected-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: var(--space-2);
  padding: var(--space-8) var(--space-10);
  background: var(--color-bg-primary, #fbfbfa);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-xl, 0 8px 24px rgba(45, 42, 38, 0.1));
  text-align: center;
}
.stream-disconnected-icon {
  font-size: 2.5rem;
  color: var(--color-danger, #c45c4a);
}
.stream-disconnected-title {
  margin: var(--space-1) 0 0;
  font-size: var(--font-size-lg);
  font-weight: 600;
  color: var(--color-text-primary, #25272a);
}
.stream-disconnected-desc {
  margin: 0;
  font-size: var(--font-size-sm);
  color: var(--color-text-secondary, #60646b);
}
.stream-disconnected-btn {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1-5);
  margin-top: var(--space-3);
  padding: var(--space-2) var(--space-5);
  border: none;
  border-radius: var(--radius-sm);
  background: var(--color-primary, #59677d);
  color: var(--color-text-inverse, #fbfbfa);
  font-size: var(--font-size-md);
  cursor: pointer;
  transition: opacity 0.2s;
}
.stream-disconnected-btn:hover {
  opacity: 0.85;
}
</style>
