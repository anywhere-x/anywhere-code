import type { MessageItem } from "../../api";
import { userMessageToEditorText, type UserMessageView } from "./messageView";

export { isCompactionRequest } from "./compactionIntent";

/** A compaction card renders the instruction as provided by the producer. */
export function compactionRequestView(message: MessageItem): UserMessageView {
  const markdown = userMessageToEditorText({ ...message, compactionIntent: false });
  return { commands: [], markdown, body: markdown ? [{ kind: "text", text: markdown }] : [] };
}
