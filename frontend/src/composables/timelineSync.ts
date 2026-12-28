import type { LiveDocument, TimelineItem } from "@anywhere-x/engine-sdk";
import { TimelineSync as ConversationSync, type PendingInboxRow, type TimelineReadOrigin } from "@anywhere-x/conversation-data";
import type { ConversationStore } from "@anywhere-x/conversation-skeleton";
import { projectChat, type ChatViewPolicy } from "../view/timelinePolicy";

/** Bind the chosen style and the product renderers to a single snapshot exit. */
export class TimelineSync extends ConversationSync {
  /**
   * The agent's live document of the latest snapshot. The base class folds it into the entries itself and hands
   * only those to the publish callback (on every projection, including a locale re-projection), so it is kept
   * here for the one reduction that still needs the document: tool progress (SV-13).
   */
  private liveDocument: LiveDocument | undefined;

  constructor(readonly store: ConversationStore, policy: ChatViewPolicy) {
    super((entries, origin) => store.reconcile(projectChat(entries, policy, this.liveDocument), {
      presentation: origin.kind === "incremental" ? "live" : "restore",
    }));
  }

  override setSessionState(
    entries: TimelineItem[], live: LiveDocument, inbox: readonly PendingInboxRow[],
    completeRunIds: ReadonlySet<string>, origin: TimelineReadOrigin,
  ): void {
    this.liveDocument = live;
    super.setSessionState(entries, live, inbox, completeRunIds, origin);
  }

  /** A cleared table has no live document either; nothing may repaint a stale percentage afterwards. */
  override reset(): void {
    this.liveDocument = undefined;
    super.reset();
  }
}
