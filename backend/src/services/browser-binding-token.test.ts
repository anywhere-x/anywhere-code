import { describe, expect, it } from "vitest";
import { browserOwnerCredential } from "./browser-owner-token";
import { browserTokenPrincipal, browserSessionFromMeta } from "../../../desktop/src/browser/owner-token";

const binding = { owner_user_id: "owner-A", connection_id: "connection-A", product_id: "product", product_session_id: "product-session-A", engine_session_id: "engine-session" };

// Authority is the Engine's own per-call `_meta`, checked against the binding the credential names.
// Neither the credential nor the metadata can select a product session the other did not confirm.
describe("stable captured browser binding to desktop", () => {
  it("carries the full tuple, survives any restart, and maps the Engine session to the product guest", async () => {
    const credential = browserOwnerCredential("owner-A", binding);
    expect(browserTokenPrincipal(credential)).toEqual({ userId: "owner-A", binding });
    // A consumer loaded fresh (as after an app restart) decodes the same stored text.
    const restarted = await import("../../../desktop/src/browser/owner-token");
    expect(restarted.browserTokenPrincipal(credential)).toEqual({ userId: "owner-A", binding });
    expect(browserSessionFromMeta(binding, { _meta: { session_id: "engine-session", agent_id: "child" } })).toBe("product-session-A");
    for (const [key, value] of Object.entries(binding)) {
      const changed = { ...binding, [key]: `${value}-other` };
      expect(browserOwnerCredential(changed.owner_user_id, changed)).not.toBe(credential);
    }
  });

  it("rejects mismatched-owner bindings at issue time, and unbound or self-reported identities at call time", async () => {
    expect(() => browserOwnerCredential("B", binding)).toThrow();
    expect(() => browserOwnerCredential("owner-A", { ...binding, owner_user_id: "B" })).toThrow(/binding/);
    expect(() => browserSessionFromMeta(undefined, { _meta: { session_id: "engine-session", product_session_id: "victim" } })).toThrow("已绑定会话");
    const decoded = browserTokenPrincipal(browserOwnerCredential("owner-A", binding));
    expect(decoded.binding?.product_session_id).toBe("product-session-A");
  });
});
