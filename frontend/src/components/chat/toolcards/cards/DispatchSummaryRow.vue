<template>
  <button
    type="button"
    class="tool-row is-dispatch"
    :class="{ 'is-expandable': canOpen }"
    :disabled="!canOpen"
    :title="openHint"
    :aria-description="openHint"
    @click="$emit('open')"
  >
    <span class="tool-row-title">
      <span class="tool-row-agent-action dispatch-row-action">
        <ChatIcon class="tool-row-tool-icon is-dispatch is-dispatch-identity" name="dispatch-subagent" aria-hidden="true" />
        <span class="tool-row-state" v-scan="sweeping">{{ t('chat.dispatch.actionLabel') }}</span>
      </span>
      <template v-if="agentLabel">
        <span class="tool-state-sep" aria-hidden="true">·</span>
        <span class="tool-row-agent-identity dispatch-row-agent">
          <AgentAvatar class="tool-row-agent-avatar" fit="avatar" :avatar="avatar" :size="16" :animated="false" />
          <span class="tool-row-agent-label dispatch-row-agent-name" :title="agentLabel">{{ agentLabel }}</span>
        </span>
      </template>
      <span class="tool-state-sep" aria-hidden="true">·</span>
      <span class="tool-row-name dispatch-row-task" :title="taskTooltip || task">{{ task }}</span>
    </span>
    <ChatIcon v-if="canOpen" class="tool-row-arrow" name="arrow-right" aria-hidden="true" />
  </button>
</template>

<script setup lang="ts">
import AgentAvatar from '../../../common/AgentAvatar.vue';
import ChatIcon from '../../ChatIcon.vue';
import { t } from '../../../../composables/useLocale';
import type { AgentAvatarConfig } from '../../../../types/agentAvatar';
import '../toolRow.css';

withDefaults(defineProps<{
  avatar: AgentAvatarConfig;
  agentLabel: string;
  task: string;
  taskTooltip?: string;
  canOpen: boolean;
  openHint?: string;
  /** Sweep the action word while the model is still streaming this call's arguments ("preparing"): the same in-progress cue every
   *  other tool row gives. Off once the call is issued, and for the inherited history rows that are always settled. */
  sweeping?: boolean;
}>(), { sweeping: false });

defineEmits<{ open: [] }>();
</script>

<style scoped>
.is-dispatch {
  box-sizing: border-box;
  font-family: inherit;
}
.is-dispatch:focus-visible {
  outline: 2px solid var(--color-border-focus);
  outline-offset: -2px;
}
</style>
