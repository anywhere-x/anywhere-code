import type { Extension } from "@codemirror/state";

export type EditorLanguageLoadState = "idle" | "loading" | "ready" | "reload-required";

/** Syntax loading never owns the document, selection, history, theme or readonly state.
 * Only the newest live request may reconfigure syntax or publish a failure. A native
 * ESM failure may stay cached for the document: keep editing plain text and offer an
 * explicit, confirmed application reload instead of promising a focus retry.
 */
export function createEditorLanguageController(
  load: (language: string) => Promise<Extension>,
  apply: (extension: Extension) => void,
  onState: (state: EditorLanguageLoadState) => void = () => {},
) {
  let generation = 0;
  let disposed = false;
  let state: EditorLanguageLoadState = "idle";
  const publish = (next: EditorLanguageLoadState) => { state = next; onState(next); };
  async function select(next: string): Promise<void> {
    if (disposed) return;
    const current = ++generation;
    publish("loading");
    apply([]);
    let extension: Extension;
    try {
      extension = await load(next);
    } catch {
      if (!disposed && current === generation) publish("reload-required");
      return;
    }
    if (!disposed && current === generation) {
      apply(extension);
      publish("ready");
    }
  }
  return {
    select,
    get state() { return state; },
    dispose() { disposed = true; generation++; },
  };
}
