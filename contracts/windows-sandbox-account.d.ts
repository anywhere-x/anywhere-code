export type WindowsSandboxAccountResult =
  | { readonly state: "unprovisioned" | "ready"; readonly account: string; readonly verified: boolean }
  | { readonly state: "cancelled" | "error" };

export interface WindowsSandboxAccountBridge {
  getWindowsSandboxAccount(): Promise<WindowsSandboxAccountResult>;
  setupWindowsSandboxAccount(): Promise<WindowsSandboxAccountResult>;
}
