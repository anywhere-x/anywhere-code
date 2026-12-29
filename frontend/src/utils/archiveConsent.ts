import { ApiError } from "../api";
import { t } from "../composables/useLocale";
import { archiveBlockedDetails } from "./batchResults";

/** What the archive flow needs from its caller: the two requests and the one question to the user. */
export interface ArchiveConsentDependencies {
  /** The archive request as first sent: it only checks the engine's preconditions (SK-07). */
  check: () => Promise<unknown>;
  /** The same archive with the user's confirmed wind-down (AR-15). Sent only after `confirm` answered true. */
  force: () => Promise<unknown>;
  /** Tells the user the session still has work and asks whether to stop it and archive. Resolves true only on an explicit confirmation. */
  confirm: (blocked: { activity: "idle" | "running"; pending_block_count: number; queued_input_count: number }) => Promise<boolean>;
  /** True while the caller's scope (account, view, selection) is still the one the archive was started from. */
  alive: () => boolean;
}

/**
 * Archive a session with the user's consent for whatever is still running in it.
 *
 * The first request only checks. When the engine refuses because the session still has work, the
 * user is asked once whether to stop it; only an explicit confirmation sends the wind-down request.
 * Every other outcome is returned to the caller untouched: a refusal that is not the engine's own
 * `ARCHIVE_BLOCKED` statement is thrown as it was, and a declined or vanished prompt archives nothing.
 */
export async function archiveWithConsent(deps: ArchiveConsentDependencies): Promise<{ outcome: "archived"; result: unknown } | { outcome: "declined" }> {
  try {
    return { outcome: "archived", result: await deps.check() };
  } catch (error) {
    const details = error instanceof ApiError ? archiveBlockedDetails(error) : undefined;
    if (!details) throw error;
    if (!deps.alive() || !await deps.confirm(details)) return { outcome: "declined" };
    if (!deps.alive()) return { outcome: "declined" };
    return { outcome: "archived", result: await deps.force() };
  }
}

/** The one question the archive flow asks when the engine reports the session still has work. */
export function archiveBlockedMessage(details: { activity: "idle" | "running"; pending_block_count: number; queued_input_count: number }): string {
  const parts: string[] = [];
  if (details.activity === "running") parts.push(t("sidebar.archiveBlocked.running"));
  if (details.pending_block_count > 0) parts.push(t("sidebar.archiveBlocked.waiting", { n: details.pending_block_count }));
  if (details.queued_input_count > 0) parts.push(t("sidebar.archiveBlocked.queued", { n: details.queued_input_count }));
  return t("sidebar.archiveBlockedMessage", { work: parts.join(t("sidebar.archiveBlocked.joiner")) || t("sidebar.archiveBlocked.running") });
}
