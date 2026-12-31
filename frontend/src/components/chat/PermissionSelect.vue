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
      <template v-for="option in options" :key="option.name">
        <button type="button" class="permission-option"
          :class="{ selected: option.name === modelValue, 'is-full-disk': option.tags.includes('full_disk'), 'is-ai-review': option.name === 'ai_review', 'has-detail': option.name === 'ai_review' }"
          role="option" :aria-selected="option.name === modelValue" @click="choose(option.name)">
          <span class="permission-option-main">
            <span class="permission-option-title"><ChatIcon v-if="option.name === 'ai_review'" name="agent" /><ChatIcon v-else-if="option.name === 'full_access'" name="full-access" /><el-icon v-else><component :is="optionIcon(option.tags)" /></el-icon><strong>{{ option.label }}</strong></span>
            <small>{{ option.description }}</small>
            <small v-if="option.name === 'ai_review'" class="permission-option-detail">{{ reviewerLine }}</small>
          </span>
          <span class="permission-option-check"><el-icon v-if="option.name === modelValue"><Check /></el-icon></span>
        </button>
        <!-- The reviewer model is an account choice made here; only the model is chosen, never a thinking tier. -->
        <div v-if="option.name === 'ai_review'" class="permission-reviewer" :class="{ 'is-open': reviewerOpen }" @keydown.esc.stop="closeReviewer">
          <button type="button" class="permission-reviewer-toggle" :aria-expanded="reviewerOpen"
            :aria-label="$t('chat.permission.reviewerModel')" @click="reviewerOpen = !reviewerOpen; if (reviewerOpen) ensureReviewerLoaded()">
            <span class="permission-reviewer-label">{{ $t('chat.permission.reviewerModel') }}</span>
            <span class="permission-reviewer-value" :class="{ 'is-stale': reviewerStale }">{{ reviewerLabel }}</span>
            <el-icon class="permission-reviewer-arrow"><ArrowRight /></el-icon>
          </button>
          <div v-if="reviewerOpen" class="permission-reviewer-list" role="listbox" :aria-label="$t('chat.permission.reviewerModel')">
            <button v-if="reviewerUnavailable" type="button" class="permission-reviewer-option is-note" role="option" aria-selected="false" :disabled="true">
              <span class="permission-reviewer-copy"><strong>{{ $t('chat.permission.reviewerLoadFailed') }}</strong></span>
            </button>
            <template v-else>
              <button type="button" class="permission-reviewer-option" role="option"
                :class="{ selected: aiReviewModel.model_id === null }" :aria-selected="aiReviewModel.model_id === null"
                :disabled="disabled || reviewerSaving" @click="pickReviewer(null)">
                <span class="permission-reviewer-copy"><strong>{{ $t('chat.permission.reviewerFollowSession') }}</strong><small>{{ $t('chat.permission.reviewerFollowSessionHint') }}</small></span>
                <el-icon v-if="aiReviewModel.model_id === null" class="permission-reviewer-check"><Check /></el-icon>
              </button>
              <!-- The saved id is listed even when it can no longer be selected, so the stale choice is visible. -->
              <button v-if="reviewerStale" type="button" class="permission-reviewer-option is-stale" role="option" aria-selected="true" :disabled="true">
                <span class="permission-reviewer-copy"><strong>{{ reviewerLabel }}</strong><small>{{ $t('chat.permission.reviewerStale') }}</small></span>
              </button>
              <button v-for="model in aiReviewModel.available" :key="model.id" type="button" class="permission-reviewer-option" role="option"
                :class="{ selected: model.id === aiReviewModel.model_id }" :aria-selected="model.id === aiReviewModel.model_id"
                :disabled="disabled || reviewerSaving" @click="pickReviewer(model.id)">
                <span class="permission-reviewer-copy"><strong>{{ model.model || model.id }}</strong></span>
                <el-icon v-if="model.id === aiReviewModel.model_id" class="permission-reviewer-check"><Check /></el-icon>
              </button>
            </template>
          </div>
        </div>
      </template>
    </div>
  </el-popover>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { ElMessage } from "element-plus/es/components/index.mjs";
import { ArrowDown, ArrowRight, Check, FolderOpened, Lock, View, Warning } from "../../icons/element";
import { usePermissionPresets } from "../../composables/usePermissionPresets";
import { FALLBACK_PRESETS, orderPermissionPresets, permissionPresetByName, permissionPresetDisplay, presetIconKind, toCatalogItem } from "../../utils/permissionGroup";
import { aiReviewModel, aiReviewModelUnavailable, applyAiReviewModel, refreshAiReviewModel } from "../../caches/aiReviewModel";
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

// === The reviewer model ===
const reviewerOpen = ref(false);
const reviewerSaving = ref(false);
/** The saved id is no longer among the selectable models (deleted, or its provider was disabled). */
const reviewerStale = computed(() => aiReviewModel.value.model_id !== null
  && !aiReviewModel.value.available.some(model => model.id === aiReviewModel.value.model_id));
const reviewerLabel = computed(() => {
  const id = aiReviewModel.value.model_id;
  if (id === null) return t("chat.permission.reviewerFollowSession");
  const model = aiReviewModel.value.available.find(item => item.id === id);
  return model ? (model.model || model.id) : t("chat.model.ghost", { id });
});
const reviewerUnavailable = computed(() => aiReviewModelUnavailable.value);
/** Shown under the AI approval description so the judge in force is visible without opening the model list. */
const reviewerLine = computed(() => aiReviewModelUnavailable.value
  ? t("chat.permission.reviewerLoadFailed")
  : t("chat.permission.reviewerLine", { model: reviewerStale.value ? t("chat.permission.reviewerStale") : reviewerLabel.value }));
function ensureReviewerLoaded(): void {
  // A previous failure can leave an old catalogue in memory. Reopen always retries.
  void refreshAiReviewModel();
}
async function pickReviewer(modelId: string | null): Promise<void> {
  if (props.disabled || reviewerSaving.value) return;
  reviewerSaving.value = true;
  try {
    await applyAiReviewModel(modelId);
  } catch {
    // The old choice stays in place; the person is told rather than left with a picker that shows nothing changed.
    ElMessage.error(t("chat.permission.reviewerSaveFailed"));
  } finally {
    reviewerSaving.value = false;
  }
}
function closeReviewer(): void { reviewerOpen.value = false; }

function choose(mode: string) { emit("update:modelValue", mode); open.value = false; reviewerOpen.value = false; }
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
.permission-option.has-detail { padding-bottom: var(--space-1-5); }
.permission-option-detail { color: var(--color-text-tertiary, #8b9098); }
/* The reviewer row sits under the AI approval option, inside the same panel: a second-level choice that is
   reached only from the option it belongs to, and reads as part of that option's colour. */
.permission-reviewer { margin: calc(-1 * var(--space-0-75)) var(--space-2-5) var(--space-1-5); }
.permission-reviewer-toggle {
  display: flex; align-items: center; gap: var(--space-1-5); width: 100%; padding: var(--space-1-5) var(--space-2);
  border: 1px solid color-mix(in srgb, var(--permission-ai-color, #5b21b6) 22%, transparent); border-radius: var(--radius-button);
  background: color-mix(in srgb, var(--permission-ai-color, #5b21b6) 5%, var(--color-bg-primary, #fbfbfa));
  color: var(--color-text-primary, #25272a); font: inherit; text-align: left; cursor: pointer;
}
.permission-reviewer-toggle:hover:not(:disabled) { background: color-mix(in srgb, var(--permission-ai-color, #5b21b6) 10%, var(--color-bg-primary, #fbfbfa)); }
.permission-reviewer-label { flex: 0 0 auto; color: var(--permission-ai-color, #5b21b6); font-size: var(--font-size-xs); font-weight: 600; }
.permission-reviewer-value { flex: 1 1 auto; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--font-size-xs); }
.permission-reviewer-value.is-stale { color: var(--el-color-warning); }
.permission-reviewer-arrow { flex: 0 0 auto; color: var(--color-text-tertiary, #8b9098); font-size: var(--font-size-caption); transition: transform .18s ease; }
.permission-reviewer.is-open .permission-reviewer-arrow { transform: rotate(90deg); }
.permission-reviewer-list { display: flex; flex-direction: column; gap: var(--space-0-5); margin-top: var(--space-1); padding-left: var(--space-2-5); max-height: 40vh; overflow-y: auto; }
.permission-reviewer-option {
  display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); width: 100%;
  padding: var(--space-1-5) var(--space-2); border: 1px solid transparent; border-left: 2px solid color-mix(in srgb, var(--permission-ai-color, #5b21b6) 35%, transparent);
  border-radius: var(--radius-button); background: transparent; color: var(--color-text-primary, #25272a); font: inherit; text-align: left; cursor: pointer;
}
.permission-reviewer-option:hover:not(:disabled) { background: var(--color-bg-hover, #efefed); }
.permission-reviewer-option.selected { background: color-mix(in srgb, var(--permission-ai-color, #5b21b6) 9%, var(--color-bg-primary, #fbfbfa)); }
.permission-reviewer-copy { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.permission-reviewer-copy strong { font-size: var(--font-size-xs); font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.permission-reviewer-copy small { color: var(--color-text-secondary, #60646b); font-size: var(--font-size-caption); line-height: 1.35; }
.permission-reviewer-check { color: var(--permission-ai-color, #5b21b6); font-size: var(--font-size-xs); }
.permission-reviewer-option.is-stale strong, .permission-reviewer-option.is-note strong { color: var(--el-color-warning); }
.permission-reviewer-option.is-note { cursor: default; }
.permission-reviewer-option:disabled:not(.is-stale):not(.is-note) { opacity: .55; cursor: not-allowed; }
.dark .permission-option.is-ai-review, .dark .permission-reviewer { --permission-ai-color: #ddd6fe; }
.dark .permission-option.is-ai-review.selected { background: color-mix(in srgb, var(--permission-ai-color) 12%, var(--color-bg-active, #2b2b2b)); }
.dark .permission-picker-popper.el-popover { border-color: var(--color-border-dark, #404040); background: var(--color-bg-tertiary, #202020); box-shadow: 0 20px 54px rgba(0,0,0,.48), 0 2px 10px rgba(0,0,0,.32); }
.dark .permission-option.selected { background: color-mix(in srgb, white 9%, transparent); }
.dark .permission-option.is-full-disk .permission-option-title { color: var(--color-warning, #d0a85f); }
.dark .permission-option.is-full-disk.selected { background: color-mix(in srgb, var(--color-warning, #d0a85f) 14%, var(--color-bg-active, #2b2b2b)); }
</style>
