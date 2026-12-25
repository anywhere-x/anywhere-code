import { once } from "node:events";
import { createServer, type AddressInfo, type Socket } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { assertSshDeviceHost, closeSshDeviceHost, configureSshDeviceHost, sshDevicesAvailable } from "./ssh-device-host";
import { probeSshHostFingerprint } from "./ssh-device-transport";

afterEach(closeSshDeviceHost);

describe("Desktop SSH management host", () => {
  it("uses only the Rust package directory from the trusted host", () => {
    expect(sshDevicesAvailable()).toBe(false);
    expect(assertSshDeviceHost).toThrow(expect.objectContaining({ code: "SSH_DEVICE_UNSUPPORTED" }));
    configureSshDeviceHost({ rustArtifactDirectory: "/fixture/rust-device-runtime" });
    expect(sshDevicesAvailable()).toBe(true);
    expect(assertSshDeviceHost()).toEqual({ rustArtifactDirectory: "/fixture/rust-device-runtime" });
    expect(() => configureSshDeviceHost({})).toThrow();
    closeSshDeviceHost();
    expect(sshDevicesAvailable()).toBe(false);
  });

  it("bounds a stalled host probe and closes its socket without exposing the underlying error", async () => {
    const server = createServer(socket => socket.resume());
    await new Promise<void>(resolve => { server.listen(0, "127.0.0.1", resolve); });
    let socket: Socket | undefined;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const connected = once(server, "connection");
      const probe = probeSshHostFingerprint({ host: "127.0.0.1", port: (server.address() as AddressInfo).port, username: "test-user" });
      const failure = expect(probe).rejects.toMatchObject({
        code: "SSH_DEVICE_CONNECT_FAILED", message: "Could not check the SSH host identity", status: 502, retryable: true,
      });
      [socket] = await connected as [Socket];
      const closed = once(socket, "close");
      await vi.advanceTimersByTimeAsync(10_000);
      await failure;
      await closed;
    } finally {
      vi.useRealTimers();
      socket?.destroy();
      await new Promise<void>(resolve => { server.close(() => resolve()); });
    }
  });
});
