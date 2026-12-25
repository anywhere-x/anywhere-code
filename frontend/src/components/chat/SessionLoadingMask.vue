<template>
  <!-- Loading state when entering the conversation page: while the session is unresolved (whole
       page) or this session is initializing (covering the message area), so no empty frame appears.
       No dimming and no blur — there is nothing underneath anyway, just a centred loading
       indicator. -->
  <div class="session-loading-mask" role="status" aria-live="polite">
    <span class="session-loading-spinner" aria-hidden="true"></span>
    <p class="session-loading-text">{{ $t('chat.session.loading') }}</p>
  </div>
</template>

<script setup lang="ts">
/**
 * Session loading indicator (no props).
 *
 * It covers the whole parent container, so the parent must be a positioning context
 * (`.chat-view-root` already declares relative); its layer stays below the stream disconnect
 * mask (100) so the disconnect notice wins while disconnected.
 */
</script>

<style scoped>
.session-loading-mask {
  position: absolute;
  inset: 0;
  z-index: 90;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--space-2-5);
  /* Opaque background matching the conversation area: covers the half-loaded timeline so it does not flash empty first. */
  background: var(--color-bg-primary);
}
.session-loading-spinner {
  width: var(--size-5-5);
  height: var(--size-5-5);
  border: 2px solid var(--color-border-lighter);
  border-top-color: var(--color-primary);
  border-radius: 50%;
  animation: session-loading-spin 0.8s linear infinite;
}
.session-loading-text {
  margin: 0;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-xs);
}
@keyframes session-loading-spin {
  to { transform: rotate(360deg); }
}
</style>
