import assert from "node:assert/strict";
import test from "node:test";
import { displayNameOf } from "../src/components/chat/toolcards/registry";
import { chatViewPolicy } from "../src/view/timelinePolicy";
import { toFileView } from "../src/view/contentAdapter";
import { setLocale } from "../src/composables/useLocale";
import { projectWithLive } from "./fixtures/chatProjection";
import { TimelineSync } from "../src/composables/timelineSync";
import { ConversationStore } from "@anywhere-x/conversation-skeleton";

/**
 * TL-04 的英文展示标题由引擎声明，产品在时间线投影时查翻译。
 * 表里没有的自定义 title 原样显示。标题缺失时统一显示工具名，名字也空时显示「工具」。
 */

/** 引擎 21 个内置工具的 title（`packages/engine/src/tools/**` 的 `title = …`，逐个核对过的全集）。 */
const ENGINE_TITLES = [
  "Read File",
  "Write File",
  "Edit File",
  "Apply Patch",
  "List Files",
  "Find Files",
  "Search Content",
  "Run Command",
  "Read Skill",
  "Wait Inbox",
  "Copy File",
  "Switch Workspace",
  "Change Directory",
  "Dispatch Subagent",
  "List Subagents",
  "Send Subagent Message",
  "Notify Parent",
  "Subagent Status",
  "Stop Subagent",
  "Stop Process",
  "List Processes",
] as const;

test("21 个内置工具的引擎 title 在中文表里都有中文名", () => {
  setLocale("zh-CN");
  assert.equal(ENGINE_TITLES.length, 21);
  for (const title of ENGINE_TITLES) {
    const shown = chatViewPolicy.titleOf?.("", title) ?? title;
    assert.notEqual(shown, title, `引擎 title「${title}」缺中文名`);
    assert.match(shown, /[\u4e00-\u9fa5]/, `引擎 title「${title}」的中文名不是中文：${shown}`);
  }
});

test("中文名与工具一一对应（不串名）", () => {
  setLocale("zh-CN");
  assert.equal(chatViewPolicy.titleOf?.("", "Read File"), "读取文件");
  assert.equal(chatViewPolicy.titleOf?.("", "Write File"), "写入文件");
  assert.equal(chatViewPolicy.titleOf?.("", "Edit File"), "编辑文件");
  assert.equal(chatViewPolicy.titleOf?.("", "List Files"), "列出目录");
  assert.equal(chatViewPolicy.titleOf?.("", "Find Files"), "查找文件");
  assert.equal(chatViewPolicy.titleOf?.("", "Search Content"), "搜索内容");
  assert.equal(chatViewPolicy.titleOf?.("", "Run Command"), "执行命令");
  assert.equal(chatViewPolicy.titleOf?.("", "Read Skill"), "读取技能");
  assert.equal(chatViewPolicy.titleOf?.("", "Wait Inbox"), "等待收件箱");
  assert.equal(chatViewPolicy.titleOf?.("", "Copy File"), "复制文件");
  assert.equal(chatViewPolicy.titleOf?.("", "Stop Process"), "停止进程");
  assert.equal(chatViewPolicy.titleOf?.("", "List Processes"), "列出进程");
  assert.equal(chatViewPolicy.titleOf?.("", "Notify Parent"), "通知主代理");
});

test("表里没有的 title 原样显示（MCP 自带标题）", () => {
  setLocale("zh-CN");
  // MCP 工具的 title 由服务端自由给：查不到就原文显示，不落进通用「工具」。
  assert.equal(displayNameOf("mcp__github__search", "Search GitHub issues"), "Search GitHub issues");
  // 特殊字符不能被当成插值 / linked message 编译：原样返回，不抛错、不丢字。
  assert.equal(displayNameOf("mcp__x__render", "Render {slot}"), "Render {slot}");
  assert.equal(displayNameOf("mcp__x__at", "Ping @someone"), "Ping @someone");
  assert.equal(displayNameOf("mcp__x__link", "@:chat.tool.tool"), "@:chat.tool.tool");
});

test("空 title 退工具名，工具名也空才退通用「工具」", () => {
  setLocale("zh-CN");
  assert.equal(displayNameOf("Read", ""), "Read");
  assert.equal(displayNameOf("", ""), "工具");
  // 未注册的工具（MCP）没有行 spec，也走同一条回退链。
  assert.equal(displayNameOf("mcp__foo__bar", ""), "mcp__foo__bar");
});

test("已退役的待办工具不再有注册覆盖：回退到引擎 title（退役契约）", () => {
  setLocale("zh-CN");
  // TodoWrite/TodoRead 随引擎待办清单一并退役，注册表不再镜像这两个名字；
  // 它们现在与任何未注册工具一样走通用回退链，不得再返回旧的固定动作词「待办清单」。
  assert.equal(displayNameOf("TodoWrite", "Write Todo List"), "Write Todo List");
  assert.equal(displayNameOf("TodoRead", "Read Todo List"), "Read Todo List");
});

test("英文环境的内置工具标题统一句首大写，自由标题保留原文", () => {
  setLocale("en");
  try {
    for (const title of ENGINE_TITLES) {
      const expected = title[0] + title.slice(1).toLowerCase();
      assert.equal(chatViewPolicy.titleOf?.("", title), expected, title);
    }
    assert.equal(chatViewPolicy.titleOf?.("mcp__github__search", "Search GitHub Issues"), undefined);
    assert.equal(displayNameOf("mcp__github__search", "Search GitHub Issues"), "Search GitHub Issues");
    // 中文标题在英文环境同样原样显示（旧数据 / 已本地化过的历史条目）。
    assert.equal(chatViewPolicy.titleOf?.("", "读取文件") ?? "读取文件", "读取文件");
  } finally {
    setLocale("zh-CN");
  }
});

// [tool, declared title, node title zh/en, card-row title zh/en].
// A write is filed under the one kind of work it is ("file edit"), so its node title names that category
// for the fold summary while its own card row still carries the declared wording.
for (const [name, title, nodeTitle, rowTitle] of [
  ["Read", "Read File", ["读取文件", "Read file"], ["读取文件", "Read file"]],
  ["Write", "Write File", ["文件编辑", "File edit"], ["写入文件", "Write file"]],
  ["List", "List Files", ["列出目录", "List files"], ["列出目录", "List files"]],
  ["Bash", "Run Command", ["执行命令", "Run command"], ["执行命令", "Run command"]],
] as const) {
  test(`${name}: 声明标题在流式、落库及终态路径都按当前语言翻译`, () => {
    setLocale("zh-CN");
    const store = new ConversationStore(`localized-${name}`);
    const sync = new TimelineSync(store, chatViewPolicy);
    sync.setLive({ rev: 1, items: { live: { key: "live", kind: "tool_call", call_id: "live", name, title, arguments: "", run_id: "r", step: 1 } } });
    const kinds = ["model.call.tool_call", "tool.dispatched", "tool.ended"];
    sync.docs({ timeline: kinds.map((kind, index) => ({
      entry_key: kind, kind, rev: 1, seq: index + 1, idx: 0, last_seq: index + 1, run_id: "r", step: index + 2,
      payload: { name, call_id: kind, title, ...(index === 2 ? { outcome: "completed" } : {}) },
    })) }, { kind: "summary" });
    try {
      // Back to Chinese at the end proves the switch is repeatable, not a one-way change.
      for (const [language, expected] of [["zh-CN", 0], ["en", 1], ["zh-CN", 0]] as const) {
        setLocale(language);
        sync.reproject();
        assert.equal(store.state.nodes.length, 4);
        for (const node of store.state.nodes) {
          assert.equal(node.title, nodeTitle[expected], `${language} node: ${node.key}`);
          // Only a file card has a row title of its own; Bash and List draw other cards.
          if (node.kind === "toolCall" && (name === "Read" || name === "Write")) {
            assert.equal(toFileView(node).toolTitle, rowTitle[expected], `${language} row: ${node.key}`);
          }
        }
      }
    } finally {
      setLocale("zh-CN");
    }
  });
}

test("MCP 实时卡和历史卡使用调用自己的显示标题，缺失时显示工具名", () => {
  const name = "fixture.search";
  const title = "Query @catalog {filter}";
  const live = { rev: 1, items: {
    draft: { key: "draft", kind: "tool_call" as const, call_id: "draft", name, title, arguments: "{}", run_id: "r", step: 1, started_at: 0, index: 0 },
    untitled: { key: "untitled", kind: "tool_call" as const, call_id: "untitled", name, arguments: "{}", run_id: "r", step: 2, started_at: 0, index: 0 },
  } };
  const history = [{ entry_key: "previous", kind: "tool.ended", rev: 1, seq: 1, idx: 0, last_seq: 1,
    run_id: "previous-run", step: 1, replaces: [], payload: { name, title: "Earlier search", outcome: "completed" } }];
  try {
    for (const language of ["en", "zh-CN"] as const) {
      setLocale(language);
      const nodes = projectWithLive(history, live, chatViewPolicy);
      assert.deepEqual(Object.fromEntries(nodes.map(node => [node.key, displayNameOf(name, String(node.title ?? ""))])), {
        previous: "Earlier search", draft: title, untitled: name,
      });
    }
  } finally {
    setLocale("zh-CN");
  }
});

test("会话待办和改名工具有中英文标题", () => {
  const tools = ["list_pending_requests", "resolve_approval", "answer_question", "rename_session", "list_session_subagents"];
  try {
    setLocale("zh-CN");
    assert.deepEqual(tools.map(name => displayNameOf(`anywhere.${name}`)), ["查看会话待办", "处理会话审批", "回答会话提问", "重命名会话", "查看会话子智能体"]);
    setLocale("en");
    assert.deepEqual(tools.map(name => displayNameOf(`anywhere.${name}`)), ["List pending requests", "Decide approval", "Answer question", "Rename session", "List session subagents"]);
  } finally { setLocale("zh-CN"); }
});

test('apply_patch: every draft, failure and confirmed result is one category; its rows keep the concrete action', () => {
  const store = new ConversationStore('patch-titles');
  const sync = new TimelineSync(store, chatViewPolicy);
  const call = { kind: 'tool_call', name: 'apply_patch', title: 'Apply Patch', run_id: 'r', step: 2 };
  sync.setLive({ rev: 1, items: {
    a: { ...call, key: 'a', call_id: 'a', index: 0, arguments: '*** Begin Patch\n*** Add File: a.txt\n+one' },
    b: { ...call, key: 'b', call_id: 'b', index: 1, arguments: '*** Begin Patch\n*** Update File: b.txt\n@@\n-x\n+y' },
  } });
  sync.docs({ timeline: ['failed', 'completed'].map((outcome, index) => ({
    entry_key: outcome, kind: 'tool.ended', rev: 1, seq: index + 1, idx: 0, last_seq: index + 1, run_id: 'r', step: 1,
    payload: { name: index ? 'apply_patch' : 'ApplyPatch', call_id: outcome, outcome, arguments: { input: '*** Begin Patch\n*** Delete File: x\n*** End Patch' },
      ...(index ? { file_change: { change: 'modified', path: 'y', added: 3, removed: 1, patch: '', patch_truncated: true } } : {}) },
  })) }, { kind: 'summary' });
  try {
    for (const [language, category, actions] of [
      ['zh-CN', '文件编辑', ['创建文件', '编辑文件', '删除文件', '编辑文件']],
      ['en', 'File edit', ['Create file', 'Edit file', 'Delete file', 'Edit file']],
    ] as const) {
      setLocale(language); sync.reproject();
      const nodes = ['a', 'b', 'failed', 'completed'].map(id => store.state.nodes.find(node => node.callId === id)!);
      // The node title feeds the fold summary: one category whatever the patch contains.
      assert.deepEqual(nodes.map(node => node.title), nodes.map(() => category));
      // Each row keeps saying what was done to which file.
      assert.deepEqual(nodes.map(node => toFileView(node).toolTitle), actions);
    }
  } finally { setLocale('zh-CN'); }
});
