<template>
  <div class="settings-section runtime-settings">
    <el-form v-if="defaultAgent" class="runtime-form" label-position="top" @submit.prevent>
      <div class="runtime-save-status" :class="{ 'is-error': saveState === 'error' }" :role="saveState === 'error' ? 'alert' : 'status'" aria-live="polite">
        {{ saveState === 'saving' ? t('settings.runtime.saving') : saveState === 'saved' ? t('settings.runtime.autoSaved') : saveState === 'error' ? t('settings.runtime.autoSaveFailed', { error: saveError }) : t('settings.runtime.autoSaveHint') }}
      </div>
      <el-alert v-if="adjustedLegacyValues" class="runtime-notice" type="warning" :closable="false" show-icon :title="toolLimitAdjusted ? t('settings.runtime.adjustedToolLimit', { value: agentForm.context_config.tool_result_percent, max: TOOL_RESULT_PERCENT_MAX }) : t('settings.runtime.adjustedLegacy')" />
      <section class="runtime-section" aria-labelledby="runtime-context-title">
        <h3 id="runtime-context-title">{{ t('settings.runtime.contextSection') }}</h3>
        <div v-for="row in ratioRows" :key="row.key" class="runtime-field">
          <div class="runtime-field-heading">
            <span class="runtime-label">{{ t(row.label) }}<el-tooltip :trigger="['hover', 'focus']" :content="t(row.help)" placement="top"><button type="button" class="runtime-help" :aria-label="t(row.label) + ' · ' + t('settings.runtime.help')"><QuestionFilled /><span class="sr-only" :id="`runtime-${row.key}-help`">{{ t(row.help) }}</span></button></el-tooltip></span>
            <output class="runtime-value">{{ row.key === 'trigger_ratio' ? triggerPercent : reservePercent }}%</output>
          </div>
          <el-slider v-slider-description="`runtime-${row.key}-help`" :model-value="row.key === 'trigger_ratio' ? triggerPercent : reservePercent" :min="row.min" :max="row.max" :step="1" :format-tooltip="formatPercent" :format-value-text="formatPercent" :aria-label="t(row.label)" @update:model-value="(value: number | number[]) => setRatio(row.key, value)" @change="saveField(row.key)" />
        </div>
        <div class="runtime-field">
          <div class="runtime-field-heading">
            <span class="runtime-label">{{ t('settings.runtime.toolResultLimit') }}<el-tooltip :trigger="['hover', 'focus']" :content="t('settings.runtime.helpToolLimit')" placement="top"><button type="button" class="runtime-help" :aria-label="t('settings.runtime.toolResultLimit') + ' · ' + t('settings.runtime.help')"><QuestionFilled /><span id="runtime-tool-help" class="sr-only">{{ t('settings.runtime.helpToolLimit') }}</span></button></el-tooltip></span>
          </div>
          <el-radio-group class="runtime-tool-modes" v-model="agentForm.context_config.tool_result_mode" :aria-label="t('settings.runtime.toolLimitMode')" @change="saveField('tool_result_limit')"><el-radio-button value="tokens">{{ t('settings.runtime.fixedTokens') }}</el-radio-button><el-radio-button value="percent">{{ t('settings.runtime.windowPercent') }}</el-radio-button></el-radio-group>
          <div v-if="agentForm.context_config.tool_result_mode === 'percent'" class="runtime-tool-editor runtime-percent-control">
            <el-slider v-model="agentForm.context_config.tool_result_percent" v-slider-description="'runtime-tool-help'" :min="TOOL_RESULT_PERCENT_MIN" :max="TOOL_RESULT_PERCENT_MAX" :step="1" :format-tooltip="formatPercent" :format-value-text="formatPercent" :aria-label="t('settings.runtime.toolPercent')" @change="saveField('tool_result_limit')" />
            <output class="runtime-value">{{ agentForm.context_config.tool_result_percent }}%</output>
          </div>
          <div v-else class="runtime-tool-editor runtime-number-control"><el-input-number id="runtime-tool-tokens" v-model="agentForm.context_config.tool_result_tokens" :min="TOOL_RESULT_LIMIT_MIN" :max="TOOL_RESULT_LIMIT_MAX" :step="TOOL_RESULT_LIMIT_STEP" :precision="0" controls-position="right" :aria-label="t('settings.runtime.toolTokens')" aria-describedby="runtime-tool-help" @change="saveField('tool_result_limit')" /><span class="runtime-unit">tokens</span></div>
        </div>
      </section>
      <section class="runtime-section" aria-labelledby="runtime-limits-title">
        <h3 id="runtime-limits-title">{{ t('settings.runtime.limitsSection') }}</h3>
        <div v-for="row in modelRows" :key="row.key" class="runtime-field runtime-limit-row">
          <span class="runtime-label"><label :for="`runtime-${row.id}`">{{ t(row.label) }}</label><el-tooltip :trigger="['hover', 'focus']" :content="t(row.help)" placement="top"><button type="button" class="runtime-help" :aria-label="t(row.label) + ' · ' + t('settings.runtime.help')"><QuestionFilled /><span :id="`runtime-${row.id}-help`" class="sr-only">{{ t(row.help) }}</span></button></el-tooltip></span>
          <el-input-number :id="`runtime-${row.id}`" :model-value="agentForm.limit_config[row.key]" :min="row.min" :step="1" :precision="row.key === 'max_retries' ? 0 : undefined" controls-position="right" :aria-label="t(row.label)" :aria-describedby="`runtime-${row.id}-help`" @change="(value: number | null | undefined) => saveModelValue(row.key, value)" />
        </div>
        <div v-for="row in budgetRows" :key="row.key" class="runtime-field runtime-limit-row">
          <span class="runtime-label"><label :for="`runtime-${row.id}`">{{ t(row.label) }}</label><el-tooltip :trigger="['hover', 'focus']" :content="t(row.help)" placement="top"><button type="button" class="runtime-help" :aria-label="t(row.label) + ' · ' + t('settings.runtime.help')"><QuestionFilled /><span :id="`runtime-${row.id}-help`" class="sr-only">{{ t(row.help) }}</span></button></el-tooltip></span>
          <div class="runtime-number-control runtime-budget-control" role="group" :aria-label="t(row.label)">
            <button type="button" class="runtime-budget-switch" role="switch" :aria-checked="agentForm.limit_config[row.key] !== null" :aria-label="t(row.label) + ' · ' + t('settings.runtime.limitEnabled')" :aria-describedby="`runtime-${row.id}-help`" @click="toggleLimit(row.key, agentForm.limit_config[row.key] === null)"><span class="runtime-budget-indicator" aria-hidden="true"></span></button>
            <span v-if="agentForm.limit_config[row.key] === null" class="runtime-budget-unlimited">{{ t('settings.runtime.unlimited') }}</span>
            <el-input-number v-show="agentForm.limit_config[row.key] !== null" v-number-disabled :disabled="agentForm.limit_config[row.key] === null" :id="`runtime-${row.id}`" :model-value="agentForm.limit_config[row.key] ?? budgetDisplay[row.key]" :min="row.min" :max="row.max" :step="row.step" :precision="row.key === 'wall_hours' ? undefined : 0" controls-position="right" :aria-label="t(row.label)" :aria-describedby="`runtime-${row.id}-help`" @change="(value: number | null | undefined) => saveBudgetValue(row.key, value)" />
          </div>
        </div>
      </section>
    </el-form>
    <div v-else class="empty-state"><ChatIcon name="agent" class="empty-icon" /><p>{{ t('settings.runtime.notInitialized') }}</p></div>
  </div>
</template>
<script setup lang="ts">
import { computed, type FunctionDirective } from 'vue';
import { QuestionFilled } from '../../icons/element';
import ChatIcon from '../chat/ChatIcon.vue';
import { useLocale } from '../../composables/useLocale';
import { useRuntimeSettingsState } from './runtimeSettingsState';
import { MAX_ITERS_MIN, MAX_ITERS_MAX, MAX_ITERS_DEFAULT, WALL_HOURS_MIN, WALL_HOURS_MAX, WALL_HOURS_DEFAULT, MODEL_RETRIES_INITIAL, MODEL_TIMEOUT_INITIAL, MODEL_OUTPUT_IDLE_TIMEOUT_INITIAL, MAX_RUNNING_SUBAGENTS_INITIAL, TRIGGER_RATIO_MIN, TRIGGER_RATIO_MAX, RESERVE_RATIO_MIN, RESERVE_RATIO_MAX, TOOL_RESULT_PERCENT_MIN, TOOL_RESULT_PERCENT_MAX, TOOL_RESULT_LIMIT_MIN, TOOL_RESULT_LIMIT_MAX, TOOL_RESULT_LIMIT_STEP } from './runtimeSettings';
const { t } = useLocale();
const { defaultAgent, saveState, savingAgent, saveError, adjustedLegacyValues, toolLimitAdjusted, agentForm, budgetDisplay, triggerPercent, reservePercent, saveField, toggleLimit, restoreDefaults } = useRuntimeSettingsState();
const ratioRows = [
  { key: 'trigger_ratio', label: 'settings.runtime.triggerRatio', help: 'settings.runtime.helpTrigger', min: TRIGGER_RATIO_MIN * 100, max: TRIGGER_RATIO_MAX * 100 },
  { key: 'reserve_ratio', label: 'settings.runtime.reserveRatio', help: 'settings.runtime.helpReserve', min: RESERVE_RATIO_MIN * 100, max: RESERVE_RATIO_MAX * 100 },
] as const;
const modelRows = [
  { key: 'max_retries', id: 'max-retries', label: 'settings.runtime.maxRetries', help: 'settings.runtime.helpRetries', min: 0 },
  { key: 'model_timeout_s', id: 'model-timeout', label: 'settings.runtime.modelTimeout', help: 'settings.runtime.helpTimeout', min: 0.001 },
  { key: 'model_output_idle_timeout_s', id: 'model-output-idle-timeout', label: 'settings.runtime.modelOutputIdleTimeout', help: 'settings.runtime.helpOutputIdleTimeout', min: 0.001 },
] as const;
const budgetRows = [
  { key: 'max_running_subagents', id: 'max-running-subagents', label: 'settings.runtime.maxRunningSubagents', help: 'settings.runtime.helpMaxRunningSubagents', min: 1, max: Number.MAX_SAFE_INTEGER, step: 1 },
  { key: 'max_iters', id: 'max-iters', label: 'settings.runtime.maxIters', help: 'settings.runtime.helpIters', min: MAX_ITERS_MIN, max: MAX_ITERS_MAX, step: 1 },
  { key: 'wall_hours', id: 'wall-hours', label: 'settings.runtime.wallHours', help: 'settings.runtime.helpWall', min: WALL_HOURS_MIN, max: WALL_HOURS_MAX, step: 0.5 },
] as const;
function setRatio(key: 'trigger_ratio' | 'reserve_ratio', value: number | number[]) { if (typeof value === 'number') agentForm.value.context_config[key] = value / 100; }
function saveModelValue(key: 'max_retries' | 'model_timeout_s' | 'model_output_idle_timeout_s', value: number | null | undefined) {
  const initial = { max_retries: MODEL_RETRIES_INITIAL, model_timeout_s: MODEL_TIMEOUT_INITIAL, model_output_idle_timeout_s: MODEL_OUTPUT_IDLE_TIMEOUT_INITIAL };
  agentForm.value.limit_config[key] = value ?? initial[key];
  void saveField(key);
}
function saveBudgetValue(key: 'max_iters' | 'wall_hours' | 'max_running_subagents', value: number | null | undefined) {
  if (agentForm.value.limit_config[key] === null) return;
  const initial = { max_iters: MAX_ITERS_DEFAULT, wall_hours: WALL_HOURS_DEFAULT, max_running_subagents: MAX_RUNNING_SUBAGENTS_INITIAL };
  agentForm.value.limit_config[key] = value ?? initial[key];
  void saveField(key);
}
const formatPercent = (value: number) => `${value}%`;
const vSliderDescription: FunctionDirective<HTMLElement, string> = (el, { value }) => { el.querySelector('[role="slider"]')?.setAttribute('aria-describedby', value); };
// Element Plus initializes this ARIA attribute only on mount; keep it aligned
// with the native disabled state while preserving the budget input instance.
const vNumberDisabled: FunctionDirective<HTMLElement> = (el) => {
  const input = el.querySelector('input');
  input?.setAttribute('aria-disabled', String(input.disabled));
};
defineExpose({ restoreDefaults, savingAgent, initialized: computed(() => !!defaultAgent.value) });
</script>
<style scoped src="./RuntimeSettings.css"></style>
