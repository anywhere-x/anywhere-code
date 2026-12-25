import { t } from "../composables/useLocale";
import { defaultAgentAvatar } from "./agentAvatar";

export interface SubagentDisplayDefinition {
  state_key?: string;
  name: string;
  label?: string | null;
  source?: string;
}
const BUILTIN_LABEL_KEYS = new Map([
  ["builtin/worker", "chat.subagent.builtin.worker"],
]);

// Retired definitions still occur by name in saved chat history.
const HISTORICAL_LABEL_KEYS = new Map([
  ["explore", "chat.subagent.builtin.explore"],
  ["generalPurpose", "chat.subagent.builtin.generalPurpose"],
  ["code-reviewer", "chat.subagent.builtin.codeReviewer"],
]);

function builtinLabelKey(definition: SubagentDisplayDefinition): string | undefined {
  if (definition.source !== "builtin") return undefined;
  return BUILTIN_LABEL_KEYS.get(definition.state_key ?? "") ?? HISTORICAL_LABEL_KEYS.get(definition.name);
}

export function subagentDefinitionLabel(definition: SubagentDisplayDefinition): string {
  const key = builtinLabelKey(definition);
  return key ? t(key) : definition.label?.trim() || definition.name;
}

export interface SubagentDefinitionDisplayOptions {
  preferRecordedLabel?: boolean;
  /**
   * The subagent's own name, declared by the dispatch and fixed with its creation fact
   * (engine BL-30, read-surface field `agent_name`). Display only, shown verbatim and
   * never localized: it is model-written text, not a product resource. Distinct from the
   * product's own `agent_name` / `agentName`, which is the *definition* (template) name.
   *
   * When the dispatch declared no name the engine fills this with the template's display
   * name (its `label`, else its definition `name`), so a filled value equal to the template's
   * display name carries no new information and the avatar keeps its definition identity.
   */
  ownName?: string | null;
}

/**
 * The name the engine fills in when a dispatch declares none: the definition's display name
 * (its `label`, else its definition `name`). `fallbackLabel` is the display name the engine
 * sent on the same directory row, used only while the catalogue has not resolved the definition.
 */
function templateDisplayName(definition: SubagentDisplayDefinition | undefined, fallbackLabel: string, name: string): string {
  return definition?.label?.trim() || fallbackLabel.trim() || definition?.name || name;
}

/**
 * The identity a subagent's avatar is keyed by.
 *
 * Only a name the model actually chose re-keys the avatar. The engine stores a declared name and a
 * name it filled from the template's display name in the same field (`agent_name`), so the two are told
 * apart by comparison with the template's display name; a filled one would otherwise give every unnamed
 * subagent of one definition a hash of its own instead of sharing the definition's look.
 *
 * Known limit, accepted as the conservative reading: the engine does not declare whether a name was
 * declared or filled. After a definition's `label` is edited, a subagent dispatched unnamed before the edit
 * keeps its fixed (old) display name, which no longer equals the current label and is therefore keyed as its
 * own name. Only its avatar changes; the displayed name stays correct. Resolving this needs an explicit
 * engine field and is not inferred here.
 */
export function subagentAvatarIdentity(
  definitionName: string,
  definition: SubagentDisplayDefinition | undefined,
  fallbackLabel: string,
  ownName: string | null | undefined,
): string {
  const declared = ownName?.trim() || "";
  const definitionIdentity = definition?.state_key || definition?.name || definitionName;
  return declared && declared !== templateDisplayName(definition, fallbackLabel, definitionName)
    ? declared
    : definitionIdentity;
}

/** Display only: exact resource identity, never a label match, and no filtering of disabled definitions. */
export function subagentDefinitionDisplay(
  name: string,
  catalog: readonly SubagentDisplayDefinition[] = [],
  fallbackLabel = "",
  { preferRecordedLabel = false, ownName = null }: SubagentDefinitionDisplayOptions = {},
) {
  const keyed = catalog.filter(item => item.state_key === name);
  const matches = keyed.length ? keyed : catalog.filter(item => item.name === name);
  const definition = matches.length === 1 ? matches[0] : undefined;
  const key = definition ? builtinLabelKey(definition) : matches.length === 0 ? HISTORICAL_LABEL_KEYS.get(name) : undefined;
  const recordedLabel = fallbackLabel.trim();
  const definitionLabel = definition?.label?.trim();
  const fallback = preferRecordedLabel ? recordedLabel || definitionLabel : definitionLabel || recordedLabel;
  const declared = ownName?.trim() || "";
  const avatarIdentity = subagentAvatarIdentity(name, definition, recordedLabel, declared);
  const ownIdentity = declared && avatarIdentity === declared ? declared : "";
  return {
    label: declared || (key ? t(key) : fallback || name),
    avatar: ownIdentity
      ? defaultAgentAvatar(ownIdentity)
      : definition ? defaultAgentAvatar(definition.name) : defaultAgentAvatar(name),
  };
}
