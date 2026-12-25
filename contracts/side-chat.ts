import type { SessionWorkspaceDTO } from "./session-workspaces";

/** Authorizes copying an independent main Session and registers product panel ownership.
 * Archiving the owning session attempts to clear its side resources; no engine parent/fork is created. */
export interface SideChatSourceDTO {
  session_id: string;
}

/** Owner-scoped UI invalidations for committed archives, not proof of device cleanup.
 * Closed IDs are archived hosts plus confirmed deletions. Only confirmed, persisted
 * side deletions enter deleted_side_chat_ids, including receipts from earlier attempts. */
export interface SessionResourceCleanupDTO {
  closed_session_ids: string[];
  deleted_side_chat_ids: string[];
}

export interface SessionResourceCleanupResponseDTO {
  resource_cleanup?: SessionResourceCleanupDTO;
}

/** A validated committed source card, never a live-text coordinate. The context ID is opaque
 * to consumers; seq/idx/entry_key/run_id all come from the actual timeline card. */
export interface SideChatSourceAnchorDTO {
  session_id: string;
  agent_id: string;
  context_entry_id: string;
  context_rev: number;
  seq: number;
  idx: number;
  entry_key: string;
  run_id: string | null;
}

/** Stored only as ordinary main-agent metadata; it establishes no engine lifecycle relation. */
export interface SideChatSessionMetadataDTO {
  [key: string]: unknown;
  kind: "side_chat";
  source_session_id: string;
  source_agent_id: string;
  source_anchor?: SideChatSourceAnchorDTO;
}

/** The Side Chat's current frontend selections, sent with the first message's create
 * request. The panel itself makes no API call: opening and closing it without sending
 * leaves no server-side trace. These choices initialize the Side Chat once; it may
 * change them independently afterward. Freeze them for retries of one sending intent. */
export interface SideChatCapturedChoicesDTO<TPermission = unknown> {
  model_id?: string;
  thinking?: string;
  runtime_overrides?: {
    permission?: TPermission;
    workspaces?: Partial<SessionWorkspaceDTO>[];
    active_workspace_id?: string;
  };
}

/** Directly assignable to existing SessionChatOverrides; never contains model/device credentials. */
export interface SideChatChatOverridesDTO<TPermission = unknown> {
  model_id: string;
  thinking: string;
  runtime_overrides: {
    permission: TPermission;
    workspaces: SessionWorkspaceDTO[];
    active_workspace_id: string;
  };
}
