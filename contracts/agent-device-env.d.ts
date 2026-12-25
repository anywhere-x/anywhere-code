/** Product-owned Agent script settings. Each message resolves a fresh snapshot for the engine. */
export type AgentEnvironmentValue = { secret: false; value: string } | { secret: true; has_value: boolean };
export type AgentEnvironmentWriteValue = string | { value: string; secret: true } | { keep: true };
export type AgentEnvironment = Record<string, AgentEnvironmentValue>;
export interface AgentDeviceEnvResponse {
  public_env: AgentEnvironment;
  devices: Array<{ device_id: string; env: AgentEnvironment }>;
}
export type AgentDeviceEnvWriteRequest =
  | { scope: "public"; env: Record<string, AgentEnvironmentWriteValue> }
  | { scope: "device"; device_id: string; env: Record<string, AgentEnvironmentWriteValue> };
