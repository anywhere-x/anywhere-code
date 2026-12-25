import { describe, expect, it } from "vitest";
import { normalizeDeviceRoot, normalizeSshRootConfig, requireDeviceDataRoot } from "./device-data-root";
import type { DeviceDetail } from "./device-resolver";

function ssh(root: string): DeviceDetail {
  return { type: "ssh", device_id: "ssh-fixture", name: "Fixture", description: "", sshOwner: "alice", sshRowId: "row-alice",
    ssh: { host: "ssh.example.test", port: 22, username: "remote-user" }, config: { root_path: root } };
}

describe("Legacy SSH data roots", () => {
  it("validates the stored root expression for migration", () => {
    for (const root of ["~/.anywhere", "~/data/../my workspace/"]) {
      expect(normalizeSshRootConfig(root)).toBe(root);
      expect(() => normalizeDeviceRoot(root)).toThrow();
    }
    expect(normalizeSshRootConfig("/absolute/./workspace")).toBe("/absolute/workspace");
    for (const root of ["~", "~/", "~/.", "~other", "~other/data", "relative/path", "C:\\data", "~/bad\0path", " ~/data", null]) {
      expect(() => normalizeSshRootConfig(root)).toThrow(expect.objectContaining({ code: "INVALID_ARGUMENT", status: 400 }));
    }
  });

  it.each(["~/.anywhere", "/absolute/workspace"])("rejects the retired device with stored root %s", root => {
    expect(() => requireDeviceDataRoot(ssh(root))).toThrow(expect.objectContaining({ code: "DEVICE_UNSUPPORTED", status: 409 }));
  });
});
