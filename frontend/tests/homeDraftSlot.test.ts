import assert from "node:assert/strict";
import test from "node:test";
import { homeWorkspaceKey, peekHomeDraftSlot, ensureHomeDraftSlot, clearHomeDraftSlot } from "../src/utils/homeDraftSlot.ts";
import { adoptUserScope, userScopeVersion } from "../src/utils/userScope.ts";

/** The slot cache is owner-scoped through the same appStorage/userScope pair the draft cache uses;
 * the test drives those modules directly with an isolated localStorage (no desktop bridge in Node). */
function withIsolatedStorage<T>(work: () => T): T {
  const map = new Map<string, string>();
  const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => { map.set(key, value); },
    removeItem: (key: string) => { map.delete(key); },
  } });
  try { return work(); } finally {
    if (previousStorage) Object.defineProperty(globalThis, "localStorage", previousStorage);
    else delete (globalThis as Record<string, unknown>).localStorage;
  }
}

test("homeWorkspaceKey parks by project, then standalone device, never by engine", () => {
  assert.equal(homeWorkspaceKey({ projectId: "p1", projectPath: "/a", standaloneDeviceId: "local" }), "project:p1");
  assert.equal(homeWorkspaceKey({ projectId: null, projectPath: "/repo", standaloneDeviceId: "local" }), "project-path:/repo");
  assert.equal(homeWorkspaceKey({ projectId: null, projectPath: null, standaloneDeviceId: "dev-2" }), "standalone:dev-2");
  assert.equal(homeWorkspaceKey({ projectId: null, projectPath: null, standaloneDeviceId: null }), "unbound");
});

test("ensureHomeDraftSlot mints once per workspace and is stable across mounts; peek never mints", () => {
  withIsolatedStorage(() => {
    adoptUserScope("user-a");
    const scope = { owner: "user-a", generation: 1 };
    assert.equal(peekHomeDraftSlot("project:p1", scope), undefined);
    const first = ensureHomeDraftSlot("project:p1", scope);
    assert.match(first ?? "", /^ps_[0-9a-f]{32}$/);
    assert.equal(ensureHomeDraftSlot("project:p1", scope), first);
    assert.equal(peekHomeDraftSlot("project:p1", scope), first);
    // A different workspace parks its own draft identity.
    const second = ensureHomeDraftSlot("standalone:local", scope);
    assert.notEqual(second, first);
    // clearHomeDraftSlot retires the slot; the next touch mints a fresh identity.
    clearHomeDraftSlot("project:p1", scope);
    assert.equal(peekHomeDraftSlot("project:p1", scope), undefined);
    const reminted = ensureHomeDraftSlot("project:p1", scope);
    assert.notEqual(reminted, first);
  });
});

test("a slot is invisible to another owner scope", () => {
  withIsolatedStorage(() => {
    adoptUserScope("user-a");
    const scopeA = { owner: "user-a", generation: userScopeVersion() };
    const minted = ensureHomeDraftSlot("project:p1", scopeA);
    assert.ok(minted);
    // A different owner's scope cannot read or reuse the first owner's slot.
    assert.equal(peekHomeDraftSlot("project:p1", { owner: "user-b", generation: 1 }), undefined);
  });
});
