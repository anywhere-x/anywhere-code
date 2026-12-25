import { watch, type InjectionKey, type Ref } from "vue";
import { subagentsCache } from "../../caches/resources";
import type { InheritedSubagentView } from "../../services/timeline/viewTypes";
import type { SubagentDirectoryEntry } from "./subagentDirectory";

/** Current engine facts always win. A real child id is required; names and task text never identify history. */
export function inheritedSubagentFor(
  agentId: string | undefined,
  inherited: readonly InheritedSubagentView[],
  current: readonly SubagentDirectoryEntry[],
): InheritedSubagentView | null {
  if (!agentId || current.some(row => row.agentId === agentId)) return null;
  const matches = inherited.filter(row => row.agentId === agentId);
  if (matches.length !== 1) return null;
  return matches[0];
}

export interface InheritedSubagentContext {
  references: Readonly<Ref<readonly InheritedSubagentView[]>>;
  current: Readonly<Ref<readonly SubagentDirectoryEntry[]>>;
  open(reference: InheritedSubagentView): void;
}
export function useInheritedSubagentContext(
  references: InheritedSubagentContext["references"],
  current: InheritedSubagentContext["current"],
  open: InheritedSubagentContext["open"],
): InheritedSubagentContext {
  // One owner warms the global definition catalogue. Rows stay read-only and never observe a source session.
  watch(() => references.value.length > 0, present => {
    if (present) void subagentsCache.get().catch(() => {});
  }, { immediate: true });
  return { references, current, open };
}

export const INHERITED_SUBAGENT_CONTEXT_KEY: InjectionKey<InheritedSubagentContext | null> = Symbol("inherited-subagents");
