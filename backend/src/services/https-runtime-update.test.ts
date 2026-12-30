import { describe, expect, it } from "vitest";
import { DEVICE_PROTOCOL_VERSION } from "@anywhere-x/device-protocol";
import { runtimeUpdateFor } from "./https-runtime-update";

/**
 * Whether an installed Runtime speaks the protocol this build requires.
 *
 * The answer is declared from the protocol version the DEVICE reported, and from nothing else. These tests
 * cover the three answers and, more importantly, what must never tip a device into "available": a rebuilt
 * package, a package another build installed, or anything that is not a version the device itself said.
 */
describe("the declared Runtime update state", () => {
  it("is current when the device reports this build's protocol version", () => {
    expect(runtimeUpdateFor(DEVICE_PROTOCOL_VERSION)).toBe("current");
  });

  it("is available when the device reports another protocol version, older or newer", () => {
    expect(runtimeUpdateFor(DEVICE_PROTOCOL_VERSION - 1)).toBe("available");
    expect(runtimeUpdateFor(DEVICE_PROTOCOL_VERSION + 1)).toBe("available");
    expect(runtimeUpdateFor(1)).toBe("available");
  });

  it("is unknown, not available, when no version was reported: the device is not reachable", () => {
    expect(runtimeUpdateFor(undefined)).toBe("unknown");
  });

  it("is unknown for anything that is not a whole number the device could have reported", () => {
    // A client must never read a malformed or absent fact as "needs an update", nor as "is current".
    for (const value of [null, "", "2", `${DEVICE_PROTOCOL_VERSION}`, 0, -1, 1.5, Number.NaN, {}, [], true])
      expect(runtimeUpdateFor(value), String(value)).toBe("unknown");
  });

  it("does not read a package digest or a version string as a protocol version", () => {
    expect(runtimeUpdateFor("a".repeat(64))).toBe("unknown");
    expect(runtimeUpdateFor("0.2.1")).toBe("unknown");
    expect(runtimeUpdateFor(`v${DEVICE_PROTOCOL_VERSION}`)).toBe("unknown");
  });
});
