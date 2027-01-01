import type { ProductEngineSessionDTO } from "./engine-connections";

/** Product-owned metadata. Reading this document never selects or contacts an engine. */
export interface SessionMetadataDTO extends ProductEngineSessionDTO {
  agent_id: string;
  /** Product host of an active side chat, supplied by the owner metadata endpoint. */
  side_chat_host_id?: string;
  title: string | null;
  group_name: string | null;
  project_path: string | null;
  project_id: string | null;
  pinned: number;
  archived: number;
  created_at: string;
  /** Latest observed conversation activity, in ISO 8601; metadata edits do not advance it.
   * Stored in the existing indexed sessions.updated_at column. */
  last_activity_at: string;
  /** Alias of last_activity_at retained by the product catalog and its cursor. */
  updated_at: string;
  forked_from_session_id: string | null;
  forked_from_reply_id: string | null;
  active_workspace_id?: string;
  workspaces?: Array<{ id?: string; name?: string; device_id?: string; path?: string }>;
  last_read_completed_run_id: string | null;
  last_read_completed_rev: number;
}

/** Opaque owner-scoped token; equality is the only supported comparison. */
export interface SessionCatalogVersionDTO { catalog_version: string }
export interface SessionMetadataResponseDTO { item: SessionMetadataDTO; title_pending?: boolean }
export interface SessionCatalogPageDTO extends SessionCatalogVersionDTO {
  items: SessionMetadataDTO[];
  total: number;
}

/** GET /sessions?paging=cursor: descending (pinned, updated_at, id) keyset.
 * cursor is an opaque continuation from the same owner/filters. No offset or COUNT/total.
 * A changed catalog_version requires restarting from the first page.
 */
export interface SessionCatalogCursorRequestDTO {
  paging: "cursor";
  limit: number;
  cursor?: string;
  archived?: boolean;
  connection_id?: string;
  include_legacy?: boolean;
  unresolved_only?: boolean;
}
export interface SessionCatalogCursorPageDTO extends SessionCatalogVersionDTO {
  items: SessionMetadataDTO[];
  has_more: boolean;
  next_cursor: string | null;
}

/** Only an unavailable engine during host archive offers local removal. The ID
 * identifies this failed attempt, not a successful archive or remote deletion. */
export interface OfflineRemovalOffer { removal_confirmation_id: string }
export interface RemoveSessionReferenceRequest extends OfflineRemovalOffer { id: string }
export interface RemovedSessionReferences { id: string; removed_side_chat_ids: string[] }
