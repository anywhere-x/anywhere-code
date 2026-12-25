<template>
  <svg
    viewBox="0 0 1024 1024"
    :width="size"
    :height="size"
    fill="none"
    aria-hidden="true"
    class="nav-arrow-icon"
  >
    <!-- Long arrow (shape provided by the user): currentColor follows the button text colour, adapting to light and dark themes;
         left is the horizontal mirror (the same shape serves forward and back). -->
    <path
      d="M793.1392 544l-198.8096 198.8096a32 32 0 0 0 45.2608 45.2608l249.856-249.856a37.12 37.12 0 0 0 0-52.48l-249.856-249.8048a32 32 0 0 0-45.2608 45.2608l198.8096 198.8096H153.6a32 32 0 1 0 0 64h639.5392z"
      fill="currentColor"
      :transform="direction === 'left' ? 'translate(1024,0) scale(-1,1)' : undefined"
    />
  </svg>
</template>

<script setup lang="ts">
/**
 * Forward/back navigation arrow (used by the merged title bar's control row).
 * direction: right = forward (original art), left = back (horizontal mirror).
 */
withDefaults(
  defineProps<{
    direction?: "left" | "right";
    size?: number;
  }>(),
  { direction: "right", size: 15 },
);
</script>

<style scoped>
.nav-arrow-icon {
  display: block;
}
</style>
