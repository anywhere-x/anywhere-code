export type SubagentModelMode = "automatic" | "fixed" | "inheritFixed";

export interface SubagentModelSelection {
  model_id: string;
  thinking: string;
}

export interface SubagentModelFields {
  model_mode: SubagentModelMode;
  model_selection: SubagentModelSelection | null;
  model_source: "inherit" | "selection" | "definition";
}

export type SubagentModelUpdate = { key: string } & (
  | { mode: "fixed"; selection: SubagentModelSelection }
  | { mode: Exclude<SubagentModelMode, "fixed">; selection?: null }
);

export interface SubagentModelReceipt {
  key: string;
  mode: SubagentModelMode;
  selection: SubagentModelSelection | null;
}
