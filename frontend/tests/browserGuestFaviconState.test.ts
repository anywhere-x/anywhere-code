import assert from "node:assert/strict";
import test from "node:test";
import {
  browserGuestIntents,
  browserGuestStates,
  updateGuestSurfaceState,
} from "../src/composables/useEmbeddedBrowser";
import type { BrowserGuestIntent, BrowserGuestSurfaceState } from "../src/types/embeddedBrowser";

const intent = (generation: number): BrowserGuestIntent => ({
  scopeId: "scope",
  sessionId: "guest-s1",
  productSessionId: "product-s1",
  tabId: "tab-s1",
  guestId: "guest-s1",
  generation,
  partition: `partition-${generation}`,
  src: "about:blank",
});

const surface = (generation: number, patch: Partial<BrowserGuestSurfaceState> = {}): BrowserGuestSurfaceState => ({
  sessionId: "guest-s1",
  generation,
  phase: "ready",
  requestId: 1,
  url: "https://local.example/page",
  title: "Local page",
  loading: false,
  canGoBack: false,
  canGoForward: false,
  devtools: false,
  crashed: false,
  loadError: null,
  ...patch,
});

function reset(): void {
  browserGuestIntents.clear();
  browserGuestStates.clear();
}

test("local Surface publish preserves the same-generation Main favicon while replacing local observations", () => {
  reset();
  browserGuestIntents.set("guest-s1", intent(1));
  browserGuestStates.set("guest-s1", surface(1, { favicon: "https://cdn.example/main.png", title: "Main title" }));

  updateGuestSurfaceState(surface(1, {
    url: "https://local.example/updated",
    title: "Surface title",
    favicon: "https://untrusted.example/overwrite.png",
    cssSize: { w: 900, h: 600 },
  }));

  const state = browserGuestStates.get("guest-s1")!;
  assert.equal(state.favicon, "https://cdn.example/main.png");
  assert.equal(state.url, "https://local.example/updated");
  assert.equal(state.title, "Surface title");
  assert.deepEqual(state.cssSize, { w: 900, h: 600 });

  updateGuestSurfaceState(surface(1, { favicon: null }));
  assert.equal(browserGuestStates.get("guest-s1")?.favicon, "https://cdn.example/main.png");
});

test("Main favicon null clears on local publish, and a new generation never inherits the old icon", () => {
  reset();
  browserGuestIntents.set("guest-s1", intent(1));
  browserGuestStates.set("guest-s1", surface(1, { favicon: "https://cdn.example/old.png" }));
  browserGuestStates.set("guest-s1", surface(1, { favicon: null }));
  updateGuestSurfaceState(surface(1));
  assert.equal(browserGuestStates.get("guest-s1")?.favicon, null);

  browserGuestIntents.set("guest-s1", intent(2));
  updateGuestSurfaceState(surface(2, { favicon: "https://untrusted.example/old-generation.png" }));
  assert.equal(browserGuestStates.get("guest-s1")?.generation, 2);
  assert.equal(browserGuestStates.get("guest-s1")?.favicon, null);

  reset();
});
