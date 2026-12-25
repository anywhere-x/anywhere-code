import assert from "node:assert/strict";
import test from "node:test";
import {
  isToolCallIssued,
  longToolDurationLabel,
  toolCardStatePrefix,
  toolRowStatePrefix,
  toolCallCanExpand,
  toolCallDisplayName,
  toolCallInlineDetail,
  toolCallRowView,
} from "../src/components/chat/toolCallView";

test("仅名称的通用行在派发后才显示状态前缀", () => {
  assert.equal(toolCardStatePrefix("preparing"), "");
  assert.equal(toolCardStatePrefix("running"), "正在执行");
  // blocked=已派发被裁决挂起——属在途，状态字同一文案，挂起由「等待确认」
  // 状态标签承载。
  assert.equal(toolCardStatePrefix("blocked"), "正在执行");
  assert.equal(toolCardStatePrefix("done"), "工具执行");
  assert.equal(toolCardStatePrefix("error"), "工具执行");
  assert.equal(toolCardStatePrefix("interrupted"), "工具执行");
  assert.equal(toolCardStatePrefix("background"), "工具执行");
});

test("自带动作的工具始终以动作名称开头", () => {
  // 规范工具名（与引擎标题表 keys 同形；名单口径 = 注册表 selfDescribed）。
  for (const name of [
    "read", "write", "edit", "list", "glob", "grep", "copyfile",
    "switchworkspace", "changedirectory",
    "shelltasklist", "shelltaskkill",
    "skill",
    "DispatchSubagent", "SendSubagentMessage", "SendParentMessage",
    "ListSubagents", "SubagentStatus", "StopSubagent",
  ]) {
    for (const status of ["preparing", "running", "blocked", "done", "error"]) {
      assert.equal(toolRowStatePrefix(name, status), "", `${name}/${status}`);
    }
  }
});

test("MCP 和未映射工具在派发前只显示已有信息", () => {
  assert.equal(toolRowStatePrefix("mcp__web__search", "preparing"), "");
  assert.equal(toolRowStatePrefix("some_new_tool", "preparing"), "");
  assert.equal(toolRowStatePrefix("mcp__web__search", "running"), "正在执行");
  assert.equal(toolRowStatePrefix("mcp__web__search", "done"), "工具执行");
  assert.equal(toolRowStatePrefix("some_new_tool", "running"), "正在执行");
  assert.equal(toolRowStatePrefix("some_new_tool", "error"), "工具执行");
});

test("等待工具由沙漏图标和等待意图表达", () => {
  assert.equal(toolRowStatePrefix("WaitMailbox", "preparing"), "");
  assert.equal(toolRowStatePrefix("WaitMailbox", "running"), "");
  assert.equal(toolRowStatePrefix("WaitMailbox", "blocked"), "");
  assert.equal(toolRowStatePrefix("WaitMailbox", "done"), "");
  assert.equal(toolRowStatePrefix("WaitMailbox", "error"), "");
  assert.equal(toolRowStatePrefix("WaitMailbox", "interrupted"), "");
  assert.equal(toolRowStatePrefix("WaitMailbox", "background"), "");
});

// 设计契约：工具行按工具类型特化行首图标——
// Read 文件 / Skill 技能星标 / 待办清单 / Grep、Glob 与含 search 的 MCP 工具放大镜。

test("行首图标按工具类型特化", () => {
  const icon = (name: string) => toolCallRowView({ source: "builtin", status: "done", name }).headerIcon;
  assert.equal(icon("Read"), "read-file");
  assert.equal(icon("Write"), "create-file");
  assert.equal(icon("Edit"), "edit-file");
  assert.equal(icon("List"), "folder");
  assert.equal(icon("Skill"), "skill");
  assert.equal(icon("ShellTaskList"), "search");
  assert.equal(icon("ShellTaskKill"), "terminal");
  assert.equal(icon("Grep"), "search");
  assert.equal(icon("Glob"), "search");
  assert.equal(icon("mcp__web__web_search"), "search");
  // 子代理族的行首特化图标：派遣行用魔杖（dispatch-subagent，说的是"变出一个执行者去办事"），
  // 两个消息行（往下发 / 往上汇报）用同一枚对话气泡（send-message，说的是"一句话在
  // 两边之间传递"，方向由行内文案表达）——三类行靠图标 + 颜色一眼可分；等待收件箱是沙漏。
  // 名字一律取引擎工具名。
  assert.equal(icon("SendSubagentMessage"), "send-message");
  assert.equal(icon("sendsubagentmessage"), "send-message");
  assert.equal(icon("SendParentMessage"), "send-message");
  assert.equal(icon("DispatchSubagent"), "dispatch-subagent");
  assert.equal(icon("dispatchsubagent"), "dispatch-subagent");
  // 查询类工具（列出进程 / 列出子代理 / 查看子代理状态）：放大镜。
  assert.equal(icon("ListSubagents"), "search");
  assert.equal(icon("SubagentStatus"), "search");
  // 停止操作仍是通用/终端类，不是放大镜。
  assert.equal(icon("StopSubagent"), "tool");
  // 切换/设置工作空间：switch 图标（原 dispatch.svg 改名——语义是双向切换箭头）。
  assert.equal(icon("SwitchWorkspace"), "switch");
  assert.equal(icon("ChangeDirectory"), "switch");
  assert.equal(icon("WaitMailbox"), "hourglass");
  assert.equal(icon("waitmailbox"), "hourglass");
});

test("未特化的工具回退通用/MCP 图标，状态展示不受影响", () => {
  // ResetTools 是历史遗留的工具名（引擎现行 22 个内置工具里没有它），代表「注册表未特化」这一档。
  assert.equal(toolCallRowView({ source: "builtin", status: "done", name: "ResetTools" }).headerIcon, "tool");
  assert.equal(toolCallRowView({ source: "mcp", status: "done", name: "mcp__web__fetch_page" }).headerIcon, "tool");
  const running = toolCallRowView({ source: "builtin", status: "running", name: "Grep" });
  assert.equal(running.headerIcon, "search");
  assert.equal(running.statusIcon, "loading");
  assert.equal(running.statusText, "执行中");
});

test("生成参数时保留工具图标和活动样式，状态文案留空", () => {
  for (const name of ["Read", "mcp__web__search", "WaitMailbox", "DispatchSubagent"]) {
    const preparing = toolCallRowView({ source: "builtin", status: "preparing", name });
    const running = toolCallRowView({ source: "builtin", status: "running", name });
    assert.equal(preparing.headerIcon, running.headerIcon, name);
    assert.equal(preparing.statusText, "", name);
    assert.equal(preparing.statusIcon, null, name);
    assert.notEqual(running.statusText, "", name);
    assert.equal(preparing.active, true, name);
  }
});

// 设计契约：行内摘要从入参提取关键信息（名称 · 摘要），入参流未完整时不展示。

test("Read 行内只展示文件名", () => {
  assert.equal(toolCallInlineDetail("Read", JSON.stringify({ file_path: "/a/b.ts" })), "b.ts");
  assert.equal(toolCallInlineDetail("Read", JSON.stringify({ path: "/a/README.md" })), "README.md");
  assert.equal(toolCallInlineDetail("Read", JSON.stringify({ file_path: "no-ext" })), "no-ext");
});

test("Write/Edit 行内只展示文件名，List 展示目录路径", () => {
  assert.equal(toolCallInlineDetail("Write", JSON.stringify({ file_path: "/a/new.ts", content: "x" })), "new.ts");
  assert.equal(toolCallInlineDetail("Edit", JSON.stringify({ file_path: "/a/b/c.ts", old_string: "a", new_string: "b" })), "c.ts");
  assert.equal(toolCallInlineDetail("List", JSON.stringify({ path: "src/components" })), "src/components");
  assert.equal(toolCallInlineDetail("List", JSON.stringify({})), "");
});

test("Grep/Glob 行内展示搜索词", () => {
  assert.equal(toolCallInlineDetail("Grep", JSON.stringify({ pattern: "TODO", path: "/a" })), "TODO");
  assert.equal(toolCallInlineDetail("Glob", JSON.stringify({ pattern: "**/*.test.ts" })), "**/*.test.ts");
});

test("进程/工作空间/复制文件工具行内展示关键入参", () => {
  assert.equal(toolCallInlineDetail("ShellTaskKill", JSON.stringify({ process_id: "p-123" })), "p-123");
  assert.equal(toolCallInlineDetail("SwitchWorkspace", JSON.stringify({ workspace_id: "ws-2" })), "ws-2");
  assert.equal(toolCallInlineDetail("ChangeDirectory", JSON.stringify({ path: "/ws/x" })), "/ws/x");
  assert.equal(
    toolCallInlineDetail("CopyFile", JSON.stringify({ source_path: "/a.ts", target_path: "/b.ts" })),
    "/a.ts·/b.ts",
  );
  // 子代理寻址类：agent_id。
  assert.equal(toolCallInlineDetail("StopSubagent", JSON.stringify({ agent_id: "sa-1" })), "sa-1");
  assert.equal(toolCallInlineDetail("SubagentStatus", JSON.stringify({ agent_id: "sa-1" })), "sa-1");
});

test("等待工具行内展示 wait_for（引擎 schema 的等待说明字段）", () => {
  assert.equal(toolCallInlineDetail("WaitMailbox", JSON.stringify({ wait_for: "子代理结果" })), "子代理结果");
  assert.equal(toolCallInlineDetail("WaitMailbox", JSON.stringify({})), "");
});

test("Skill 行内展示技能名", () => {
  assert.equal(toolCallInlineDetail("Skill", JSON.stringify({ skill: "browser-use" })), "browser-use");
  assert.equal(toolCallInlineDetail("Skill", JSON.stringify({})), "");
});

test("等待工具展示模型提供的 wait_for", () => {
  // 引擎 WaitMailbox 的参数名是 wait_for（TL-15：先于 timeout_ms 写、
  // 显示在等待卡片上）；旧数据里的 intent 字段不再读取。
  const inboxArgs = JSON.stringify({ wait_for: "等待代码审查结果" });
  const inboxArgs2 = JSON.stringify({ wait_for: "等待开发服务器启动" });
  assert.equal(toolCallInlineDetail("WaitMailbox", inboxArgs), "等待代码审查结果");
  assert.equal(toolCallInlineDetail("WaitMailbox", inboxArgs2), "等待开发服务器启动");
  assert.equal(toolCallInlineDetail("WaitMailbox", JSON.stringify({})), "");

  // 有 wait_for 时只显示具体意图，不拼接或重复通用等待标题。
  assert.equal(
    toolCallDisplayName("WaitMailbox", "等待收件箱", inboxArgs),
    "等待代码审查结果",
  );
  assert.equal(
    toolCallDisplayName("WaitMailbox", "等待收件箱", inboxArgs2),
    "等待开发服务器启动",
  );
  // 旧消息没有 wait_for 时，回退后端下发的通用标题。
  assert.equal(
    toolCallDisplayName("WaitMailbox", "等待收件箱", JSON.stringify({})),
    "等待收件箱",
  );
  // 非等待工具保留既有标题展示规则。
  assert.equal(toolCallDisplayName("Read", "读取文件", JSON.stringify({ file_path: "/a.ts" })), "读取文件");
});

test("等待工具不可展开，其它工具行保持可展开", () => {
  assert.equal(toolCallCanExpand("WaitMailbox", "running"), false);
  assert.equal(toolCallCanExpand("WaitMailbox", "done"), false);
  assert.equal(toolCallCanExpand("Read", "running"), true);
  assert.equal(toolCallCanExpand("Read", "blocked"), false);
  assert.equal(toolCallCanExpand("Bash", "preparing"), false);
  assert.equal(toolCallCanExpand("Edit", "preparing"), true);
  assert.equal(toolCallCanExpand("Write", "preparing"), true);
});

test("入参缺失或非完整 JSON 时不展示摘要", () => {
  assert.equal(toolCallInlineDetail("Skill", ""), "");
  assert.equal(toolCallInlineDetail("Skill", '{"skill": "br'), "");
  assert.equal(toolCallInlineDetail("ResetTools", JSON.stringify({ file_path: "/a" })), "");
});

test("超长文件名也不截断，换行由展示层兜底", () => {
  const longName = `${"a".repeat(120)}.ts`;
  assert.equal(
    toolCallInlineDetail("Read", JSON.stringify({ file_path: `/deep/dir/${longName}` })),
    longName,
  );
});

test("超长摘要截断加省略号", () => {
  const detail = toolCallInlineDetail(
    "Grep",
    JSON.stringify({ pattern: "长".repeat(100) }),
  );
  assert.ok(detail.endsWith("…"));
  assert.ok(detail.length <= 82);
});


test("子代理卡可点时机：参数流式期（preparing）不给点，调用发出后全阶段可点", () => {
  // 门禁 = 「调用已发出」而不是「已落账」：args 还在流时子身份只能靠任务
  // 文本/模式回退去猜，点开像是打开了别的东西；一发出就能点开看进度。
  assert.equal(isToolCallIssued("preparing"), false);
  assert.equal(isToolCallIssued("running"), true);
  assert.equal(isToolCallIssued("blocked"), true);
  assert.equal(isToolCallIssued("done"), true);
  assert.equal(isToolCallIssued("error"), true);
  assert.equal(isToolCallIssued("interrupted"), true);
  assert.equal(isToolCallIssued("background"), true);
});

test("长耗时读数：仅最终耗时超过 3 分钟时给文案", () => {
  // 阈值以下（含秒级/分钟级短调用）不打扰。
  assert.equal(longToolDurationLabel(undefined), "");
  assert.equal(longToolDurationLabel(null), "");
  assert.equal(longToolDurationLabel(0), "");
  assert.equal(longToolDurationLabel(179_999), "");
  // 恰好 3 分钟起显示，格式走 formatDuration。
  assert.equal(longToolDurationLabel(180_000), "3分钟");
  assert.equal(longToolDurationLabel(195_000), "3分15秒");
  assert.equal(longToolDurationLabel(7_200_000), "2小时");
  // 非有限值不外泄。
  assert.equal(longToolDurationLabel(Number.NaN), "");
  assert.equal(longToolDurationLabel(Number.POSITIVE_INFINITY), "");
});
