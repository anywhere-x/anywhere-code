/** Product-only window selection stream. Never carries Runtime addressing or credentials. */
export interface DeviceHostSelectionInput {
  window_id: string;
  selection_revision: string;
  connection_id: string;
}
export type DeviceHostSelectionFrame =
  | { state: "connecting" }
  | { state: "ready" }
  | { state: "error"; code: string; retryable: boolean };
