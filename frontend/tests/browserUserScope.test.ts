import assert from "node:assert/strict";
import test from "node:test";
import { adoptUserScope, clearUserScope } from "../src/utils/userScope.ts";
import { ensureGuestIntent, refreshBrowserSnapshot, browserGuestIntents, browserGuestStates } from "../src/composables/useEmbeddedBrowser.ts";
import { browserGuestSurfaceEntries } from "../src/composables/browserGuestPlacement.ts";

function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(done => { resolve = done; }); return { promise, resolve }; }

test("账号A的intent/snapshot/event晚到均不能重建Host；B同session的新在途请求不被A清理", async () => {
  let owner: string | null = null;
  let listener!: (event: any) => void;
  let holdA = false, holdB = false, failScope = false;
  const oldIntent = deferred<void>(), oldSnapshot = deferred<void>(), nextIntent = deferred<void>();
  const intentAStarted = deferred<void>(), snapshotAStarted = deferred<void>(), intentBStarted = deferred<void>();
  const calls: string[] = [];
  const intent = (who: string, sessionId: string) => ({ scopeId: `scope-${who}`, sessionId, generation: who === "A" ? 1 : 2, partition: `partition-${who}`, src: "about:blank" as const });
  // Main creates the identity before returning the IPC ACK; subsequent snapshots must include it.
  const liveIntents = new Map<string, ReturnType<typeof intent>>();
  (globalThis as any).window = { anywhereDesktop: { browser: {
    guestUserScope: async (userId: string | null) => { if (failScope) { failScope = false; throw new Error("fixture handshake unavailable"); } owner = userId; return { userId, scopeId: `scope-${userId}` }; },
    onBrowserEvent: (callback: typeof listener) => { listener = callback; },
    guestSnapshot: async () => {
      const captured = owner;
      if (captured === "A" && holdA) { snapshotAStarted.resolve(); await oldSnapshot.promise; return { scopeId: "scope-A", intents: [intent("A", "shared")], states: [], surfaceRequests: [] }; }
      return { scopeId: `scope-${captured}`, intents: [...liveIntents.values()].filter(value => value.scopeId === `scope-${captured}`), states: [], surfaceRequests: [] };
    },
    guestIntent: async (sessionId: string) => {
      const captured = owner!; calls.push(captured);
      const created = intent(captured, sessionId);
      liveIntents.set(`${captured}:${sessionId}`, created);
      if (captured === "A" && holdA) { intentAStarted.resolve(); await oldIntent.promise; }
      if (captured === "B" && holdB) { intentBStarted.resolve(); await nextIntent.promise; }
      return created;
    },
  } } };
  adoptUserScope("A"); await refreshBrowserSnapshot();
  await ensureGuestIntent("initial-A");
  assert.equal(browserGuestSurfaceEntries(browserGuestIntents).length, 1);
  holdA = true;
  const pendingA = ensureGuestIntent("shared"), snapshotA = refreshBrowserSnapshot();
  await Promise.all([intentAStarted.promise, snapshotAStarted.promise]);
  clearUserScope(); adoptUserScope("B"); await refreshBrowserSnapshot();
  assert.equal(browserGuestSurfaceEntries(browserGuestIntents).length, 0);
  holdB = true;
  const pendingB = ensureGuestIntent("shared");
  await intentBStarted.promise;
  oldIntent.resolve(); oldSnapshot.resolve();
  await Promise.all([pendingA, snapshotA]);
  listener({ scopeId: "scope-A", type: "guest-intent", sessionId: "leaked", intent: intent("A", "leaked") });
  listener({ scopeId: "scope-A", type: "state", sessionId: "shared", state: { sessionId: "shared", generation: 1, title: "private-A" } });
  assert.equal(browserGuestSurfaceEntries(browserGuestIntents).length, 0);
  assert.equal(browserGuestStates.size, 0);
  const concurrentB = ensureGuestIntent("shared");
  nextIntent.resolve();
  const [result] = await Promise.all([pendingB, concurrentB]);
  assert.equal(result?.scopeId, "scope-B");
  assert.equal(calls.filter(value => value === "B").length, 1);
  assert.equal(browserGuestIntents.get("shared")?.scopeId, "scope-B");
  clearUserScope();
  failScope = true; adoptUserScope("C");
  const recovered = await ensureGuestIntent("C-retry");
  assert.equal(recovered?.scopeId, "scope-C", "明确账号在握手失败后可经实际重试恢复");
  clearUserScope();
});
