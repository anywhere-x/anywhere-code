/**normalizeAccountNo behavior locks: trim, uppercase, and rejection of empty and sentinel accounts. */

import { describe, expect, it } from "vitest";

import { normalizeAccountNo } from "./account-no";

describe("normalizeAccountNo", () => {
  it("trims and uppercases", () => {
    expect(normalizeAccountNo("  userA  ")).toBe("USERA");
    expect(normalizeAccountNo("zhang.san")).toBe("ZHANG.SAN");
  });

  it("rejects empty / whitespace-only values", () => {
    expect(normalizeAccountNo(null)).toBeNull();
    expect(normalizeAccountNo(undefined)).toBeNull();
    expect(normalizeAccountNo("")).toBeNull();
    expect(normalizeAccountNo("   ")).toBeNull();
  });

  it("rejects sentinel accounts (case-insensitive)", () => {
    expect(normalizeAccountNo("_default_")).toBeNull();
    expect(normalizeAccountNo("_DEFAULT_")).toBeNull();
    expect(normalizeAccountNo("  __Anonymous__  ")).toBeNull();
    expect(normalizeAccountNo("__ANONYMOUS__")).toBeNull();
  });

  it("look-alike but non-sentinel accounts pass", () => {
    expect(normalizeAccountNo("_default_x")).toBe("_DEFAULT_X");
    expect(normalizeAccountNo("anon")).toBe("ANON");
  });
});
