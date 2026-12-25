<template>
  <!-- Bash: wraps the existing ShellCard (the terminal card is the only card form kept
       on purpose — it should look like a terminal).
       Argument adaptation (toShellView) is done centrally by renderers; this only passes through. -->
  <ShellCard v-bind="$attrs" :shell="shell" />
</template>

<script setup lang="ts">
import ShellCard, { type ShellCall } from "../../ShellCard.vue";

defineProps<{
  shell: ShellCall;
}>();
</script>
