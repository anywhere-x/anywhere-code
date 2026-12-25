import type { TimelineNode } from "@anywhere-x/conversation-skeleton";
import type { RunItem, UserMessageItem } from "../../view/items";

export interface RunNavigationItem {
  key: string;
  targetKey: string;
  title: string;
  question: string;
  response: string;
  startedAt?: number;
  endedAt?: number;
  triggerKind?: string;
  stopReason?: string;
  status: "running" | "completed" | "failed" | "interrupted";
}

/** One marker per authoritative run, including runs without a user-message trigger. */
export function runNavigationItems(nodes: readonly TimelineNode[]): RunNavigationItem[] {
  const inputsByEntry = new Map<string, UserMessageItem>();
  const answers = new Map<string, string>();
  for (const node of nodes) {
    if (node.kind === "userMessage" && node.unread !== true) {
      inputsByEntry.set(node.key, node as UserMessageItem);
    }
    // Only the pinned final answer is a result; intermediate commentary is not a substitute.
    if (node.kind === "answer" && node.pin && node.runKey && typeof node.text === "string") {
      answers.set(node.runKey, node.text);
    }
  }
  return nodes.filter((node): node is RunItem => node.kind === "run").map((run) => {
    const input = run.triggerEntryKey ? inputsByEntry.get(run.triggerEntryKey) : undefined;
    const question = input?.text?.trim() || "";
    return {
      key: run.key,
      targetKey: input?.key ?? run.key,
      title: (question || run.title || "").replace(/\s+/g, " ").trim(),
      question,
      response: answers.get(run.runId) ?? "",
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      triggerKind: run.trigger?.kind,
      stopReason: run.stopReason?.text,
      status: run.terminal === false ? "running" : run.outcome === "failed" ? "failed" : run.outcome === "interrupted" ? "interrupted" : "completed",
    };
  });
}
