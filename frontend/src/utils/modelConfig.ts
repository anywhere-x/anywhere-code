import { hasMessage, t } from '../composables/useLocale'
/** Selection and display over saved model names; no global model-name rules. */
export interface ThinkingOption { value: string; label: string }
/** Resolve a tier against the tiers a model declares. A declared tier is kept; anything else — a tier this model
 *  does not have, or any tier at all when the model declares none — resolves to no tier. No tier is picked in its
 *  place: the first tier of a model is its lowest one, and a session that started on it because nothing else was
 *  chosen did damage a capable model would not have done. The selector shows that nothing is chosen and the
 *  composer asks for one before sending. */
export function clampThinkingToOptions(
  options: ThinkingOption[],
  candidate: string,
): string {
  if (candidate === "") return "";
  if (options.some((option) => option.value === candidate)) return candidate;
  return "";
}

/** Translation is only a view of a declared name, never a replacement identity. */
export function thinkingNameLabel(name: string): string {
  const key = `chat.model.effort.${name}`
  return hasMessage(key) ? t(key) : name
}
