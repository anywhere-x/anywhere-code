<template>
  <ElTooltip ref="tooltip" placement="top" effect="light" :show-after="120" :hide-after="0" :trigger="['hover', 'focus']" :trigger-keys="[]" popper-class="ai-approval-tooltip">
    <template #content>
      <div class="ai-approval-tooltip-panel" :data-state="view.state">
        <div class="ai-approval-result-row">
          <span class="ai-approval-field-label">{{ t('chat.aiApproval.resultLabel') }}</span>
          <span class="ai-approval-conclusion">{{ label }}</span>
        </div>
        <div v-if="view.reason" class="ai-approval-reason-section">
          <div class="ai-approval-field-label">{{ t('chat.aiApproval.reasonLabel') }}</div>
          <div class="ai-approval-tooltip-body">
            <div class="ai-approval-reason">{{ view.reason }}</div>
          </div>
        </div>
      </div>
    </template>
    <button type="button" class="ai-approval-info" :data-state="view.state" :aria-label="view.state === 'running' ? label : t('chat.aiApproval.info', { conclusion: label })" @click.stop @keydown.enter.stop @keydown.space.stop @keydown.esc.stop="tooltip?.onClose()">
      <AiApprovalAvatar :state="view.state" />
    </button>
  </ElTooltip>
</template>

<script setup lang="ts">
import { computed, ref } from "vue";
import { ElTooltip, type TooltipInstance } from "element-plus/es/components/index.mjs";
import AiApprovalAvatar from "./AiApprovalAvatar.vue";
import { t } from "../../composables/useLocale";
import type { AiApprovalView } from "../../view/aiApprovalView";

const props = defineProps<{ view: AiApprovalView }>();
const tooltip = ref<TooltipInstance>();
// Resolve UI copy reactively here: view.label may have been projected before a locale change.
const label = computed(() => t(`chat.aiApproval.${props.view.state}`));
</script>

<style scoped>
.ai-approval-info {
  --approval-icon-color: var(--color-text-secondary);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 26px;
  height: 26px;
  margin-inline-start: var(--space-1);
  padding: var(--space-0-5);
  border: 1px solid color-mix(in srgb, var(--approval-icon-color) 18%, transparent);
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, var(--approval-icon-color) 6%, transparent);
  color: var(--approval-icon-color);
  cursor: help;
  font: inherit;
  line-height: 1;
  vertical-align: middle;
}
.ai-approval-info[data-state="running"] { --approval-icon-color: #5b21b6; }
.ai-approval-info[data-state="approved"] { --approval-icon-color: var(--color-success-dark, #187647); }
.ai-approval-info[data-state="rejected"] { --approval-icon-color: var(--color-danger); }
.ai-approval-info[data-state="timed_out"],
.ai-approval-info[data-state="unavailable"] { --approval-icon-color: var(--color-warning-dark, #9a6e28); }
.ai-approval-info[data-state="cancelled"] { --approval-icon-color: var(--color-text-tertiary); }
.ai-approval-info:hover,
.ai-approval-info:focus-visible {
  background: color-mix(in srgb, var(--approval-icon-color) 14%, transparent);
  border-color: color-mix(in srgb, var(--approval-icon-color) 32%, transparent);
  color: var(--approval-icon-color);
}
.ai-approval-info:focus-visible { outline: 2px solid var(--approval-icon-color); outline-offset: 2px; }
:global(.dark .ai-approval-info[data-state="running"]) { --approval-icon-color: #ddd6fe; }
:global(.dark .ai-approval-info[data-state="approved"]) { --approval-icon-color: var(--color-success); }
:global(.dark .ai-approval-info[data-state="timed_out"]),
:global(.dark .ai-approval-info[data-state="unavailable"]) { --approval-icon-color: var(--color-warning); }
</style>

<style>
.ai-approval-tooltip.el-popper {
  width: 340px;
  max-width: calc(100vw - 32px);
  padding: 16px;
  box-sizing: border-box;
  overflow: visible;
  background: var(--color-bg-elevated, var(--color-bg-primary));
  color: var(--color-text-secondary);
  border-color: var(--color-border);
  border-radius: var(--radius-lg, 12px);
  box-shadow: 0 8px 28px rgb(0 0 0 / 14%);
  font-size: var(--font-size-xs);
  line-height: var(--line-height-normal);
}
.ai-approval-tooltip .el-popper__arrow::before {
  background: var(--color-bg-elevated, var(--color-bg-primary));
  border-color: var(--color-border);
}
.ai-approval-result-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
}
.ai-approval-field-label {
  color: var(--color-text-tertiary);
  font-size: 12px;
  font-weight: 500;
  line-height: 20px;
}
.ai-approval-result-row > .ai-approval-field-label { flex-shrink: 0; }
.ai-approval-conclusion {
  min-width: 0;
  overflow-wrap: anywhere;
  padding: 3px 9px;
  border-radius: var(--radius-sm);
  background: color-mix(in srgb, currentColor 9%, transparent);
  color: var(--color-text-secondary);
  font-size: 12px;
  font-weight: 600;
  line-height: 20px;
  text-align: end;
}
.ai-approval-tooltip-panel[data-state="approved"] .ai-approval-conclusion { color: var(--color-success-dark, #187647); }
.ai-approval-tooltip-panel[data-state="rejected"] .ai-approval-conclusion { color: var(--color-danger); }
.ai-approval-tooltip-panel[data-state="running"] .ai-approval-conclusion { color: #5b21b6; }
.ai-approval-tooltip-panel[data-state="timed_out"] .ai-approval-conclusion,
.ai-approval-tooltip-panel[data-state="unavailable"] .ai-approval-conclusion { color: var(--color-warning-dark, #9a6e28); }
.dark .ai-approval-tooltip-panel[data-state="approved"] .ai-approval-conclusion { color: var(--color-success); }
.dark .ai-approval-tooltip-panel[data-state="running"] .ai-approval-conclusion { color: #ddd6fe; }
.dark .ai-approval-tooltip-panel[data-state="timed_out"] .ai-approval-conclusion,
.dark .ai-approval-tooltip-panel[data-state="unavailable"] .ai-approval-conclusion { color: var(--color-warning); }
.ai-approval-reason-section {
  margin-top: 12px;
  padding-top: 12px;
  border-top: 1px solid var(--color-border);
}
.ai-approval-tooltip-body {
  margin-top: 6px;
  max-height: min(220px, 40vh);
  overflow-y: auto;
  overflow-x: hidden;
}
.ai-approval-reason {
  color: var(--color-text-primary);
  font-size: 13px;
  line-height: 1.75;
  white-space: pre-wrap;
  overflow-wrap: anywhere;
}
</style>
