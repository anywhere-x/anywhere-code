import { htmlActionText, readHtmlAction, type HtmlAction } from "../../../backend/src/services/html-action";
import { visibleProductMessage } from "../../../backend/src/services/app-message";
import type { AnywhereMessageSource } from "../../../contracts/product-tools";
import type { AnswerItem, NoticeItem, ThinkingItem, UserMessageItem } from "./items";
/**
 * **View models** for each entry category: compiling a semantic entry into "what this cell should show".
 *
 * Why this layer exists on its own: components must stay thin and independently testable. Decisions like "which
 * sections to show given the state, and what the copy says" move out of the .vue files and become pure functions — so
 * they can be asserted without a DOM or Vue, and several components (a tool card in the timeline and inside a fold
 * group, for instance) share the same decision.
 *
 * This layer makes **no styling decisions at all**: it answers "what to show", never "what it looks like".
 */

import { resolveText, type TextSource } from "./entryContract";
import type { TimelineNode } from "@anywhere-x/conversation-skeleton";
import { hasMessage, t } from "../composables/useLocale";

/** Current user message: body and attachment references (attachments are in the engine's flat shape; triage happens in the render layer). */
export interface UserMessageView {
  text: TextSource;
  source?: Pick<AnywhereMessageSource, "kind" | "session_id">;
  htmlReply?: HtmlAction;
  attachments: Array<Record<string, unknown>>;
}

export function userMessageView(entry: UserMessageItem): UserMessageView {
  const text = resolveText(entry);
  const attachments = (entry.attachments ?? []) as Array<Record<string, unknown>>;
  const htmlReply = readHtmlAction(entry.metadata?.anywhere_html);
  if (htmlReply) return { text: { ...text, text: htmlActionText(htmlReply) }, attachments, htmlReply };
  const envelope = visibleProductMessage(text.text, entry.metadata);
  return envelope ? { text: { ...text, text: envelope.text }, source: envelope.source, attachments } : { text, attachments };
}

/**
 * Answer: body + whether still streaming + engine-declared timings.
 *
 * The card carries no stop copy: the call-level `stopped_by` the engine declares and the run-level
 * `stop_reason` are stated once, in the run footer (see `runStopNote`), so an interrupted round does
 * not append the same fact under the answer as well.
 */
export interface AnswerView {
  text: TextSource;
  /** Thinking duration (ms): taken from the engine-declared `first_token_ms` and `text_first_ms`. */
  thinkingMs: number | null;
}

export function answerView(entry: AnswerItem): AnswerView {
  const timing = entry.timing;
  const thinkingMs =
    typeof timing?.firstTokenMs === "number" && typeof timing?.textFirstMs === "number"
      ? Math.max(0, timing.textFirstMs - timing.firstTokenMs)
      : null;
  return { text: resolveText(entry), thinkingMs };
}

/** Thinking keeps its duration and content; the run footer owns the visible stop status. */
export interface ThinkingView {
  text: TextSource;
  durationMs: number | null;
  drafting?: true;
}

export function thinkingView(entry: ThinkingItem): ThinkingView {
  return {
    text: resolveText(entry),
    durationMs: typeof entry.durationMs === "number" ? entry.durationMs : null,
    drafting: entry.drafting,
  };
}

/** Reminder (compaction, system notice…): carries only the category and two short strings.
 *  Compaction cards additionally keep the engine-declared facts structured (outcome / trigger /
 *  summary) so the card component can lay them out itself instead of parsing detail back apart. */
export interface NoticeView {
  noticeKind: string;
  sourceAgentId?: string;
  title: string;
  detail: string;
  outcome?: string;
  summary?: string;
  compactionReason?: string;
  archiveUri?: string;
  failedSources?: { name: string; reason: string }[];
}

export function compactionNoticeTitle(outcome: string, _reason?: string): string {
  if (outcome === "skipped") return t("view.notice.compactionSkipped");
  if (outcome === "completed") return t("view.notice.compactionCompleted");
  if (outcome === "failed") return t("view.notice.compactionFailed");
  if (outcome === "interrupted") return t("view.notice.compactionInterrupted");
  return t("view.notice.compaction");
}

export function noticeView(entry: NoticeItem): NoticeView {
  if (entry.noticeKind === "mcp_source_warning" && entry.failedSources?.length) {
    const failedSources = entry.failedSources.map(({ name, reason }) => {
      const key = `view.notice.mcpReason.${reason}`;
      return { name, reason: hasMessage(key) ? t(key) : t("view.notice.mcpReason.unknown", { code: reason }) };
    });
    return {
      noticeKind: entry.noticeKind,
      title: t("view.notice.mcpSourcesUnavailable"),
      detail: "",
      failedSources,
    };
  }
  if (entry.noticeKind === "compaction" && !entry.transient) {
    const outcome = typeof entry.outcome === "string" ? entry.outcome : "";
    const compactionReason = outcome === "skipped" ? entry.detail : undefined;
    const summary = typeof entry.summary === "string" ? entry.summary : "";
    return {
      noticeKind: entry.noticeKind,
      title: compactionNoticeTitle(outcome, compactionReason),
      outcome,
      compactionReason,
      summary,
      archiveUri: entry.archiveUri,
      detail: [
        outcome && !["completed", "failed", "interrupted", "skipped"].includes(outcome) ? t("view.notice.outcome", { outcome }) : "",
        summary,
      ].filter(Boolean).join("\n"),
    };
  }
  return {
    noticeKind: entry.noticeKind,
    ...(entry.sourceAgentId ? { sourceAgentId: entry.sourceAgentId } : {}),
    title: entry.title ?? "",
    detail: entry.detail ?? "",
  };
}

/** Unrecognized entry: **never silently dropped** — shown as "there is an unrecognized entry", with its raw kind attached. */
export interface UnknownView {
  kind: string;
  note: string;
}

export function unknownView(entry: TimelineNode): UnknownView {
  return {
    kind: (entry as { kind: string }).kind,
    note: t("view.unknownEntry.note"),
  };
}
