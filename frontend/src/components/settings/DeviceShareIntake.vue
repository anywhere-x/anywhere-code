<template>
  <el-popover
    v-model:visible="open"
    trigger="click"
    role="dialog"
    placement="bottom-end"
    width="min(30rem, calc(100vw - 2rem))"
    :teleported="false"
    :persistent="false"
    :show-arrow="false"
    :disabled="disabled"
    :popper-options="popperOptions"
    popper-class="device-config-popover"
    @after-enter="editor?.focus()"
  >
    <template #reference>
      <el-button
        ref="trigger"
        class="device-config-trigger"
        :icon="CopyDocument"
        :disabled="disabled"
        :aria-expanded="open"
      >{{ t('settings.devices.share.pasteConfig') }}</el-button>
    </template>
    <div v-if="open" class="device-config-panel" @keydown.esc.stop.prevent="close">
      <div class="device-config-label">{{ t('settings.devices.share.editorLabel') }}</div>
      <div class="device-config-editor">
        <CodeEditor
          ref="editor"
          v-model="draft"
          language="json"
          :aria-label="t('settings.devices.share.editorLabel')"
          :placeholder="t('settings.devices.share.pastePlaceholder')"
          :theme="store.resolvedTheme"
          :min-height="6"
          :indent-on-tab="false"
          :error="invalid"
        />
      </div>
      <p v-if="invalid" class="device-config-error" role="alert">{{ t('settings.devices.share.invalid') }}</p>
      <div class="device-config-actions">
        <el-button text @click="close">{{ t('common.cancel') }}</el-button>
        <el-button type="primary" :disabled="!configuration" @click="apply">{{ t('settings.devices.share.apply') }}</el-button>
      </div>
    </div>
  </el-popover>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import type { ElButton, PopoverProps } from "element-plus/es/components/index.mjs";
import type { DeviceShareConfiguration } from "../../api";
import { useLocale } from "../../composables/useLocale";
import { CopyDocument } from "../../icons/element";
import { useAppStore } from "../../stores/app";
import CodeEditor from "../common/CodeEditor.vue";
import { parseDeviceShare } from "./deviceShare";

const open = defineModel<boolean>("open", { required: true });
defineProps<{ disabled?: boolean }>();
const emit = defineEmits<{ apply: [configuration: DeviceShareConfiguration] }>();
const { t } = useLocale();
const store = useAppStore();
const editor = ref<InstanceType<typeof CodeEditor> | null>(null);
const trigger = ref<InstanceType<typeof ElButton> | null>(null);
const draft = ref("");
const popperOptions: NonNullable<PopoverProps["popperOptions"]> = {
  strategy: "fixed",
  modifiers: [{ name: "preventOverflow", options: { rootBoundary: "viewport", padding: 12, altAxis: true, tether: false } }],
};
const configuration = computed(() => parseDeviceShare(draft.value));
const invalid = computed(() => !!draft.value.trim() && !configuration.value);

watch(open, visible => { if (!visible) draft.value = ""; }, { flush: "sync" });

function close(): void {
  draft.value = "";
  open.value = false;
  void nextTick(() => trigger.value?.ref?.focus());
}

function apply(): void {
  const parsed = configuration.value;
  if (!open.value || !parsed) return;
  emit("apply", parsed);
  close();
}
</script>

<style scoped>
.device-config-label {
  margin-bottom: var(--space-2);
  color: var(--color-text-secondary);
  font-size: var(--font-size-xs);
}
.device-config-editor {
  overflow: hidden;
  min-width: 0;
  border: 1px solid var(--color-border-light);
  border-radius: var(--radius-sm);
}
.device-config-editor:focus-within {
  border-color: var(--el-color-primary);
}
.device-config-editor :deep(.code-editor) {
  height: clamp(8.5rem, 25vh, 14rem);
}
.device-config-editor :deep(.code-editor-host) { overflow: hidden; }
.device-config-error {
  margin: var(--space-2) 0 0;
  color: var(--el-color-danger);
  font-size: var(--font-size-xs);
  overflow-wrap: anywhere;
}
.device-config-actions {
  display: flex;
  flex-wrap: wrap;
  justify-content: flex-end;
  gap: var(--space-2);
  margin-top: var(--space-3);
}
.device-config-actions .el-button { margin: 0; }
:global(.el-popover.device-config-popover) {
  max-width: calc(100vw - 2rem);
  padding: var(--space-3);
  border-radius: var(--radius-md);
}
</style>
