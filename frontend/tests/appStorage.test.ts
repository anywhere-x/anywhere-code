import assert from "node:assert/strict";
import test from "node:test";
import { appStorage } from "../src/utils/appStorage";

function store(entries: Array<[string, string]> = []) {
  const values = new Map(entries), calls: Array<{ operation: string; key: string }> = [];
  return { values, calls,
    getItem(key: string) { calls.push({ operation: "get", key }); return values.get(key) ?? null; },
    setItem(key: string, value: string) { calls.push({ operation: "set", key }); values.set(key, value); },
    removeItem(key: string) { calls.push({ operation: "remove", key }); values.delete(key); },
  };
}
function withStorage(local: ReturnType<typeof store>, desktop: ReturnType<typeof store> | null, run: () => void) {
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  const originalStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: local });
  Object.defineProperty(globalThis, "window", { configurable: true, value: { anywhereDesktop: desktop ? {
    storageGet: (key: string) => desktop.getItem(key), storageSet: (key: string, value: string) => { desktop.setItem(key, value); return { status: "persisted" }; }, storageRemove: (key: string) => { desktop.removeItem(key); return { status: "persisted" }; },
  } : undefined } });
  try { run(); } finally {
    for (const [key, descriptor] of [["window", originalWindow], ["localStorage", originalStorage]] as const) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete (globalThis as Record<string, unknown>)[key];
    }
  }
}

test("canonical storage never reads, imports, writes or removes other namespaces", () => {
  const local = store([["legacy.auth.token", "old-token"], ["legacy-theme", "dark"], ["legacy.browser.viewport", "old-viewport"]]);
  const before = new Map(local.values);
  withStorage(local, null, () => {
    for (const key of ["anywhere.auth.token", "anywhere.theme", "anywhere.browser.viewport"]) {
      assert.equal(appStorage.getItem(key), null);
      appStorage.removeItem(key);
    }
    assert.deepEqual(local.values, before);
    assert.ok(local.calls.every(call => call.key.startsWith("anywhere.") && !call.key.includes("storage-migration")));
  });
});

test("canonical browser values round trip exact bytes and empty strings", () => {
  const local = store();
  withStorage(local, null, () => {
    for (const value of ["用户草稿\n保留原文", ""]) {
      appStorage.setItem("anywhere.draft.session", value);
      assert.equal(appStorage.getItem("anywhere.draft.session"), value);
    }
    appStorage.removeItem("anywhere.draft.session");
    assert.equal(appStorage.getItem("anywhere.draft.session"), null);
  });
});

test("desktop canonical store is authoritative and browser fallback handles bridge failures", () => {
  const local = store([["anywhere.theme", "browser"]]), desktop = store([["anywhere.theme", "desktop"]]);
  withStorage(local, desktop, () => {
    assert.equal(appStorage.getItem("anywhere.theme"), "desktop");
    appStorage.setItem("anywhere.theme", "light");
    assert.equal(desktop.values.get("anywhere.theme"), "light");
    assert.equal(local.values.get("anywhere.theme"), "browser");
    desktop.getItem = () => { throw new Error("bridge unavailable"); };
    desktop.setItem = () => { throw new Error("bridge unavailable"); };
    assert.equal(appStorage.getItem("anywhere.theme"), "browser");
    appStorage.setItem("anywhere.theme", "dark");
    assert.equal(local.values.get("anywhere.theme"), "dark");
  });
});

test("canonical removal clears both stores despite quota writes and independent remove failure", () => {
  const local = store([["anywhere.auth.token", "browser"]]), desktop = store([["anywhere.auth.token", "desktop"]]);
  withStorage(local, desktop, () => {
    const fail = () => { throw new Error("quota full"); };
    local.setItem = fail; desktop.setItem = fail;
    appStorage.removeItem("anywhere.auth.token");
    assert.equal(local.values.has("anywhere.auth.token"), false);
    assert.equal(desktop.values.has("anywhere.auth.token"), false);
    local.values.set("anywhere.auth.token", "current-browser");
    desktop.removeItem = fail;
    appStorage.removeItem("anywhere.auth.token");
    assert.equal(local.values.has("anywhere.auth.token"), false);
  });
});

test("unavailable canonical storage is safe for current reads and writes", () => {
  const local = store();
  withStorage(local, null, () => {
    const fail = () => { throw new Error("storage unavailable"); };
    local.getItem = fail; local.setItem = fail; local.removeItem = fail;
    assert.equal(appStorage.getItem("anywhere.theme"), null);
    assert.doesNotThrow(() => appStorage.setItem("anywhere.theme", "dark"));
    assert.doesNotThrow(() => appStorage.removeItem("anywhere.theme"));
  });
});

test("explicit canonical read failure never falls back to browser or becomes a missing value", () => {
  const local = store([["anywhere.draft.session", "stale-browser"]]), desktop = store([["anywhere.draft.session", "canonical"]]);
  withStorage(local, desktop, () => {
    const bridge = window.anywhereDesktop!;
    Object.assign(bridge, { storageRead: () => ({ status: "failed", code: "READ_FAILED" }) });
    assert.throws(() => appStorage.getItem("anywhere.draft.session"), (error: unknown) =>
      !!error && typeof error === "object" && "code" in error && error.code === "READ_FAILED");
    assert.equal(local.calls.length, 0);
    Object.assign(bridge, { storageRead: () => ({ status: "read", value: "" }) });
    assert.equal(appStorage.getItem("anywhere.draft.session"), "");
    Object.assign(bridge, { storageRead: () => ({ status: "read", value: null }) });
    assert.equal(appStorage.getItem("anywhere.draft.session"), null);
    assert.equal(local.calls.length, 0);
  });
});

test("failed canonical removal clears the browser shadow but cannot report success", () => {
  const key = "anywhere.draft.session";
  const local = store([[key, "browser"]]), desktop = store([[key, "canonical"]]);
  withStorage(local, desktop, () => {
    Object.assign(window.anywhereDesktop!, { storageRemove: () => ({ status: "failed", code: "WRITE_FAILED" }) });
    assert.throws(() => appStorage.removeItem(key));
    assert.equal(local.values.has(key), false);
    assert.equal(desktop.values.get(key), "canonical");
    Object.assign(window.anywhereDesktop!, { storageRemove: () => undefined });
    assert.throws(() => appStorage.removeItem(key));
    assert.equal(desktop.values.get(key), "canonical");
  });
});

test("strict browser writes acknowledge native success and reject quota errors", () => {
  const local = store();
  withStorage(local, null, () => {
    assert.deepEqual(appStorage.setItemDurable("anywhere.draft.edit-resends", "complete-draft"), { status: "persisted" });
    local.setItem = () => { throw new Error("quota full"); };
    assert.deepEqual(appStorage.setItemDurable("anywhere.draft.edit-resends", "new-draft"), { status: "failed", code: "WRITE_FAILED" });
    assert.equal(local.getItem("anywhere.draft.edit-resends"), "complete-draft");
  });
});

test("strict desktop writes reject absent or failed producer ACK without browser fallback", () => {
  const local = store(), desktop = store();
  withStorage(local, desktop, () => {
    const bridge = window.anywhereDesktop!;
    for (const ack of [undefined, true, {}, { status: "failed", code: "WRITE_FAILED" }]) {
      Object.assign(bridge, { storageSet: (key: string, value: string) => { desktop.setItem(key, value); return ack; } });
      assert.equal(appStorage.setItemDurable("anywhere.draft.edit-resends", "same-cache-value").status, "failed");
      assert.equal(desktop.getItem("anywhere.draft.edit-resends"), "same-cache-value");
    }
    assert.equal(local.getItem("anywhere.draft.edit-resends"), null);
  });
});
