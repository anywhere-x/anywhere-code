<template>
  <el-popover v-model:visible="open" placement="top-start" :width="300" :show-arrow="false"
    :teleported="true" :persistent="false" popper-class="permission-picker-popper" trigger="click">
    <template #reference>
      <button type="button" class="permission-trigger"
        :class="{ 'is-open': open, 'is-ghost': permissionGhost || !modelValue, 'is-full-disk': current?.tags.includes('full_disk'), 'is-ai-review': modelValue === 'ai_review' }"
        :disabled="disabled" :title="triggerLabel" :aria-label="triggerLabel" aria-haspopup="listbox" :aria-expanded="open">
        <ChatIcon v-if="modelValue === 'ai_review'" name="agent" class="permission-trigger-icon" />
        <ChatIcon v-else-if="modelValue === 'full_access' || modelValue === 'full_access_auto'" name="full-access" class="permission-trigger-icon" />
        <el-icon v-else class="permission-trigger-icon"><component :is="optionIcon(current?.tags ?? [])" /></el-icon>
        <span>{{ triggerLabel }}</span><el-icon class="permission-trigger-arrow"><ArrowDown /></el-icon>
      </button>
    </template>
    <div class="permission-picker" role="listbox" :aria-label="$t('chat.permission.modeAria')">
      <button v-for="option in options" :key="option.name" type="button" class="permission-option"
        :class="{ selected: option.name === modelValue, 'is-full-disk': option.tags.includes('full_disk'), 'is-ai-review': option.name === 'ai_review' }"
        role="option" :aria-selected="option.name === modelValue" @click="choose(option.name)">
        <span class="permission-option-main">
          <span class="permission-option-title"><ChatIcon v-if="option.name === 'ai_review'" name="agent" /><ChatIcon v-else-if="option.name === 'full_access'" name="full-access" /><el-icon v-else><component :is="optionIcon(option.tags)" /></el-icon><strong>{{ option.label }}</strong></span>
          <small>{{ option.description }}</small>
        </span>
        <span class="permission-option-check"><el-icon v-if="option.name === modelValue"><Check /></el-icon></span>
      </button>
    </div>
  </el-popover>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { ArrowDown, Check, FolderOpened, Lock, View, Warning } from "../../icons/element";
import { usePermissionPresets } from "../../composables/usePermissionPresets";
import { FALLBACK_PRESETS, orderPermissionPresets, permissionPresetByName, permissionPresetDisplay, presetIconKind, toCatalogItem } from "../../utils/permissionGroup";
import { t } from "../../composables/useLocale";
import ChatIcon from "./ChatIcon.vue";

const props = withDefaults(defineProps<{ modelValue: string; disabled?: boolean }>(), { disabled: false });
const emit = defineEmits<{ "update:modelValue": [mode: string] }>();
const open = ref(false);
const { presets } = usePermissionPresets();
const options = computed(() => orderPermissionPresets(FALLBACK_PRESETS).primary.map(fallback =>
  permissionPresetDisplay(toCatalogItem(presets.value.find(preset => preset.name === fallback.name) ?? fallback))));
const icons = { warning: Warning, view: View, folder: FolderOpened, lock: Lock };
const optionIcon = (tags: string[]) => icons[presetIconKind(tags)];
// Historical engine presets remain identifiable without becoming selectable product tiers.
const current = computed(() => permissionPresetByName(props.modelValue));
const permissionGhost = computed(() => !!props.modelValue && !current.value);
const triggerLabel = computed(() => !props.modelValue ? t("chat.permission.notSelected")
  : current.value?.label ?? t("chat.model.ghost", { id: props.modelValue }));
function choose(mode: string) { emit("update:modelValue", mode); open.value = false; }
</script>

<style scoped>
.permission-trigger.is-ghost { color: var(--el-color-warning); }
.permission-trigger {
  height: var(--size-8); display: inline-flex; align-items: center; gap: var(--space-1-5);
  padding: 0 var(--space-2); border: 1px solid transparent; border-radius: var(--radius-button);
  background: transparent; color: var(--color-text-secondary, #60646b); font: inherit;
  font-size: var(--font-size-xs); font-weight: 600; cursor: pointer;
  transition: background .15s ease, border-color .15s ease, color .15s ease;
}
.permission-trigger:hover:not(:disabled), .permission-trigger.is-open {
  border-color: var(--color-border-light, #e5e5e5); background: var(--color-bg-hover, #efefed); color: var(--color-text-primary, #25272a);
}
.permission-trigger:disabled { opacity: .45; cursor: not-allowed; }
.permission-trigger-icon { font-size: var(--font-size-body); }
.permission-trigger-arrow { color: var(--color-text-tertiary, #8b9098); font-size: var(--font-size-caption); transition: transform .18s ease; }
.permission-trigger.is-open .permission-trigger-arrow { transform: rotate(180deg); }
.permission-trigger.is-full-disk,
.permission-trigger.is-full-disk:hover:not(:disabled),
.permission-trigger.is-full-disk.is-open { background: color-mix(in srgb, var(--color-warning, #b8863c) 10%, transparent); color: var(--color-warning-dark, #9a6e28); }
.permission-trigger.is-full-disk .permission-trigger-arrow { color: inherit; }
.permission-trigger.is-ai-review { --permission-ai-color: #5b21b6; }
.permission-trigger.is-ai-review,
.permission-trigger.is-ai-review:hover:not(:disabled),
.permission-trigger.is-ai-review.is-open {
  border-color: color-mix(in srgb, var(--permission-ai-color) 22%, transparent);
  background: color-mix(in srgb, var(--permission-ai-color) 6%, transparent);
  color: var(--permission-ai-color);
}
.permission-trigger.is-ai-review .permission-trigger-arrow { color: inherit; }
:global(.dark .permission-trigger.is-ai-review) { --permission-ai-color: #ddd6fe; }
@container (max-width: 520px) {
  .permission-trigger { width: var(--size-7-5); padding: 0; gap: 0; justify-content: center; }
  .permission-trigger > span:not(.permission-trigger-icon), .permission-trigger-arrow { display: none; }
}
</style>
<style>
.permission-picker-popper.el-popover {
  max-width: calc(100vw - var(--size-6)); padding: var(--space-2) !important;
  border: 1px solid var(--color-border, #d9dadd); border-radius: var(--radius-roomy);
  background: var(--color-bg-primary, #fbfbfa); box-shadow: 0 18px 48px rgba(37,39,42,.16), 0 2px 8px rgba(37,39,42,.08);
}
.permission-picker { display: flex; flex-direction: column; gap: var(--space-0-75); }
.permission-option {
  display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); width: 100%;
  padding: var(--space-2) var(--space-2-5); border: 1px solid transparent; border-radius: var(--radius-button);
  text-align: left; background: transparent; color: var(--color-text-primary, #25272a); font: inherit; cursor: pointer;
}
.permission-option:hover { background: var(--color-bg-hover, #efefed); }
.permission-option.selected { border-color: color-mix(in srgb, var(--color-primary, #59677d) 18%, transparent); background: var(--color-bg-active, #e5e5e2); }
.permission-option-main { min-width: 0; flex: 1; display: flex; flex-direction: column; gap: var(--space-0-75); }
.permission-option-title { display: flex; align-items: center; gap: var(--space-1-75); white-space: nowrap; }
.permission-option-title strong { font-size: var(--font-size-sm); font-weight: 650; }
.permission-option-main small { color: var(--color-text-secondary, #60646b); font-size: var(--font-size-xs); line-height: 1.4; }
.permission-option-check { display: inline-flex; color: var(--color-text-secondary, #60646b); font-size: var(--font-size-sm); }
.permission-option.is-full-disk .permission-option-title { color: var(--color-warning-dark, #9a6e28); }
.permission-option.is-full-disk.selected { border-color: color-mix(in srgb, var(--color-warning, #b8863c) 28%, transparent); background: color-mix(in srgb, var(--color-warning, #b8863c) 12%, var(--color-bg-primary, #fbfbfa)); }
.permission-option.is-ai-review { --permission-ai-color: #5b21b6; }
.permission-option.is-ai-review .permission-option-title,
.permission-option.is-ai-review .permission-option-check { color: var(--permission-ai-color); }
.permission-option.is-ai-review:hover,
.permission-option.is-ai-review.selected { border-color: color-mix(in srgb, var(--permission-ai-color) 28%, transparent); background: color-mix(in srgb, var(--permission-ai-color) 9%, var(--color-bg-primary, #fbfbfa)); }
.dark .permission-option.is-ai-review { --permission-ai-color: #ddd6fe; }
.dark .permission-option.is-ai-review.selected { background: color-mix(in srgb, var(--permission-ai-color) 12%, var(--color-bg-active, #2b2b2b)); }
.dark .permission-picker-popper.el-popover { border-color: var(--color-border-dark, #404040); background: var(--color-bg-tertiary, #202020); box-shadow: 0 20px 54px rgba(0,0,0,.48), 0 2px 10px rgba(0,0,0,.32); }
.dark .permission-option.selected { background: color-mix(in srgb, white 9%, transparent); }
.dark .permission-option.is-full-disk .permission-option-title { color: var(--color-warning, #d0a85f); }
.dark .permission-option.is-full-disk.selected { background: color-mix(in srgb, var(--color-warning, #d0a85f) 14%, var(--color-bg-active, #2b2b2b)); }
</style>
