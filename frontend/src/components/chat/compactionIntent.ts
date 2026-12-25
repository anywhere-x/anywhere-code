import type { MessageItem } from "../../api";

/** Only the server declaration gives a message compaction semantics. */
export function isCompactionRequest(message: Pick<MessageItem, "compactionIntent"> | undefined): boolean {
  return message?.compactionIntent === true;
}
