<template>
  <el-popover v-model:visible="open" placement="top-start" width="max-content" :show-arrow="false"
    :teleported="true" :persistent="false" popper-class="permission-picker-popper" trigger="click"
    @show="focusSelection">
    <template #reference>
      <button ref="trigger" type="button" class="permission-trigger"
        :class="{ 'is-open': open, 'is-ghost': permissionGhost || !modelValue, 'is-full-disk': current?.tags.includes('full_disk'), 'is-ai-review': modelValue === 'ai_review' }"
        :disabled="disabled" :title="triggerLabel" :aria-label="triggerLabel" aria-haspopup="true" @keydown.esc.stop.prevent="close" :aria-expanded="open">
        <ChatIcon v-if="modelValue === 'ai_review'" name="agent" class="permission-trigger-icon" />
        <ChatIcon v-else-if="modelValue === 'full_access' || modelValue === 'full_access_auto'" name="full-access" class="permission-trigger-icon" />
        <el-icon v-else class="permission-trigger-icon"><component :is="optionIcon(current?.tags ?? [])" /></el-icon>
        <span>{{ triggerLabel }}</span><el-icon class="permission-trigger-arrow"><ArrowDown /></el-icon>
      </button>
    </template>
    <div ref="menu" class="permission-modes" role="group" :aria-label="t('chat.permission.modeAria')"
      @keydown="moveFocus" @keydown.esc.stop.prevent="close">
      <button v-for="option in options" :key="option.name" type="button"
        class="permission-option" :class="{ 'is-full-disk': option.name === 'full_access', 'is-ai-review': option.name === 'ai_review' }"
        :aria-pressed="option.name === modelValue" :disabled="disabled" :title="option.description"
        @click="emit('update:modelValue', option.name); close()">
        <span class="permission-heading">
          <span class="permission-symbol" aria-hidden="true">
            <ChatIcon v-if="option.name === 'ai_review'" name="agent" />
            <ChatIcon v-else-if="option.name === 'full_access'" name="full-access" />
            <el-icon v-else><component :is="optionIcon(option.tags)" /></el-icon>
          </span>
          <strong>{{ option.label }}</strong>
        </span>
        <small>{{ option.name === 'workspace_default' ? t('chat.permission.workspaceHint') : option.description }}</small>
      </button>
    </div>
  </el-popover>
</template>

<script setup lang="ts">
import { computed, nextTick, ref } from "vue";
import { ArrowDown, FolderOpened, Lock, View, Warning } from "../../icons/element";
import { usePermissionPresets } from "../../composables/usePermissionPresets";
import { FALLBACK_PRESETS, orderPermissionPresets, permissionPresetByName, permissionPresetDisplay, presetIconKind, toCatalogItem } from "../../utils/permissionGroup";
import { t } from "../../composables/useLocale";
import ChatIcon from "./ChatIcon.vue";

const props = withDefaults(defineProps<{ modelValue: string; disabled?: boolean }>(), { disabled: false });
const emit = defineEmits<{ "update:modelValue": [mode: string] }>();
const open = ref(false);
const menu = ref<HTMLElement>();
const trigger = ref<HTMLButtonElement>();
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

function focusSelection() {
  const active = menu.value?.querySelector<HTMLButtonElement>('[aria-pressed="true"]');
  (active ?? menu.value?.querySelector("button"))?.focus();
}
function close() {
  open.value = false;
  nextTick(() => trigger.value?.focus());
}

function moveFocus(event: KeyboardEvent) {
  const options = Array.from((event.currentTarget as HTMLElement).querySelectorAll("button"));
  const index = options.indexOf(event.target as HTMLButtonElement);
  const next = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: options.length - 1 }[event.key];
  if (next === undefined) return;
  event.preventDefault();
  options[(next + options.length) % options.length]?.focus();
}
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

.permission-modes {
  display: grid;
  gap: 2px;
}
.permission-option {
  display: grid;
  min-width: 0;
  gap: 4px;
  padding: 11px 12px;
  border: 0;
  border-radius: 10px;
  color: inherit;
  background: transparent;
  text-align: left;
  font: inherit;
  cursor: pointer;
}
.permission-option:hover { background: var(--color-bg-hover, #f5f5f6); }
.permission-option[aria-pressed=true] {
  background: color-mix(in srgb, var(--color-text-primary, currentColor) 10%, transparent);
}
.permission-heading { display: flex; align-items: center; gap: 8px; }
.permission-symbol { display: inline-flex; font-size: 17px; }
.permission-heading strong { font-size: var(--font-size-sm, 14px); font-weight: 600; line-height: 1.4; }
.permission-option small { overflow-wrap: anywhere; color: var(--color-text-secondary, #62646b); font-size: var(--font-size-xs, 12px); line-height: 1.4; }
.permission-option.is-ai-review .permission-symbol,
.permission-option.is-ai-review[aria-pressed=true] { color: #5b21b6; }
.dark .permission-option.is-ai-review .permission-symbol,
.dark .permission-option.is-ai-review[aria-pressed=true] { color: #ddd6fe; }
.permission-option.is-full-disk .permission-symbol { color: var(--color-warning-dark, #9a6e28); }
.dark .permission-option.is-full-disk .permission-symbol { color: var(--color-warning, #eac06e); }
</style>

<style>
.permission-picker-popper.el-popover {
  padding: 7px;
  max-width: calc(100vw - 24px);
  border-radius: 16px;
  background: var(--color-bg-primary, white);
  box-shadow: 0 10px 32px rgba(0,0,0,.12), 0 2px 6px rgba(0,0,0,.04);
}
.dark .permission-picker-popper.el-popover {
  background: var(--color-bg-tertiary, #252529);
  border-color: var(--color-border, #414146);
  box-shadow: 0 12px 40px rgba(0,0,0,.32);
}
</style>
