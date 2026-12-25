<template>
  <img
    v-if="iconUrl"
    :src="iconUrl"
    :width="size"
    :height="size"
    class="file-type-icon"
    :style="{ width: size + 'px', height: size + 'px' }"
    alt=""
    draggable="false"
  />
</template>

<script setup lang="ts">
/**
 * File-type icon: matches the file name against SVGs under assets/icons/file-types.
 * That directory is a self-maintained asset set and is not overwritten from npm.
 */
import { computed } from "vue";
import { resolveFileIconUrl } from "../../utils/fileIcon";

const props = withDefaults(
  defineProps<{
    /** File name (including extension, used to match the icon). */
    name: string;
    /** Icon size in px, 16 by default. */
    size?: number;
    /** Whether this is a directory. */
    isDir?: boolean;
  }>(),
  { size: 16, isDir: false },
);

const iconUrl = computed(() => resolveFileIconUrl(props.name, props.isDir));
</script>

<style scoped>
.file-type-icon {
  display: inline-block;
  object-fit: contain;
  flex-shrink: 0;
  vertical-align: middle;
  user-select: none;
}
</style>
