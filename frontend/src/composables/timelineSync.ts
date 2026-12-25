import { TimelineSync as ConversationSync } from "@anywhere-x/conversation-data";
import type { ConversationStore } from "@anywhere-x/conversation-skeleton";
import { projectChat, type ChatViewPolicy } from "../view/timelinePolicy";

/** Bind the chosen style and the product renderers to a single snapshot exit. */
export class TimelineSync extends ConversationSync {
  constructor(readonly store: ConversationStore, policy: ChatViewPolicy) {
    super((entries, origin) => store.reconcile(projectChat(entries, policy), {
      presentation: origin.kind === "incremental" ? "live" : "restore",
    }));
  }
}
