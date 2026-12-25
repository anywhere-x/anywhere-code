import { describe, expect, it } from "vitest";
import { checkDeviceBaseUrl } from "../services/device-url";

describe("checkDeviceBaseUrl", () => {
  it.each([
    "https://192.0.2.30:9443",
    "http://198.51.100.9:8000",
    "http://203.0.113.1",
    "https://100.64.1.1:9443",
    "https://[fd12::1]:9443",
    "http://127.0.0.1:9000",
    "http://localhost:8000",
    "http://localhost.:8000",
    "http://[::1]:8000",
    "http://2130706433:8000",
    "http://0x7f000001/",
    "http://0177.0.0.1/",
    "http://127。0。0。1:8000",
    "http://１２７.0.0.1:8000",
    "http://93.184.216.34:8000",
    "https://device.example.com/v1",
  ])("allows a device URL without an address setting: %s", url => {
    expect(checkDeviceBaseUrl(url)).toBeNull();
  });

  it.each([
    "http://169.254.169.254/latest",
    "https://0xa9fea9fe/",
    "http://[2001:db8::1]/",
    "http://0.0.0.0:9000",
    "http://[::]:9000",
    "http://[::ffff:127.0.0.1]:9000",
    "http://[::ffff:7f00:1]:9000",
    "http://[::ffff:0a00:1]:9000",
  ])("rejects an unsupported device address: %s", url => {
    expect(checkDeviceBaseUrl(url)).toContain("link-local, wildcard, or IPv4-mapped IPv6");
  });

  it("rejects malformed URLs and non-HTTP(S) schemes", () => {
    expect(checkDeviceBaseUrl("not a url")).toContain("valid URL");
    expect(checkDeviceBaseUrl("ftp://example.com")).toContain("http(s)");
  });

  it.each([
    "https://user@192.0.2.30:9443",
    "https://192.0.2.30:9443/v1?query=value",
    "https://192.0.2.30:9443/v1#fragment",
  ])("rejects credentials, a query or a fragment: %s", url => {
    expect(checkDeviceBaseUrl(url)).toContain("without credentials, query or fragment");
  });
});
