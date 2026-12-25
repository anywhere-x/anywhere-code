<template>
  <img
    :src="logoUrl"
    alt=""
    class="anywhere-logo"
    :width="size"
    :height="size"
    :style="{ width: `${size}px`, height: `${size}px` }"
    aria-hidden="true"
    draggable="false"
  />
</template>

<script setup lang="ts">
/** Rounded Anywhere artwork used by the web UI and native application. */
const logoUrl = "/branding/logo_dark.png";

withDefaults(
  defineProps<{
    /** Rendered edge length (px). */
    size?: number;
  }>(),
  { size: 64 },
);
</script>

<style scoped>
.anywhere-logo {
  display: block;
  object-fit: contain;
  flex-shrink: 0;
  user-select: none;
}
</style>
