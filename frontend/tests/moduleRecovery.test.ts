import assert from "node:assert/strict";
import test from "node:test";
import { createModuleReloadRecovery } from "../src/utils/moduleRecovery";
import type { ModuleRecoveryAction } from "../src/utils/moduleRecoveryDialog";
import zhCN from "../src/i18n/locales/zh-CN";
import en from "../src/i18n/locales/en";

function prompt() {
  let resolve!: (action: ModuleRecoveryAction) => void, reject!: (error: unknown) => void;
  const result = new Promise<ModuleRecoveryAction>((yes, no) => { resolve = yes; reject = no; });
  let closed = false;
  return { result, resolve, reject, close: () => { closed = true; }, get closed() { return closed; } };
}
function setup() {
  const prompts: ReturnType<typeof prompt>[] = [], listeners = new Set<() => void>();
  let scope = 1, reloads = 0;
  const recover = createModuleReloadRecovery({
    open: () => { const next = prompt(); prompts.push(next); return next; },
    reload: () => { reloads++; }, scopeVersion: () => scope,
    onScopeChange: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
  });
  return { recover, prompts, get reloads() { return reloads; }, changeScope() { scope++; for (const listener of listeners) listener(); } };
}

test("repeated recovery clicks share one confirmation and reload only after explicit confirmation", async () => {
  const f = setup(), owner = new AbortController();
  const first = f.recover(owner.signal), second = f.recover(owner.signal);
  assert.equal(first, second); assert.equal(f.prompts.length, 1); assert.equal(f.reloads, 0);
  f.prompts[0]!.resolve("confirm");
  assert.equal(await first, "reloaded"); assert.equal(f.reloads, 1);
});

for (const action of ["cancel", "close"] as const) test(`explicit ${action} keeps the current document and permits a later confirmation`, async () => {
  const f = setup(), owner = new AbortController();
  const first = f.recover(owner.signal); f.prompts[0]!.resolve(action);
  assert.equal(await first, action === "cancel" ? "cancelled" : "closed"); assert.equal(f.reloads, 0);
  const second = f.recover(owner.signal); f.prompts[1]!.resolve("confirm");
  assert.equal(await second, "reloaded"); assert.equal(f.reloads, 1);
});

for (const reason of ["owner", "scope"] as const) test(`${reason} invalidation releases a never-settling old prompt before a new owner requests recovery`, async () => {
  const f = setup(), a = new AbortController(), b = new AbortController();
  const old = f.recover(a.signal);
  if (reason === "owner") a.abort(); else f.changeScope();
  assert.equal(f.prompts[0]!.closed, true, "only the stale prompt is synchronously closed");
  const current = f.recover(b.signal);
  assert.equal(f.prompts.length, 2); assert.equal(f.prompts[1]!.closed, false);
  assert.equal(await old, "invalidated", "the original result promise is intentionally still pending");
  assert.equal(f.recover(b.signal), current, "the old finally must not clear the new pending entry");
  f.prompts[0]!.resolve("confirm");
  await Promise.resolve(); assert.equal(f.reloads, 0);
  f.prompts[1]!.resolve("confirm");
  assert.equal(await current, "reloaded"); assert.equal(f.reloads, 1);
});

test("different live owners do not borrow one another's confirmation even within the same scope", async () => {
  const f = setup(), a = new AbortController(), b = new AbortController();
  const first = f.recover(a.signal), second = f.recover(b.signal);
  assert.notEqual(first, second); assert.equal(f.prompts[0]!.closed, true);
  assert.equal(await first, "invalidated");
  f.prompts[1]!.resolve("cancel"); assert.equal(await second, "cancelled"); assert.equal(f.reloads, 0);
});

test("an already disposed owner opens no dialog and unexpected prompt failures propagate", async () => {
  const f = setup(), disposed = new AbortController(); disposed.abort();
  assert.equal(await f.recover(disposed.signal), "invalidated"); assert.equal(f.prompts.length, 0);
  const failure = new Error("confirmation failed");
  const first = f.recover(new AbortController().signal); f.prompts[0]!.reject(failure);
  await assert.rejects(first, error => error === failure);
  assert.equal(f.prompts[0]!.closed, true);
  const second = f.recover(new AbortController().signal); f.prompts[1]!.resolve("cancel");
  assert.equal(await second, "cancelled"); assert.equal(f.reloads, 0);
});

test("unexpected open/reload failures remain errors and release the pending guard", async () => {
  const failure = new Error("dialog unavailable");
  let opens = 0;
  const recover = createModuleReloadRecovery({
    open: () => { if (++opens === 1) throw failure; return { result: Promise.resolve("confirm"), close() {} }; },
    reload: () => { throw failure; }, scopeVersion: () => 1,
  });
  await assert.rejects(recover(new AbortController().signal), error => error === failure);
  await assert.rejects(recover(new AbortController().signal), error => error === failure);
  assert.equal(opens, 2);
});

test("both production confirmation messages name unsaved work and require saving or copying first", () => {
  assert.ok(zhCN["common.reloadAppConfirm"].includes("未保存"));
  assert.ok(zhCN["common.reloadAppConfirm"].includes("先保存或复制"));
  assert.equal(zhCN["common.reloadApp"], "重新载入应用");
  assert.ok(en["common.reloadAppConfirm"].includes("unsaved"));
  assert.ok(en["common.reloadAppConfirm"].includes("Save or copy"));
});
