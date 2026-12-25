<template>
  <span class="tool-row-title subagent-interaction-head">
    <ChatIcon name="agent-interaction" class="tool-row-tool-icon interaction-icon" />
    <span class="interaction-title">{{ t('chat.subagent.interactionTitle') }}</span>
    <span class="tool-state-sep" aria-hidden="true">·</span>
    <template v-if="groups.length">
      <span>{{ t('chat.subagent.interactionWith') }}</span>
      <span class="interaction-participants">
        <span v-for="(agent, index) in groups" :key="agent.key" class="interaction-participant">
          <span class="tool-row-agent-identity">
            <span v-if="agent.count > 1" class="interaction-participant-count">{{ t('chat.subagent.interactionParticipantCount', { n: agent.count }) }}</span>
            <span class="interaction-avatar-stack" :class="{ 'is-stacked': agent.memberIds.length > 1 }">
              <InlineSubagentAvatar
                v-for="memberId in agent.memberIds"
                :key="memberId"
                class="tool-row-agent-avatar interaction-avatar"
                :agent-id="memberId"
                compact
                aria-hidden="true"
              />
            </span>
            <span class="tool-row-agent-label" :title="agent.label">{{ agent.label }}</span>
          </span>
          <span v-if="index < groups.length - 1">{{ t('chat.subagent.interactionSeparator') }}</span>
        </span>
      </span>
      <span class="interaction-count">{{ t(interactionCount === 1 ? 'chat.subagent.interactionOnce' : 'chat.subagent.interactionTimes', { n: interactionCount }) }}</span>
    </template>
    <span v-else>{{ t(interactionCount === 1 ? 'chat.subagent.interactionUnknownOnce' : 'chat.subagent.interactionUnknown', { n: interactionCount }) }}</span>
    <ChatIcon name="arrow-right" class="interaction-arrow" :class="{ expanded }" />
  </span>
</template>

<script setup lang="ts">
import ChatIcon from './ChatIcon.vue'
import InlineSubagentAvatar from './InlineSubagentAvatar.vue'
import { computed } from 'vue'
import type { SubagentInteractionParticipant } from '../../view/panelViews'
import { useSubagentLabels } from './useSubagentLabels'
import { t } from '../../composables/useLocale'
import './toolcards/toolRow.css'

const props = defineProps<{
  participants: readonly SubagentInteractionParticipant[]
  interactionCount: number
  expanded: boolean
}>()
const labels = useSubagentLabels(() => props.participants.map(agent => agent.id), undefined, () => props.participants)
const groups = computed(() => {
  // The head groups by definition and names the definition. `label` already carries each
  // subagent's own name (the name the model gave it), which belongs to the rows underneath once
  // expanded — using it here read "和 5 个 time-checker-1" for five subagents of one definition.
  const counts = new Map<string, { key: string; id: string; label: string; memberIds: string[] }>()
  for (const { id, name, definitionLabel, label, known } of labels.value) {
    const groupLabel = definitionLabel || (known ? label : t('chat.subagent.interactionParticipant'))
    const key = name ? `definition:${name}` : known ? `agent:${id}` : 'unknown'
    const group = counts.get(key)
    if (group) group.memberIds.push(id)
    else counts.set(key, { key, id, label: groupLabel, memberIds: [id] })
  }
  return [...counts.values()].map(({ key, id, label, memberIds }) => ({ key, id, label, memberIds, count: memberIds.length }))
})
</script>

<style scoped>
/* One avatar per subagent of the group, fanned out with a slight overlap, so the head shows at a
   glance how many distinct subagent took part — and, with a colour per name, that they differ.
   The separation between overlapping neighbours and the shadow both follow the shape's own
   outline (SVG drop-shadow), never a circle around it. A group of one keeps the plain avatar. */
.interaction-avatar-stack {
  display: inline-flex;
  align-items: center;
  flex: none;
}
.interaction-avatar-stack.is-stacked .interaction-avatar :deep(svg) {
  /* First coat: the surface colour, so an avatar sitting on top of its neighbour is parted from
     it along the real edge. Second coat: the soft shadow, cast from the same edge. */
  filter: drop-shadow(0 0 1px var(--color-bg-base, #121214)) drop-shadow(0 0 1px var(--color-bg-base, #121214))
    drop-shadow(0 1px 2px rgb(0 0 0 / 0.5));
}
.interaction-avatar-stack.is-stacked .interaction-avatar + .interaction-avatar {
  margin-left: -6px;
}
.subagent-interaction-head {
  max-width: 100%;
  gap: var(--space-1-25);
  padding: var(--space-0-5) 0;
  vertical-align: middle;
  font-size: var(--font-size-xs);
  line-height: 1.5;
}
.interaction-icon { color: var(--color-subagent); }
.interaction-title { flex: none; white-space: nowrap; }
.interaction-count { flex: none; }
.interaction-participant-count { flex: none; white-space: nowrap; }
.interaction-participants {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  column-gap: var(--space-0-5);
  min-width: 0;
}
.interaction-participant {
  display: inline-flex;
  align-items: center;
  max-width: 100%;
  min-width: 0;
}
.interaction-participant .tool-row-agent-identity {
  flex: 0 1 auto;
}
.interaction-arrow {
  width: var(--size-3-25);
  height: var(--size-3-25);
  opacity: 0.6;
  transition: transform 0.25s cubic-bezier(0.4, 0, 0.2, 1), opacity 0.2s;
}
.interaction-arrow.expanded { transform: rotate(90deg); }
@media (prefers-reduced-motion: reduce) {
  .interaction-arrow { transition: none; }
}
</style>
