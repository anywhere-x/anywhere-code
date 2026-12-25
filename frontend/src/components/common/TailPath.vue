<template>
  <span class="tail-path" :title="path"><span class="tail-path-text" dir="ltr">{{ path }}</span></span>
</template>

<script setup lang="ts">
defineProps<{ path: string }>();
</script>

<style scoped>
/* Clip from the beginning without changing the text used by selection or copying. */
.tail-path {
  display: block;
  box-sizing: border-box;
  min-width: 0;
  max-width: 100%;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  text-align: left;
  direction: rtl;
}
.tail-path-text {
  display: inline-block;
  direction: ltr;
  unicode-bidi: isolate;
}
</style>
