import assert from "node:assert/strict";
import { afterEach, describe, it } from "node:test";
import { EventEmitter } from "node:events";
import type { BrowserWindow, WebContents } from "electron";
import { BrowserGuestManager } from "../src/browser/guest-manager";
import type { BrowserOps } from "../src/browser/ops";

/** A Home draft carries a client-minted product session id that has no product DB row and no Engine
 * session yet. The guest manager's admission must not depend on either: it only tracks its own
 * lifecycle tombstones. These tests pin that contract: mint → open tabs → browse → close, all under
 * an id the product has not committed anywhere. */
const fixtureManagers = new Set<BrowserGuestManager>();
afterEach(async () => {
  for (const manager of fixtureManagers) {
    manager.stopIdleSweep();
    await manager.destroyAll();
  }
  fixtureManagers.clear();
});

function fixture() {
  const host = { id: 10 } as WebContents;
  const mainWindow = { webContents: host, isDestroyed: () => false } as BrowserWindow;
  const order: string[] = [];
  const events: unknown[] = [];
  const ops = { evaluate: async () => undefined, dispose: () => {} } as unknown as BrowserOps;
  const guestEvents = new EventEmitter();
  const guest = {
    id: 20,
    hostWebContents: host,
    session: {},
    getType: () => "webview",
    getURL: () => "about:blank",
    loadURL: async (url: string) => { order.push(`navigate:${url}`); },
    navigationHistory: { canGoBack: () => false, canGoForward: () => false, goBack: () => {}, goForward: () => {} },
    reload: () => {},
    isDevToolsOpened: () => false,
    openDevTools: () => {},
    closeDevTools: () => {},
    close: () => { order.push("close"); },
    on: guestEvents.on.bind(guestEvents),
    once: guestEvents.once.bind(guestEvents),
  } as unknown as WebContents;
  const byId = new Map<number, WebContents>([[guest.id, guest]]);
  const manager = new BrowserGuestManager(() => mainWindow, {
    webContentsFromId: (id) => byId.get(id) ?? null,
    createOps: () => ops,
    installSecurity: () => {},
    makePartition: (_sessionId, generation) => `draft-partition-${generation}`,
    partitionMatches: (_wc, expected) => expected.startsWith("draft-partition-"),
    emit: (event) => events.push(event),
  });
  fixtureManagers.add(manager);
  void manager.setUserScope(host, "fixture-user");
  return { host, guest, guestEvents, manager, order, events };
}

const draftId = `ps_${"a1b2c3d4".repeat(4)}`;

describe("未落库的草稿会话 id 开 tab（Home 右栏）", () => {
  it("creates, lists, resolves and closes tabs under a draft id with no DB row", () => {
    const f = fixture();
    const tab = f.manager.createTab(draftId, "https://example.test");
    assert.match(tab.tabId, /^tab_/);
    assert.equal(tab.sessionId, draftId);
    // The first tab's compatibility guest key is the draft id itself.
    assert.equal(tab.guestId, draftId);
    assert.deepEqual(f.manager.listTabs(draftId).map(item => item.tabId), [tab.tabId]);
    assert.equal(f.manager.resolveTab(draftId, tab.tabId), draftId);
    assert.equal(f.manager.resolveTab(draftId), draftId);
    // Another draft (a different minted id) sees none of these tabs.
    assert.deepEqual(f.manager.listTabs(`ps_${"0".repeat(32)}`), []);
  });

  it("keeps the tab alive until explicitly closed; closing is scoped to that tab only", async () => {
    const f = fixture();
    const first = f.manager.createTab(draftId);
    const second = f.manager.createTab(draftId, "https://example.test");
    assert.equal(f.manager.listTabs(draftId).length, 2);
    assert.equal(await f.manager.closeTab(draftId, first.tabId), true);
    assert.deepEqual(f.manager.listTabs(draftId).map(item => item.tabId), [second.tabId]);
    // The id itself never became suspended or deleted: new tabs still open.
    const third = f.manager.createTab(draftId);
    assert.equal(f.manager.listTabs(draftId).length, 2);
    void third;
  });

  it("a draft id isolated from a real session with the same engine is never cross-resolved", () => {
    const f = fixture();
    const draftTab = f.manager.createTab(draftId);
    const realSessionId = `ps_${"9f8e7d6c".repeat(4)}`;
    const realTab = f.manager.createTab(realSessionId);
    // Each id resolves only to its own tabs.
    assert.equal(f.manager.resolveTab(draftId, draftTab.tabId), draftTab.guestId);
    assert.equal(f.manager.resolveTab(realSessionId, realTab.tabId), realTab.guestId);
    assert.throws(() => f.manager.resolveTab(draftId, realTab.tabId), /不属于当前产品会话/);
    assert.throws(() => f.manager.resolveTab(realSessionId, draftTab.tabId), /不属于当前产品会话/);
  });
});
