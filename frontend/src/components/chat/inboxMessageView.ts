/**
 * **View model** of the inbox message card (engine `inbox.message`): compiles one notice entry
 * into "what this card should show".
 *
 * Why a separate layer: the component must stay thin and independently testable — following the
 * existing convention of `entryViews` / `toolCallView`, decisions live in pure functions and the
 * `.vue` only owns DOM and styles.
 * This module contains **no style decisions** and imports no `.vue` file (tests run the TS
 * directly through esbuild, which cannot parse SFCs): icons are typed as a narrow union and
 * resolved by ChatIcon's name table.
 */

import { t } from "../../composables/useLocale";

/**
 * The three delivery kinds recognized in the inbox (engine `payload.kind`).
 *
 * The values must match the `inbox.${kind}` the `@anywhere-x/conversation-data` builds; unrecognized kinds
 * pass through as-is (never dropped), they simply have no localized label.
 */
const KIND_LABEL: Record<string, string> = {
  subagent_result: "chat.inbox.kindSubagentResult",
  subagent_message: "chat.inbox.kindSubagentMessage",
  background_process: "chat.inbox.kindBackgroundProcess",
};

/**
 * Identity icon of the sender, shown alongside the source-specific lead-in.
 *
 * The row no longer spells out localized kind labels ("subagent result" / "background process"):
 * the icon already leads the row, and one more kind label would say the same thing twice while
 * pushing the title to the row end. So the icon itself must tell **who sent it**:
 *
 * - sent by a subagent (**a mid-way report and a final result share one icon**): `agent-inbox` —
 *   the inbox keeps the subagent glyph it has always shown. It is deliberately **not** the
 *   dispatch row's `agent` icon: the dispatch row announces work being handed out, an inbox entry
 *   is a word that already arrived, and a row of notices should stay recognisable at a glance.
 *   The two messages are not told apart by icon: both are words of a subagent, and the difference
 *   is in the title (a mid-way report is one sentence, a final result is that round's task title),
 *   so readers should not have to identify the icon before reading.
 * - outcome of a background process: `process-notification`, the notification glyph for an
 *   arriving process result. Command execution retains ShellCard's `terminal` identity.
 */
type InboxIcon = "agent-inbox" | "process-notification" | "tool";

const KIND_ICON: Record<string, InboxIcon> = {
  subagent_result: "agent-inbox",
  subagent_message: "agent-inbox",
  background_process: "process-notification",
};

/** Unrecognized kinds use the generic tool icon — no semantic guessing (each concrete icon would be read as a definite source). */
const FALLBACK_ICON: InboxIcon = "tool";

/**
 * How the expanded body should be **rendered** (the component picks the element by this).
 *
 * - `markdown`: the body is a subagent's words (prose, lists, tables…) — fed through the shared
 *   MarkdownRenderer.
 * - `shell`: the body is raw terminal output of a background process, not prose — Markdown would
 *   mangle it (whitespace collapse, formatting syntax). The component renders it as plain text in
 *   a `<pre>` styled like ShellCard's result block (dark terminal, monospace, whitespace
 *   preserved). No Markdown pass at all.
 */
export type InboxDetailPresentation = "markdown" | "shell";

const KIND_PRESENTATION: Record<string, InboxDetailPresentation> = {
  subagent_result: "markdown",
  subagent_message: "markdown",
  background_process: "shell",
};

/** Unrecognized kinds read as prose — never guess "terminal" for an unknown source. */
const FALLBACK_PRESENTATION: InboxDetailPresentation = "markdown";

/** Source-specific lead-in; unknown deliveries retain the generic message label. */
export function inboxLead(kind = ""): string {
  switch (kind) {
    case "subagent_result":
      return t("chat.inbox.leadSubagentResult");
    case "subagent_message":
      return t("chat.inbox.leadSubagentMessage");
    case "background_process":
      return t("chat.inbox.leadBackgroundProcess");
    default:
      return t("chat.inbox.lead");
  }
}

/** Data source of the inbox message card: the notice-entry fields the card actually uses. */
export interface InboxMessageSource {
  /** Engine entry category, e.g. `inbox.subagent_result`. */
  noticeKind: string;
  title?: string;
  detail?: string;
}

export interface InboxMessageView {
  /** Raw kind after `inbox.` (`subagent_result`...), or the raw string when unrecognized. */
  kind: string;
  /** Kind label (localized mapping; unrecognized falls back to the raw kind). It never appears on
   * the row — the kind is expressed by the icon; it only serves screen readers and hover hints
   * (`aria-label` / `title`) plus the fallback when there is no title. */
  label: string;
  /** Display title; falls back to the kind label when the engine gives none (for screen readers and hover hints). */
  title: string;
  /** Whether the engine **actually provided** a title. The row uses this to decide whether to draw
   * the "· title" segment — a delivery without a title only has the lead-in and leaves no empty
   * segment. */
  hasTitle: boolean;
  /** Expanded body, verbatim engine text. How it is rendered is decided by `presentation`. */
  detail: string;
  /** Which renderer the expanded body goes to (`markdown` -> MarkdownRenderer, `shell` -> plain terminal <pre>). */
  presentation: InboxDetailPresentation;
  /** Leading identity icon of the row. */
  icon: InboxIcon;
  /** Expandable only when the body is non-empty; a row with an empty body is a static summary (`disabled`, no chevron). */
  canExpand: boolean;
}

/** Whether this notice is an inbox message (the `inbox.` prefix). */
export function isInboxNotice(noticeKind: string): boolean {
  return noticeKind.startsWith("inbox.");
}

/**
 * One notice -> the inbox message card view.
 *
 * Only the `inbox.` prefix is recognized; calling this for a non-inbox entry is meaningless
 * (callers branch with `isInboxNotice` first), but it still degrades by the same rules so wrong
 * data does not throw.
 */
export function inboxMessageView(source: InboxMessageSource): InboxMessageView {
  const noticeKind = source.noticeKind || "";
  const kind = (isInboxNotice(noticeKind) ? noticeKind.slice("inbox.".length) : noticeKind)
    || "message";
  const labelKey = KIND_LABEL[kind];
  const label = labelKey ? t(labelKey) : kind;
  const ownTitle = (source.title || "").trim();
  const presentation = KIND_PRESENTATION[kind] || FALLBACK_PRESENTATION;
  const detail = source.detail ?? "";
  return {
    kind,
    label,
    title: ownTitle || label,
    hasTitle: ownTitle.length > 0,
    detail,
    presentation,
    icon: KIND_ICON[kind] || FALLBACK_ICON,
    canExpand: detail.trim().length > 0,
  };
}
