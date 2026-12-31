import type { ConversationEntry } from "@anywhere-x/conversation-data";
import type { TimelineNode } from "@anywhere-x/conversation-skeleton";
import type { LiveDocument } from "@anywhere-x/engine-sdk";
import { classic } from "@anywhere-x/conversation-skeleton/classic";
import { cardKindOf as cardKindOfRegistry } from "../components/chat/toolcards/registry";
import { anywhereOperation, anywhereOperationTitle } from "../components/chat/toolcards/anywherePresentation";
import { isQuestionTool } from "../components/chat/questionTool";
import { hasMessage, t } from "../composables/useLocale";
import { fileEditTitle, isFileEditTool } from "../utils/fileActionView";
import { splitPatchEntries } from "./patchEntries";
import { runFileChangeCards } from "./runFileChanges";
import { projectUsage, type UsageTotalsView } from "../services/timeline/usage";
import { withToolProgress } from "./toolProgress";

/** Only product card choices, wording and extra content belong here. */
export interface ChatViewPolicy {
  layout: typeof classic.project;
  cardKindOf(name: string, title: string): string;
  /** The title a call is grouped and listed under in the fold summary. */
  titleOf(name: string, rawTitle: string): string | undefined;
  /** The declared title as its own card row shows it (TL-04: translated once, at projection). */
  rowTitleOf(name: string, rawTitle: string): string | undefined;
  stopReasonOf(kind: string, text: string): string | undefined;
  noticeTitleOf(item: { kind: string; attempt?: unknown; remaining_s?: unknown; name?: string; count?: number }): string | undefined;
}

export function cardKindOf(name: string, _title: string): "builtin" | "tool" {
  // The decision consults the built-in tool card registry uniformly: each of the 22 built-in tools has a custom card
  // ("builtin"), and MCP/unknown tools use the generic card ("tool"). This file keeps no list of its own.
  return cardKindOfRegistry(name);
}


export const chatViewPolicy: ChatViewPolicy = {
  layout: classic.project,
  cardKindOf,
  /**
   * TL-04: translate the engine-declared title once, at projection. A file edit call is titled by
   * the one kind of work it is (a patch mixes create/edit/delete/move across its rows), so the
   * fold summary never splits it into several categories.
   */
  titleOf: (name, rawTitle) => isFileEditTool(name)
    ? fileEditTitle()
    : (rawTitle && hasMessage(rawTitle) ? t(rawTitle) : undefined),
  rowTitleOf: (name, rawTitle) => (rawTitle && hasMessage(rawTitle) ? t(rawTitle) : undefined),
  /** Localized display data also invalidates existing run footers when the locale changes. */
  stopReasonOf: (kind, text) => {
    const key = `view.renderers.stopReason.${kind}`;
    return hasMessage(key) ? t(key) : text || undefined;
  },
  noticeTitleOf(item) {
    switch (item.kind) {
      case "model_retry_wait": return t("view.timelinePolicy.retryWaiting", {
        attempt: (typeof item.attempt === "number" ? item.attempt : 0) + 1,
        seconds: typeof item.remaining_s === "number" ? item.remaining_s : 0,
      });
      case "mcp_prepare": return item.count !== undefined || !item.name
        ? t("view.timelinePolicy.mcpInitializing", { n: item.count ?? 1 })
        : t("view.timelinePolicy.mcpConnecting", { name: item.name });
      case "compaction": return t("view.timelinePolicy.compacting");
    }
  },
};

/**
 * `live` is the agent's live document of this same snapshot (SV-13). It is optional only for callers that project
 * committed entries alone (tests, read-only views): the session projection always passes it, so tool progress is
 * reduced on the one exit every card fact goes through.
 */
export function projectChat(entries: readonly ConversationEntry[], policy: ChatViewPolicy, live?: LiveDocument,
  usageByKey?: ReadonlyMap<string, UsageTotalsView>): TimelineNode[] {
  // A multi-file patch becomes one item per file before layout, so the ordinary fold rules treat
  // its files as the separate calls they read as. Facts that belong to the whole call — the run's
  // file summary above all — still read the call as it was, once.
  const items = withToolProgress(splitPatchEntries(entries), live).map(entry => {
    if (entry.kind !== "toolCall") return entry;
    const title = anywhereOperationTitle(String(entry.name), entry.arguments);
    return title ? { ...entry, title } : entry;
  });
  const standalone = new Set<string>();
  for (const entry of items) {
    if (entry.kind !== "toolCall") continue;
    const name = String(entry.name);
    if (anywhereOperation(name, entry.arguments)?.command === "ask_user_question" || isQuestionTool(name)) standalone.add(entry.key);
  }
  const nodes = policy.layout(items, { standalone, footers: runFileChangeCards(entries) });
  return nodes.map(node => {
    if (node.kind === "toolCall") {
      const name = String(node.name);
      const raw = typeof node.title === "string" ? node.title : "";
      const title = policy.titleOf(name, raw) ?? raw;
      const declaredTitle = policy.rowTitleOf(name, raw);
      // A category title replaces the declared one for grouping; the row still reads the declared one.
      return { ...node, cardKind: policy.cardKindOf(name, raw), ...(title ? { title } : {}),
        ...(declaredTitle !== undefined ? { declaredTitle } : {}) };
    }
    if (node.kind === "run") {
      const reason = node.stopReason as { kind: string; text: string } | undefined;
      const usage = usageByKey?.get(node.key) ?? projectUsage(node.usage);
      return { ...node,
        ...(usage ? { usage } : {}),
        ...(reason ? { stopReason: { ...reason, label: policy.stopReasonOf(reason.kind, reason.text) ?? reason.text } } : {}),
      };
    }
    if (node.kind === "notice" && node.transient) {
      return { ...node, title: policy.noticeTitleOf({
        kind: String(node.noticeKind), attempt: node.attempt, remaining_s: node.remainingS,
        name: node.sourceName as string | undefined, count: node.sourceCount as number | undefined,
      }) };
    }
    return node;
  });
}
