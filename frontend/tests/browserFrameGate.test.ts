import assert from "node:assert/strict";
import test from "node:test";
import { onBrowserFrame, refreshBrowserSnapshot } from "../src/composables/useEmbeddedBrowser";
import { adoptUserScope, clearUserScope } from "../src/utils/userScope";
import type { EmbeddedBrowserEvent } from "../src/types/embeddedBrowser";

// Frame transport is still public for non-thumbnail consumers; exercise the actual event projection.
test("通用 frame 订阅保留精确身份、scope 围栏和取消订阅，退役缩略图不参与", async () => {
  const previousWindow = globalThis.window;
  let listener!: (event: EmbeddedBrowserEvent) => void;
  let scopeId = "frames-A";
  (globalThis as any).window = { anywhereDesktop: { browser: {
    onBrowserEvent: (callback: typeof listener) => { listener = callback; },
    guestUserScope: async (userId: string | null) => ({ userId, scopeId }),
    guestSnapshot: async () => ({ scopeId, intents: [], states: [], surfaceRequests: [] }),
  } } };
  const frames: unknown[] = [];
  const off = onBrowserFrame(frame => frames.push(frame));
  const frame = { data: "fixture-frame", timestamp: 123, width: 320, height: 200 };
  const emit = (eventScope: string) => listener({ scopeId: eventScope, type: "frame", sessionId: "guest-opaque", generation: 4, leaseId: "lease-current", kind: "preview", frame });
  try {
    adoptUserScope("frames-owner-A"); await refreshBrowserSnapshot();
    emit(scopeId);
    assert.deepEqual(frames, [{ sessionId: "guest-opaque", generation: 4, leaseId: "lease-current", kind: "preview", ...frame }]);
    clearUserScope();
    emit("frames-A");
    assert.equal(frames.length, 1, "logged-out projection rejects old frames");
    scopeId = "frames-B";
    adoptUserScope("frames-owner-B"); await refreshBrowserSnapshot();
    emit("frames-A");
    assert.equal(frames.length, 1, "old account frames cannot reach a new account consumer");
    emit(scopeId);
    assert.equal(frames.length, 2);
    off();
    emit(scopeId);
    assert.equal(frames.length, 2, "unsubscribed consumers never receive later frames");
  } finally {
    off(); clearUserScope();
    (globalThis as any).window = previousWindow;
  }
});
