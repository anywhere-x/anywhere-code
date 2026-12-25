/** The account-wide models available for explicit selection when dispatching a subagent. */
export type SubagentModelScope =
  | { mode: "all" }
  | { mode: "selected"; model_ids: string[] };
