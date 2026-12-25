/**
 * Display reduction for the workspace git badge and its hover details — "when to show it and what
 * text to show" all lives here.
 *
 * Fetching is in `composables/useWorkspaceGit.ts`, rendering in `ProjectDirectoryGit.vue`; this file
 * is pure functions with no network or component state, so its semantics can be pinned by unit
 * tests.
 */

import type { WorkspaceGitStatus } from "../../api";
import { t } from "../../composables/useLocale";

/** Maximum characters of the badge main text (longer names elide in the middle; the full branch name is in the hover details). */
const LABEL_MAX_CHARS = 22;

export interface WorkspaceGitBadgeView {
  /** Badge main text: the branch name; a detached HEAD shows the short commit id. */
  label: string;
  /** Whether HEAD is detached (both the icon semantics and the text differ). */
  detached: boolean;
  /** Number of uncommitted changes; null = not obtained (timeout/truncated), never faked as 0. */
  changed: number | null;
  ahead: number;
  behind: number;

  /** Hover details: branch name ("detached HEAD" when detached). */
  head: string;
  /** Hover details: full upstream name; empty string when no upstream is set. */
  upstream: string;
  /** Hover details: relation to the upstream; empty string without an upstream (that line is hidden). */
  tracking: string;
  /** Hover details: current short commit id; empty string for an empty repository. */
  commit: string;
  /** Hover details: the changes line. */
  changesLine: string;
  /** Hover details: the repository root. */
  repoRoot: string;
  /** Screen-reader summary (single line): the badge is pure graphics plus short text, so one sentence must say it all. */
  summary: string;
}

/**
 * Badge view; `null` means nothing should appear at all.
 *
 * Shown only when the workspace is **confirmed to be a repository**: neither `not_repo` (a session's
 * standalone workspace) nor `unavailable` (no shell on the device / git not installed / timeout) may
 * occupy that line above the composer — one extra word there and users first have to work out
 * whether it is warning them about something.
 */
export function workspaceGitBadgeView(
  status: WorkspaceGitStatus | null,
): WorkspaceGitBadgeView | null {
  if (!status || status.state !== "repo") return null;

  const detached = status.detached;
  const head = detached ? t("chat.git.detachedHead") : status.branch || t("chat.git.unknownBranch");
  const branch = status.branch || t("chat.git.unknownBranch");
  const label = truncateMiddle(
    detached ? `detached @ ${status.commit || "unknown"}` : lastBranchSegment(branch),
    LABEL_MAX_CHARS,
  );
  const tracking = status.upstream ? trackingText(status.ahead, status.behind) : "";
  const changesLine = changesText(status.changed);

  return {
    label,
    detached,
    changed: status.changed,
    ahead: status.ahead,
    behind: status.behind,
    head,
    upstream: status.upstream,
    tracking,
    commit: status.commit,
    changesLine,
    repoRoot: status.repo_root,
    summary: summaryText({ label, upstream: status.upstream, tracking, changesLine }),
  };
}

/** Gap to the upstream: say "in sync" when both sides are 0, so two zeros do not take a line. */
function trackingText(ahead: number, behind: number): string {
  if (ahead === 0 && behind === 0) return t("chat.git.inSync");
  const parts: string[] = [];
  if (ahead > 0) parts.push(t("chat.git.ahead", { n: ahead }));
  if (behind > 0) parts.push(t("chat.git.behind", { n: behind }));
  return parts.join(" · ");
}

/** Changes line: say it was not obtained rather than writing 0. */
function changesText(changed: number | null): string {
  return changed === null
    ? t("chat.git.changesUnavailable")
    : t("chat.git.uncommitted", { n: changed });
}

function summaryText(parts: {
  label: string;
  upstream: string;
  tracking: string;
  changesLine: string;
}): string {
  const pieces = [`Git ${parts.label}`];
  if (parts.upstream) pieces.push(t("chat.git.upstream", { name: parts.upstream }));
  if (parts.tracking) pieces.push(parts.tracking);
  pieces.push(parts.changesLine);
  return pieces.join(t("chat.git.summarySeparator"));
}

function lastBranchSegment(branch: string): string {
  const value = branch.trim();
  const index = value.lastIndexOf("/");
  return index >= 0 ? value.slice(index + 1) || value : value;
}

/** Middle elision keeps a long final branch segment readable while the hover detail retains the full branch name. */
function truncateMiddle(text: string, maxChars: number): string {
  const value = (text || "").trim();
  if (!value || value.length <= maxChars) return value;
  if (maxChars <= 3) return value.slice(0, maxChars);
  const head = Math.ceil((maxChars - 1) * 0.45);
  const tail = maxChars - 1 - head;
  return `${value.slice(0, head)}…${value.slice(-tail)}`;
}