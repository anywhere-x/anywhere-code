<template>
  <el-popover
    v-if="!readonly"
    v-model:visible="open"
    ref="popoverRef"
    :placement="placement"
    :fallback-placements="fallbackPlacements"
    :popper-options="popperOptions"
    :width="360"
    :show-arrow="false"
    :teleported="true"
    :persistent="false"
    :hide-after="0"
    transition="none"
    :popper-class="['model-picker-popper', popperClass].filter(Boolean).join(' ')"
    trigger="click"
    @show="onPickerShow"
    @hide="resetPicker"
  >
    <template #reference>
      <button
        type="button"
        class="model-trigger"
        :class="{ 'is-open': open, 'is-outlined': variant === 'outlined' }"
        :disabled="disabled"
        :title="$t('chat.model.selectAria', { name: currentLabel })"
        :aria-label="$slots.trigger ? undefined : $t('chat.model.selectAria', { name: currentLabel })"
        ref="triggerRef"
        aria-haspopup="dialog"
        :aria-expanded="open"
        @keydown.esc.stop.prevent="onPickerEsc"
      >
        <slot v-if="$slots.trigger" name="trigger" :label="currentLabel" :ghost="modelGhost" />
        <span v-else class="model-trigger-name" :class="{ 'is-ghost': modelGhost }">{{ currentLabel }}</span>
        <span
          v-if="thinkingEnabled"
          class="thinking-badge"
          :class="{ 'is-invalid': thinkingInvalid }"
          :title="$t('chat.model.thinkingAria', { name: thinkingLabel })"
        >{{ thinkingLabel }}</span>
      </button>
    </template>

    <div class="model-picker" role="dialog" :aria-label="listTitle || $t('chat.model.select')" @keydown.esc.stop.prevent="onPickerEsc">
      <div v-if="!modelListOpen" class="model-main">
        <button ref="modelRowRef" type="button" class="model-row" :aria-disabled="disabled || undefined"
          aria-haspopup="listbox" :aria-expanded="modelListOpen" @click="openModelList">
          <span class="model-row-label">{{ $t('chat.model.select') }}</span>
          <span class="model-row-value">{{ currentLabel }}</span>
          <el-icon><ArrowRight /></el-icon>
        </button>
      </div>
      <div v-if="modelListOpen" ref="listRef" class="model-list" @keydown="onListKeydown">
      <div class="model-picker-header">
        <div class="model-list-title">
          <button v-if="!specialOptions.length" ref="backRef" type="button" class="model-back" :aria-label="$t('layouts.chatLayout.back')" @click="closeModelList"><el-icon><ArrowLeft /></el-icon></button>
          <strong>{{ listTitle || $t('chat.model.select') }}</strong>
          <span>{{ listHint || $t('chat.model.availableCount', { n: options.length }) }}</span>
        </div>
        <div v-if="showSearch" class="model-search">
          <el-icon><Search /></el-icon>
          <input
            ref="searchRef"
            v-model="query"
            type="text"
            :placeholder="$t('chat.model.searchPlaceholder')"
            :aria-label="$t('chat.model.searchAria')"
          />
        </div>
      </div>

      <div v-if="filteredGroups.length || specialOptions.length || allowInherit" class="model-groups" role="listbox" :aria-label="listTitle || $t('chat.model.availableList')">
        <div v-if="specialOptions.length || allowInherit" class="inherit-section">
          <button v-for="option in specialOptions" :key="option.value" type="button" class="inherit-option"
            :class="{ selected: option.value === specialValue }" role="option" :aria-selected="option.value === specialValue"
            :disabled="disabled" @click="chooseSpecialOption(option.value)">
            <span class="inherit-copy"><strong>{{ option.label }}</strong><small>{{ option.description }}</small></span>
          </button>
          <button v-if="allowInherit" type="button" class="inherit-option"
            :class="{ selected: !modelValue && !specialValue }" role="option" :aria-selected="!modelValue && !specialValue"
            :disabled="disabled" @click="chooseModel('')">
            <span class="inherit-copy"><strong>{{ $t('chat.model.inheritParent') }}</strong><small>{{ $t('chat.model.inheritHint') }}</small></span>
          </button>
        </div>
        <section v-for="group in filteredGroups" :key="group.name" class="model-group">
          <div class="model-group-heading">
            <span class="provider-name">{{ group.name }}</span>
            <span class="provider-count">{{ group.models.length }}</span>
          </div>

          <button
            v-for="model in group.models"
            :key="model.id"
            type="button"
            class="model-option"
            :class="{ selected: !specialValue && model.id === modelValue }"
            role="option"
            :aria-selected="!specialValue && model.id === modelValue"
            :disabled="disabled"
            @click="chooseModel(model.id)"
          >
            <span class="model-option-name">{{ modelLabel(model) }}</span>
            <span v-if="formatTokenCount(model.context_size)" class="model-window-tag"
              :aria-label="$t('chat.model.contextWindowAria', { size: formatTokenCount(model.context_size) })">{{ formatTokenCount(model.context_size) }}</span>
            <el-icon v-if="isMultimodal(model)" class="model-multimodal" role="img"
              :aria-label="$t('chat.model.multimodalAria')" :title="$t('chat.model.multimodalAria')"><Picture /></el-icon>
          </button>
        </section>
      </div>

      <div v-else class="model-empty">
        <el-icon><Search /></el-icon>
        <span>{{ $t('chat.model.noMatch') }}</span>
      </div>
      </div>

      <div v-if="thinkingEnabled && (!modelListOpen || specialOptions.length)" class="model-thinking" :class="{ 'is-invalid': thinkingInvalid, 'is-off': thinkingOptions[sliderIndex]?.value === 'off' }" :style="{ '--thinking-ratio': thinkingProgress, '--thinking-fill': thumbCss(sliderIndex).left, '--thinking-duration': `${8 - thinkingProgress * 6}s` }">
        <div class="model-thinking-header">
          <span>{{ $t('chat.model.thinking') }}</span><strong :class="{ 'is-invalid': thinkingInvalid }">{{ thinkingLabel }}</strong>
        </div>
        <div
          class="thinking-slider"
          role="slider"
          tabindex="0"
          :aria-label="$t('chat.model.thinking')"
          :aria-valuemin="0"
          :aria-valuemax="thinkingOptions!.length - 1"
          :aria-valuenow="sliderIndex"
          :aria-valuetext="thinkingLabel"
          :aria-disabled="disabled || undefined"
          @pointerdown="onSliderPointerDown"
          @keydown.arrow-left.prevent="chooseThinkingIndex(sliderIndex - 1)"
          @keydown.arrow-right.prevent="chooseThinkingIndex(sliderIndex + 1)"
          @keydown.home.prevent="chooseThinkingIndex(0)"
          @keydown.end.prevent="chooseThinkingIndex(thinkingOptions.length - 1)"
        >
          <div class="thinking-slider-track">
            <div class="thinking-slider-fill" :style="fillCss(sliderIndex)"></div>
          </div>
          <div class="thinking-slider-thumb" :style="thumbCss(sliderIndex)"></div>
        </div>
        <div class="thinking-slider-ticks">
          <button
            v-for="(option, index) in thinkingOptions"
            :key="option.value"
            type="button"
            class="thinking-tick"
            :class="{ active: index === sliderIndex }"
            :aria-pressed="option.value === thinkingValue"
            :disabled="disabled"
            @click="chooseThinkingIndex(index)"
          >
            {{ thinkingNameLabel(option.value) }}
          </button>
        </div>
      </div>
    </div>
  </el-popover>

  <span v-else class="model-chip" :title="currentLabel">
    <span class="ms-name">{{ currentLabel }}</span>
    <el-icon v-if="current && isMultimodal(current)" class="model-multimodal" role="img"
      :aria-label="$t('chat.model.multimodalAria')" :title="$t('chat.model.multimodalAria')"><Picture /></el-icon>
  </span>
</template>

<script setup lang="ts">
import { computed, nextTick, ref, watch } from "vue";
import type { PopoverInstance } from 'element-plus';
import type { Options } from '@popperjs/core';
import { ArrowLeft, ArrowRight, Picture, Search } from "../../icons/element";
import { formatTokenCount } from "../../utils/contextSize";
import { t } from "../../composables/useLocale";
import { thinkingNameLabel } from "../../utils/modelConfig";

// Use the same reactive locale entry point for labels and template copy.
const $t = t;

export interface ModelOption {
  id: string;
  model?: string;
  provider_name?: string;
  provider_type?: string;
  provider?: string;
  context_size?: number | null;
  multimodal?: number | boolean;
}

export interface ThinkingOption {
  value: string;
  label: string;
}

const props = withDefaults(
  defineProps<{
    modelValue: string;
    options: ModelOption[];
    disabled?: boolean;
    readonly?: boolean;
    allowInherit?: boolean;
    placement?: "top-end" | "right-end";
    popperClass?: string;
    listTitle?: string;
    listHint?: string;
    closeOnSelect?: boolean;
    specialOptions?: readonly { value: string; label: string; description: string }[];
    specialValue?: string;
    unlistedLabel?: string;
    variant?: "plain" | "outlined";
    /**Current thinking-effort tier (v-model:thinking-value); when absent the thinking section is not shown in the popover. */
    thinkingValue?: string;
    /**Ghost tier label (the raw tier name when the echoed identity cannot be resolved); when
     * non-empty the badge shows "original · does not exist" (never silently clamped to the first
     * tier). */
    thinkingGhost?: string;
    /**Selectable thinking tiers; with more than one, a slider and ticks are shown at the end of the popover. */
    thinkingOptions?: ThinkingOption[];
  }>(),
  { disabled: false, readonly: false, allowInherit: false, placement: "top-end", specialOptions: () => [], unlistedLabel: "", variant: "plain", thinkingValue: "", thinkingGhost: "", thinkingOptions: () => [] },
);

const emit = defineEmits<{
  "update:modelValue": [id: string];
  "update:specialValue": [value: string];
  "update:thinkingValue": [value: string];
}>();
const open = ref(false);
const query = ref("");
const searchRef = ref<HTMLInputElement>();
const triggerRef = ref<HTMLButtonElement>();
const modelRowRef = ref<HTMLButtonElement>();
const modelListOpen = ref(false);
const popoverRef = ref<PopoverInstance>();
const listRef = ref<HTMLElement>();
const backRef = ref<HTMLButtonElement>();
const showSearch = computed(() => props.options.length > 10);
const fallbackPlacements: Options["placement"][] = props.placement === "right-end"
  ? ["right-start", "left-end", "top-start", "bottom-start"] : ["bottom-end", "top-start", "bottom-start"];
const popperOptions: Partial<Options> = {
  strategy: 'fixed',
  modifiers: [
    { name: 'flip', enabled: true, options: { fallbackPlacements, rootBoundary: 'viewport', padding: 12 } },
    { name: 'preventOverflow', enabled: true, options: { rootBoundary: 'viewport', padding: 12, altAxis: true, tether: false } },
    {
      name: 'modelPickerSize', enabled: true, phase: 'beforeRead',
      fn({ state }) {
        const viewport = window.visualViewport;
        const top = viewport?.offsetTop ?? 0;
        const bottom = top + (viewport?.height ?? window.innerHeight);
        const reference = state.elements.reference.getBoundingClientRect();
        const available = (props.placement === "right-end"
          ? bottom - top : Math.max(reference.top - top, bottom - reference.bottom)) - 24;
        state.elements.popper.style.setProperty('--model-picker-height', `${Math.max(0, available)}px`);
        // Size belongs to Popper's normal flip/overflow pass; coordinates remain entirely Popper-owned.
        state.rects.popper.height = state.elements.popper.offsetHeight;
        state.rects.popper.width = state.elements.popper.offsetWidth;
      },
    },
  ],
};
watch([open, modelListOpen, () => props.options.length, query, thinkingEnabledForLayout], async () => {
  await nextTick();
  if (open.value) await popoverRef.value?.popperRef?.popperInstanceRef?.update();
}, { flush: 'post' });
function thinkingEnabledForLayout() { return props.thinkingOptions.length > 1; }
watch(showSearch, visible => {
  if (!visible) { query.value = ''; if (modelListOpen.value) focusSearch(); }
});

function resetPicker() { modelListOpen.value = false; query.value = ''; }
function focusModelRow() { nextTick(() => modelRowRef.value?.focus()); }
function onPickerShow() {
  if (props.specialOptions.length) openModelList();
  else focusModelRow();
}
function openModelList() {
  if (props.disabled) return;
  modelListOpen.value = true;
  focusSearch();
}
function closeModelList() { resetPicker(); focusModelRow(); }
function onPickerEsc() {
  if (modelListOpen.value && !props.specialOptions.length) closeModelList();
  else { open.value = false; nextTick(() => triggerRef.value?.focus()); }
}
function onListKeydown(event: KeyboardEvent) {
  if (props.disabled || event.isComposing) return;
  const panel = event.currentTarget as HTMLElement;
  const options = Array.from(panel.querySelectorAll<HTMLButtonElement>('[role="option"]:not(:disabled)'));
  const currentIndex = options.indexOf(event.target as HTMLButtonElement);
  const inSearch = event.target === searchRef.value;
  let index: number;
  if (event.key === 'ArrowDown') index = currentIndex < 0 ? 0 : (currentIndex + 1) % options.length;
  else if (event.key === 'ArrowUp') index = currentIndex < 0 ? options.length - 1 : (currentIndex - 1 + options.length) % options.length;
  else if (!inSearch && event.key === 'Home') index = 0;
  else if (!inSearch && event.key === 'End') index = options.length - 1;
  else if (inSearch && event.key === 'Enter') {
    event.preventDefault();
    const match = props.specialOptions.length
      ? panel.querySelector<HTMLButtonElement>('.model-option:not(:disabled)')
      : options[0];
    match?.click();
    return;
  } else return;
  event.preventDefault();
  options[index]?.focus();
  options[index]?.scrollIntoView({ block: 'nearest' });
}

function chooseModel(id: string) {
  if (props.disabled) return;
  emit("update:modelValue", id);
  // The direct picker already has the thinking controls below the list.
  if (props.closeOnSelect) closeAfterSelection();
  else if (!props.specialOptions.length) closeModelList();
}

let restoreTriggerFocus = false;
function focusTriggerAfterSelection() {
  if (!restoreTriggerFocus || props.disabled) return;
  restoreTriggerFocus = false;
  const trigger = triggerRef.value;
  if (trigger && trigger.ownerDocument.activeElement === trigger.ownerDocument.body) trigger.focus();
}
watch(() => props.disabled, focusTriggerAfterSelection, { flush: 'post' });

function chooseSpecialOption(value: string) {
  if (props.disabled) return;
  if (value !== props.specialValue) emit("update:specialValue", value);
  closeAfterSelection();
}
function closeAfterSelection() {
  open.value = false;
  restoreTriggerFocus = true;
  nextTick(focusTriggerAfterSelection);
}

function focusSearch() {
  nextTick(() => {
    if (showSearch.value) searchRef.value?.focus();
    else {
      const selected = listRef.value?.querySelector?.<HTMLButtonElement>('[role="option"][aria-selected="true"]:not(:disabled)');
      const first = listRef.value?.querySelector?.<HTMLButtonElement>('[role="option"]:not(:disabled)');
      (selected ?? first ?? backRef.value)?.focus();
    }
  });
}

function modelLabel(model: ModelOption): string {
  return model.model || model.id;
}

function providerName(model: ModelOption): string {
  return model.provider_name || model.provider_type || model.provider || t("chat.model.otherProvider");
}

function isMultimodal(model: ModelOption): boolean {
  return Boolean(model.multimodal);
}

/**Grouped by provider, keeping the backend catalogue order. */
const groups = computed(() => {
  const groupMap = new Map<string, ModelOption[]>();
  for (const model of props.options) {
    const name = providerName(model);
    if (!groupMap.has(name)) groupMap.set(name, []);
    groupMap.get(name)!.push(model);
  }
  return Array.from(groupMap.entries()).map(([name, models]) => ({
    name,
    models,
  }));
});

const filteredGroups = computed(() => {
  const keyword = query.value.trim().toLocaleLowerCase();
  if (!keyword) return groups.value;
  return groups.value
    .map((group) => ({
      ...group,
      models: group.models.filter((model) =>
        [modelLabel(model), providerName(model)]
          .some((value) => value?.toLocaleLowerCase().includes(keyword)),
      ),
    }))
    .filter((group) => group.models.length > 0);
});

const specialLabel = computed(() => props.specialOptions.find((option) => option.value === props.specialValue)?.label);
const current = computed(() => props.options.find((option) => option.id === props.modelValue));
/**Ghost model: the id is non-empty but no longer in the catalogue — show the raw value plus "does not
 * exist", neither impersonating "select model" nor falling back to a default. */
const modelGhost = computed(() =>
  !specialLabel.value && !current.value && !props.unlistedLabel && !!props.modelValue);
const currentLabel = computed(() => {
  if (specialLabel.value) return specialLabel.value;
  if (current.value) return modelLabel(current.value);
  if (props.modelValue && props.unlistedLabel) return props.unlistedLabel;
  if (modelGhost.value) return t("chat.model.ghost", { id: props.modelValue });
  return props.allowInherit ? t("chat.model.inheritParent") : t("chat.model.select");
});
// === Thinking effort ===
const thinkingEnabled = computed(() => props.thinkingOptions.length > 1);
const thinkingIndex = computed(() => {
  const idx = props.thinkingOptions.findIndex((option) => option.value === props.thinkingValue);
  // An unknown tier's slider position falls back to the first tier; the actual value stays unchanged.
  return idx >= 0 ? idx : 0;
});
const thinkingLabel = computed(() => {
  if (props.thinkingGhost) return t("chat.model.ghost", { id: props.thinkingGhost });
  if (!props.thinkingValue) return t("chat.model.thinkingUnset");
  const option = props.thinkingOptions[sliderIndex.value];
  return option ? thinkingNameLabel(option.value) : t("chat.model.thinking");
});
/**Invalid tier state (ghost/unselected): the badge turns to the warning colour, distinct from a normal tier. */
const thinkingInvalid = computed(() =>
  !!props.thinkingGhost || !props.thinkingValue);

// Dragging only updates the preview; the change is committed on release, and cancelling restores the current tier.
const sliderIndex = ref(thinkingIndex.value);
const thinkingProgress = computed(() => sliderIndex.value / Math.max(1, props.thinkingOptions.length - 1));
watch(thinkingIndex, (v) => { sliderIndex.value = v; });

const SLIDER_EDGE_PAD = 8;

/**Horizontal centre of the stop at index i: linear interpolation with both ends inset by 8px. */
function thumbCss(index: number): Record<string, string> {
  const last = props.thinkingOptions.length - 1;
  const ratio = last > 0 ? Math.min(1, Math.max(0, index / last)) : 0;
  return { left: `calc(${SLIDER_EDGE_PAD}px + (100% - ${SLIDER_EDGE_PAD * 2}px) * ${ratio})` };
}

/**Progress fill: from the track's left end to the centre (width = centre x, left always 0). */
function fillCss(index: number): Record<string, string> {
  return { width: thumbCss(index).left };
}

function stopFromClientX(clientX: number, el: HTMLElement): number {
  const rect = el.getBoundingClientRect();
  const inner = Math.max(1, rect.width - SLIDER_EDGE_PAD * 2);
  const ratio = Math.min(1, Math.max(0, (clientX - rect.left - SLIDER_EDGE_PAD) / inner));
  return Math.round(ratio * (props.thinkingOptions.length - 1));
}

function onSliderPointerDown(e: PointerEvent) {
  if (props.disabled || !e.isPrimary) return;
  const el = e.currentTarget as HTMLElement;
  el.focus();
  el.setPointerCapture(e.pointerId);
  sliderIndex.value = stopFromClientX(e.clientX, el);
  const onMove = (ev: PointerEvent) => { sliderIndex.value = stopFromClientX(ev.clientX, el); };
  const onUp = (ev: PointerEvent) => {
    el.removeEventListener("pointermove", onMove);
    el.removeEventListener("pointerup", onUp);
    el.removeEventListener("pointercancel", onUp);
    if (ev.type === "pointerup" && !props.disabled) chooseThinkingIndex(sliderIndex.value);
    else sliderIndex.value = thinkingIndex.value;
  };
  el.addEventListener("pointermove", onMove);
  el.addEventListener("pointerup", onUp);
  el.addEventListener("pointercancel", onUp);
}

function chooseThinkingIndex(index: number) {
  if (props.disabled) return;
  const option = props.thinkingOptions[Math.min(props.thinkingOptions.length - 1, Math.max(0, index))];
  if (!option) return;
  sliderIndex.value = thinkingIndex.value;
  if (option.value === props.thinkingValue) return;
  emit("update:thinkingValue", option.value);
}
</script>

<style scoped>
.inherit-section {
  margin: 0 var(--space-0-5) var(--space-1-5);
  padding-bottom: var(--space-1-5);
  border-bottom: 1px solid var(--color-border-lighter, #eeeeec);
}
.inherit-option {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  min-height: 54px;
  padding: 8px 10px;
  border: 0;
  border-radius: var(--radius-subtle);
  background: transparent;
  color: var(--color-text-secondary, #60646b);
  font: inherit;
  font-size: var(--font-size-xs);
  font-weight: 500;
  cursor: pointer;
}
.inherit-option:hover { background: var(--color-bg-hover, #efefed); }
.inherit-option.selected {
  background: color-mix(in srgb, var(--color-primary) 14%, var(--color-bg-primary));
  color: var(--color-primary-dark);
}
.inherit-copy { display: flex; flex-direction: column; gap: 3px; text-align: left; min-width: 0; }
.inherit-copy strong { font-size: var(--font-size-sm); font-weight: 600; }
.inherit-copy small { color: var(--color-text-tertiary); font-size: var(--font-size-xs); line-height: 1.35; }
.inherit-option:disabled { opacity: 0.45; cursor: not-allowed; }
.model-trigger.is-outlined {
  min-width: var(--size-32);
  max-width: var(--size-60);
  height: var(--size-7-5);
  padding: 0 var(--space-2-5);
  border: 1px solid var(--color-border-light);
  border-radius: var(--radius-compact);
  background: var(--color-bg-container, transparent);
  gap: var(--space-2);
}
.model-trigger.is-outlined .model-trigger-name {
  font-size: var(--font-size-xs);
  font-weight: 500;
}
.model-trigger.is-outlined::after {
  content: "";
  flex: 0 0 5px;
  height: var(--size-1-25);
  margin: calc(-1 * var(--space-0-75)) 0 0 auto;
  border-right: 1px solid var(--color-text-tertiary);
  border-bottom: 1px solid var(--color-text-tertiary);
  transform: rotate(45deg);
}
.model-trigger.is-outlined:hover,
.model-trigger.is-outlined.is-open {
  border-color: var(--color-primary);
}
/* Model selector trigger: plain-text model name + thinking tier badge (matching the screenshot, no icon and no border). */
.model-trigger {
  height: 32px;
  max-width: var(--size-65);
  display: inline-flex;
  align-items: center;
  gap: var(--space-1-75);
  padding: 0 var(--space-2);
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-text-secondary, #60646b);
  font: inherit;
  cursor: pointer;
  transition: background 0.15s ease, color 0.15s ease;
}
.model-trigger:hover:not(:disabled),
.model-trigger.is-open {
  background: var(--color-bg-hover, #efefed);
  color: var(--color-text-primary, #25272a);
}
.model-trigger:disabled { opacity: 0.45; cursor: not-allowed; }
.model-trigger-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--color-text-primary, #25272a);
  font-size: 0.78125rem;
  font-weight: 600;
}
/* Thinking tier badge: a small outlined rounded block (e.g. "deep"). */
.thinking-badge.is-invalid {
  color: var(--el-color-warning);
  border-color: var(--el-color-warning);
}
.model-trigger-name.is-ghost {
  color: var(--el-color-warning);
}
.thinking-badge {
  flex: 0 0 auto;
  min-width: var(--size-4-5);
  height: var(--size-4-5);
  padding: 0 var(--space-1-25);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border: 0;
  border-radius: var(--radius-compact);
  color: var(--color-text-tertiary, #8b9098);
  font-size: var(--font-size-xs);
  font-weight: 500;
  line-height: 1;
}

/* Tiered container queries (based on the real width of .chat-input-container, not the viewport).
   The bottom bar now only holds the ring + model name + badge + send button, so there is plenty of
   room: at wide widths allow up to 260px, and only tighten the model name step by step when very
   narrow, hiding the badge last. */
@container (max-width: 480px) {
  .model-trigger {
    max-width: var(--size-50);
  }
  .model-trigger-name {
    max-width: var(--size-35);
  }
}

@container (max-width: 400px) {
  .model-trigger {
    max-width: var(--size-37-5);
  }
  .model-trigger-name {
    max-width: var(--size-24);
  }
  .thinking-badge {
    display: none;
  }
}

.model-chip {
  display: inline-flex;
  align-items: center;
  min-width: 0;
  padding: 0 var(--space-0-5);
  color: var(--color-text-secondary, #6e6860);
  font-size: var(--font-size-xs);
  font-weight: 600;
}
.ms-name {
  max-width: var(--size-40);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
</style>

<style>
/* transition="none" has turned off Element Plus's fade, so a second click dismisses it immediately. */

/* The popover teleports to body, so the model panel styles must stay global. */
.model-picker-popper.el-popover {
  max-width: calc(100vw - 24px);
  max-height: var(--model-picker-height, calc(100dvh - 24px));
  box-sizing: border-box;
  padding: 0 !important;
  overflow: hidden;
  border: 1px solid var(--color-border-light, #e5e5e5);
  border-radius: 28px;
  background: var(--color-bg-primary, #fbfbfa);
  box-shadow: 0 8px 22px rgba(0, 0, 0, 0.12);
}
.model-picker { display: flex; flex-direction: column; max-height: calc(var(--model-picker-height, 100dvh - 24px) - 2px); overflow-y: auto; color: var(--color-text-primary, #25272a); overscroll-behavior: contain; }
.model-main { flex: 0 0 auto; padding: 8px 10px; }
.model-row { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 40px; padding: 0 10px; border: 0; border-radius: 10px; background: transparent; color: var(--color-text-secondary); font: inherit; font-size: var(--font-size-sm); cursor: pointer; }
.model-row:hover { background: var(--color-bg-hover); }
.model-row-label { flex: 0 0 auto; }
.model-row-value { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--color-text-primary); text-align: right; }
.model-list { display: flex; flex-direction: column; min-height: 0; padding: 8px; box-sizing: border-box; }
.model-picker-header { flex: 0 0 auto; }
.model-list-title { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; font-size: var(--font-size-sm); }
.model-list-title strong { flex: 1; }
.model-list-title > span { color: var(--color-text-tertiary); font-size: var(--font-size-xxs); }
.model-back { display: inline-flex; align-items: center; justify-content: center; width: 28px; height: 28px; border: 0; border-radius: 8px; color: var(--color-text-secondary); background: transparent; cursor: pointer; }
.model-back:hover { background: var(--color-bg-hover); }
.model-picker-header {
  padding: var(--space-3) var(--space-3) var(--space-2-5);
  border-bottom: 1px solid var(--color-border-lighter, #eeeeec);
  background: var(--color-bg-primary, #fbfbfa);
}
.model-picker-title {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  margin-bottom: var(--space-2-25);
}
.model-picker-title strong { font-size: var(--font-size-md); font-weight: 700; letter-spacing: -0.01em; }
.model-picker-title span { color: var(--color-text-tertiary, #8b9098); font-size: var(--font-size-caption); }
.model-search {
  height: var(--size-8);
  display: flex;
  align-items: center;
  gap: var(--space-2);
  padding: 0 var(--space-2-5);
  border: 1px solid var(--color-border-light, #e5e5e5);
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--color-bg-secondary, #f5f5f3) 80%, transparent);
  transition: border-color 0.15s ease, box-shadow 0.15s ease;
}
.model-search:focus-within {
  border-color: color-mix(in srgb, var(--color-primary, #59677d) 55%, var(--color-border, #d9dadd));
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-primary, #59677d) 10%, transparent);
}
.model-search .el-icon { flex: 0 0 auto; color: var(--color-text-tertiary, #8b9098); font-size: var(--font-size-md); }
.model-search input {
  width: 100%;
  min-width: 0;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--color-text-primary, #25272a);
  font: inherit;
  font-size: var(--font-size-xs);
}
.model-search input::placeholder { color: var(--color-text-placeholder, #a8adb4); }
.model-groups {
  max-height: min(var(--size-90), 48vh);
  overflow-y: auto;
  overscroll-behavior: contain;
  padding: var(--space-1-5);
}
.model-groups::-webkit-scrollbar { width: var(--size-1-5); }
.model-groups::-webkit-scrollbar-thumb { border-radius: var(--radius-capsule); background: var(--scrollbar-thumb, #c5c7ca); }
.model-group + .model-group {
  margin-top: var(--space-2-5);
  padding-top: var(--space-2-25);
  border-top: 1px solid var(--color-border-lighter, #eeeeec);
}
.model-group-heading {
  height: var(--size-7);
  display: flex;
  align-items: center;
  gap: var(--space-1-75);
  padding: 0 var(--space-2);
  color: var(--color-text-tertiary, #8b9098);
}
.provider-name {
  flex: 1;
  font-size: var(--font-size-caption);
  font-weight: 700;
  letter-spacing: 0.02em;
  text-transform: uppercase;
}
.provider-count {
  min-width: var(--size-4-25);
  font-size: var(--font-size-xxs);
  text-align: right;
}
.model-option {
  width: 100%;
  min-height: var(--size-9);
  display: flex;
  align-items: center;
  gap: var(--space-2-5);
  padding: var(--space-1-75) var(--space-2-5);
  border: 1px solid transparent;
  border-radius: var(--radius-medium);
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
  transition: background 0.14s ease;
}
.model-option + .model-option { margin-top: var(--space-0-75); }
.model-option:hover { background: var(--color-bg-hover, #efefed); }
/* Selection is expressed by its theme-coloured background and label. */
.model-option.selected {
  background: color-mix(in srgb, var(--color-primary) 14%, var(--color-bg-primary));
  color: var(--color-primary-dark);
}
.model-option.selected .model-option-name { color: var(--color-primary-dark); font-weight: 600; }
.model-option-name {
  min-width: 0;
  flex: 1;
  overflow: hidden;
  color: var(--color-text-primary, #2d2a26);
  font-size: var(--font-size-xs);
  font-weight: 500;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.model-multimodal { flex: 0 0 auto; color: var(--color-text-tertiary, #8b9098); font-size: var(--font-size-md); }
.model-window-tag {
  flex: 0 0 auto;
  padding: 0 var(--space-1);
  border: 1px solid var(--color-border-light, #e5e5e5);
  border-radius: var(--radius-xs);
  color: var(--color-text-tertiary, #8b9098);
  font-size: var(--font-size-xxs);
  font-weight: 400;
  font-variant-numeric: tabular-nums;
  line-height: var(--font-size-lg);
}
.model-chip .model-multimodal { margin-left: var(--space-1-5); }
.model-option:disabled { opacity: 0.45; cursor: not-allowed; }
.model-empty {
  min-height: var(--size-37-5);
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--space-2-25);
  color: var(--color-text-tertiary, #8b9098);
  font-size: var(--font-size-xs);
}
.model-empty .el-icon { font-size: var(--font-size-2xl); opacity: 0.6; }

.model-thinking {
  padding: 6px 20px 10px;
  border-top: 1px solid var(--color-border-lighter);
}
.model-thinking-header { display: flex; align-items: center; gap: 8px; margin-bottom: 2px; color: var(--color-text-tertiary); font-size: var(--font-size-xs); }
.model-thinking-header strong { font-size: inherit; font-weight: 600; color: var(--color-text-primary); }
.model-thinking-header strong.is-invalid { color: var(--color-warning); }
.thinking-slider { position: relative; height: 30px; margin: 0; cursor: pointer; touch-action: none; outline: none; }
.thinking-slider-track { position: absolute; left: 0; right: 0; top: 50%; height: 18px; transform: translateY(-50%); border-radius: 99px; overflow: hidden; background: var(--color-bg-tertiary); }
.thinking-slider-track::before { content: ''; position: absolute; inset: 0; border-radius: inherit; background: linear-gradient(90deg, #39b97e 0%, #448cf0 52%, #9867db 100%); clip-path: inset(0 calc(100% - var(--thinking-fill)) 0 0 round 99px); }
.thinking-slider-fill { position: absolute; inset: 0 auto 0 0; border-radius: 99px; overflow: hidden; background: transparent; }
.thinking-slider-fill::after { content: ''; position: absolute; inset: 0; background-image: radial-gradient(circle, rgba(255,255,255,.65) 1px, transparent 1.5px), radial-gradient(circle, rgba(255,255,255,.4) .7px, transparent 1.3px); background-size: 37px 13px, 53px 17px; background-position: 12px 2px, 27px 7px; opacity: calc(.35 + var(--thinking-ratio, 0) * .55); animation: thinking-flow var(--thinking-duration, 8s) linear infinite; }
@keyframes thinking-flow { to { background-position: 49px 2px, 80px 7px; } }
.model-thinking.is-invalid .thinking-slider-track::before, .model-thinking.is-invalid .thinking-slider-fill,
.model-thinking.is-off .thinking-slider-track::before, .model-thinking.is-off .thinking-slider-fill { visibility: hidden; }
.thinking-slider-thumb { position: absolute; top: 50%; width: 24px; height: 24px; border: 1px solid rgba(0,0,0,.08); border-radius: 50%; background: #fff; box-shadow: 0 1px 4px rgba(0,0,0,.18); transform: translate(-50%, -50%); pointer-events: none; }
.thinking-slider:focus-visible .thinking-slider-thumb { outline: 2px solid var(--color-primary); outline-offset: 2px; }
.thinking-slider[aria-disabled='true'] { opacity: .45; cursor: not-allowed; }
.thinking-slider-ticks { display: flex; align-items: center; justify-content: space-between; gap: 2px; margin-top: 0; }
.thinking-tick { padding: 2px 3px; border: 0; border-radius: 4px; background: transparent; color: var(--color-text-tertiary); font: inherit; font-size: var(--font-size-xxs); line-height: 1.2; cursor: pointer; }
.thinking-tick.active { color: var(--color-text-primary); font-weight: 600; }
.thinking-tick:disabled { opacity: .45; cursor: not-allowed; }
@media (prefers-reduced-motion: reduce) { .model-picker *, .model-picker *::after { animation: none !important; transition: none !important; } }
</style>
