<template>
  <!-- The header says where the user is, how many steps remain, and what is already behind them. -->
  <ol class="install-steps" :aria-label="t('settings.devices.httpsInstall.stepsAria')">
    <li
      v-for="step in steps" :key="step"
      class="install-step" :class="{ 'is-current': step === current, 'is-passed': passed(step) }"
      :aria-current="step === current ? 'step' : undefined"
    >
      <span class="install-step-marker" aria-hidden="true">
        <ChatIcon v-if="passed(step)" name="check" />
        <template v-else>{{ position(step).index }}</template>
      </span>
      <span class="install-step-label">{{ t(label(step)) }}</span>
    </li>
  </ol>
  <p class="install-step-announce" role="status" aria-live="polite">
    {{ t('settings.devices.httpsInstall.stepPosition', { index: position(current).index, total: position(current).total, step: t(label(current)) }) }}
  </p>
</template>

<script setup lang="ts">
/**
 * The progress header of the "install over SSH" wizard.
 *
 * It renders a step sequence and which step is current. It owns no state of its own: the sequence and the
 * current step are both handed in, both derived from facts by `installWizard.ts`, so the header can never
 * claim a step that has not happened or hide one that has. Screen readers hear the position once per change
 * through the live region, while the list itself stays quiet.
 */
import { computed } from "vue";
import { useLocale } from "../../composables/useLocale";
import ChatIcon from "../chat/ChatIcon.vue";
import { installStepLabelKey, installStepPassed, installStepPosition, installSteps, type InstallStep } from "./installWizard";

const props = defineProps<{ current: InstallStep; withAccount: boolean }>();
const { t } = useLocale();

const steps = computed(() => installSteps(props.withAccount));
function passed(step: InstallStep): boolean {
  return installStepPassed(step, props.current, props.withAccount);
}
function position(step: InstallStep): { index: number; total: number } {
  return installStepPosition(step, props.withAccount);
}
function label(step: InstallStep): string {
  return installStepLabelKey(step);
}
</script>

<style scoped>
.install-steps {
  display: flex;
  flex-wrap: wrap;
  flex: none;
  gap: var(--space-2) var(--space-4);
  margin: 0 0 var(--space-5);
  padding: var(--space-0-5) 0;
  list-style: none;
}
.install-step {
  display: flex;
  align-items: center;
  gap: var(--space-1-5);
  min-width: 0;
  color: var(--color-text-tertiary);
  font-size: var(--font-size-xs);
  line-height: 1.5;
}
.install-step-marker {
  display: grid;
  place-items: center;
  flex: none;
  width: var(--size-5-5);
  height: var(--size-5-5);
  border: 1px solid var(--color-border-light);
  border-radius: 50%;
  font-size: var(--font-size-caption);
  font-weight: 600;
}
.install-step-label {
  overflow-wrap: anywhere;
}
.install-step.is-current {
  color: var(--color-text-primary);
  font-weight: 600;
}
.install-step.is-current .install-step-marker {
  border-color: var(--el-color-primary);
  color: var(--el-color-primary);
}
.install-step.is-passed:not(.is-current) {
  color: var(--color-text-secondary);
}
.install-step.is-passed .install-step-marker {
  border-color: var(--el-color-success);
  background: color-mix(in srgb, var(--el-color-success) 12%, transparent);
  color: var(--el-color-success);
}
/* The position is announced, not shown: sighted users already read it off the list. */
.install-step-announce {
  position: absolute;
  width: 1px;
  height: 1px;
  margin: -1px;
  padding: 0;
  overflow: hidden;
  clip: rect(0 0 0 0);
  white-space: nowrap;
  border: 0;
}
</style>
