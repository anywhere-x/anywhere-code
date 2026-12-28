import { describe, expect, it } from "vitest";
import { BROWSER_CREDENTIAL_PREFIX, browserCredentialPrincipal, encodeBrowserCredential } from "@anywhere-code/browser-credential";
import { browserOwnerCredential } from "./browser-owner-token";
import { browserTokenOwner, browserTokenPrincipal } from "../../../desktop/src/browser/owner-token";

// The product issues this credential and the desktop bridge consumes it. It is readable text with no
// expiry, nonce or launch secret: a Run that resumes after any restart still carries a valid value.
const binding = { owner_user_id: "account-A", connection_id: "connection-A", product_id: "product", product_session_id: "product-session-A", engine_session_id: "engine-session" };

describe("stable browser credential producer → desktop consumer", () => {
  it("is one readable account-only credential that never changes and needs no bridge secret", async () => {
    const credential = browserOwnerCredential("account-A");
    expect(credential.startsWith(`Bearer ${BROWSER_CREDENTIAL_PREFIX}`)).toBe(true);
    expect(await browserTokenOwner(credential)).toBe("account-A");
    expect(browserTokenPrincipal(credential)).toEqual({ userId: "account-A" });
    // The text depends on nothing but the account: not time, not a launch, not a signing key.
    expect(browserOwnerCredential("account-A")).toBe(credential);
    expect(browserOwnerCredential("account-B")).not.toBe(credential);
  });

  it("carries a session binding the bridge reads back unchanged, identical across launches", async () => {
    const credential = browserOwnerCredential("account-A", binding);
    expect(browserTokenPrincipal(credential)).toEqual({ userId: "account-A", binding });
    expect(browserOwnerCredential("account-A", { ...binding })).toBe(credential);
    for (const [key, value] of Object.entries(binding)) {
      const changed = { ...binding, [key]: `${value}-other` };
      expect(browserOwnerCredential(changed.owner_user_id, changed)).not.toBe(credential);
    }
  });

  it("refuses to issue a credential without an account or with a binding that is not the account's own", () => {
    expect(() => browserOwnerCredential("", binding)).toThrow(/account/);
    expect(() => browserOwnerCredential("", "")).toThrow(/account/);
    for (const invalid of [null, {}, [], { ...binding, extra: true }, { ...binding, owner_user_id: "B" },
      { ...binding, engine_session_id: "invalid/id" }, { ...binding, product_session_id: "" }]) {
      expect(() => browserOwnerCredential("account-A", invalid as typeof binding)).toThrow();
    }
  });

  it("rejects on the consumer side anything that is not exactly one issued credential", async () => {
    for (const bad of ["not-a-token", "", "Bearer ", "Basic abc", "Bearer anywhere-browser.", "Bearer anywhere-browser.@@@",
      `Bearer anywhere-browser.${Buffer.from('["anywhere-browser-service","","[]"]').toString("base64url")}`]) {
      await expect(browserTokenOwner(bad)).rejects.toThrow("无效浏览器账号凭据");
    }
    // The product-tools grammar is a different credential and must not be accepted here.
    const other = `Bearer anywhere-v1.${Buffer.from('["anywhere-product-tools","account-A",[]]').toString("base64url")}`;
    await expect(browserTokenOwner(other)).rejects.toThrow();
    expect(browserCredentialPrincipal(encodeBrowserCredential("account-A"))).toEqual({ userId: "account-A" });
  });
});
