/**
 * Business text view: both the content and the streaming marker come from the same node snapshot of the adapter
 * layer.
 */
export interface TextSource {
  text: string;
  /** true = this text is still growing (the host shows a cursor / fade from it). */
  streaming: boolean;
}

/**
 * Text source: **exactly one** (`entry.text`).
 *
 * Live and finalized entries are projected onto this one by the adapter layer, and `streaming` is a marker in the
 * data too — there are no longer two sources ("body vs typewriter") and components need not decide which one wins.
 */
export function resolveText(entry: { text?: string; streaming?: boolean }): TextSource {
  return { text: entry.text ?? "", streaming: entry.streaming === true };
}
