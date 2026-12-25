<template>
  <div class="avatar-picker" :class="{ 'is-compact': compact }">
    <div class="avatar-preview">
      <AgentAvatar :avatar="selected" :size="64" state="working" />
      <button v-if="dismissible" type="button" class="avatar-picker-close" :aria-label="t('workspace.fileTabs.close')" @click="$emit('close')"><Close /></button>
    </div>
    <div class="avatar-picker-options">
      <fieldset class="avatar-shapes" :disabled="disabled">
        <legend>{{ t('avatar.shape') }}</legend>
        <label v-for="shape in AVATAR_SHAPES" :key="shape" :title="t(`avatar.shape.${shape}`)">
          <input type="radio" :name="`${id}-shape`" :checked="selected.shape === shape" :aria-label="t(`avatar.shape.${shape}`)" @change="update({ ...selected, shape })" />
          <span class="avatar-choice"><AgentAvatar :avatar="{ ...selected, shape }" :size="compact ? 40 : 48" :animated="false" /></span>
        </label>
      </fieldset>
      <fieldset class="avatar-colors" :disabled="disabled">
        <legend>{{ t('avatar.color') }}</legend>
        <label v-for="color in AVATAR_COLORS" :key="color" :title="t(`avatar.color.${color}`)">
          <input type="radio" :name="`${id}-color`" :checked="selected.color === color" :aria-label="`${t('avatar.title')} · ${t(`avatar.color.${color}`)}`" @change="update({ ...selected, color })" />
          <span class="avatar-color-choice"><span class="avatar-color-swatch" :style="{ backgroundColor: AVATAR_COLOR_VALUES[color] }" /></span>
        </label>
      </fieldset>
      <button v-if="resettable" type="button" class="avatar-reset" :disabled="disabled || !modelValue" @click="$emit('update:modelValue', null)">{{ t('avatar.reset') }}</button>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, useId } from 'vue'
import { Close } from '../../icons/element'
import AgentAvatar from './AgentAvatar.vue'
import type { AgentAvatarConfig } from '../../types/agentAvatar'
import { AVATAR_SHAPES, AVATAR_COLORS, AVATAR_COLOR_VALUES, defaultAgentAvatar } from '../../utils/agentAvatar'
import { useLocale } from '../../composables/useLocale'
const props = withDefaults(defineProps<{ modelValue?: AgentAvatarConfig | null; identity?: string; disabled?: boolean; resettable?: boolean; compact?: boolean; dismissible?: boolean }>(), { modelValue: null, identity: '', disabled: false, resettable: false, compact: false, dismissible: false })
const emit = defineEmits<{ 'update:modelValue': [value: AgentAvatarConfig | null]; close: [] }>()
const { t } = useLocale()
const id = useId()
const selected = computed(() => props.modelValue ?? defaultAgentAvatar(props.identity))
function update(value: AgentAvatarConfig) { emit('update:modelValue', value) }
</script>

<style scoped>
.avatar-picker { --avatar-tile: 68px; display: flex; flex-direction: column; align-items: stretch; gap: 16px; width: 100%; max-width: 768px; box-sizing: border-box; margin-bottom: var(--space-3); max-height: min(520px, 70vh); overflow-y: auto; overscroll-behavior: contain; padding: 4px; }
.avatar-picker.is-compact { --avatar-tile: 56px; gap: 12px; max-height: min(520px, 70vh); }
.avatar-preview { display: flex; align-items: flex-start; flex: none; justify-content: space-between; width: 100%; }
.avatar-picker-close { display: inline-flex; align-items: center; justify-content: center; flex: none; width: 28px; height: 28px; padding: 6px; border: 0; border-radius: var(--radius-sm); background: transparent; color: var(--color-text-tertiary); cursor: pointer; }
.avatar-picker-close:hover { background: var(--color-bg-hover); color: var(--color-text-primary); }
.avatar-picker-close:focus-visible { outline: 2px solid var(--color-primary); outline-offset: 1px; }
.avatar-picker-close svg { width: 16px; height: 16px; }
.avatar-picker-options { min-width: 0; flex: none; width: 100%; }
fieldset { min-width: 0; padding: 0; border: 0; margin: 0 0 16px; }
.avatar-shapes { display: grid; grid-template-columns: repeat(auto-fill, var(--avatar-tile)); gap: 8px; }
.avatar-colors { display: flex; flex-wrap: wrap; gap: 6px; }
legend { margin: 0 0 8px; color: var(--color-text-secondary); font-size: var(--font-size-xs); line-height: 1.6; }
label { position: relative; display: inline-flex; cursor: pointer; }
input { position: absolute; inset: 0; opacity: 0; width: 100%; height: 100%; margin: 0; cursor: pointer; }
.avatar-choice { display: grid; place-items: center; box-sizing: border-box; width: var(--avatar-tile); height: var(--avatar-tile); border: 1px solid transparent; border-radius: 14px; background: transparent; }
input:checked + .avatar-choice { border-color: var(--color-border); background: var(--color-bg-secondary); }
input:focus-visible + .avatar-choice { outline: 2px solid var(--color-primary); outline-offset: 2px; }
.avatar-color-choice { display: grid; place-items: center; width: 28px; height: 28px; border: 1px solid transparent; border-radius: 50%; box-sizing: border-box; }
.avatar-color-swatch { width: 20px; height: 20px; border-radius: 50%; box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--color-text-primary) 18%, transparent); }
input:checked + .avatar-color-choice { border-color: var(--color-border-dark); }
input:focus-visible + .avatar-color-choice { outline: 2px solid var(--color-primary); outline-offset: 2px; }
label:hover .avatar-choice { background: var(--color-bg-hover); }
fieldset:disabled { opacity: .55; }
.avatar-reset { padding: 0; background: none; border: 0; color: var(--color-primary); font: inherit; font-size: var(--font-size-xs); cursor: pointer; }
.avatar-reset:disabled { opacity: .5; cursor: default; }
</style>
