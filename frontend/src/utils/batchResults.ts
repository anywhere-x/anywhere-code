/** Only engine-confirmed product mutations may change visible session state. */
import { ApiError, type BatchDeleteFailure } from "../api";
import { t } from "../composables/useLocale";
import type { OfflineRemovalOffer } from "../../../contracts/session-catalog";
import type { SessionResourceCleanupDTO } from "../../../contracts/side-chat";

export interface BatchUpdateFailure extends Partial<OfflineRemovalOffer> { id: string; code: string; message?: string }
export interface BatchUpdateOutcome { updated: string[]; archived: boolean; failed: BatchUpdateFailure[]; resource_cleanup?: SessionResourceCleanupDTO }
export interface BatchDeleteOutcome { deleted: string[]; missing: string[]; failed: BatchDeleteFailure[] }
function invalidResponse(): never {
  throw new ApiError(t("utils.batchResults.invalidResponse"), "INVALID_RESPONSE", false, 200);
}
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : invalidResponse();
}
function ids(value: unknown): string[] {
  if (!Array.isArray(value) || value.some(id => typeof id !== "string" || !id) || new Set(value).size !== value.length) invalidResponse();
  return value as string[];
}
function failures(value: unknown, requireMessage = false): BatchUpdateFailure[] {
  if (!Array.isArray(value)) invalidResponse();
  return value.map(value => {
    const item = record(value);
    if (typeof item.id !== "string" || !item.id || typeof item.code !== "string" || !item.code
      || (requireMessage || item.message !== undefined) && typeof item.message !== "string") invalidResponse();
    const confirmation = item.removal_confirmation_id;
    if (confirmation !== undefined && (requireMessage || typeof confirmation !== "string" || !confirmation)) invalidResponse();
    return { id: item.id, code: item.code, ...(item.message !== undefined ? { message: item.message as string } : {}),
      ...(typeof confirmation === "string" ? { removal_confirmation_id: confirmation } : {}) };
  });
}
function validatePartition(groups: string[][], requested?: readonly string[]) {
  const all = groups.flat();
  if (new Set(all).size !== all.length) invalidResponse();
  if (requested) {
    const expected = new Set(requested);
    if (expected.size !== all.length || all.some(id => !expected.has(id))) invalidResponse();
  }
}
export function resolveBatchDeleteOutcome(result: unknown, requested?: readonly string[]): BatchDeleteOutcome {
  const response = record(result);
  const deleted = ids(response.deleted), missing = ids(response.missing);
  const failed = failures(response.failed, true) as BatchDeleteFailure[];
  // The field remains on the wire for compatibility, but best-effort archival is retired.
  if (!Array.isArray(response.engine_archive_failed) || response.engine_archive_failed.length) invalidResponse();
  validatePartition([deleted, missing, failed.map(item => item.id)], requested);
  return { deleted, missing, failed };
}
function resolveResourceCleanup(value: unknown, archived: boolean, updated: readonly string[]): SessionResourceCleanupDTO | undefined {
  if (value === undefined) return undefined;
  if (!archived) invalidResponse();
  const cleanup = record(value);
  const closed = ids(cleanup.closed_session_ids), deleted = ids(cleanup.deleted_side_chat_ids);
  const expected = new Set([...updated, ...deleted]);
  if (closed.length !== expected.size || closed.some(id => !expected.has(id))) invalidResponse();
  return { closed_session_ids: closed, deleted_side_chat_ids: deleted };
}
export function resolveBatchUpdateOutcome(result: unknown, requested?: readonly string[], archived?: boolean): BatchUpdateOutcome {
  const response = record(result);
  const updated = ids(response.updated), failed = failures(response.failed);
  if (typeof response.archived !== "boolean" || archived !== undefined && response.archived !== archived) invalidResponse();
  if (response.engine_archive_failed !== undefined && (!Array.isArray(response.engine_archive_failed) || response.engine_archive_failed.length)) invalidResponse();
  validatePartition([updated, failed.map(item => item.id)], requested);
  const cleanup = resolveResourceCleanup(response.resource_cleanup, response.archived, updated);
  return { updated, archived: response.archived, failed, ...(cleanup ? { resource_cleanup: cleanup } : {}) };
}
export function resolveSessionArchiveUpdate(result: unknown, id: string, archived: boolean): Record<string, unknown> & { resource_cleanup?: SessionResourceCleanupDTO } {
  const response = record(result);
  if (response.id !== id || response.updated !== true || response.archived !== archived || response.engine_archived !== true) invalidResponse();
  const cleanup = resolveResourceCleanup(response.resource_cleanup, archived, [id]);
  return { ...response, ...(cleanup ? { resource_cleanup: cleanup } : {}) };
}
export function batchFailureMessage(failed: readonly BatchUpdateFailure[]): string {
  return failed.map(item => `${item.id}: ${item.code}${item.message ? ` — ${item.message}` : ""}`).join("; ");
}
