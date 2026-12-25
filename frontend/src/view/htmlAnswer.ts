import { readHtmlAction, type HtmlAction } from "../../../backend/src/services/html-action";
import type { TimelineNode } from "@anywhere-x/conversation-skeleton";

export type HtmlInfo = { status: "changed" | "open" | "skipped" | "unavailable" | "sending" } | { status: "answered"; data: HtmlAction["data"] };
export interface HtmlAnswers {
  info(answerId: string, block: number, fileSha256?: string): HtmlInfo;
  submit(action: HtmlAction): Promise<void>;
}

/** Match only the first subsequent user input. Never pass a user's free-text reply to a frame. */
export function htmlAnswerInfo(nodes: readonly TimelineNode[], answerId: string, block: number, fileSha256?: string): HtmlInfo {
  const start = nodes.findIndex(node => node.kind === "answer" && node.key === answerId && !node.streaming);
  if (start < 0) return { status: "unavailable" };
  for (let i = start + 1; i < nodes.length; i++) {
    const node = nodes[i]!;
    if (node.kind !== "userMessage") continue;
    const action = readHtmlAction((node.metadata as Record<string, unknown> | undefined)?.anywhere_html);
    if (action?.answer_id !== answerId || action.block !== block || !!action.file_sha256 !== !!fileSha256) {
      return { status: "skipped" };
    }
    return action.file_sha256 === fileSha256 ? { status: "answered", data: action.data } : { status: "changed" };
  }
  return { status: "open" };
}
