import { ApiError, authedFetch } from "./index";
import { assertUserScope, userScopeVersion } from "../utils/userScope";
import type { AgentDeviceEnvResponse, AgentDeviceEnvWriteRequest } from "../../../contracts/agent-device-env";
export type { AgentDeviceEnvResponse, AgentDeviceEnvWriteRequest } from "../../../contracts/agent-device-env";

async function call(init: RequestInit): Promise<AgentDeviceEnvResponse> {
  const owner = userScopeVersion();
  const response = await authedFetch("/api/settings/device-env", { ...init, cache: "no-store" });
  const value = await response.json().catch(() => ({}));
  assertUserScope(owner);
  if (!response.ok) throw new ApiError(value.error || `HTTP ${response.status}`, value.code || "", Boolean(value.retryable), response.status);
  return value;
}
export const agentDeviceEnvApi = {
  get: (signal?: AbortSignal) => call({ signal }),
  save: (body: AgentDeviceEnvWriteRequest, signal?: AbortSignal) => call({
    method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal,
  }),
};
