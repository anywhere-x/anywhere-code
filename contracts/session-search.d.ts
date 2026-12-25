/** IDs here are always product IDs. Message offsets count Unicode code points. */
export interface SessionSearchMatch {
  run_id: string;
  item_id: string;
  kind: "input" | "assistant_message";
  snippet: string;
  snippet_offset: number;
  offset: number;
  length: number;
}
export interface SessionSearchItem {
  session_id: string;
  title: string;
  project_id: string | null;
  matches: SessionSearchMatch[];
}
export interface SessionSearchResponse {
  items: SessionSearchItem[];
  unavailable: number;
  next_offset: number | null;
}
