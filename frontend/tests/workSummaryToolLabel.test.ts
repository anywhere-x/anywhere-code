import assert from "node:assert/strict";
import test from "node:test";
import type { TimelineItem } from "@anywhere-x/engine-sdk";
import { TimelineReplay } from "./fixtures/timelineReplay";
import { setLocale, t } from "../src/composables/useLocale";
import { deriveRows } from "@anywhere-x/conversation-skeleton";
import { ConversationStore } from "@anywhere-x/conversation-skeleton";
import { toShellView } from "../src/view/contentAdapter";
import { explorationCounts, subagentInteractionParticipants } from "../src/view/panelViews";
import { chatViewPolicy } from "../src/view/timelinePolicy";
import { toFileView } from "../src/view/contentAdapter";
import { BUILTIN_TOOL_NAMES } from "../src/components/chat/toolcards/registry";
import { isFileEditTool } from "../src/utils/fileActionView";

const entry = (key: string, kind: string, payload: Record<string, unknown>, seq: number): TimelineItem =>
  ({ entry_key: key, kind, payload, seq, idx: 0, last_seq: seq, rev: 1, run_id: "r", step: 1 }) as TimelineItem;

const run = () => entry("r", "run", { outcome: "completed" }, 1);
const bashEnded = (key: string, seq: number, extra: Record<string, unknown> = {}) =>
  entry(key, "tool.ended", {
    call_id: key, name: "Bash", title: "Run Command", arguments: { command: "pwd" }, outcome: "completed", ...extra,
  }, seq);

function foldSummary(store: ConversationStore): string {
  return workTotals(store).map(({ count, label }) => t("chat.exploration.item", { count, label })).join(" · ");
}
/** Every work fold of the timeline in first-seen order; an ended run contributes its folded rows the same way. */
function workTotals(store: ConversationStore): Array<{ label: string; count: number }> {
  const folds = deriveRows(store.state.nodes)
    .flatMap((row) => row.kind === "runBlock" ? row.rows : [row])
    .filter((row) => row.kind === "fold" && row.cluster !== "subagent");
  if (!folds.length) assert.fail("这组工具应当折叠成「工作过程」");
  const totals = new Map<string, number>();
  for (const { label, count } of folds.flatMap((fold) => fold.kind === "fold" ? explorationCounts(fold.items) : [])) {
    totals.set(label, (totals.get(label) ?? 0) + count);
  }
  return [...totals].map(([label, count]) => ({ label, count }));
}

test("命令卡和工作过程使用历史调用的声明标题", () => {
  const store = new ConversationStore("work-summary-call-title");
  const sync = new TimelineReplay(store, chatViewPolicy);
  const intent = "列出当前工作目录";
  setLocale("zh-CN");
  try {
    const approved = bashEnded("approved", 3, { arguments: { command: "pwd", intent } });
    const denied = bashEnded("denied", 4, { outcome: "denied" });
    const switchWorkspace = entry("switch", "tool.ended", {
      call_id: "switch", name: "SwitchWorkspace", title: "Switch Workspace", outcome: "completed",
    }, 5);
    sync.commit({ timeline: [run(), bashEnded("direct", 2), approved, denied, switchWorkspace] }, { kind: "summary" });
    for (const [locale, title, summary] of [
      ["zh-CN", "执行命令", "执行命令 × 3 · 切换空间 × 1"],
      ["en", "Run command", "Run command × 3 · Switch workspace × 1"],
    ] as const) {
      if (locale !== "zh-CN") {
        setLocale(locale);
        sync.reproject();
      }
      assert.equal(foldSummary(store), summary);
      const commands = store.state.nodes.filter((node) => node.name === "Bash").map(toShellView);
      assert.equal(commands.length, 3);
      assert.ok(commands.every((command) => command.title === title));
      assert.equal(commands[1].purpose, intent);
    }
  } finally {
    setLocale("zh-CN");
  }
});

test("外部工具按引擎标题归类，缺标题时按工具名", () => {
  setLocale("zh-CN");
  const store = new ConversationStore("work-summary-external");
  const sync = new TimelineReplay(store, chatViewPolicy);
  sync.commit({ timeline: [run(),
    entry("custom", "tool.ended", { name: "CustomTool", call_id: "custom", outcome: "completed" }, 2),
    entry("search", "tool.ended", { name: "mcp__web__search", title: "Search web", call_id: "search", outcome: "completed" }, 3),
    entry("fetch", "tool.ended", { name: "mcp__web__fetch", title: "Fetch page", call_id: "fetch", outcome: "completed" }, 4),
  ] }, { kind: "summary" });
  assert.equal(foldSummary(store), "CustomTool × 1 · Search web × 1 · Fetch page × 1");
});

const patchCall = (key: string, seq: number, extra: Record<string, unknown>) => entry(key, "tool.ended", {
  call_id: key, name: "apply_patch", title: "Apply Patch", outcome: "completed", ...extra,
}, seq);
const patch = (...paths: string[]) => ({
  input: `*** Begin Patch\n${paths.map((path) => `*** Update File: ${path}\n@@\n-old\n+new`).join("\n")}\n*** End Patch`,
});

test("补丁按展开后显示的文件行计数，单文件工具各计一行", () => {
  setLocale("zh-CN");
  const store = new ConversationStore("work-summary-file-edit");
  const sync = new TimelineReplay(store, chatViewPolicy);
  sync.commit({ timeline: [run(),
    patchCall("batch", 2, { arguments: patch("commit.rs", "lease.rs", "write.rs") }),
    entry("write", "tool.ended", { call_id: "write", name: "Write", title: "Write File", outcome: "completed",
      arguments: { path: "active_tool.rs" }, file_change: { path: "/w/active_tool.rs", change: "created", added: 73, removed: 0 } }, 3),
    entry("read", "tool.ended", { call_id: "read", name: "Read", title: "Read File", outcome: "completed" }, 4),
  ] }, { kind: "summary" });
  // One item per file: three from the patch, one for the write, and the read is not a file edit.
  const fileNodes = store.state.nodes.filter((node) => node.kind === "toolCall" && isFileEditTool((node as { name: string }).name));
  assert.equal(fileNodes.length, 4);
  assert.ok(fileNodes.every((node) => toFileView(node).fileName), "each item is one row with a file of its own");
  assert.deepEqual(workTotals(store).sort((a, b) => a.label.localeCompare(b.label)), [
    { label: "文件编辑", count: 4 }, { label: "读取文件", count: 1 },
  ]);
});

test("文件编辑工具正是时间线画成文件行的那三个，其余内置工具各计一次", () => {
  // Read, CopyFile, List and the rest each stay one ordinary row.
  assert.deepEqual(BUILTIN_TOOL_NAMES.filter((name) => isFileEditTool(name)).sort(), ["Edit", "Write", "apply_patch"]);
  assert.equal(isFileEditTool("Read"), false);
  assert.equal(isFileEditTool("CopyFile"), false);
  assert.equal(isFileEditTool(" APPLY_PATCH "), true, "the name is matched the way the renderer matches it");
  assert.equal(isFileEditTool(undefined), false);
});

test("补丁混用创建、修改、删除和移动时仍归为文件编辑，参数不全时不另立类别", () => {
  setLocale("zh-CN");
  const store = new ConversationStore("work-summary-file-edit-mixed");
  const sync = new TimelineReplay(store, chatViewPolicy);
  const mixed = "*** Begin Patch\n*** Add File: active_tool.rs\n+new\n*** Delete File: gone.rs\n"
    + "*** Update File: old.rs\n*** Move to: lib/new.rs\n-a\n+b\n*** End Patch";
  sync.commit({ timeline: [run(),
    patchCall("mixed", 2, { arguments: { input: mixed } }),
    patchCall("partial", 3, { arguments: { input: "*** Begin Patch\n*** D" } }),
    patchCall("edit", 4, { arguments: { input: patch("run.rs") }, file_change: { path: "/w/run.rs", change: "modified", added: 10, removed: 0 } }),
  ] }, { kind: "summary" });
  for (const node of store.state.nodes.filter((node) => node.kind === "toolCall")) {
    assert.equal(node.title, "文件编辑", node.key);
  }
  assert.equal(foldSummary(store), "文件编辑 × 5");
  setLocale("en");
  try {
    sync.reproject();
    assert.equal(foldSummary(store), "File edit × 5");
  } finally {
    setLocale("zh-CN");
  }
});

test("代理交互按真实子代理身份保留定义名和首次出现的顺序", () => {
  const rows = [
    entry("dispatch", "tool.ended", { name: "DispatchSubagent", call_id: "dispatch", outcome: "completed",
      arguments: { name: "worker", task_title: "检查权限" }, message: { content: '{"agent_id":"child-a","status":"dispatched"}' } }, 2),
    entry("send", "tool.ended", { name: "SendSubagentMessage", call_id: "send", outcome: "completed",
      arguments: { agent_id: "child-b", task_title: "补齐测试" }, message: { content: '{"status":"sent","agent_name":"worker","agent_label":"执行者"}' } }, 3),
    entry("report", "inbox.message", { kind: "subagent_message", title: "中间状态", origin: { agent_id: "child-a" } }, 4),
    entry("result", "inbox.message", { kind: "subagent_result", title: "验证测试", origin: { agent_id: "child-b" } }, 5),
    entry("failed", "tool.ended", { name: "DispatchSubagent", call_id: "failed", outcome: "failed",
      arguments: { name: "worker" } }, 6),
    entry("explicit", "tool.ended", { name: "DispatchSubagent", child_agent_id: "child-c", call_id: "explicit",
      outcome: "completed", arguments: { name: "worker", task_title: "核对文档" } }, 7),
    entry("process", "inbox.message", { kind: "background_process", origin: { agent_id: "unrelated" } }, 8),
    entry("thought", "model.call.reasoning", { reasoning: "Missing an identity" }, 9),
  ];
  const store = new ConversationStore("subagent-interaction");
  const sync = new TimelineReplay(store, chatViewPolicy);
  sync.commit({ timeline: [run(), ...rows] }, { kind: "summary" });
  assert.deepEqual(subagentInteractionParticipants(store.state.nodes), [
    { id: "child-a", name: "worker" },
    { id: "child-b", name: "worker", label: "执行者" },
    { id: "child-c", name: "worker" },
  ]);
});
