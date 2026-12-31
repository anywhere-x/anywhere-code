<template>
  <el-dialog
    :model-value="visible"
    :title="target?.name"
    :z-index="zIndex"
    width="var(--size-240)"
    class="settings-resource-dialog"
    append-to-body
    destroy-on-close
    @update:model-value="(value: boolean) => { if (!value) emit('close'); }"
    @close-auto-focus="(event: Event) => emit('close-auto-focus', event)"
  >
    <div v-if="visible" class="resource-preview-body">
      <div v-if="loading" class="resource-preview-status" role="status">{{ t('workspace.fileBrowser.loading') }}</div>
      <div v-else-if="error || !target" class="resource-preview-status" role="alert">
        <p>{{ error || t('resource.preview.noLocation') }}</p>
        <el-button @click="emit('retry')">{{ t('common.retry') }}</el-button>
      </div>
      <template v-else>
        <p v-if="target.description" class="resource-preview-description">{{ target.description }}</p>
        <div class="resource-preview-location">
          <span v-if="target.sourceLabel">{{ target.sourceLabel }}</span>
          <span>{{ target.location.deviceId }}</span>
          <span v-if="target.readonly">{{ t('utils.permissionGroup.tag.readonly') }}</span>
        </div>
        <FileBrowserPanel
          :key="JSON.stringify([target.location.deviceId, target.location.path, target.initialFile])"
          :device-id="target.location.deviceId"
          :root-path="target.location.path"
          :readonly="target.readonly"
          :active="true"
          :show-device-bar="false"
          :current-device-id="appStore.currentDeviceId"
          :theme="appStore.resolvedTheme"
          :initial-file="target.initialFile"
          :split-storage-key="target.splitStorageKey || 'anywhere.resource-preview.tree-split'"
        />
      </template>
    </div>
  </el-dialog>
</template>

<script setup lang="ts">
import FileBrowserPanel from "../workspace/FileBrowserPanel.vue";
import { useAppStore } from "../../stores/app";
import { t } from "../../composables/useLocale";
import type { ResourcePreviewTarget } from "./resourcePreview";

defineProps<{
  visible: boolean;
  zIndex?: number;
  loading?: boolean;
  error?: string;
  target?: ResourcePreviewTarget | null;
}>();
const emit = defineEmits<{
  close: [];
  retry: [];
  "close-auto-focus": [event: Event];
}>();
const appStore = useAppStore();
</script>

<style scoped>
.resource-preview-body {
  display: flex;
  flex-direction: column;
  height: 65vh;
  min-height: 0;
}
.resource-preview-body > :deep(.file-browser-panel) {
  flex: 1;
  min-height: 0;
}
.resource-preview-status {
  margin: auto;
  text-align: center;
  color: var(--color-text-secondary);
}
.resource-preview-description {
  margin: 0 0 var(--space-2);
  color: var(--color-text-secondary);
  white-space: pre-wrap;
}
.resource-preview-location {
  display: flex;
  align-items: flex-start;
  gap: var(--space-2);
  margin-bottom: var(--space-2);
  color: var(--color-text-secondary);
  font-size: var(--font-size-xs);
}
.resource-preview-location code {
  flex: 1;
  overflow-wrap: anywhere;
}
</style>
