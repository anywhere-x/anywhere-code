import assert from "node:assert/strict";
import test from "node:test";
import { ElMessage } from "element-plus";
import * as browser from "../src/composables/useEmbeddedBrowser";
import { adoptUserScope, clearUserScope } from "../src/utils/userScope";
import type { BrowserGuestIntent, BrowserGuestSnapshot, BrowserGuestSurfaceLease, BrowserGuestSurfaceState, BrowserTab, EmbeddedBrowserEvent } from "../src/types/embeddedBrowser";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

// Exercise the real singleton and bridge subscription; only Main's IPC boundary is mocked.
test("browser projection fences delayed IPC against live facts and retired identities", async t => {
  const previousWindow = globalThis.window;
  const previousError = ElMessage.error;
  const errors: string[] = [];
  ElMessage.error = ((message: string) => { errors.push(message); }) as typeof ElMessage.error;
  let listener!: (event: EmbeddedBrowserEvent) => void;
  let scopeId = "";
  let sequence = 0;
  let authoritative: BrowserGuestSnapshot;
  let snapshotReply: () => Promise<BrowserGuestSnapshot>;
  let intentReply: (sessionId: string) => Promise<BrowserGuestIntent>;
  let createReply: () => Promise<BrowserTab>;
  let closeReply: () => Promise<boolean>;
  const panelReports: Array<{ sessionId: string; generation: number; active: boolean }> = [];
  const intent = (key = "shared", generation = 1, tabId = `tab-${generation}`): BrowserGuestIntent => ({
    scopeId, sessionId: key, productSessionId: "product", guestId: key, tabId,
    generation, partition: `partition-${key}-${generation}`, src: "about:blank",
  });
  const state = (key = "shared", generation = 1, title = "Current"): BrowserGuestSurfaceState => ({
    sessionId: key, generation, title, url: `https://example.test/${title}`, favicon: null,
    phase: "ready", requestId: 0, loading: false, canGoBack: false, canGoForward: false, devtools: false,
  });
  const snapshot = (intents: BrowserGuestIntent[], states: BrowserGuestSurfaceState[] = [], surfaceRequests: BrowserGuestSurfaceLease[] = []): BrowserGuestSnapshot => ({ scopeId, intents, states, surfaceRequests });
  type WithoutScope<Event> = Event extends unknown ? Omit<Event, "scopeId"> : never;
  const emit = (event: WithoutScope<EmbeddedBrowserEvent>) => listener({ scopeId, ...event });
  const liveIntent = (value: BrowserGuestIntent) => listener({ scopeId, type: "guest-intent", sessionId: value.sessionId, intent: value });
  const liveState = (value: BrowserGuestSurfaceState) => listener({ scopeId, type: "state", sessionId: value.sessionId, state: value });
  const holdSnapshot = () => {
    const started = deferred<void>();
    const response = deferred<BrowserGuestSnapshot>();
    snapshotReply = () => { snapshotReply = async () => authoritative; started.resolve(); return response.promise; };
    return { started: started.promise, resolve: response.resolve };
  };
  (globalThis as any).window = { anywhereDesktop: { browser: {
    guestUserScope: async (userId: string | null) => ({ userId, scopeId }),
    onBrowserEvent: (callback: typeof listener) => { listener = callback; },
    guestSnapshot: () => snapshotReply(),
    guestIntent: (key: string) => intentReply(key),
    tabNew: () => createReply(),
    tabClose: () => closeReply(),
    guestPanelActive: async (sessionId: string, generation: number, active: boolean) => {
      panelReports.push({ sessionId, generation, active });
    },
  } } };
  async function reset() {
    clearUserScope();
    scopeId = `projection-${++sequence}`;
    authoritative = snapshot([]);
    snapshotReply = async () => authoritative;
    intentReply = async key => intent(key);
    createReply = async () => ({ sessionId: "product", guestId: "shared", tabId: "tab-1", url: "about:blank", title: "", favicon: null });
    closeReply = async () => true;
    panelReports.length = 0;
    errors.length = 0;
    adoptUserScope(`user-${sequence}`);
    await browser.refreshBrowserSnapshot();
  }
  try {
    await t.test("late intent ACK returns the live newer generation instead of rolling it back", async () => {
      await reset();
      const reply = deferred<BrowserGuestIntent>();
      const started = deferred<void>();
      intentReply = () => { started.resolve(); return reply.promise; };
      const pending = browser.ensureGuestIntent("shared");
      await started.promise;
      liveIntent(intent("shared", 2));
      reply.resolve(intent("shared", 1));
      assert.equal((await pending)?.generation, 2);
      assert.equal(browser.guestIntentFor("shared")?.generation, 2);
    });
    await t.test("destroy before intent ACK leaves a tombstone even without a projected intent", async () => {
      await reset();
      const reply = deferred<BrowserGuestIntent>();
      const started = deferred<void>();
      intentReply = () => { started.resolve(); return reply.promise; };
      const pending = browser.ensureGuestIntent("shared");
      await started.promise;
      emit({ type: "destroyed", sessionId: "shared", generation: 1 });
      reply.resolve(intent());
      assert.equal(await pending, null);
      assert.equal(browser.guestIntentFor("shared"), null);
      liveIntent(intent());
      assert.equal(browser.guestIntentFor("shared"), null, "old live generation is also retired");
      intentReply = async key => intent(key, 2);
      assert.equal((await browser.ensureGuestIntent("shared"))?.generation, 2);
    });
    await t.test("same-scope destroyed identity permits a new request whose map entry survives the old finally", async () => {
      await reset();
      const oldReply = deferred<BrowserGuestIntent>();
      const oldStarted = deferred<void>();
      intentReply = () => { oldStarted.resolve(); return oldReply.promise; };
      const oldPending = browser.ensureGuestIntent("shared");
      await oldStarted.promise;
      emit({ type: "destroyed", sessionId: "shared", generation: 1 });
      const nextReply = deferred<BrowserGuestIntent>();
      const nextStarted = deferred<void>();
      let calls = 0;
      intentReply = () => { calls++; nextStarted.resolve(); return nextReply.promise; };
      const nextPending = browser.ensureGuestIntent("shared");
      await nextStarted.promise;
      oldReply.resolve(intent());
      assert.equal(await oldPending, null);
      emit({ type: "destroyed", sessionId: "shared", generation: 1 });
      const duplicate = browser.ensureGuestIntent("shared");
      nextReply.resolve(intent("shared", 2));
      assert.equal((await nextPending)?.generation, 2);
      assert.equal((await duplicate)?.generation, 2);
      assert.equal(calls, 1);
    });
    await t.test("authoritative absence supersedes an already-pending intent ACK with no projected identity", async () => {
      await reset();
      const reply = deferred<BrowserGuestIntent>();
      const started = deferred<void>();
      intentReply = () => { started.resolve(); return reply.promise; };
      const pending = browser.ensureGuestIntent("shared");
      await started.promise;
      await browser.refreshBrowserSnapshot();
      reply.resolve(intent());
      assert.equal(await pending, null);
      assert.equal(browser.guestIntentFor("shared"), null);
    });
    await t.test("snapshot absence cannot disprove an intent requested after that snapshot began", async () => {
      await reset();
      const held = holdSnapshot();
      const refresh = browser.refreshBrowserSnapshot();
      await held.started;
      const reply = deferred<BrowserGuestIntent>();
      const started = deferred<void>();
      intentReply = () => { started.resolve(); return reply.promise; };
      const pending = browser.ensureGuestIntent("shared");
      await started.promise;
      held.resolve(snapshot([]));
      await refresh;
      reply.resolve(intent());
      assert.equal((await pending)?.generation, 1);
    });
    await t.test("snapshot cannot restore an old tab after guest-key reuse, while unrelated guests still merge", async () => {
      await reset();
      liveIntent(intent());
      const held = holdSnapshot();
      const pending = browser.refreshBrowserSnapshot();
      await held.started;
      emit({ type: "destroyed", sessionId: "shared", generation: 1 });
      liveIntent(intent("shared", 2));
      liveState(state("shared", 2, "Live"));
      // Recovery is unavailable: the first response must still merge the unrelated guest.
      snapshotReply = async () => { throw new Error("fixture temporarily unavailable"); };
      held.resolve(snapshot([intent(), intent("other")], [state("shared", 1, "Old"), state("other")]));
      await pending;
      assert.equal(browser.guestIntentFor("shared")?.tabId, "tab-2");
      assert.equal(browser.browserGuestStates.get("shared")?.title, "Live");
      assert.equal(browser.guestIntentFor("other")?.generation, 1);
      assert.equal(browser.browserGuestStates.get("other")?.title, "Current");
    });
    await t.test("snapshot absence cannot erase a guest created after its request", async () => {
      await reset();
      const held = holdSnapshot();
      const pending = browser.refreshBrowserSnapshot();
      await held.started;
      liveIntent(intent());
      authoritative = snapshot([intent()], [state()]);
      held.resolve(snapshot([]));
      await pending;
      assert.equal(browser.guestIntentFor("shared")?.tabId, "tab-1");
      assert.equal(browser.browserGuestStates.get("shared")?.title, "Current", "bounded fresh coordination fills state missed with the live intent");
    });
    await t.test("same-generation live state and released lease survive an older snapshot", async () => {
      await reset();
      liveIntent(intent());
      const lease: BrowserGuestSurfaceLease = { sessionId: "shared", generation: 1, leaseId: "old-lease", requestId: 1, kind: "agent", viewport: { width: 800, height: 600 } };
      listener({ scopeId, type: "guest-surface-request", sessionId: "shared", request: lease });
      const held = holdSnapshot();
      const pending = browser.refreshBrowserSnapshot();
      await held.started;
      liveState(state("shared", 1, "Live"));
      emit({ type: "guest-surface-release", sessionId: "shared", generation: 1, leaseId: lease.leaseId, requestId: lease.requestId });
      authoritative = snapshot([intent()], [state("shared", 1, "Live")]);
      held.resolve(snapshot([intent()], [state("shared", 1, "Old")], [lease]));
      await pending;
      assert.equal(browser.browserGuestStates.get("shared")?.title, "Live");
      assert.equal(browser.browserGuestSurfaceRequests.has("shared"), false);
    });
    await t.test("newer snapshot generation supersedes late old-generation live facts on consecutive reads", async () => {
      await reset();
      liveIntent(intent());
      let reads = 0;
      snapshotReply = async () => {
        reads++;
        liveState(state("shared", 1, `Late-old-${reads}`));
        emit({ type: "guest-surface-release", sessionId: "shared", generation: 1, leaseId: "old", requestId: 1 });
        return snapshot([intent("shared", 2)], [state("shared", 2, "New")]);
      };
      await browser.refreshBrowserSnapshot();
      assert.equal(browser.guestIntentFor("shared")?.tabId, "tab-2");
      await browser.refreshBrowserSnapshot();
      assert.equal(browser.guestIntentFor("shared")?.generation, 2);
      assert.equal(browser.browserGuestStates.get("shared")?.title, "New");
      assert.equal(browser.browserGuestSurfaceRequests.has("shared"), false);
    });
    await t.test("continuous live updates permit only one follow-up and cannot be rolled back by either response", async () => {
      await reset();
      liveIntent(intent());
      let reads = 0;
      snapshotReply = async () => {
        reads++;
        liveState(state("shared", 1, `Live-${reads}`));
        return snapshot([intent()], [state("shared", 1, "Old")]);
      };
      await browser.refreshBrowserSnapshot();
      assert.equal(reads, 2);
      assert.equal(browser.browserGuestStates.get("shared")?.title, "Live-2");
    });
    await t.test("newer snapshot fences older concurrent presence and absence", async () => {
      await reset();
      const first = holdSnapshot();
      const pendingFirst = browser.refreshBrowserSnapshot();
      await first.started;
      authoritative = snapshot([intent("current", 2)], [state("current", 2)]);
      await browser.refreshBrowserSnapshot();
      first.resolve(snapshot([intent("retired")]));
      await pendingFirst;
      assert.deepEqual([...browser.browserGuestIntents.keys()], ["current"]);
      assert.equal(browser.browserGuestStates.get("current")?.generation, 2);
    });
    await t.test("snapshot retirement rejects subsequently delayed old generation events", async () => {
      await reset();
      liveIntent(intent());
      await browser.refreshBrowserSnapshot();
      liveIntent(intent());
      assert.equal(browser.guestIntentFor("shared"), null);
      liveIntent(intent("shared", 2));
      emit({ type: "destroyed", sessionId: "shared", generation: 1 });
      assert.equal(browser.guestIntentFor("shared")?.generation, 2);
    });
    await t.test("late creation ACK never returns a page already closed by Main", async () => {
      await reset();
      const ack = deferred<BrowserTab>();
      const started = deferred<void>();
      createReply = () => { started.resolve(); return ack.promise; };
      const pending = browser.createBrowserTab("product", "https://example.test");
      await started.promise;
      liveIntent(intent());
      emit({ type: "destroyed", sessionId: "shared", generation: 1 });
      ack.resolve({ sessionId: "product", guestId: "shared", tabId: "tab-1", url: "https://example.test", title: "Old", favicon: null });
      assert.equal(await pending, null);
      assert.equal(browser.browserTabs.value.length, 0);
    });
    await t.test("successful creation returns the current live metadata and exact ownership", async () => {
      await reset();
      authoritative = snapshot([intent()], [state("shared", 1, "Loaded")]);
      const created = await browser.createBrowserTab("product");
      assert.equal(created?.title, "Loaded");
      assert.equal(created?.sessionId, "product");
      assert.equal(created?.guestId, "shared");
      createReply = async () => ({ sessionId: "wrong-product", guestId: "shared", tabId: "tab-1", url: "about:blank", title: "", favicon: null });
      assert.equal(await browser.createBrowserTab("product"), null);
    });
    await t.test("account switch during creation refresh cannot return an identical tab from the new scope", async () => {
      await reset();
      const oldSnapshot = snapshot([intent()], [state()]);
      const held = holdSnapshot();
      const pending = browser.createBrowserTab("product");
      await held.started;
      await reset();
      authoritative = snapshot([intent()], [state()]);
      await browser.refreshBrowserSnapshot();
      held.resolve(oldSnapshot);
      assert.equal(await pending, null);
      assert.equal(browser.guestIntentFor("shared")?.scopeId, scopeId);
    });
    await t.test("failed close reconciles stale UI but still reports permission denial", async () => {
      await reset();
      liveIntent(intent());
      liveState(state());
      closeReply = async () => { throw new Error("Permission denied: tab does not belong to current session"); };
      assert.equal(await browser.closeBrowserTab("product", "tab-1"), false);
      assert.equal(browser.browserTabs.value.length, 0);
      assert.equal(browser.browserGuestStates.size, 0);
      assert.deepEqual(errors, ["Permission denied: tab does not belong to current session"]);
      liveIntent(intent("shared", 2));
      authoritative = snapshot([intent("shared", 2)], [state("shared", 2)]);
      assert.equal(await browser.closeBrowserTab("product", "tab-2"), false);
      assert.equal(browser.guestIntentFor("shared")?.tabId, "tab-2", "real still-open page is retained");
      assert.equal(errors.length, 2);
    });
    await t.test("a panel visibility report for a generation Main may have replaced is never sent", async () => {
      await reset();
      liveIntent(intent("shared", 2));
      // Main can retire or heal generation 2 at any moment (physical-page recovery), so a report
      // naming a generation the projection no longer holds is stale and must not reach IPC.
      await browser.reportGuestPanelActive("shared", 1, true);
      await browser.reportGuestPanelActive("missing", 1, true);
      assert.deepEqual(panelReports, [], "a stale or unknown generation is dropped before IPC");
      await browser.reportGuestPanelActive("shared", 2, true);
      assert.deepEqual(panelReports, [{ sessionId: "shared", generation: 2, active: true }]);
      assert.equal(errors.length, 0, "a dropped report raises no error bar");
      liveIntent(intent("shared", 3));
      await browser.reportGuestPanelActive("shared", 2, false);
      assert.equal(panelReports.length, 1, "the retired generation is dropped too");
    });
    await t.test("old scope ACK finally does not remove the new same-key in-flight request", async () => {
      await reset();
      const oldScope = scopeId;
      const oldReply = deferred<BrowserGuestIntent>();
      const oldStarted = deferred<void>();
      intentReply = () => { oldStarted.resolve(); return oldReply.promise; };
      const oldPending = browser.ensureGuestIntent("shared");
      await oldStarted.promise;
      const oldIntent = intent();
      await reset();
      const newReply = deferred<BrowserGuestIntent>();
      const newStarted = deferred<void>();
      let calls = 0;
      intentReply = () => { calls++; newStarted.resolve(); return newReply.promise; };
      const newPending = browser.ensureGuestIntent("shared");
      await newStarted.promise;
      oldReply.resolve(oldIntent);
      assert.equal(await oldPending, null);
      listener({ scopeId: oldScope, type: "guest-intent", sessionId: "shared", intent: oldIntent });
      const duplicate = browser.ensureGuestIntent("shared");
      newReply.resolve(intent("shared", 2));
      assert.equal((await newPending)?.generation, 2);
      assert.equal((await duplicate)?.generation, 2);
      assert.equal(calls, 1);
    });
  } finally {
    clearUserScope();
    ElMessage.error = previousError;
    (globalThis as any).window = previousWindow;
  }
});
