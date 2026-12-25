<template>
  <div class="appearance-section">
    <fieldset class="appearance-group" data-testid="pref-theme">
      <legend>{{ t('settings.appearance.theme') }}</legend>
      <div class="theme-options">
        <label v-for="option in themes" :key="option.value" class="appearance-option">
          <input
            type="radio"
            name="appearance-theme"
            :value="option.value"
            :checked="store.theme === option.value"
            @change="store.setTheme(option.value)"
          />
          <span class="choice-surface theme-choice">
            <span class="theme-preview" :class="`preview-${option.value}`" aria-hidden="true">
              <span class="preview-sidebar"><i /><i /><i /></span>
              <span class="preview-content"><i /><i /><i /><b /></span>
            </span>
            <span class="choice-caption"
              ><el-icon><component :is="option.icon" /></el-icon>{{ t(option.label) }}</span
            >
          </span>
        </label>
      </div>
    </fieldset>

    <fieldset class="appearance-group" data-testid="pref-accent">
      <legend>{{ t('settings.appearance.accent') }}</legend>
      <div class="accent-options">
        <label v-for="color in ACCENT_COLORS" :key="color" class="appearance-option">
          <input
            type="radio"
            name="appearance-accent"
            :value="color"
            :checked="accent === color"
            @change="setAccent(color)"
          />
          <span class="choice-surface accent-choice"
            ><span class="color-swatch" :class="`swatch-${color}`" aria-hidden="true" />{{
              t(`settings.appearance.color.${color}`)
            }}</span
          >
        </label>
      </div>
    </fieldset>

    <fieldset class="appearance-group" data-testid="pref-text-size">
      <legend>{{ t('settings.appearance.textSize') }}</legend>
      <button
        class="reset-text-size"
        type="button"
        :disabled="textSize === 'standard'"
        :aria-label="t('settings.appearance.resetTextSize')"
        :title="t('settings.appearance.resetTextSize')"
        @click="setTextSize('standard')"
      >
        <el-icon><RefreshLeft /></el-icon>
      </button>
      <div class="text-size-options">
        <label v-for="size in TEXT_SIZES" :key="size" class="appearance-option">
          <input
            type="radio"
            name="appearance-text-size"
            :value="size"
            :checked="textSize === size"
            @change="setTextSize(size)"
          />
          <span class="choice-surface text-size-choice"
            ><span class="text-size-sample" :class="`sample-${size}`" aria-hidden="true">Aa</span
            ><span>{{ t(`settings.appearance.size.${size}`) }}</span></span
          >
        </label>
      </div>
    </fieldset>

    <fieldset class="appearance-group" data-testid="pref-language">
      <legend>{{ t('settings.appearance.language') }}</legend>
      <div class="language-options">
        <label v-for="option in localeOptions" :key="option.value" class="appearance-option">
          <input
            type="radio"
            name="appearance-language"
            :value="option.value"
            :checked="localePreference === option.value"
            @change="setLocale(option.value)"
          />
          <span class="choice-surface language-choice">
            <el-icon v-if="option.value === 'system'" aria-hidden="true"><Monitor /></el-icon>
            <span v-else class="language-symbol" aria-hidden="true">{{
              option.value === 'zh-CN' ? '文' : 'A'
            }}</span>
            <span>{{ option.label }}</span>
          </span>
        </label>
      </div>
    </fieldset>
    <fieldset class="appearance-group" data-testid="pref-avatar">
      <legend>{{ t('avatar.title') }}</legend>
      <AvatarPicker :model-value="mainAvatar" identity="main" @update:model-value="updateMainAvatar" />
    </fieldset>
  </div>
</template>

<script setup lang="ts">
import type { AgentAvatarConfig } from '../../types/agentAvatar'
import AvatarPicker from '../common/AvatarPicker.vue'
import { Monitor, Sunny, Moon, RefreshLeft } from '../../icons/element'
import { useAppStore } from '../../stores/app'
import { useLocale } from '../../composables/useLocale'
import { ACCENT_COLORS, TEXT_SIZES, useAppearance } from '../../composables/useAppearance'

const store = useAppStore()
const { localePreference, setLocale, localeOptions, t } = useLocale()
const { accent, textSize, setAccent, setTextSize, mainAvatar, setMainAvatar } = useAppearance()
function updateMainAvatar(value: AgentAvatarConfig | null) {
  if (value) setMainAvatar(value)
}
const themes = [
  { value: 'system', label: 'settings.appearance.themeSystem', icon: Monitor },
  { value: 'light', label: 'settings.appearance.themeLight', icon: Sunny },
  { value: 'dark', label: 'settings.appearance.themeDark', icon: Moon },
] as const
</script>

<style scoped>
.appearance-section {
  --appearance-theme-card-width: 210px;
  --appearance-font-card-width: var(--size-30);
  --appearance-preview-height: 90px;
  --appearance-choice-height: var(--size-11-5);
  display: flex;
  flex-direction: column;
  gap: var(--spacing-lg);
  padding-bottom: var(--spacing-xl);
}
.appearance-group {
  position: relative;
  min-width: 0;
  margin: 0;
  padding: var(--spacing-lg);
  border: 1px solid var(--color-border-light);
  border-radius: var(--radius-lg);
}
.appearance-group legend {
  float: left;
  width: 100%;
  padding: 0;
  margin-bottom: var(--spacing-lg);
  color: var(--color-text-primary);
  font-size: var(--font-size-md);
  font-weight: var(--font-weight-semibold);
  line-height: var(--line-height-normal);
}
.appearance-group legend + * {
  clear: both;
}
.theme-options,
.text-size-options,
.language-options {
  display: grid;
  gap: var(--spacing-md);
  clear: both;
}
.theme-options {
  grid-template-columns: repeat(3, minmax(0, var(--appearance-theme-card-width)));
}
.text-size-options {
  grid-template-columns: repeat(4, minmax(0, var(--appearance-font-card-width)));
}
.language-options {
  grid-template-columns: repeat(3, minmax(0, var(--appearance-theme-card-width)));
}
.accent-options {
  display: flex;
  flex-wrap: wrap;
  gap: var(--spacing-sm);
  clear: both;
}
.appearance-option {
  position: relative;
  min-width: 0;
  cursor: pointer;
}
.appearance-option input {
  position: absolute;
  inset: 0;
  z-index: 1;
  width: 100%;
  height: 100%;
  margin: 0;
  opacity: 0;
  cursor: pointer;
}
.choice-surface {
  display: flex;
  height: 100%;
  align-items: center;
  justify-content: center;
  gap: var(--spacing-sm);
  border: 1px solid var(--color-border);
  border-radius: var(--radius-md);
  background: var(--color-bg-secondary);
  color: var(--color-text-secondary);
  font-size: var(--font-size-sm);
  font-weight: var(--font-weight-medium);
  line-height: var(--line-height-normal);
  transition:
    border-color var(--transition-fast),
    background var(--transition-fast),
    box-shadow var(--transition-fast);
}
.appearance-option:hover .choice-surface {
  background: var(--color-bg-hover);
  border-color: var(--color-text-placeholder);
}
.appearance-option input:checked + .choice-surface {
  color: var(--color-primary);
  border-color: var(--color-primary);
  box-shadow: 0 0 0 1px var(--color-primary);
}
.appearance-option input:focus-visible + .choice-surface {
  outline: 2px solid var(--color-primary);
  outline-offset: 4px;
}
.theme-choice {
  flex-direction: column;
  gap: var(--spacing-md);
  padding: var(--spacing-md);
}
.choice-caption {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: var(--spacing-sm);
  text-align: center;
}
.choice-caption .el-icon,
.language-choice .el-icon {
  font-size: var(--font-size-lg);
  flex-shrink: 0;
}
.theme-preview {
  --preview-bg: #fff;
  --preview-sidebar-bg: #eef0f3;
  --preview-line: #b2b8c2;
  display: flex;
  width: 100%;
  height: var(--appearance-preview-height);
  overflow: hidden;
  border: 1px solid rgba(128, 128, 128, 0.2);
  border-radius: var(--radius-sm);
  background: var(--preview-bg);
}
.preview-dark {
  --preview-bg: #1b1d21;
  --preview-sidebar-bg: #272a2f;
  --preview-line: #626770;
}
.preview-system {
  --preview-bg: linear-gradient(90deg, #fff 35%, #1b1d21 35%);
  --preview-sidebar-bg: #eef0f3;
  --preview-line: #8a8e97;
}
.preview-sidebar {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-xs);
  width: 27%;
  padding: var(--spacing-md) var(--spacing-sm);
  border-right: 1px solid rgba(128, 128, 128, 0.2);
  background: var(--preview-sidebar-bg);
}
.preview-sidebar i {
  height: var(--size-0-75);
  border-radius: var(--radius-full);
  background: var(--preview-line);
  opacity: 0.65;
}
.preview-content {
  display: flex;
  flex: 1;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--spacing-sm);
  padding: var(--spacing-md) var(--spacing-sm);
}
.preview-content i {
  width: 86%;
  height: var(--size-0-75);
  border-radius: var(--radius-full);
  background: var(--preview-line);
}
.preview-content i:first-child {
  width: 48%;
}
.preview-content i:nth-child(3) {
  width: 68%;
}
.preview-content b {
  width: 40%;
  height: var(--size-1-5);
  margin-top: auto;
  border-radius: var(--radius-full);
  background: var(--color-primary);
}
.accent-choice {
  min-height: var(--appearance-choice-height);
  padding: var(--spacing-sm) var(--spacing-md);
}
.color-swatch {
  width: var(--size-4);
  height: var(--size-4);
  border-radius: 50%;
  background: var(--swatch);
  flex-shrink: 0;
}
.swatch-blue {
  --swatch: #679efe;
}
.swatch-purple {
  --swatch: #b399ed;
}
.swatch-green {
  --swatch: #66cda3;
}
.swatch-orange {
  --swatch: #f4ae70;
}
.swatch-pink {
  --swatch: #ed98bf;
}
.text-size-choice {
  min-height: var(--size-24);
  flex-direction: column;
  gap: var(--spacing-xs);
  padding: var(--spacing-md) var(--spacing-sm);
}
.text-size-sample {
  color: var(--color-text-primary);
  font-weight: var(--font-weight-semibold);
  line-height: 1.2;
}
.sample-small {
  font-size: 1rem;
}
.sample-standard {
  font-size: 1.125rem;
}
.sample-large {
  font-size: 1.375rem;
}
.sample-extraLarge {
  font-size: 1.625rem;
}
.reset-text-size {
  position: absolute;
  top: var(--spacing-lg);
  right: var(--spacing-lg);
  display: flex;
  align-items: center;
  justify-content: center;
  width: var(--control-size-sm);
  height: var(--control-size-sm);
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-text-secondary);
  cursor: pointer;
}
.reset-text-size:hover:not(:disabled) {
  background: var(--color-bg-hover);
  color: var(--color-primary);
}
.reset-text-size:disabled {
  opacity: 0.35;
  cursor: default;
}
.reset-text-size:focus-visible {
  outline: 2px solid var(--color-primary);
  outline-offset: 2px;
}
.language-choice {
  min-height: var(--appearance-choice-height);
  padding: var(--spacing-sm);
  text-align: center;
  overflow-wrap: anywhere;
}
.language-symbol {
  font-size: var(--font-size-lg);
  font-weight: var(--font-weight-semibold);
}
@media (max-width: 1000px) {
  .theme-options,
  .language-options {
    grid-template-columns: repeat(3, minmax(0, 1fr));
  }
  .theme-choice {
    padding: var(--spacing-sm);
  }
}
@media (max-width: 760px) {
  .appearance-group {
    padding: var(--spacing-md);
  }
  .theme-options {
    grid-template-columns: repeat(auto-fit, minmax(min(100%, var(--size-30)), 1fr));
  }
  .language-options {
    grid-template-columns: repeat(auto-fit, minmax(min(100%, var(--size-35)), 1fr));
  }
  .text-size-options {
    grid-template-columns: repeat(
      auto-fit,
      minmax(min(100%, var(--appearance-font-card-width)), 1fr)
    );
  }
  .reset-text-size {
    top: var(--spacing-md);
    right: var(--spacing-md);
  }
}
@media (prefers-reduced-motion: reduce) {
  .choice-surface {
    transition: none;
  }
}
</style>
