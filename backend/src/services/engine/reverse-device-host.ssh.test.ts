import { describe, expect, it, vi } from "vitest";
import type { DeviceDetail } from "../device-resolver";
import type { EngineContext } from "./context";
import { ReverseDeviceHost } from "./reverse-device-host";

const ssh: DeviceDetail = {
  device_id: "catalog-ssh", type: "ssh", name: "SSH", description: "", config: { root_path: "/data" },
  sshOwner: "alice", sshRowId: "row",
  ssh: { host: "ssh.invalid", port: 22, username: "fixture", host_key_fingerprint: "SHA256:fixture" },
};
const context: EngineContext = {
  context_id: "request", request_id: "request", captured_at: "",
  principal: { owner_user_id: "alice", authentication_mode: "authenticated_user", principal_epoch: "1" },
  target: { scope: "new_session", window_id: "window", selection_revision: "1" },
  connection: {
    owner_user_id: "alice", connection_id: "a", product_id: "product-a", kind: "manual_remote", endpoint: "https://a.invalid", name: "a",
    connection_revision: "1", product_auth_version: "1", product_key_version: "1", state: "active", credential_configured: true,
    configuration_sharing_allowed: true, local_device_allowed: true, credential_ref: "credential", transport_key_revision: "1",
    engine_subject: "alice", principal_scope: "user", engine_api_version: "1", client_sdk_version: "1",
    endpoint_policy: "verified_https", created_at: "", updated_at: "",
  },
};
const storedSession: EngineContext["target"] = {
  scope: "agent_session", product_session_id: "session", engine_session_id: "engine-session", connection_id: "a",
  product_id: "product-a", owner_user_id: "alice", main_agent_id: "main", binding_revision: "1",
};

describe("retired SSH reverse sharing", () => {
  it.each([context.target, storedSession])("refuses SSH projections for $scope without allocating a channel", async target => {
    const unexpected = vi.fn((): never => { throw new Error("An SSH lookup must not allocate a reverse channel"); });
    const verifyPrincipal = vi.fn(async () => {});
    const host = new ReverseDeviceHost({
      vault: { reserveReverseDevice: unexpected, saveReverseDeviceEndpoint: unexpected },
      getScope: unexpected,
      resolveContext: unexpected,
      verifyTarget: unexpected,
      assertContext: () => {},
      resolveDevice: unexpected,
      signProductToken: unexpected,
      createDevice: unexpected,
    });
    try {
      await expect(host.lookupSelected({ ...context, target }, ssh, verifyPrincipal))
        .rejects.toMatchObject({ code: "DEVICE_NOT_AVAILABLE", status: 409 });
      expect(verifyPrincipal).toHaveBeenCalledOnce();
      expect(unexpected).not.toHaveBeenCalled();
    } finally {
      await host.close();
    }
  });
});
