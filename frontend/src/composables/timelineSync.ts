import type { LiveDocument, TimelineItem } from "@anywhere-x/engine-sdk";
import { TimelineSync as ConversationSync, type PendingInboxRow, type TimelineReadOrigin } from "@anywhere-x/conversation-data";
import type { ConversationStore } from "@anywhere-x/conversation-skeleton";
import { projectUsage, type UsageTotalsView } from "../services/timeline/usage";
import { projectChat, type ChatViewPolicy } from "../view/timelinePolicy";

/** Bind the chosen style and the product renderers to a single snapshot exit. */
export class TimelineSync extends ConversationSync {
  /**
   * The agent's live document of the latest snapshot. The base class folds it into the entries itself and hands
   * only those to the publish callback (on every projection, including a locale re-projection), so it is kept
   * here for the one reduction that still needs the document: tool progress (SV-13).
   */
  private liveDocument: LiveDocument | undefined;

  // Keep the terminal facts across locale changes and live frames. Older releases of
  // conversation-data omit usage when turning the run payload into a layout entry.
  private committed?: TimelineItem[];
  private readonly usage = new Map<string, UsageTotalsView>();

  constructor(readonly store: ConversationStore, policy: ChatViewPolicy) {
    super((entries, origin) => store.reconcile(projectChat(entries, policy, this.liveDocument, this.usage), {
      presentation: origin.kind === "incremental" ? "live" : "restore",
    }));
  }

  override setSessionState(
    entries: TimelineItem[], live: LiveDocument, inbox: readonly PendingInboxRow[],
    completeRunIds: ReadonlySet<string>, origin: TimelineReadOrigin,
  ): void {
    if (this.committed !== entries) {
      this.committed = entries;
      this.usage.clear();
      for (const entry of entries) {
        if (entry.kind !== "run" || !entry.payload.outcome) continue;
        const usage = projectUsage(entry.payload.usage);
        if (usage) this.usage.set(entry.entry_key, usage);
      }
    }
    this.liveDocument = live;
    super.setSessionState(entries, live, inbox, completeRunIds, origin);
  }

  /** A cleared table has no live document either; nothing may repaint a stale percentage afterwards. */
  override reset(): void {
    this.committed = undefined;
    this.usage.clear();
    this.liveDocument = undefined;
    super.reset();
  }
}
