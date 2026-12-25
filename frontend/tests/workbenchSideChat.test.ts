import assert from "node:assert/strict";
import test from "node:test";
import { effectScope, ref } from "vue";
import type { SideChatSourceAnchorDTO } from "../../contracts/side-chat";
import {
  bindWorkbenchSideChat, closeWorkbenchPanel, openWorkbenchPanel, parseWorkbench, serializeWorkbench,
  type WorkbenchState,
} from "../src/composables/workbenchPanels";
import { useWorkbenchPanels } from "../src/composables/useWorkbenchPanels";
import { appStorage } from "../src/utils/appStorage";
import { adoptUserScope, clearUserScope } from "../src/utils/userScope";

const source = { sourceSessionId: "source", sourceAgentId: "main" };
const anchor: SideChatSourceAnchorDTO = {
  session_id: "source", agent_id: "main", context_entry_id: "context:ctx:12", context_rev: 15,
  seq: 12, idx: 1, entry_key: "answer:12", run_id: "run-a",
};
const empty = (): WorkbenchState => ({ panels: [], activeId: "" });

test("侧聊从空白tab原位创建且可多开，未发送仅保存本地面板定位", () => {
  let state = openWorkbenchPanel(empty(), { kind: "new" }, "blank");
  state.panels[0]!.customTitle = "想法";
  state = openWorkbenchPanel(state, { kind: "side-chat", ...source }, "ignored", { replaceId: "blank" });
  state = openWorkbenchPanel(state, { kind: "side-chat", ...source }, "second");
  assert.deepEqual(state.panels.map(panel => [panel.id, panel.kind]), [["blank", "side-chat"], ["second", "side-chat"]]);
  assert.equal(state.panels[0]!.customTitle, "想法");
  const restored = parseWorkbench(serializeWorkbench(state))!;
  assert.deepEqual(restored, JSON.parse(JSON.stringify(state)));
  assert.ok(restored.panels[0]?.kind === "side-chat");
  assert.equal(restored.panels[0].sessionId, undefined);
  assert.equal(restored.panels[0].sourceAnchor, undefined);
});

test("创建回执只绑定真实Session并保持tab身份、顺序、自定义名和选择", () => {
  let state = openWorkbenchPanel(empty(), { kind: "side-chat", ...source }, "panel");
  state.panels[0]!.customTitle = "单独讨论";
  state = openWorkbenchPanel(state, { kind: "files" }, "files");
  state = bindWorkbenchSideChat(state, "panel", { sessionId: "independent", agentId: "main", sourceAnchor: anchor });
  assert.equal(state.activeId, "files");
  assert.deepEqual(state.panels.map(panel => panel.id), ["panel", "files"]);
  assert.deepEqual(state.panels[0], { id: "panel", kind: "side-chat", ...source, title: undefined,
    customTitle: "单独讨论", sessionId: "independent", agentId: "main", sourceAnchor: anchor });
  const restored = parseWorkbench(serializeWorkbench(state))!;
  assert.deepEqual(restored.panels[0], JSON.parse(JSON.stringify(state.panels[0])));
  assert.equal(bindWorkbenchSideChat(state, "panel", { sessionId: "independent", agentId: "main", sourceAnchor: { ...anchor } }), state,
    "repeated metadata echoes must not trigger a parent/panel render loop");
});

test("迟到创建结果不能复活已关闭tab、改绑另一个Session或绑定来源Session本身", () => {
  const draft = openWorkbenchPanel(empty(), { kind: "side-chat", ...source }, "panel");
  assert.equal(bindWorkbenchSideChat(draft, "panel", { sessionId: "source", agentId: "main" }), draft);
  const bound = bindWorkbenchSideChat(draft, "panel", { sessionId: "independent", agentId: "main" });
  assert.equal(bindWorkbenchSideChat(bound, "panel", { sessionId: "other", agentId: "main" }), bound);
  assert.equal(bindWorkbenchSideChat(bound, "panel", { sessionId: "independent", agentId: "other" }), bound);
  const closed = closeWorkbenchPanel(bound, "panel");
  assert.equal(bindWorkbenchSideChat(closed, "panel", { sessionId: "independent", agentId: "main" }), closed);
});

test("恢复拒绝不完整或指向来源的Session绑定，损坏或跨来源anchor不会变成定位事实", () => {
  const raw = (patch: Record<string, unknown>) => JSON.stringify({ version: 1, activeId: "panel", panels: [
    { id: "panel", kind: "side-chat", ...source, ...patch },
  ] });
  for (const patch of [{ sessionId: "independent" }, { agentId: "main" }, { sessionId: "source", agentId: "main" }, { sourceAgentId: "" }]) {
    assert.deepEqual(parseWorkbench(raw(patch))?.panels, []);
  }
  for (const sourceAnchor of [{ ...anchor, seq: -1 }, { ...anchor, session_id: "another-source" }]) {
    const restored = parseWorkbench(raw({ sessionId: "independent", agentId: "main", sourceAnchor }))!;
    assert.ok(restored.panels[0]?.kind === "side-chat");
    assert.equal(restored.panels[0].sourceAnchor, undefined);
  }
});

test("真实board绑定按owner/connection/session隔离，后台绑定不改变正在查看的tab", context => {
  adoptUserScope(`side-chat-board-${context.name}`);
  const storage = new Map<string, string>();
  context.mock.method(appStorage, "getItem", (key: string) => storage.get(key) ?? null);
  context.mock.method(appStorage, "setItem", (key: string, value: string) => { storage.set(key, value); });
  const key = ref("owner:connection:product:source"), scope = effectScope();
  const board = scope.run(() => useWorkbenchPanels(() => key.value))!;
  context.after(() => { scope.stop(); clearUserScope(); });
  board.open({ kind: "side-chat", ...source });
  const id = board.activeId.value;
  board.rename(id, "独立会话");
  board.open({ kind: "files" });
  const selected = board.activeId.value;
  board.bindSideChat(id, { sessionId: "independent", agentId: "main", sourceAnchor: anchor });
  assert.equal(board.activeId.value, selected);
  const persisted = parseWorkbench(storage.get(`anywhere.workbench.v1.${key.value}`)!)!;
  assert.equal(persisted.panels[0]?.customTitle, "独立会话");
  key.value = "owner:other-connection:product:source";
  assert.deepEqual(board.panels.value, []);
  board.bindSideChat(id, { sessionId: "late", agentId: "main" });
  assert.deepEqual(board.panels.value, []);
  key.value = "owner:connection:product:source";
  const panel = board.panels.value.find(item => item.id === id)!;
  assert.ok(panel.kind === "side-chat");
  assert.equal(panel.sessionId, "independent");
});
