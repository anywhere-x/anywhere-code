<template>
  <div class="sa-status-container">
  <div class="sa-status-shell composer-footer composer-footer--single-line">
    <div class="sa-status-left composer-footer-left">
    <span
      role="note"
      class="sa-permission-chip"
      :class="{ 'is-full-disk': permissionOption.fullDisk, 'is-ai-review': permissionOption.aiReview }"
      :aria-label="permissionOption.label"
      :title="`${permissionOption.label} · ${permissionOption.description}`"
    >
      <ChatIcon v-if="permissionOption.aiReview" name="agent" class="sa-permission-icon" />
      <el-icon v-else class="sa-permission-icon"><component :is="permissionOption.icon" /></el-icon>
      <span class="sa-permission-label">{{ permissionOption.label }}</span>
    </span>
    </div>
    <div class="sa-status-right composer-footer-right">
      <ContextWindowRing :context-window="contextWindow" :z-index="3200" @open-debug="$emit('open-debug')" />
      <span class="sa-model-chip" :title="modelName || '-'" :aria-label="modelName || '-'">
        <ChatIcon class="sa-model-compact-icon" name="model" />
        <span class="sa-model-name">{{ modelName || '-' }}</span>
      </span>
      <span v-if="thinkingLabel" class="sa-thinking-chip" :title="thinkingLabel">{{ thinkingLabel }}</span>
      <button
        type="button"
        class="sa-stop-btn composer-footer-stop"
        :disabled="!stoppable || stopPending"
        :title="stoppable ? $t('chat.subagent.stopAgent') : $t('chat.subagent.notRunning')"
        :aria-label="stoppable ? $t('chat.subagent.stopAgent') : $t('chat.subagent.notRunning')"
        @click="$emit('stop')"
      >
        <span class="sa-stop-mark composer-footer-stop-mark"></span>
      </button>
    </div>
  </div>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import "./composerFooter.css";
import { Lock, Warning } from "../../icons/element";
import type { AgentPermission } from "@anywhere-x/engine-sdk";
import type { ContextWindowSnapshot } from "../../api";
import { permissionPresetByName, permissionSelectionId } from "../../utils/permissionGroup";
import ContextWindowRing from "./ContextWindowRing.vue";
import ChatIcon from "./ChatIcon.vue";
import { t } from "../../composables/useLocale";

const props = defineProps<{
  contextWindow: ContextWindowSnapshot | null;
  modelName?: string;
  thinkingLabel?: string;
  permission?: AgentPermission | null;
  /** Dispatch-time declaration, supplied by the engine; missing legacy provenance stays unknown. */
  permissionPolicy?: "inherit" | "custom" | null;
  stoppable?: boolean;
  stopPending?: boolean;
}>();
defineEmits<{ "open-debug": []; stop: [] }>();
const permissionOption = computed(() => {
  const permission = props.permission;
  const inherited = props.permissionPolicy === "inherit";
  if (!permission) return {
    label: inherited ? t("chat.subagent.permissionInherit") : t("chat.permission.notProvided"),
    description: t("chat.permission.noEffectivePermission"), icon: Lock, fullDisk: false, aiReview: false,
  };
  const selection = permissionSelectionId(permission);
  const preset = selection ? permissionPresetByName(selection) : undefined;
  const declaredLabel = (selection === "ai_review" ? preset?.label : permission.name)
    ?? preset?.label ?? permission.preset ?? t("chat.permission.custom");
  const aiReview = permission.attitude === "ai_review";
  const effectiveLabel = aiReview ? t("utils.permissionGroup.preset.aiReview.label") : declaredLabel;
  return {
    label: inherited ? t("chat.subagent.permissionInherit") : effectiveLabel,
    description: `${t("chat.subagent.effectivePermission", { name: effectiveLabel })} · ${t("chat.permission.summary", {
      preset: permission.preset ?? t("chat.permission.notReferenced"), presence: permission.presence, attitude: permission.attitude,
    })}${typeof permission.name === "string" ? ` · name: ${permission.name}` : ""}`,
    icon: permission.attitude === "proceed" ? Warning : Lock,
    fullDisk: preset?.tags.includes("full_disk") ?? false,
    // This is the engine's effective disposition, independent of source labels and preset selection.
    aiReview,
  };
});
</script>

<style scoped>
.sa-status-container { container-type: inline-size; width: 100%; min-width: 0; max-width: var(--size-215); margin-inline: auto; }
.sa-status-shell {
  flex-shrink: 0;
  width: 100%;
  min-width: 0;
  box-sizing: border-box;
  padding: var(--space-2) var(--space-3);
  border: 1px solid var(--color-border-light);
  border-radius: var(--radius-md);
  background: var(--color-bg-primary);
  user-select: none;
}
/* Read-only permission card follows the main composer's trigger geometry and semantic colours. */
.sa-permission-chip {
  display: inline-flex;
  align-items: center;
  gap: var(--space-1-5);
  flex: 0 1 auto;
  min-width: 0;
  max-width: min(100%, var(--size-50));
  height: var(--size-8);
  padding: 0 var(--space-2);
  box-sizing: border-box;
  border: 1px solid var(--color-border-light);
  border-radius: var(--radius-button);
  background: var(--color-bg-hover);
  color: var(--color-text-secondary);
  font-size: var(--font-size-xs);
  font-weight: 600;
}
.sa-permission-icon { flex: 0 0 auto; font-size: var(--font-size-body); }
.sa-permission-label { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sa-permission-chip.is-full-disk {
  border-color: color-mix(in srgb, var(--color-warning, #b8863c) 22%, transparent);
  background: color-mix(in srgb, var(--color-warning, #b8863c) 10%, transparent);
  color: var(--color-warning-dark, #9a6e28);
}
.sa-permission-chip.is-ai-review {
  --permission-ai-color: #5b21b6;
  border-color: color-mix(in srgb, var(--permission-ai-color) 22%, transparent);
  background: color-mix(in srgb, var(--permission-ai-color) 6%, transparent);
  color: var(--permission-ai-color);
}
:global(.dark .sa-permission-chip.is-ai-review) { --permission-ai-color: #ddd6fe; }
/* The model absorbs spare width and truncates first. Context and stop retain their hit areas. */
.sa-status-right { max-width: min(100%, var(--size-75)); }
.sa-model-chip { display: inline-flex; align-items: center; gap: var(--space-1-75); height: var(--size-8); padding: 0 var(--space-2); box-sizing: border-box; color: var(--color-text-primary); font-size: .78125rem; font-weight: 600; }
.sa-model-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sa-thinking-chip { flex: 0 0 auto; min-width: var(--size-4-5); height: var(--size-4-5); padding: 0 var(--space-1-25); display: inline-flex; align-items: center; justify-content: center; border: 0; border-radius: var(--radius-compact); color: var(--color-text-tertiary); font-size: var(--font-size-xs); font-weight: 500; line-height: 1; }

/* The read-only strip stays one row. The editable main composer keeps its shared wrapping layout. */
.composer-footer--single-line {
  flex-wrap: nowrap;
  height: calc(var(--size-8) + var(--space-2) * 2 + 2px);
}
.composer-footer--single-line .sa-status-left { flex: 0 1 auto; flex-wrap: nowrap; }
.composer-footer--single-line .sa-status-right { flex: 0 1 auto; margin-left: auto; justify-content: flex-end; }
.composer-footer--single-line .sa-permission-chip { min-width: var(--size-9); }
.composer-footer--single-line .sa-thinking-chip { display: inline-flex; flex-shrink: 1; max-width: var(--size-18); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sa-model-compact-icon { display: none; }
@container (max-width: 499px) {
  .composer-footer--single-line .sa-permission-chip { max-width: var(--size-24); }
  .composer-footer--single-line .sa-status-right { max-width: var(--size-50); }
  .composer-footer--single-line .sa-model-chip { padding-inline: var(--space-1); }
}
@container (max-width: 359px) {
  .composer-footer--single-line .sa-status-right { flex: 0 0 auto; max-width: none; }
  .composer-footer--single-line .sa-permission-chip { flex: 0 0 var(--size-8); min-width: 0; width: var(--size-8); padding: 0; justify-content: center; }
  .sa-permission-label, .sa-model-name { display: none; }
  .composer-footer--single-line .sa-model-chip { flex: 0 0 var(--size-5-5); width: var(--size-5-5); padding: 0; justify-content: center; }
  .sa-model-compact-icon { display: block; width: var(--size-4); height: var(--size-4); }
}
@container (max-width: 279px) {
  .composer-footer--single-line { column-gap: var(--space-1); }
}
@container (max-width: 239px) {
  .composer-footer--single-line .sa-permission-chip { flex-basis: var(--size-6); width: var(--size-6); }
  .composer-footer--single-line .sa-permission-icon { font-size: var(--size-4); }
  .composer-footer--single-line .sa-model-chip { flex-basis: var(--size-4); width: var(--size-4); }
}
</style>
