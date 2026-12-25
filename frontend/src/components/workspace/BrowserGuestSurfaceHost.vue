<template>
  <div class="browser-guest-surface-host" :class="{ 'is-yielding': yielding }">
    <BrowserGuestSurface
      v-for="entry in entries"
      :key="entry.key"
      :session-id="entry.sessionId"
      :data-generation="entry.generation"
    />
    <!-- Covers the webview while dragging the split divider. The native guest swallows the mouse, so the host page never receives the release. -->
    <div class="browser-guest-drag-mask" aria-hidden="true" />
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { browserGuestIntents, useEmbeddedBrowser } from "../../composables/useEmbeddedBrowser";
import {
  browserGuestPlacements,
  browserGuestSurfaceEntries,
  guestHostShouldYield,
} from "../../composables/browserGuestPlacement";
import BrowserGuestSurface from "./BrowserGuestSurface.vue";

// Subscribing at the root guarantees that a background agent's very first guest-intent is materialized into a webview immediately.
useEmbeddedBrowser();
const entries = computed(() => browserGuestSurfaceEntries(browserGuestIntents));
const yielding = computed(() => guestHostShouldYield(browserGuestPlacements.values()));
</script>

<style scoped>
.browser-guest-surface-host {
  /* Above the SideDock's active panel (z-index 1) so clicks can reach the web page.
   * The element-picker layer is painted inside the sidebar, and while picking the host drops below the sidebar so the highlight covers the page. */
  position: fixed;
  inset: 0;
  z-index: 2;
  pointer-events: none;
}
.browser-guest-surface-host.is-yielding {
  z-index: 0;
}
</style>

<style>
body.sp-dragging .browser-guest-drag-mask {
  display: block;
}
.browser-guest-drag-mask {
  display: none;
  position: absolute;
  inset: 0;
  z-index: 5;
  pointer-events: auto;
  cursor: col-resize;
}
</style>
