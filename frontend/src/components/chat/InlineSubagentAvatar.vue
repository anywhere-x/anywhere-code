<template>
  <AgentAvatar class="inline-subagent-avatar" :avatar="avatar" :size="compact ? 16 : 18" :animated="false" fit="avatar" />
</template>

<script setup lang="ts">
import { computed, inject } from "vue";
import AgentAvatar from "../common/AgentAvatar.vue";
import { subagentsCache } from "../../caches/resources";
import { SUBAGENT_DIRECTORY_KEY, subagentInlineIdentity } from "./subagentDirectory";
import { INHERITED_SUBAGENT_CONTEXT_KEY, inheritedSubagentFor } from "./inheritedSubagentContext";
import { subagentDefinitionDisplay } from "../../utils/subagentDisplay";

const props = defineProps<{ agentId: string; compact?: boolean }>();
const directory = inject(SUBAGENT_DIRECTORY_KEY, null);
// The shared catalogue is read-only here. Explicit config and no identity avoid AgentAvatar's fetch.
const history = inject(INHERITED_SUBAGENT_CONTEXT_KEY, null);
const avatar = computed(() => {
  const inherited = inheritedSubagentFor(props.agentId, history?.references.value ?? [], history?.current.value ?? directory?.value ?? []);
  return inherited ? subagentDefinitionDisplay(inherited.name, subagentsCache.items.value).avatar
    : subagentInlineIdentity(props.agentId, directory?.value, subagentsCache.items.value).avatar;
});
</script>

<style scoped>
.inline-subagent-avatar {
  flex: none;
  vertical-align: middle;
}
</style>
