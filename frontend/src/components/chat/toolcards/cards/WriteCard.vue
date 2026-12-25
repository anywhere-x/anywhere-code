<template>
  <!-- Write: wraps the existing FileActionCard (file card: plan row -> real diff).
       Argument adaptation (toFileView) is done centrally by renderers; this only passes through. -->
  <FileActionCard v-bind="$attrs" :file="file" />
</template>

<script setup lang="ts">
import FileActionCard, { type FileAction } from "../../FileActionCard.vue";

defineProps<{
  file: FileAction;
}>();
</script>
