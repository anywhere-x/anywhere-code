import { describe, expect, it } from "vitest";
import { catalogueAvailability, deviceAvailability, wsDeviceBoundConnectionId } from "./device-availability";

const builtin = { connection_id: "builtin", kind: "builtin_local" as const, endpoint: "http://127.0.0.1:1", product_id: "local-product" };
const remoteA = { connection_id: "remote-a", kind: "manual_remote" as const, endpoint: "https://a.invalid", product_id: "product-a" };
const remoteB = { connection_id: "remote-b", kind: "manual_remote" as const, endpoint: "https://b.invalid", product_id: "product-b" };
const connections = [builtin, remoteA, remoteB];

const wsA = { device_id: "ws-a", type: "ws", ws: { engine_url: "https://a.invalid", product_id: "product-a", endpoint: "dep_a" } };
const local = { device_id: "local", type: "local" };
const https = { device_id: "dev_https", type: "http" };

describe("deviceAvailability", () => {
  it("serves a WebSocket device only to the remote connection whose product issued it", () => {
    expect(deviceAvailability(wsA, remoteA)).toEqual({ available: true });
    expect(deviceAvailability(wsA, remoteB)).toEqual({ available: false, code: "DEVICE_ENGINE_MISMATCH" });
    expect(deviceAvailability(wsA, builtin)).toEqual({ available: false, code: "DEVICE_ENGINE_MISMATCH" });
  });

  it("matches a WebSocket device by address and product, not by a trailing slash", () => {
    const slash = { ...wsA, ws: { ...wsA.ws, engine_url: "https://a.invalid/" } };
    expect(deviceAvailability(slash, remoteA)).toEqual({ available: true });
  });

  it("treats the same address under a different product as a different Engine", () => {
    const other = { ...remoteA, connection_id: "remote-a2", product_id: "product-a2" };
    expect(deviceAvailability(wsA, other)).toEqual({ available: false, code: "DEVICE_ENGINE_MISMATCH" });
  });

  it("refuses a WebSocket device with a damaged target instead of guessing", () => {
    expect(deviceAvailability({ device_id: "ws-x", type: "ws" }, remoteA)).toEqual({ available: false, code: "DEVICE_ENGINE_MISMATCH" });
    expect(deviceAvailability({ device_id: "ws-x", type: "ws", ws: { engine_url: "not a url", product_id: "p", endpoint: "e" } }, remoteA))
      .toEqual({ available: false, code: "DEVICE_ENGINE_MISMATCH" });
  });

  it("serves the local machine through a remote connection only when the user allows device access", () => {
    expect(deviceAvailability(local, builtin)).toEqual({ available: true });
    expect(deviceAvailability(local, { ...remoteA, local_device_allowed: true })).toEqual({ available: true });
    expect(deviceAvailability(local, { ...remoteA, local_device_allowed: false })).toEqual({ available: false, code: "LOCAL_DEVICE_NOT_SHARED" });
    // An absent flag is not consent.
    expect(deviceAvailability(local, remoteA)).toEqual({ available: false, code: "LOCAL_DEVICE_NOT_SHARED" });
  });

  it("serves HTTP(S) devices from every connection regardless of device access", () => {
    expect(deviceAvailability(https, builtin)).toEqual({ available: true });
    expect(deviceAvailability(https, remoteA)).toEqual({ available: true });
    expect(deviceAvailability(https, remoteB)).toEqual({ available: true });
  });
});

describe("wsDeviceBoundConnectionId", () => {
  it("names the connection that issued a WebSocket device", () => {
    expect(wsDeviceBoundConnectionId(wsA.ws, connections)).toBe("remote-a");
  });
  it("returns undefined for devices no connection issued and for other device types", () => {
    expect(wsDeviceBoundConnectionId({ engine_url: "https://nowhere.invalid", product_id: "p", endpoint: "e" }, connections)).toBeUndefined();
    expect(wsDeviceBoundConnectionId(undefined, connections)).toBeUndefined();
  });
});

describe("catalogueAvailability", () => {
  it("reports every device with the connection it belongs to, from one connection's point of view", () => {
    const result = catalogueAvailability([local, wsA, https], remoteB, connections);
    expect(result.get("local")).toEqual({ available: false, code: "LOCAL_DEVICE_NOT_SHARED" });
    expect(result.get("ws-a")).toEqual({ available: false, code: "DEVICE_ENGINE_MISMATCH", bound_connection_id: "remote-a" });
    expect(result.get("dev_https")).toEqual({ available: true });
  });
  it("keeps a device usable by the current connection but does not claim a binding for non-WebSocket devices", () => {
    const result = catalogueAvailability([wsA, local], { ...remoteA, local_device_allowed: true }, connections);
    expect(result.get("ws-a")).toEqual({ available: true, bound_connection_id: "remote-a" });
    expect(result.get("local")).toEqual({ available: true });
  });
});
