/** Product-only source lookup; engine inherited_subagents retain their four-field wire shape. */
export interface InheritedSubagentSourceRequest {
  session_id: string;
  source_engine_session_id: string;
}

export type InheritedSubagentSourceDTO =
  | { status: "available"; session_id: string }
  | { status: "unavailable" };
