import assert from "node:assert/strict";
import test from "node:test";
import { captureDraftScope, saveDraft, loadDraft, clearDraft } from "../src/utils/useDraftCache";
import { adoptUserScope, clearUserScope } from "../src/utils/userScope";

function withStorage(run: (values: Map<string, string>) => void) {
  const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const values = new Map<string, string>([["anywhere.draft.home", "UNOWNED LEGACY DRAFT"]]);
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  } });
  try { run(values); } finally {
    clearUserScope();
    if (before) Object.defineProperty(globalThis, "localStorage", before); else delete (globalThis as Record<string, unknown>).localStorage;
  }
}

test("未确认身份不读写草稿，也不认领或删除没有owner的公共旧键", () => withStorage(values => {
  const unknown = captureDraftScope();
  assert.equal(unknown, null);
  assert.equal(loadDraft("home", unknown), null);
  saveDraft("home", "unknown input", unknown);
  clearDraft("home", unknown);
  assert.deepEqual([...values], [["anywhere.draft.home", "UNOWNED LEGACY DRAFT"]]);
}));

test("账号与会话草稿互相隔离，同owner重新确认可恢复正文原字节", () => withStorage(values => {
  adoptUserScope("A"); const firstA = captureDraftScope();
  assert.equal(loadDraft("home", firstA), null);
  saveDraft("home", "A主页\n原字节", firstA);
  saveDraft("session:same-id", "A会话", firstA);
  adoptUserScope("B"); const currentB = captureDraftScope();
  assert.equal(loadDraft("home", currentB), null);
  assert.equal(loadDraft("session:same-id", currentB), null);
  saveDraft("home", "B主页", currentB);
  clearDraft("session:same-id", currentB);
  adoptUserScope("A"); const returningA = captureDraftScope();
  assert.equal(loadDraft("home", returningA), "A主页\n原字节");
  assert.equal(loadDraft("session:same-id", returningA), "A会话");
  assert.equal(values.get("anywhere.draft.home"), "UNOWNED LEGACY DRAFT");
}));

test("退出后的旧timer、卸载写回及发送清除不能读写任何新账号草稿", () => withStorage(() => {
  adoptUserScope("A"); const stale = captureDraftScope();
  saveDraft("home", "A已保存", stale);
  clearUserScope(); adoptUserScope("B"); const current = captureDraftScope();
  saveDraft("home", "B当前稿", current);
  saveDraft("home", "A晚到正文", stale);
  clearDraft("home", stale);
  assert.equal(loadDraft("home", stale), null);
  assert.equal(loadDraft("home", current), "B当前稿");
  adoptUserScope("A");
  saveDraft("home", "A旧代次也失效", stale);
  assert.equal(loadDraft("home", captureDraftScope()), "A已保存");
}));
