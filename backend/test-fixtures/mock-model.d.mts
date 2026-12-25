/** Loopback fake model for tests that drive a real Rust engine. See mock-model.mjs. */
export interface MockModel {
  /** `http://127.0.0.1:<port>/v1`; the engine's model `base_url`. */
  baseUrl: string;
  close(): Promise<void>;
}
export interface MockTurn {
  reasoning?: string;
  text?: string;
  tool_calls?: { id: string; name: string; arguments: object }[];
  usage?: { prompt_tokens?: number; completion_tokens?: number; total_tokens?: number };
}
export const scenarios: Readonly<Record<string, readonly MockTurn[]>>;
export function startMockModel(): Promise<MockModel>;
