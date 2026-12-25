<template>
  <span class="tool-path-label" :title="path">
    <FileTypeIcon :name="name" :is-dir="isDir" :size="14" />
    <span class="tool-path-name">{{ name }}</span>
  </span>
</template>

<script setup lang="ts">
import { computed } from "vue";
import FileTypeIcon from "../../common/FileTypeIcon.vue";
import { baseName } from "./registry";

const props = withDefaults(defineProps<{ path: string; isDir?: boolean }>(), { isDir: false });
// The root directory keeps its separator; a trailing separator on a directory does not affect its name or icon matching.
const name = computed(() => {
  const trimmed = props.path.replace(/[/\\]+$/, "");
  return /^[a-z]:$/i.test(trimmed) ? props.path : baseName(trimmed) || props.path;
});
</script>

<style scoped>
.tool-path-label {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1);
  min-width: 0;
  font-family: var(--font-mono, "SF Mono", Menlo, monospace);
}
.tool-path-name {
  min-width: 0;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  line-height: 1.45;
}
</style>
