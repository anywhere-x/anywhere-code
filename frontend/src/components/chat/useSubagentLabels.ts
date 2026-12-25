import { computed, inject, onMounted, watch } from "vue";
import { subagentsCache } from "../../caches/resources";
import { subagentDefinitionDisplay } from "../../utils/subagentDisplay";
import { INHERITED_SUBAGENT_CONTEXT_KEY, inheritedSubagentFor } from "./inheritedSubagentContext";
import { SUBAGENT_DIRECTORY_KEY, type SubagentDirectoryEntry } from "./subagentDirectory";

/** Display session identities using the same catalog translations as the dispatch and send cards. */
export function useSubagentLabels(
  agentIds: () => readonly string[],
  fallbackDirectory?: () => readonly SubagentDirectoryEntry[] | undefined,
  recordedParticipants?: () => readonly { id: string; name?: string; label?: string }[],
) {
  const directory = inject(SUBAGENT_DIRECTORY_KEY, null);
  const history = inject(INHERITED_SUBAGENT_CONTEXT_KEY, null);
  const identities = computed(() => {
    const current = directory?.value ?? fallbackDirectory?.() ?? [];
    const recorded = new Map(recordedParticipants?.().map(participant => [participant.id, participant]));
    return agentIds().map(id => {
      const inherited = inheritedSubagentFor(id, history?.references.value ?? [], history?.current.value ?? current);
      if (inherited) return { id, name: inherited.name, label: "", inherited: true };
      const agent = current.find(item => item.agentId === id);
      const fallback = recorded.get(id);
      const name = agent?.name?.trim() || fallback?.name || "";
      const label = agent?.label?.trim() || (fallback?.name === name ? fallback?.label : undefined) || "";
      return { id, name, label, ownName: agent?.ownName ?? null, inherited: false };
    });
  });

  onMounted(() => watch([identities, subagentsCache.items], ([agents, catalog]) => {
    const needsCatalog = agents.some(({ name }) => name && !catalog.some(item => item.state_key === name || item.name === name));
    if (needsCatalog) void subagentsCache.get().catch(() => {});
  }, { immediate: true }));

  return computed(() => identities.value.map(({ id, name, label, ownName, inherited }) => {
    // Two different names, declared separately so callers pick the one their surface shows.
    // `definitionLabel` names the definition (a group of subagents, a settings row);
    // `label` names this subagent: its own name when the model gave it one, else the definition.
    const definitionLabel = name
      ? subagentDefinitionDisplay(name, subagentsCache.items.value, label, { preferRecordedLabel: !inherited }).label
      : label || "";
    return {
      id,
      name,
      known: Boolean(name || label),
      definitionLabel,
      // A row without a definition name still has its own name when the engine sent one.
      label: name
        ? subagentDefinitionDisplay(name, subagentsCache.items.value, label, { preferRecordedLabel: !inherited, ownName }).label
        : ownName?.trim() || label || id,
    };
  }));
}
