import { mergeComposerDraftState, type ComposerDraftState } from "./useComposerDrafts";

/** One pending read owns only snapshots from its original page. Navigation never reads a new composer. */
export function createComposerRestoreCheckpoint(
  save: (state: ComposerDraftState) => Promise<boolean>,
  prepare: (state: ComposerDraftState) => Promise<ComposerDraftState> = async state => state,
) {
  let captured: Promise<ComposerDraftState> | null = null;
  return {
    capture(state: ComposerDraftState) {
      const snapshot = JSON.parse(JSON.stringify(state)) as ComposerDraftState;
      captured = prepare(snapshot);
      void captured.catch(() => undefined);
    },
    async finish(stored: ComposerDraftState | null): Promise<boolean> {
      if (!captured) return true;
      const pending = captured;
      captured = null;
      try {
        const snapshot = await pending;
        return save(stored ? mergeComposerDraftState(stored, snapshot) : snapshot);
      } catch { return false; }
    },
  };
}
