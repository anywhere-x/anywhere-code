import assert from "node:assert/strict";
import test from "node:test";
import { effectScope, ref, watch } from "vue";
import {
  closeWorkbenchPanel, moveWorkbenchPanel, openWorkbenchPanel, parseWorkbench, serializeWorkbench, healWorkbenchDevices,
  type WorkbenchState,
} from "../src/composables/workbenchPanels";
import { useWorkbenchPanels } from "../src/composables/useWorkbenchPanels";
import { appStorage } from "../src/utils/appStorage";
import { adoptUserScope, clearUserScope } from "../src/utils/userScope";

const empty = (): WorkbenchState => ({ panels: [], activeId: "" });
const file = (path: string, deviceId = "local") => ({ kind: "files" as const, target: { deviceId, path } });
const child = (childAgentId: string, toolCallId = "") => ({ kind: "subagents" as const, focus: {
  childAgentId, toolCallId, task: "相同任务", mode: "async" as const, seq: 1, status: "running" as const, result: "", agentLabel: "执行者",
} });
function fixture(context: test.TestContext, saved?: WorkbenchState) {
  const storage = new Map<string, string>();
  context.mock.method(appStorage, "getItem", (key: string) => storage.get(key) ?? null);
  context.mock.method(appStorage, "setItem", (key: string, value: string) => { storage.set(key, value); });
  adoptUserScope(`board-${context.name}`);
  const key = ref<string | null>("owner:engine-a:product:session-a"), scope = effectScope();
  if (saved) storage.set(`anywhere.workbench.v1.${key.value}`, serializeWorkbench(saved));
  const board = scope.run(() => useWorkbenchPanels(() => key.value))!;
  context.after(() => { scope.stop(); clearUserScope(); });
  return { storage, key, board };
}

test("New tab 可多开、持久化，替换保留 id，迟到结果不能复活已关闭来源", () => {
  let state = openWorkbenchPanel(empty(), {kind: "new"}, "new-a");
  state = openWorkbenchPanel(state, {kind: "new"}, "new-b");
  assert.deepEqual(parseWorkbench(serializeWorkbench(state)), JSON.parse(JSON.stringify(state)));
  state = openWorkbenchPanel(state, file("/a.ts"), "ignored", {replaceId: "new-a"});
  assert.deepEqual(state.panels.map(panel => [panel.id, panel.kind]), [["new-a", "files"], ["new-b", "new"]]);
  assert.equal(openWorkbenchPanel(state, file("/late.ts"), "late", {replaceId: "new-a"}), state);
  state = closeWorkbenchPanel(state, "new-b");
  assert.equal(openWorkbenchPanel(state, {kind: "terminal"}, "late", {replaceId: "new-b"}), state);
});

test("独立 FileViewer 不按当前文件路径去重，浏览器按逻辑页复用，子代理仍单例", () => {
  let state = openWorkbenchPanel(empty(), file("/a.ts"), "viewer-a");
  state = openWorkbenchPanel(state, file("/a.ts"), "viewer-b");
  state = openWorkbenchPanel(state, child("child-a"), "agents");
  state = openWorkbenchPanel(state, child("child-b"), "ignored", {duplicate: true});
  state = openWorkbenchPanel(state, {kind: "browser", tabId: "page-a", guestId: "guest-a"}, "browser-a");
  state = openWorkbenchPanel(state, {kind: "browser", tabId: "page-a", guestId: "guest-a"}, "ignored-browser");
  assert.deepEqual(state.panels.map(panel => panel.id), ["viewer-a", "viewer-b", "agents", "browser-a"]);
  assert.ok(state.panels[2]?.kind === "subagents");
  assert.equal(state.panels[2].focus?.childAgentId, "child-b");
});

test("来源 New tab 自定义名随资源转换保留，已有 singleton 的自定义名不被覆盖", () => {
  let state: WorkbenchState = {panels: [{id: "new", kind: "new", customTitle: "工作区"}], activeId: "new"};
  state = openWorkbenchPanel(state, {kind: "terminal"}, "ignored", {replaceId: "new"});
  assert.equal(state.panels[0]?.customTitle, "工作区");
  state = openWorkbenchPanel(state, {kind: "subagents"}, "agents");
  state.panels = state.panels.map(panel => panel.id === "agents" ? {...panel, customTitle: "执行者"} : panel);
  state = openWorkbenchPanel(state, {kind: "new"}, "another-new");
  state.panels = state.panels.map(panel => panel.id === "another-new" ? {...panel, customTitle: "不会覆盖"} : panel);
  state = openWorkbenchPanel(state, child("second"), "ignored", {replaceId: "another-new"});
  assert.equal(state.panels.length, 2); assert.equal(state.activeId, "agents");
  assert.equal(state.panels.find(panel => panel.id === "agents")?.customTitle, "执行者");
});

test("外部文件请求复用 active viewer，非文件时复用 scope MRU，重复路径也有独立 opaque intent", context => {
  const {board} = fixture(context);
  board.open({kind: "files", location: {deviceId: "local", path: "/root-a"}}); const a = board.activeId.value;
  board.open({kind: "files", location: {deviceId: "remote", path: "/root-b"}}); const b = board.activeId.value;
  assert.notEqual(a, b);
  board.activeId.value = a;
  board.rename(a, "工作文件");
  board.openFile({deviceId: "local", path: "/a.ts"});
  const first = board.panels.value.find(panel => panel.id === a)!;
  assert.ok(first.kind === "files"); assert.match(first.openRequestId!, /^[0-9a-f-]+:\d+$/);
  board.openFile({deviceId: "local", path: "/a.ts"});
  const repeated = board.panels.value.find(panel => panel.id === a)!;
  assert.ok(repeated.kind === "files"); assert.notEqual(repeated.openRequestId, first.openRequestId);
  assert.deepEqual(repeated.location, {deviceId: "local", path: "/root-a"});
  assert.equal(repeated.customTitle, "工作文件");
  board.open({kind: "terminal"});
  board.openFile({deviceId: "remote", path: "/outside.ts"});
  assert.equal(board.activeId.value, a); assert.equal(board.panels.value.filter(panel => panel.kind === "files").length, 2);
  board.close(a); board.open({kind: "terminal"}); board.openFile(); assert.equal(board.activeId.value, b);
});

test("外部打开无 viewer 时消费 active New；Newtab 文件分类仍创建独立 viewer", context => {
  const {board} = fixture(context);
  board.open({kind: "new"}); const first = board.activeId.value;
  board.openFile({deviceId: "local", path: "/first.ts"});
  assert.equal(board.activeId.value, first); assert.equal(board.panels.value.length, 1);
  board.open({kind: "new"}); const second = board.activeId.value;
  board.open({kind: "files"}, {replaceId: second});
  board.openFile({deviceId: "local", path: "/second.ts"});
  assert.equal(board.activeId.value, second); assert.equal(board.panels.value.filter(panel => panel.kind === "files").length, 2);
});

test("viewer location/MRU/customTitle/order 持久化且按会话连接隔离，旧 open intent 不重放", context => {
  const {board, key, storage} = fixture(context);
  board.openFile({deviceId: "local", path: "/a.ts"}, {location: {deviceId: "local", path: "/root"}});
  const a = board.activeId.value; board.rename(a, "源码");
  board.location(a, {deviceId: "remote", path: "/independent"});
  board.open({kind: "files"}); const b = board.activeId.value;
  board.activeId.value = a; board.move(a, b);
  const saved = JSON.parse(storage.get(`anywhere.workbench.v1.${key.value}`)!);
  assert.equal(saved.panels[0].id, b); assert.equal(saved.fileViewerHistory[0], a);
  const restored = parseWorkbench(JSON.stringify(saved))!;
  const viewer = restored.panels.find(panel => panel.id === a)!;
  assert.ok(viewer.kind === "files"); assert.equal(viewer.openRequestId, undefined);
  assert.deepEqual(viewer.location, {deviceId: "remote", path: "/independent", isDir: true});
  assert.equal(viewer.customTitle, "源码");
  key.value = "owner:engine-b:product:session-a"; assert.deepEqual(board.panels.value, []);
  board.openFile({deviceId: "other", path: "/b.ts"}); assert.notEqual(board.activeId.value, a);
  key.value = "owner:engine-a:product:session-a"; board.open({kind: "terminal"}); board.openFile();
  assert.equal(board.activeId.value, a);
});

test("所有种类可自定义名，后台自动 title 不覆盖，reorder 保持 active 和资源对象", context => {
  const {board, key, storage} = fixture(context);
  for (const content of [{kind: "new"}, {kind: "files"}, {kind: "terminal"}, {kind: "subagents"}, {kind: "processes"}, {kind: "browser", tabId: "live-page", guestId: "live-guest"}] as const) {
    board.open(content); const id = board.activeId.value;
    board.rename(id, `custom-${content.kind}`); board.title(id, "automatic");
    assert.equal(board.panels.value.find(panel => panel.id === id)?.customTitle, `custom-${content.kind}`);
  }
  const active = board.activeId.value, original = [...board.panels.value];
  board.move(original[0]!.id, original.at(-1)!.id);
  assert.equal(board.activeId.value, active);
  for (const panel of original) assert.equal(board.panels.value.find(item => item.id === panel.id), panel);
  const restored = parseWorkbench(storage.get(`anywhere.workbench.v1.${key.value}`)!)!;
  assert.deepEqual(restored.panels.map(panel => panel.customTitle), board.panels.value.filter(panel => panel.kind !== "browser").map(panel => panel.customTitle));
  assert.equal(restored.browserLayout?.[0]?.customTitle, "custom-browser");
});

test("saved active browser 等 Main 确认后恢复，先后到达顺序和被动 title/location 写回不丢偏好", async context => {
  for (const order of [["a", "b"], ["b", "a"]]) await context.test(order.join(" then "), childContext => {
    const saved: WorkbenchState = {panels: [{id: "files", kind: "files"},
      {id: "ui-a", kind: "browser", tabId: "a", guestId: "old-a"},
      {id: "ui-b", kind: "browser", tabId: "b", guestId: "old-b", customTitle: "选中的网页"}], activeId: "ui-b"};
    const {board, storage, key} = fixture(childContext, saved);
    assert.deepEqual(board.panels.value.map(panel => panel.id), ["files"]);
    board.ensurePanel(); board.title("files", "passive title"); board.location("files", {deviceId: "local", path: "/root"});
    assert.equal(JSON.parse(storage.get(`anywhere.workbench.v1.${key.value}`)!).activeId, "ui-b");
    let targetArrived = false;
    for (const tabId of order) {
      board.open({kind: "browser", tabId, guestId: `confirmed-${tabId}`}, {activate: false});
      targetArrived ||= tabId === "b";
      assert.equal(board.activeId.value, targetArrived ? "ui-b" : "files");
    }
    assert.equal(board.panels.value.find(panel => panel.id === "ui-b")?.customTitle, "选中的网页");
    assert.equal(JSON.parse(storage.get(`anywhere.workbench.v1.${key.value}`)!).activeId, "ui-b");
  });
});

test("空 Main/新 App 旧 logical id 不制造页面，真实自动 New 仅在匹配页面确认后清理", context => {
  const saved: WorkbenchState = {panels: [{id: "ui-b", kind: "browser", tabId: "old-tab", guestId: "previous-process"}], activeId: "ui-b"};
  const {board, storage, key} = fixture(context, saved);
  assert.deepEqual(board.panels.value, []);
  board.ensurePanel(); const fallback = board.activeId.value;
  assert.equal(board.panels.value[0]?.kind, "new");
  board.ensurePanel(); assert.equal(board.activeId.value, fallback); assert.equal(board.panels.value.length, 1);
  board.title(fallback, "passive");
  const pendingSave = JSON.parse(storage.get(`anywhere.workbench.v1.${key.value}`)!);
  assert.equal(pendingSave.activeId, "ui-b"); assert.deepEqual(pendingSave.panels, []);
  board.open({kind: "browser", tabId: "unrelated-new-process-tab", guestId: "actual-other"}, {activate: false});
  assert.equal(board.activeId.value, fallback);
  assert.equal(board.panels.value.some(panel => panel.kind === "browser" && panel.tabId === "old-tab"), false);
  board.open({kind: "browser", tabId: "old-tab", guestId: "actual-confirmed"}, {activate: false});
  assert.equal(board.activeId.value, "ui-b");
  assert.equal(board.panels.value.some(panel => panel.id === fallback), false);
  assert.equal(board.panels.value.filter(panel => panel.kind === "new").length, 0);
});

test("用户先选择/open/rename/move/close 后晚到的 saved browser 不能夺焦", async context => {
  for (const action of ["select", "open", "rename", "move", "close", "openFile"]) await context.test(action, childContext => {
    const saved: WorkbenchState = {panels: [{id: "files", kind: "files"}, {id: "terminal", kind: "terminal"},
      {id: "ui-b", kind: "browser", tabId: "b", guestId: "old"}], activeId: "ui-b"};
    const {board, storage, key} = fixture(childContext, saved);
    board.ensurePanel();
    if (action === "select") board.activeId.value = "terminal";
    else if (action === "open") board.open({kind: "new"});
    else if (action === "rename") board.rename("files", "用户新意图");
    else if (action === "move") board.move("files", "terminal");
    else if (action === "close") board.close("terminal");
    else board.openFile({deviceId: "local", path: "/a.ts"});
    const chosen = board.activeId.value;
    board.open({kind: "browser", tabId: "b", guestId: "confirmed"}, {activate: false});
    assert.equal(board.activeId.value, chosen);
    assert.equal(JSON.parse(storage.get(`anywhere.workbench.v1.${key.value}`)!).activeId, chosen);
  });
});

test("browser 保存的仅 logical tab UI 布局，空投影不清元信息，Main 确认才恢复 id/name/相对顺序", () => {
  let state = openWorkbenchPanel(empty(), {kind: "browser", tabId: "logical-a", guestId: "secret-guest-a"}, "ui-a");
  state = openWorkbenchPanel(state, {kind: "files"}, "files");
  state = openWorkbenchPanel(state, {kind: "browser", tabId: "logical-b", guestId: "secret-guest-b"}, "ui-b");
  state = openWorkbenchPanel(state, {kind: "terminal"}, "terminal");
  state.panels = state.panels.map(panel => panel.id === "ui-a" ? {...panel, title: "https://private.invalid/", customTitle: "研究页"} : panel);
  state = moveWorkbenchPanel(state, "ui-b", "ui-a");
  const json = serializeWorkbench(state);
  assert.equal(json.includes("secret-guest"), false); assert.equal(json.includes("private.invalid"), false);
  let restored = parseWorkbench(json)!;
  assert.equal(restored.panels.some(panel => panel.kind === "browser"), false);
  assert.equal(restored.browserLayout?.length, 2);
  restored = parseWorkbench(serializeWorkbench(restored))!;
  assert.equal(restored.browserLayout?.length, 2, "initial empty snapshot must not erase inert metadata");
  // Main pages can arrive in either order. Neither saved metadata nor parse creates guests.
  restored = openWorkbenchPanel(restored, {kind: "browser", tabId: "logical-a", guestId: "new-guest-a"}, "ignored", {activate: false});
  restored = openWorkbenchPanel(restored, {kind: "browser", tabId: "logical-b", guestId: "new-guest-b"}, "ignored", {activate: false});
  assert.deepEqual(restored.panels.map(panel => panel.id), state.panels.map(panel => panel.id));
  assert.equal(restored.panels.find(panel => panel.id === "ui-a")?.customTitle, "研究页");
  restored = closeWorkbenchPanel(restored, "ui-a");
  assert.equal(parseWorkbench(serializeWorkbench(restored))?.browserLayout?.some(item => item.tabId === "logical-a"), false);
});

test("后台浏览器更新不改变前台选择；关闭选择邻居、最后可为空，单例可重开", () => {
  let state = openWorkbenchPanel(empty(), {kind: "files"}, "draft");
  state = openWorkbenchPanel(state, {kind: "browser", tabId: "page", guestId: "guest"}, "browser", {activate: false});
  state = openWorkbenchPanel(state, {kind: "browser", tabId: "page", guestId: "guest"}, "ignored", {activate: false, title: "新标题"});
  assert.equal(state.activeId, "draft"); assert.equal(state.panels.length, 2);
  state = closeWorkbenchPanel(state, "draft"); assert.equal(state.activeId, "browser");
  state = closeWorkbenchPanel(state, "browser"); assert.equal(state.panels.length, 0);
  assert.equal(closeWorkbenchPanel(state, "missing"), state);
  state = openWorkbenchPanel(state, {kind: "subagents"}, "new-agents"); assert.equal(state.activeId, "new-agents");
});

test("同一进程标签完整 callId 更新，打开列表清除详情；存储不含子代理结果正文", () => {
  const process = {agent_id: "main", device_id: "local", process_id: "123", call_id: "a", description: "build", state: "running" as const, started_at: null};
  let state = openWorkbenchPanel(empty(), {kind: "processes", focus: {process, seq: 1}}, "processes");
  state = openWorkbenchPanel(state, {kind: "processes", focus: {process: {...process, call_id: "b"}, seq: 2}}, "ignored");
  assert.equal(state.panels.length, 1); assert.ok(state.panels[0]?.kind === "processes");
  assert.equal(state.panels[0].focus?.process.call_id, "b");
  state = openWorkbenchPanel(state, {kind: "processes"}, "ignored");
  assert.ok(state.panels[0]?.kind === "processes"); assert.equal(state.panels[0].focus, undefined);
  const richFocus = {...child("child").focus, result: "结果秘密", agentName: "旧定义", status: "done" as const};
  state = openWorkbenchPanel(state, {kind: "subagents", focus: richFocus}, "child");
  assert.equal(serializeWorkbench(state).includes("结果秘密"), false);
  const panel = state.panels.find(item => item.kind === "subagents");
  assert.ok(panel?.kind === "subagents");
  assert.deepEqual(panel.focus, {childAgentId: "child", toolCallId: ""});
  assert.deepEqual(parseWorkbench(serializeWorkbench(state))!.panels.find(item => item.kind === "subagents"), JSON.parse(JSON.stringify(panel)));
});

test("子代理选择仅更新所属现有标签，保存轻量定位并按会话/连接隔离，回列表与关闭不复活", context => {
  const {board, key, storage} = fixture(context);
  board.open({kind: "subagents"}); const id = board.activeId.value;
  board.open({kind: "files"}); const active = board.activeId.value;
  board.focusSubagent(id, {childAgentId: "child-a", toolCallId: "call-a"});
  assert.equal(board.activeId.value, active, "selection updates cannot activate or create a tab");
  const panel = board.panels.value.find(panel => panel.id === id)!;
  assert.ok(panel.kind === "subagents");
  assert.deepEqual(panel.focus, {childAgentId: "child-a", toolCallId: "call-a"});
  const saved = JSON.parse(storage.get(`anywhere.workbench.v1.${key.value}`)!);
  assert.deepEqual(saved.panels.find((panel: {id: string}) => panel.id === id).focus, panel.focus);
  key.value = "owner:engine-a:product:session-b"; assert.deepEqual(board.panels.value, []);
  board.focusSubagent(id, {childAgentId: "wrong-session", toolCallId: ""});
  assert.deepEqual(board.panels.value, []);
  key.value = "owner:engine-b:product:session-a"; assert.deepEqual(board.panels.value, []);
  key.value = "owner:engine-a:product:session-a";
  assert.deepEqual(board.panels.value.find(panel => panel.id === id), panel);
  board.focusSubagent(id, null);
  assert.equal((board.panels.value.find(panel => panel.id === id) as typeof panel).focus, undefined);
  assert.equal(board.reload(), true);
  assert.equal((board.panels.value.find(panel => panel.id === id) as typeof panel).focus, undefined);
  board.close(id); board.focusSubagent(id, {childAgentId: "closed-child", toolCallId: ""});
  assert.equal(board.panels.value.some(panel => panel.id === id), false);
});

test("旧子代理布局恢复只采用定位，旧头像、终态与准备中状态均不恢复", () => {
  const restored = parseWorkbench(JSON.stringify({version: 1, activeId: "agents", panels: [{id: "agents", kind: "subagents", focus: {
    childAgentId: "child", toolCallId: "call", status: "preparing", task: "旧任务", agentName: "wrong-worker", agentLabel: "旧头像", result: "旧结果", seq: 99,
  }}]}))!;
  assert.deepEqual(restored.panels, [{id: "agents", kind: "subagents", focus: {childAgentId: "child", toolCallId: "call"}}]);
  assert.equal(serializeWorkbench(restored).includes("preparing"), false);
});

test("canonical 读取失败围栏随 module board 跨卸载重挂保留，明确重读成功前所有变更均零写入", context => {
  adoptUserScope("failed-read-owner");
  const key = "failed-read-owner:connection:product:session", storageKey = `anywhere.workbench.v1.${key}`;
  const original = serializeWorkbench({panels: [{id: "canonical", kind: "files", customTitle: "原有布局", location: {deviceId: "local", path: "/original-root"}}], activeId: "canonical"});
  let canonical = original, fail = true, reads = 0, writes = 0;
  context.mock.method(appStorage, "getItem", (requested: string) => {
    assert.equal(requested, storageKey); reads++;
    if (fail) throw new Error("READ_FAILED");
    return canonical;
  });
  context.mock.method(appStorage, "setItem", (requested: string, value: string) => {
    assert.equal(requested, storageKey); writes++; canonical = value;
  });
  const firstScope = effectScope();
  const first = firstScope.run(() => useWorkbenchPanels(() => key))!;
  first.open({kind: "files"}); const temporary = first.activeId.value;
  assert.equal(writes, 0); assert.equal(reads, 1);
  firstScope.stop();
  const secondScope = effectScope();
  context.after(() => { secondScope.stop(); clearUserScope(); });
  const second = secondScope.run(() => useWorkbenchPanels(() => key))!;
  assert.equal(reads, 1, "a cached fallback is not evidence that canonical storage was read");
  assert.equal(second.panels.value[0]?.id, temporary, "temporary UI remains usable across remount");
  second.rename(temporary, "临时名称");
  second.location(temporary, {deviceId: "local", path: "/temporary-root"});
  second.openFile({deviceId: "local", path: "/temporary.ts"});
  second.open({kind: "new"}); const newTab = second.activeId.value;
  second.move(temporary, newTab);
  second.open({kind: "browser", tabId: "live-projection", guestId: "fixture-guest"}, {activate: false});
  second.title(temporary, "automatic");
  second.activeId.value = temporary;
  second.close(newTab);
  assert.equal(writes, 0); assert.equal(canonical, original);
  assert.equal(second.reload(), false); assert.equal(reads, 2);
  second.open({kind: "terminal"});
  assert.equal(writes, 0, "a failed explicit retry keeps the namespace fenced");
  fail = false;
  assert.equal(second.reload(), true); assert.equal(reads, 3); assert.equal(writes, 0);
  assert.deepEqual(second.panels.value.map(panel => panel.id), ["canonical"]);
  assert.equal(second.panels.value[0]?.customTitle, "原有布局");
  second.rename("canonical", "明确重读后的更新");
  assert.equal(writes, 1);
  const saved = parseWorkbench(canonical)!;
  assert.deepEqual(saved.panels.map(panel => panel.id), ["canonical"]);
  assert.equal(saved.panels[0]?.customTitle, "明确重读后的更新");
});

test("scope 发布前已完成 canonical 读取，同步 scope 订阅的 open 不会跳过或覆盖旧记录", context => {
  adoptUserScope("ready-read-owner");
  const a = "ready-read-owner:connection:product:a", b = "ready-read-owner:connection:product:b";
  const selected = ref(a), scope = effectScope();
  const storage = new Map([
    [`anywhere.workbench.v1.${a}`, serializeWorkbench({panels: [{id: "canonical-a", kind: "terminal"}], activeId: "canonical-a"})],
    [`anywhere.workbench.v1.${b}`, serializeWorkbench({panels: [{id: "canonical-b", kind: "files", customTitle: "保留旧布局"}], activeId: "canonical-b"})],
  ]);
  const reads: string[] = [], writes: string[] = [];
  context.mock.method(appStorage, "getItem", (key: string) => { reads.push(key); return storage.get(key) ?? null; });
  context.mock.method(appStorage, "setItem", (key: string, value: string) => { writes.push(key); storage.set(key, value); });
  const board = scope.run(() => useWorkbenchPanels(() => selected.value))!;
  let observed: string[] = [];
  scope.run(() => watch(board.scope, key => {
    if (key !== b) return;
    observed = board.panels.value.map(panel => panel.id);
    board.open({kind: "new"});
  }, {flush: "sync"}));
  context.after(() => { scope.stop(); clearUserScope(); });
  selected.value = b;
  assert.deepEqual(reads, [`anywhere.workbench.v1.${a}`, `anywhere.workbench.v1.${b}`]);
  assert.deepEqual(observed, ["canonical-b"]);
  assert.deepEqual(writes, [`anywhere.workbench.v1.${b}`]);
  const saved = parseWorkbench(storage.get(`anywhere.workbench.v1.${b}`)!)!;
  assert.equal(saved.panels[0]?.id, "canonical-b");
  assert.equal(saved.panels[0]?.customTitle, "保留旧布局");
  assert.equal(saved.panels[1]?.kind, "new");
});

test("canonical get 回执途中账号 reset 后不发布旧 scope 或缓存旧账号布局", context => {
  adoptUserScope("read-receipt-owner");
  const a = "read-receipt-owner:connection:product:a", b = "read-receipt-owner:connection:product:b";
  const selected = ref(a), scope = effectScope();
  let resetOnRead = false, writes = 0;
  context.mock.method(appStorage, "getItem", (key: string) => {
    if (key === `anywhere.workbench.v1.${b}` && resetOnRead) {
      resetOnRead = false;
      clearUserScope();
      return serializeWorkbench({panels: [{id: "private-old-account", kind: "files"}], activeId: "private-old-account"});
    }
    return serializeWorkbench({panels: [{id: "original", kind: "new"}], activeId: "original"});
  });
  context.mock.method(appStorage, "setItem", () => { writes++; });
  const board = scope.run(() => useWorkbenchPanels(() => selected.value))!;
  context.after(() => { scope.stop(); clearUserScope(); });
  resetOnRead = true;
  selected.value = b;
  assert.equal(board.scope.value, null);
  assert.deepEqual(board.panels.value, []);
  board.open({kind: "terminal"});
  assert.equal(writes, 0);
  assert.deepEqual(board.panels.value, []);
});

test("损坏描述、重复身份/单例和伪 browser panel 不恢复，browser 元信息不能碰撞真实 id", () => {
  const state = parseWorkbench(JSON.stringify({version: 1, activeId: "bad", panels: [
    {id: "file", kind: "files", location: {deviceId: "local", path: "/root"}},
    {id: "file", kind: "terminal"}, {id: "bad", kind: "files", target: {path: "/private"}},
    {id: "browser", kind: "browser", tabId: "forged"}, {id: "agents", kind: "subagents"}, {id: "agents-2", kind: "subagents"},
  ], browserLayout: [{id: "file", tabId: "collision"}], panelOrder: ["unknown", "file", "file"]}))!;
  assert.deepEqual(state.panels.map(panel => panel.id), ["file", "agents"]);
  assert.equal(state.browserLayout, undefined); assert.deepEqual(state.panelOrder, ["file"]);
  assert.equal(parseWorkbench("not json"), null); assert.equal(parseWorkbench('{"version":2,"panels":[]}'), null);
  assert.deepEqual(parseWorkbench(serializeWorkbench(empty())), empty());
});

test("healWorkbenchDevices：读回时把目录不认识的设备改到会话当前设备，target 与 location 都修", () => {
  const stale = "engine-local-3f9a1c";
  const saved: WorkbenchState = { panels: [
    { id: "both", kind: "files", target: { deviceId: stale, path: "/a.ts" }, location: { deviceId: stale, path: "/src", isDir: true } },
    { id: "target-only", kind: "files", target: { deviceId: stale, path: "/b.ts" } },
    { id: "mixed", kind: "files", target: { deviceId: stale, path: "/c.ts" }, location: { deviceId: "remote-1", path: "/keep", isDir: true } },
  ], activeId: "both" };
  const resolve = (deviceId: string) => deviceId === stale ? "local-current" : null;
  const healed = healWorkbenchDevices(saved, resolve);
  assert.deepEqual(healed.panels.map(panel => panel.kind === "files" ? [panel.target?.deviceId, panel.location?.deviceId] : null), [
    ["local-current", "local-current"], ["local-current", undefined], ["local-current", "remote-1"],
  ]);
  // 不改原对象，其余字段原样保留。
  assert.equal(saved.panels[0]!.kind === "files" && saved.panels[0]!.target?.deviceId, stale);
  assert.deepEqual(healed.panels[0], { id: "both", kind: "files", target: { deviceId: "local-current", path: "/a.ts" },
    location: { deviceId: "local-current", path: "/src", isDir: true } });
  assert.equal(healed.activeId, "both");
});

test("healWorkbenchDevices：无需修正时返回同一对象（不触发写入），非文件面板不参与", () => {
  const state: WorkbenchState = { panels: [
    { id: "ok", kind: "files", target: { deviceId: "remote-1", path: "/a" } },
    { id: "term", kind: "terminal" }, { id: "agents", kind: "subagents" }, { id: "new", kind: "new" },
    { id: "empty", kind: "files" },
  ], activeId: "ok" };
  // 「是否脏」由调用方判定：解析器一律返回 null（目录认识所有设备）时原样返回同一引用，读回路径因此不产生写入。
  assert.equal(healWorkbenchDevices(state, () => null), state);
  // 解析器返回与原值相同的 id 也不算改动。
  assert.equal(healWorkbenchDevices(state, (deviceId) => deviceId), state);
});

test("读回面板：目录已就绪且不含该设备时静默修正并持久化；目录未就绪不动，就绪后重读修正", (context) => {
  const storage = new Map<string, string>();
  const writes: string[] = [];
  context.mock.method(appStorage, "getItem", (key: string) => storage.get(key) ?? null);
  context.mock.method(appStorage, "setItem", (key: string, value: string) => { storage.set(key, value); writes.push(value); });
  adoptUserScope(`board-heal-${context.name}`);
  const key = "owner:engine-a:product:session-heal";
  const stale = "engine-local-9d2e7b1";
  const dirty: WorkbenchState = { panels: [
    { id: "stale", kind: "files", target: { deviceId: stale, path: "/docs/a.md" }, location: { deviceId: stale, path: "/docs", isDir: true } },
    { id: "remote", kind: "files", target: { deviceId: "remote-x", path: "/srv/index.ts" } },
  ], activeId: "stale" };
  storage.set(`anywhere.workbench.v1.${key}`, serializeWorkbench(dirty));

  // 目录尚未加载：任何设备都不能判定为脏，读回保持原样，不产生写入。
  const catalog = ref<string[]>([]);
  const current = ref("local-current");
  const scope = effectScope();
  const board = scope.run(() => useWorkbenchPanels(() => key, {
    resolveDevice: (deviceId) => catalog.value.length > 0 && !catalog.value.includes(deviceId) && current.value ? current.value : null,
    directoryReady: () => catalog.value.length > 0,
  }))!;
  context.after(() => { scope.stop(); clearUserScope(); });
  assert.deepEqual(board.panels.value.map(panel => panel.kind === "files" ? panel.target?.deviceId : null), [stale, "remote-x"]);
  assert.equal(writes.length, 0);

  // 目录就绪且列出了远程设备：只有目录不认识的脏记录被改到会话当前设备，合法远程设备不受影响。
  catalog.value = ["local-current", "remote-x"];
  assert.deepEqual(board.panels.value.map(panel => panel.kind === "files" ? panel.target?.deviceId : null), ["local-current", "remote-x"]);
  assert.deepEqual(board.panels.value.map(panel => panel.kind === "files" ? panel.location?.deviceId : undefined), ["local-current", undefined]);
  assert.equal(writes.length, 1, "修正后回写一次");
  assert.equal(parseWorkbench(storage.get(`anywhere.workbench.v1.${key}`))!.panels[0]!.kind === "files"
    && (parseWorkbench(storage.get(`anywhere.workbench.v1.${key}`))!.panels[0] as { target: { deviceId: string } }).target.deviceId, "local-current");

  // 没有可用的会话当前设备时不猜：保持原样。
  catalog.value = [];
  current.value = "";
  assert.equal(board.reload(), true);
});

test("目录就绪不得丢掉内存里尚未持久化的面板：bootstrap New tab 存活且不落盘，heal 仍生效", (context) => {
  const storage = new Map<string, string>();
  const writes: string[] = [];
  context.mock.method(appStorage, "getItem", (key: string) => storage.get(key) ?? null);
  context.mock.method(appStorage, "setItem", (key: string, value: string) => { storage.set(key, value); writes.push(value); });
  adoptUserScope(`board-ready-${context.name}`);
  const key = "owner:engine-a:product:session-ready";
  // 与真实失败一致的上一窗口持久态：唯一的资源是一个浏览器页，Main 尚未在新窗口确认它。
  // 它被序列化为 browserLayout（待恢复选中项），panels 为空。
  const saved: WorkbenchState = { panels: [
    { id: "ui-browser", kind: "browser", tabId: "old-tab", guestId: "previous-process", customTitle: "旧应用浏览器视图" },
  ], activeId: "ui-browser" };
  storage.set(`anywhere.workbench.v1.${key}`, serializeWorkbench(saved));

  const catalog = ref<string[]>([]);
  const current = ref("local-current");
  const scope = effectScope();
  const board = scope.run(() => useWorkbenchPanels(() => key, {
    resolveDevice: (deviceId) => catalog.value.length > 0 && !catalog.value.includes(deviceId) && current.value ? current.value : null,
    directoryReady: () => catalog.value.length > 0,
  }))!;
  context.after(() => { scope.stop(); clearUserScope(); });
  // 恢复：浏览器页未获 Main 确认，没有可渲染的面板；选中项挂起等待该页。
  assert.deepEqual(board.panels.value, []);
  assert.equal(board.activeId.value, "");

  // 展开空工作面 → 自动准备一个 bootstrap New tab（内存 count 0→1）。
  board.ensurePanel();
  const bootstrapId = board.activeId.value;
  assert.equal(board.panels.value.find(panel => panel.id === bootstrapId)?.kind, "new");
  // “刻意不落盘”的真实含义：写会发生，但内容里不含 bootstrap，选中项仍是待恢复的浏览器页。
  assert.deepEqual(JSON.parse(writes.at(-1)!).panels, []);
  assert.equal(JSON.parse(writes.at(-1)!).activeId, "ui-browser");
  writes.length = 0;

  // 设备目录此时才加载完成。内存板必须原地保留：面板数不减（否则上层会把 1→0 当作“最后一个标签被关闭”而折叠），
  // 且此前刻意不落盘的 bootstrap 仍不得进入存储。此处没有陈旧设备，故不应产生任何写入。
  catalog.value = ["local-current", "remote-x"];
  assert.deepEqual(board.panels.value.map(panel => panel.id), [bootstrapId], "目录就绪不丢内存面板，面板数不变");
  assert.equal(board.activeId.value, bootstrapId, "当前选中的 bootstrap 保持选中");
  assert.equal(writes.length, 0, "无需修正时目录就绪不写存储");

  // 待 Main 确认的浏览器选中项仍挂起：真实页面到达后接管该 bootstrap，而不是被当成用户新建。
  board.open({ kind: "browser", tabId: "old-tab", guestId: "confirmed-process" }, { activate: false });
  assert.equal(board.activeId.value, "ui-browser", "待恢复的浏览器选中项在真实页面确认后生效");
  assert.equal(board.panels.value.some(panel => panel.id === bootstrapId), false, "确认后 bootstrap 被接管清理");

  // heal 行为保留：已有面板携带目录不认识的设备 id 时，目录就绪仍修正并回写一次。
  const stale = "engine-local-9d2e7b1";
  board.open({ kind: "files", target: { deviceId: stale, path: "/docs/a.md" } });
  const filesId = board.activeId.value;
  catalog.value = [];
  assert.equal(board.reload(), true);
  assert.equal(board.panels.value.find(panel => panel.id === filesId && panel.kind === "files")?.kind === "files"
    && (board.panels.value.find(panel => panel.id === filesId) as { target: { deviceId: string } }).target.deviceId, stale,
    "目录未就绪时不动设备 id");
  writes.length = 0;
  catalog.value = ["local-current"];
  assert.equal((board.panels.value.find(panel => panel.id === filesId) as { target: { deviceId: string } }).target.deviceId, "local-current",
    "目录就绪后陈旧设备 id 被修正");
  assert.equal(writes.length, 1, "修正后回写一次");
  assert.equal(parseWorkbench(storage.get(`anywhere.workbench.v1.${key}`))!.panels.length, board.panels.value.length, "持久化面板集合与内存一致");
});

test("读回面板：目录里的设备永远不会被改写（远程引擎下目录加载完成后的合法设备）", (context) => {
  const storage = new Map<string, string>();
  context.mock.method(appStorage, "getItem", (key: string) => storage.get(key) ?? null);
  context.mock.method(appStorage, "setItem", (key: string, value: string) => { storage.set(key, value); });
  adoptUserScope(`board-keep-${context.name}`);
  const key = "owner:engine-b:product:session-keep";
  storage.set(`anywhere.workbench.v1.${key}`, serializeWorkbench({ panels: [
    { id: "f", kind: "files", target: { deviceId: "remote-7", path: "/x" }, location: { deviceId: "remote-7", path: "/", isDir: true } },
  ], activeId: "f" }));
  const scope = effectScope();
  const board = scope.run(() => useWorkbenchPanels(() => key, {
    resolveDevice: (deviceId) => deviceId === "remote-7" ? null : "local-current",
  }))!;
  context.after(() => { scope.stop(); clearUserScope(); });
  assert.equal(board.panels.value[0]!.kind === "files" && board.panels.value[0]!.target?.deviceId, "remote-7");
});
