<template>
  <IdleCharacter :size="size" :fit="fit" :shape="config.shape" :color="AVATAR_COLOR_VALUES[config.color]" :state="characterState" :animated="animated && state === 'working'" />
</template>

<script setup lang="ts">
import { computed, onMounted } from 'vue'
import IdleCharacter from './IdleCharacter.vue'
import type { CharacterFit } from './character/characterAnimator'
import { subagentsCache } from '../../caches/resources'
import { resolveAgentAvatar, AVATAR_COLOR_VALUES } from '../../utils/agentAvatar'
import type { AgentAvatarConfig } from '../../types/agentAvatar'

const props = withDefaults(defineProps<{
  identity?: string
  avatar?: AgentAvatarConfig | null
  state?: 'idle' | 'working' | 'waiting' | 'finished' | 'failed' | 'stopped'
  size?: number
  animated?: boolean
  fit?: CharacterFit
}>(), { identity: '', avatar: null, state: 'idle', size: 32, animated: true, fit: 'default' })
const config = computed(() => props.avatar ?? resolveAgentAvatar(props.identity, subagentsCache.items.value))
const characterState = computed(() => props.state === 'stopped' ? 'sleeping' : props.state)
onMounted(() => { if (props.identity) void subagentsCache.get().catch(() => {}) })
</script>
