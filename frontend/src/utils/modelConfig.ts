import { hasMessage, t } from '../composables/useLocale'
/** Selection and display over saved model names; no global model-name rules. */
export interface ThinkingOption { value: string; label: string }
/** Validate an existing binding without replacing a missing or deleted tier. */
export function clampThinkingToOptions(
  options: ThinkingOption[],
  candidate: string,
): string {
  if (candidate === "") return "";
  if (options.some((option) => option.value === candidate)) return candidate;
  return "";
}

/** A new model choice keeps a compatible preference or starts at the first declared tier. */
export function thinkingForModelPick(options: ThinkingOption[], candidate: string): string {
  return clampThinkingToOptions(options, candidate) || options[0]?.value || "";
}

/** Translation is only a view of a declared name, never a replacement identity. */
export function thinkingNameLabel(name: string): string {
  const key = `chat.model.effort.${name}`
  return hasMessage(key) ? t(key) : name
}
