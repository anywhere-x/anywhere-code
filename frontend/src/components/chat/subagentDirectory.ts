import type { InjectionKey, Ref } from "vue";
import { defaultAgentAvatar } from "../../utils/agentAvatar";
import { subagentAvatarIdentity, type SubagentDisplayDefinition } from "../../utils/subagentDisplay";

/** Resolve the actual session agent first; display labels never identify a sibling agent. */
export function subagentInlineIdentity(
  agentId: string,
  directory: readonly SubagentDirectoryEntry[] = [],
  catalog: readonly SubagentDisplayDefinition[] = [],
) {
  const recipient = agentId ? directory.find(item => item.agentId === agentId) : undefined;
  const name = recipient?.name?.trim() || "";
  const label = recipient?.label?.trim() || "";
  // The subagent's own name (BL-30) is the display name when the engine sent one; it is never localized.
  const ownName = recipient?.ownName?.trim() || "";
  // A known definition name must not fall through to an unrelated same-label resource.
  const definitions = name
    ? catalog.filter(item => item.state_key === name || item.name === name)
    : label ? catalog.filter(item => item.label === label) : [];
  const definition = definitions.length === 1 ? definitions[0] : undefined;
  // Same rule as the list, the detail header and the dispatch card: only a name the model chose re-keys the avatar.
  const identity = subagentAvatarIdentity(name, definition, label, ownName);
  // Every avatar is a hash of an identity. A model-chosen name keys its own; otherwise the definition's
  // name keys it, so all unnamed subagents of one definition share a look.
  const avatar = defaultAgentAvatar(identity === ownName && ownName ? ownName : definition?.name ?? agentId);
  return { label: ownName || label || name || agentId, avatar };
}

/** Identity from this session's complete subagent snapshot, including idle and finished agents. */
export interface SubagentDirectoryEntry {
  agentId: string;
  label?: string | null;
  lastTitle?: string | null;
  name?: string | null;
  /** The subagent's own name as dispatched (engine BL-30); null when the engine sent none. Not the definition name. */
  ownName?: string | null;
}

export type SubagentDirectoryRef = Readonly<Ref<readonly SubagentDirectoryEntry[]>>;

/** The timeline passes its existing snapshot ref across standalone tool-card mount roots. */
export const SUBAGENT_DIRECTORY_KEY: InjectionKey<SubagentDirectoryRef | null> = Symbol("subagent-directory");
