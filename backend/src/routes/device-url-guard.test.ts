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
    // The documentation range 2001:db8::/32 is reserved for examples and never routed, whatever its spelling.
    "http://[2001:0db8:0000:0000:0000:0000:0000:0001]/",
    "http://[2001:DB8::1]:9000",
    "http://[2001:db8:0:0:0:0:0:0]/",
    // A link-local address that does not start with the literal "fe8": fe90::/12 is inside fe80::/10.
    "http://[fe90::1]:9000",
    "http://[FEBF::1]:9000",
  ])("rejects an unsupported device address: %s", url => {
    expect(checkDeviceBaseUrl(url)).toContain("link-local, wildcard");
    expect(checkDeviceBaseUrl(url)).toContain("IPv4-mapped IPv6");
  });

  it.each([
    "http://[2001:db9::1]:9000",  // one past the documentation range: an ordinary global address
    "http://[2001:db7::1]:9000",  // one below it
    "http://[2000::1]:9000",      // the same first group, a different second one
    "http://[fec0::1]:9000",      // one past link-local (deprecated site-local, but routable here)
    "http://[64:ff9b::1]:9000",   // a well-known NAT64 prefix, not an IPv4-mapped address
    "http://[::1]:8000",          // loopback
  ])("allows an address just outside the refused ranges: %s", url => {
    expect(checkDeviceBaseUrl(url)).toBeNull();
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
