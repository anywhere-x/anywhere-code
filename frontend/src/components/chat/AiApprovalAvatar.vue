<template>
  <svg class="ai-approval-avatar" :class="{ 'is-thinking': state === 'running' }" viewBox="0 0 1024 1024" fill="currentColor" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
    <!-- Preserve agent.svg's rounded head, sparkle and optical scale; only its face changes. -->
    <g transform="translate(512 512) scale(1.1) translate(-512 -512)">
      <path d="M770.08 96.32c1.728 0.64 3.072 1.984 3.712 3.712l38.848 107.584c0.64 1.728 1.984 3.104 3.712 3.712l107.584 38.848a6.144 6.144 0 0 1 0 11.584l-107.584 38.848a6.144 6.144 0 0 0-3.712 3.712l-38.848 107.584a6.144 6.144 0 0 1-11.584 0L723.36 304.32a6.144 6.144 0 0 0-3.712-3.712L612.064 261.76a6.144 6.144 0 0 1 0-11.584l107.584-38.848a6.144 6.144 0 0 0 3.712-3.712l38.848-107.584c1.184-3.2 4.704-4.8 7.872-3.68z" class="ai-approval-spark" />
      <path d="M576 160h-192Q264.704 160 180.352 244.352 96 328.704 96 448v192q0 119.296 84.352 203.648Q264.704 928 384 928h256q119.296 0 203.648-84.352Q928 759.296 928 640v-128h-64v128q0 92.8-65.6 158.4Q732.8 864 640 864h-256q-92.8 0-158.4-65.6Q160 732.8 160 640v-192q0-92.8 65.6-158.4Q291.2 224 384 224h192V160z" />
      <g fill="none" stroke="currentColor" stroke-width="52" stroke-linecap="round" stroke-linejoin="round">
        <template v-if="state === 'running'">
          <path d="M304 496h64M592 464v16M416 656h96" />
        </template>
        <template v-else-if="state === 'approved'">
          <path d="M304 496q32-32 64 0M560 496q32-32 64 0M368 640q96 80 192 0" />
        </template>
        <template v-else-if="state === 'rejected'">
          <path d="M304 464l64 32M560 496l64-32M384 672q80-48 160 0" />
        </template>
        <template v-else-if="state === 'timed_out' || state === 'unavailable'">
          <path d="M336 480v16M560 464q8-48 48-32t0 80l-16 16M592 576v2M400 656h112" />
        </template>
        <template v-else-if="state === 'cancelled'">
          <path d="M304 496h64M560 496h64M400 656h112" />
        </template>
        <template v-else>
          <path d="M336 480v16M592 480v16M400 656h112" />
        </template>
      </g>
    </g>
  </svg>
</template>

<script setup lang="ts">
import type { AiApprovalView } from "../../view/aiApprovalView";
defineProps<{ state: AiApprovalView["state"] }>();
</script>

<style scoped>
.ai-approval-avatar { display: block; flex: none; width: 20px; height: 20px; }
.is-thinking .ai-approval-spark {
  transform-origin: 768px 256px;
  animation: approval-avatar-think 1.8s ease-in-out infinite;
}
@keyframes approval-avatar-think {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.4; transform: scale(0.88); }
}
@media (prefers-reduced-motion: reduce) {
  .is-thinking .ai-approval-spark { animation: none; }
}
</style>
