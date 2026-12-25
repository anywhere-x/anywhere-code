import assert from "node:assert/strict";
import test from "node:test";
import { effectScope } from "vue";
import { useWorkbenchPanels } from "../src/composables/useWorkbenchPanels";
import { parseWorkbench, serializeWorkbench, type WorkbenchState } from "../src/composables/workbenchPanels";
import { appStorage } from "../src/utils/appStorage";
import { notifySessionResourcesClosed, onSessionResourcesClosed } from "../src/utils/sessionResourceLifecycle";
import { adoptUserScope, clearUserScope } from "../src/utils/userScope";
import { resolveBatchUpdateOutcome, resolveSessionArchiveUpdate } from "../src/utils/batchResults";
import { engineNamespaceKey } from "../src/utils/engineConnections";

function fixture(context: test.TestContext) {
  const owner = `resource-owner-${context.name}`;
  adoptUserScope(owner);
  const storage = new Map<string, string>();
  const removals: string[] = [];
  context.mock.method(appStorage, "getItem", (key: string) => storage.get(key) ?? null);
  context.mock.method(appStorage, "setItem", (key: string, value: string) => { storage.set(key, value); });
  context.mock.method(appStorage, "setItemDurable", (key: string, value: string) => { storage.set(key, value); return { status: "persisted" as const }; });
  context.mock.method(appStorage, "removeItem", (key: string) => { removals.push(key); storage.delete(key); });
  const scope = effectScope();
  const namespace = { owner_user_id: owner, connection_id: "connection", product_id: "product" };
  const key = (id: string) => JSON.stringify([owner, namespace.connection_id, namespace.product_id, id]);
  const board = (id: string) => scope.run(() => useWorkbenchPanels(() => key(id)))!;
  context.after(() => { scope.stop(); clearUserScope(); });
  return { owner, storage, removals, namespace, key, board };
}

test("归档回执清空全部右侧tab及侧聊草稿，保留其他会话布局", context => {
  const f = fixture(context), source = f.board("source"), other = f.board("other");
  source.open({ kind: "new" });
  source.open({ kind: "files" });
  source.open({ kind: "terminal" });
  source.open({ kind: "browser", tabId: "page", guestId: "guest" });
  source.open({ kind: "side-chat", sourceSessionId: "source", sourceAgentId: "main" });
  const draftPanelId = source.activeId.value;
  const privateDraft = "anywhere.composer.private." + JSON.stringify([f.owner, `side-chat:${f.key("source")}:${draftPanelId}`]);
  f.storage.set(privateDraft, "unsent private draft");
  other.open({ kind: "files" });
  const preserved = serializeWorkbench({ panels: [...other.panels.value], activeId: other.activeId.value });
  notifySessionResourcesClosed(["source", "side"], [f.namespace], ["side"]);
  assert.deepEqual(source.panels.value, []);
  assert.equal(source.activeId.value, "");
  assert.equal(f.storage.has(`anywhere.workbench.v1.${f.key("source")}`), false);
  assert.equal(f.storage.has(privateDraft), false);
  assert.equal(serializeWorkbench({ panels: [...other.panels.value], activeId: other.activeId.value }), preserved);
});

test("未挂载会话的持久布局同样被归档清理，不依赖打开ChatView", context => {
  const f = fixture(context), key = f.key("background");
  const saved: WorkbenchState = { panels: [{ id: "draft", kind: "side-chat", sourceSessionId: "background", sourceAgentId: "main" },
    { id: "shell", kind: "terminal" }, { id: "file", kind: "files" }], activeId: "draft" };
  const storageKey = `anywhere.workbench.v1.${key}`;
  f.storage.set(storageKey, serializeWorkbench(saved));
  const privateDraft = "anywhere.composer.private." + JSON.stringify([f.owner, `side-chat:${key}:draft`]);
  f.storage.set(privateDraft, "draft");
  const fileTabs = `anywhere.file-viewer.tabs:${JSON.stringify([f.owner, engineNamespaceKey(f.namespace), "background", `${key}:file`])}`;
  f.storage.set(fileTabs, "clean file tab metadata kept after ordinary navigation");
  notifySessionResourcesClosed(["background"], [f.namespace]);
  assert.equal(f.storage.has(storageKey), false);
  assert.equal(f.storage.has(privateDraft), false);
  assert.equal(f.storage.has(fileTabs), false, "unmounted clean file viewers must also be discarded");
  assert.deepEqual(f.board("background").panels.value, []);
});

test("永久删除侧聊的回执从其他已缓存board移除精确side绑定，不关闭无关文件", context => {
  const f = fixture(context), board = f.board("other");
  board.open({ kind: "files" });
  const fileId = board.activeId.value;
  board.open({ kind: "side-chat", sourceSessionId: "source", sourceAgentId: "main", sessionId: "side", agentId: "main" });
  notifySessionResourcesClosed(["source", "side"], [f.namespace], ["side"]);
  assert.deepEqual(board.panels.value.map(panel => [panel.id, panel.kind]), [[fileId, "files"]]);
  assert.deepEqual(parseWorkbench(f.storage.get(`anywhere.workbench.v1.${f.key("other")}`)!)?.panels.map(panel => panel.kind), ["files"]);
});

test("canonical清理失败仍通知其他disposer且保留可重试错误，不报告持久清理成功", context => {
  const f = fixture(context), board = f.board("source");
  board.open({ kind: "terminal" });
  const key = `anywhere.workbench.v1.${f.key("source")}`;
  let fail = true, observerCalls = 0;
  context.mock.method(appStorage, "removeItem", (target: string) => {
    if (target === key && fail) throw new Error("WRITE_FAILED");
    f.storage.delete(target);
  });
  const stop = onSessionResourcesClosed(() => { observerCalls++; });
  context.after(stop);
  assert.throws(() => notifySessionResourcesClosed(["source"], [f.namespace]), AggregateError);
  assert.equal(observerCalls, 1);
  assert.deepEqual(board.panels.value, []);
  assert.equal(f.storage.has(key), true);
  fail = false;
  notifySessionResourcesClosed(["source"], [f.namespace]);
  assert.equal(observerCalls, 2);
  assert.equal(f.storage.has(key), false);
});

test("仅布局提交失败时reload和账号作用域重建都不能复活已删除侧聊", async context => {
  for (const recovery of ["reload", "scope-reset"]) await context.test(recovery, child => {
    const f = fixture(child), board = f.board("source"), key = f.key("source"), layoutKey = `anywhere.workbench.v1.${key}`;
    board.open({ kind: "side-chat", sourceSessionId: "source", sourceAgentId: "main", sessionId: "side", agentId: "main" });
    let fail = true;
    child.mock.method(appStorage, "removeItem", (target: string) => {
      if (target === layoutKey && fail) throw new Error("WRITE_FAILED");
      f.storage.delete(target);
    });
    assert.throws(() => notifySessionResourcesClosed(["source", "side"], [f.namespace], ["side"]), AggregateError);
    assert.equal(parseWorkbench(f.storage.get(layoutKey)!)?.panels.length, 1, "failed canonical mutation still contains the obsolete layout");
    assert.deepEqual(board.panels.value, []);
    if (recovery === "reload") {
      assert.equal(board.reload(), false);
      assert.deepEqual(board.panels.value, [], "failed reload may not adopt the obsolete canonical tab");
    }
    fail = false;
    if (recovery === "scope-reset") {
      clearUserScope(); adoptUserScope(f.owner);
      assert.deepEqual(f.board("source").panels.value, []);
    } else {
      assert.equal(board.reload(), true);
      assert.deepEqual(board.panels.value, []);
    }
    assert.equal(f.storage.has(layoutKey), false);
  });
});

test("草稿删除失败保留不可渲染的持久清理目标，同回执重试不会假成功", context => {
  const f = fixture(context), board = f.board("source"), key = f.key("source");
  board.open({ kind: "side-chat", sourceSessionId: "source", sourceAgentId: "main" });
  const id = board.activeId.value;
  const draftKey = "anywhere.composer.private." + JSON.stringify([f.owner, `side-chat:${key}:${id}`]);
  const layoutKey = `anywhere.workbench.v1.${key}`;
  f.storage.set(draftKey, "private draft");
  let fail = true;
  context.mock.method(appStorage, "removeItem", (target: string) => {
    if (target === draftKey && fail) throw new Error("WRITE_FAILED");
    f.storage.delete(target);
  });
  assert.throws(() => notifySessionResourcesClosed(["source"], [f.namespace]), AggregateError);
  assert.deepEqual(board.panels.value, []);
  const pending = parseWorkbench(f.storage.get(layoutKey)!)!;
  assert.deepEqual(pending.panels, []);
  assert.deepEqual(pending.pendingResourceCleanup, [{ id, kind: "side-chat" }]);
  assert.throws(() => notifySessionResourcesClosed(["source"], [f.namespace]), AggregateError);
  assert.equal(f.storage.has(draftKey), true);
  fail = false;
  notifySessionResourcesClosed(["source"], [f.namespace]);
  assert.equal(f.storage.has(draftKey), false);
  assert.equal(f.storage.has(layoutKey), false);
});

test("重建前端作用域后从持久清理目标重试，不恢复已删除侧聊或文件tab", context => {
  const f = fixture(context), key = f.key("source"), layoutKey = `anywhere.workbench.v1.${key}`;
  const draftKey = "anywhere.composer.private." + JSON.stringify([f.owner, `side-chat:${key}:draft`]);
  const fileKey = `anywhere.file-viewer.tabs:${JSON.stringify([f.owner, engineNamespaceKey(f.namespace), "source", `${key}:files`])}`;
  f.storage.set(draftKey, "private draft");
  f.storage.set(fileKey, "file metadata");
  f.storage.set(layoutKey, serializeWorkbench({ panels: [], activeId: "", pendingResourceCleanup: [
    { id: "draft", kind: "side-chat" }, { id: "files", kind: "files" },
  ] }));
  clearUserScope(); adoptUserScope(f.owner);
  const restored = f.board("source");
  assert.deepEqual(restored.panels.value, []);
  assert.equal(f.storage.has(draftKey), false);
  assert.equal(f.storage.has(fileKey), false);
  assert.equal(f.storage.has(layoutKey), false);
});

test("清理事件按当前账号隔离，不删除相同SessionID的其他账号布局", context => {
  const f = fixture(context), key = f.key("source");
  const saved = serializeWorkbench({ panels: [{ id: "shell", kind: "terminal" }], activeId: "shell" });
  f.storage.set(`anywhere.workbench.v1.${key}`, saved);
  adoptUserScope("another-resource-owner");
  notifySessionResourcesClosed(["source"], [f.namespace]);
  assert.equal(f.storage.get(`anywhere.workbench.v1.${key}`), saved);
});

test("归档回执解析保留资源清理IDs，拒绝多余会话、缺少成功host和恢复携带删除回执", () => {
  const cleanup = { closed_session_ids: ["host", "side"], deleted_side_chat_ids: ["side"] };
  const single = resolveSessionArchiveUpdate({ id: "host", updated: true, archived: true, engine_archived: true, resource_cleanup: cleanup }, "host", true);
  assert.deepEqual(single.resource_cleanup, cleanup);
  const batch = resolveBatchUpdateOutcome({ updated: ["host"], archived: true, failed: [], resource_cleanup: cleanup }, ["host"], true);
  assert.deepEqual(batch.resource_cleanup, cleanup);
  for (const invalid of [
    { closed_session_ids: ["host", "foreign"], deleted_side_chat_ids: [] },
    { closed_session_ids: ["side"], deleted_side_chat_ids: ["side"] },
    { closed_session_ids: ["host"], deleted_side_chat_ids: ["side"] },
  ]) assert.throws(() => resolveBatchUpdateOutcome({ updated: ["host"], archived: true, failed: [], resource_cleanup: invalid }, ["host"], true), { code: "INVALID_RESPONSE" });
  assert.throws(() => resolveBatchUpdateOutcome({ updated: ["host"], archived: false, failed: [], resource_cleanup: cleanup }, ["host"], false), { code: "INVALID_RESPONSE" });
});
