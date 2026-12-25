<template>
  <div v-if="items.length" class="image-gallery" :class="`image-gallery--${size}`">
    <figure v-for="item in items" :key="item.id" class="image-gallery-item">
      <div v-if="item.error" class="image-gallery-error" role="status" :title="`${item.name}: ${item.error}`">
        <span>{{ item.name }}</span>
        <span>{{ $t('chat.input.imageUnavailable') }}</span>
      </div>
      <el-image
        v-else
        :src="item.src"
        :alt="item.name"
        :preview-src-list="imageSrcs"
        :initial-index="imageIndex(item.id)"
        preview-teleported
        fit="contain"
        class="image-gallery-image"
      />
      <button
        v-if="removable"
        type="button"
        class="image-gallery-remove"
        :aria-label="$t('chat.message.removeImageAria', { name: item.name })"
        :title="$t('chat.message.removeImageTitle', { name: item.name })"
        @click="$emit('remove', item.id)"
      >
        <el-icon><Close /></el-icon>
      </button>
    </figure>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import { Close } from "../../icons/element";
import type { ImageGalleryItem } from "../../types/userImages";

const props = withDefaults(defineProps<{
  items: ImageGalleryItem[];
  removable?: boolean;
  size?: "compact" | "regular";
}>(), {
  removable: false,
  size: "regular",
});

const imageSrcs = computed(() => props.items.map((item) => item.src));
function imageIndex(id: string): number {
  return props.items.findIndex((item) => item.id === id);
}

defineEmits<{ remove: [id: string] }>();
</script>

<style scoped>
.image-gallery {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(var(--size-28), 1fr));
  gap: var(--space-2);
  width: 100%;
}
.image-gallery--compact {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-start;
  gap: var(--space-1-25);
  width: auto;
  max-width: var(--size-70);
}
.image-gallery-item {
  position: relative;
  min-width: 0;
  margin: 0;
  overflow: hidden;
  border: 1px solid var(--color-border-lighter, #e8e2d8);
  border-radius: var(--radius-sm);
  aspect-ratio: 4 / 3;
  background: var(--color-bg-secondary, #f2eee6);
}
.image-gallery--compact .image-gallery-item {
  width: var(--size-13);
  height: var(--size-13);
  border-radius: var(--radius-compact);
}
.image-gallery-error {
  display: flex;
  flex-direction: column;
  justify-content: center;
  height: 100%;
  padding: 4px;
  box-sizing: border-box;
  font-size: 10px;
  line-height: 1.35;
  color: var(--color-text-secondary);
}
.image-gallery-error span { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.image-gallery-image {
  display: block;
  width: 100%;
  height: 100%;
}
.image-gallery-remove {
  position: absolute;
  top: 3px;
  right: 3px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: var(--size-4);
  height: var(--size-4);
  padding: 0;
  border: 1px solid color-mix(in srgb, var(--color-border, #ddd6c9) 55%, transparent);
  border-radius: 50%;
  background: color-mix(in srgb, var(--color-bg-primary, #fff) 78%, transparent);
  color: color-mix(in srgb, var(--color-text-secondary, #6e6860) 72%, transparent);
  box-shadow: 0 1px 3px rgba(30, 28, 25, 0.08);
  backdrop-filter: blur(3px);
  cursor: pointer;
  transition: color 0.14s ease, background 0.14s ease, border-color 0.14s ease;
}
.image-gallery-remove .el-icon { font-size: var(--font-size-xxs); }
.image-gallery-remove:hover {
  border-color: color-mix(in srgb, var(--color-text-secondary, #6e6860) 24%, transparent);
  background: color-mix(in srgb, var(--color-bg-primary, #fff) 92%, transparent);
  color: var(--color-text-primary, #292724);
}
</style>
