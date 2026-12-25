<template>
  <!--
    Tool-card row-surface acceptance page (`#/spec/tool-cards`, for development/acceptance, not part of product navigation —
    a standalone development preview entry).

    It mounts the **real components** (ToolCallItem / ShellCard / FileActionCard /
    InboxMessageCard) directly, and all styles come from the components' own scoped CSS and the product theme: this page
    copies no rule, so what is measured here is what the product shows.

    Each case renders side by side at 620 / 440 / 300 host widths (the chat column shrinks to these when the window is
    narrow or the right panel is open), and **fails automatically**:

      1. a card row container must not have `scrollWidth > clientWidth` (content painted outside the row box);
      2. fixed copy (status words / action words / countdown / counters / durations) must not be clipped;
      3. in-row path names must stay on one line and ellipsize within their own bounds when too long.

    Open this page after changing any tool-card style: it only passes when "N squeezed cases" at the top is 0.
  -->
  <div ref="rootEl" class="spec">
    <header class="spec-bar">
      <strong>{{ t("spec.title") }}</strong>
      <span class="meta">{{ t("spec.meta") }}</span>
      <span class="verdict" :class="allPass ? 'is-pass' : 'is-fail'">
        {{ total === 0 ? t("spec.pending") : allPass ? t("spec.allPass", { total }) : t("spec.failing", { failing, total }) }}
      </span>
      <span class="actions">
        <button type="button" :class="{ 'is-on': demoing }" @click="setDemoing(!demoing)">
          {{ demoing ? t("spec.pauseDemo") : t("spec.playDemo") }}
        </button>
        <button type="button" @click="expandAll(true)">{{ t("spec.expandAll") }}</button>
        <button type="button" @click="expandAll(false)">{{ t("spec.collapseAll") }}</button>
        <button type="button" @click="auditAll">{{ t("spec.recheck") }}</button>
      </span>
    </header>

    <div v-for="c in cases" :key="c.id" class="case" :data-case-id="c.id" :data-tool-name="c.tool?.name ?? c.shell?.name ?? (c.render === 'file' ? (c.id === 'write' ? 'Write' : 'Edit') : undefined)">
      <div class="case-head">
        <span class="case-idx">{{ c.idx }}</span>
        <span class="case-title">{{ t(c.titleKey) }}</span>
        <code class="case-branch">{{ t(c.branchKey) }}</code>
      </div>
      <div class="lanes">
        <div
          v-for="w in widths"
          :key="w"
          class="lane"
          :data-width="w"
          :class="{ 'is-bad': verdictOf(c.id, w).length > 0 }"
          :style="{ width: `${w}px` }"
        >
          <div class="lane-head">
            <span class="lane-tag">{{ w }}px</span>
            <span v-if="verdictOf(c.id, w).length" class="lane-bad">{{ verdictOf(c.id, w).join(" · ") }}</span>
            <span v-else class="lane-ok">{{ t("spec.laneOk") }}</span>
          </div>
          <component
            :is="toolComponents[c.tool?.name ?? ''] ?? ToolCallItem"
            v-if="c.render === 'tool' && c.tool"
            :tool-call="c.tool"
            :current-device-id="'local'"
          />
          <ShellCard v-else-if="c.render === 'shell' && c.shell" :shell="c.shell" />
          <FileActionCard v-else-if="c.render === 'file' && c.file" :file="c.file" />
          <InboxMessageCard
            v-else-if="c.render === 'inbox' && c.inbox"
            :notice-kind="c.inbox.noticeKind"
            :title="c.inbox.title"
            :detail="c.inbox.detail"
          />
          <ThinkingBlock
            v-else-if="c.render === 'thinking'"
            :text="thinkingText"
            :streaming="thinkingStreaming"
            :started-at="thinkingStartedAt"
          />
        </div>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onMounted, onUnmounted, provide, ref } from "vue";
import ToolCallItem from "../components/chat/ToolCallItem.vue";
import type { ToolCall } from "../components/chat/toolcards/types";
import ReadCard from "../components/chat/toolcards/cards/ReadCard.vue";
import ListCard from "../components/chat/toolcards/cards/ListCard.vue";
import GlobCard from "../components/chat/toolcards/cards/GlobCard.vue";
import GrepCard from "../components/chat/toolcards/cards/GrepCard.vue";
import CopyFileCard from "../components/chat/toolcards/cards/CopyFileCard.vue";
import SwitchWorkspaceCard from "../components/chat/toolcards/cards/SwitchWorkspaceCard.vue";
import ChangeDirectoryCard from "../components/chat/toolcards/cards/ChangeDirectoryCard.vue";
import SkillCard from "../components/chat/toolcards/cards/SkillCard.vue";
import WaitMailboxCard from "../components/chat/toolcards/cards/WaitMailboxCard.vue";
import ShellTaskListCard from "../components/chat/toolcards/cards/ShellTaskListCard.vue";
import ShellTaskKillCard from "../components/chat/toolcards/cards/ShellTaskKillCard.vue";
import DispatchSubagentCard from "../components/chat/toolcards/cards/DispatchSubagentCard.vue";
import SendSubagentMessageCard from "../components/chat/toolcards/cards/SendSubagentMessageCard.vue";
import SendParentMessageCard from "../components/chat/toolcards/cards/SendParentMessageCard.vue";
import StopSubagentCard from "../components/chat/toolcards/cards/StopSubagentCard.vue";
import ListSubagentsCard from "../components/chat/toolcards/cards/ListSubagentsCard.vue";
import SubagentStatusCard from "../components/chat/toolcards/cards/SubagentStatusCard.vue";
import ShellCard, { type ShellCall } from "../components/chat/ShellCard.vue";
import FileActionCard, { type FileAction } from "../components/chat/FileActionCard.vue";
import InboxMessageCard from "../components/chat/InboxMessageCard.vue";
import ThinkingBlock from "../components/chat/ThinkingBlock.vue";
import { SUBAGENT_FACTS_KEY, type DispatchFact } from "../components/chat/dispatchCardView";
import { fileActionFromTool } from "../utils/fileActionView";
import { useLocale } from "../composables/useLocale";

const { t } = useLocale();
// The thinking card's `.think-block/.think-header/.think-body` do not live in a component but in this **global** stylesheet
// (only ChatSkeletonTimeline imports it in the whole repo). This page is a standalone route: without importing it explicitly
// the thinking card header has no display:flex and the preview row drops to the second line — the whole card looks wrong.
// Do not delete this line: it is what lets this page faithfully reflect the product.
import "../components/chat/MessageTimeline.css";

/** Three host widths: wide column (default chat area) / medium column (sidebar open) / narrow column (narrow window + sidebar). */
const widths = [620, 440, 300];

// Fixtures mount the current product's custom cards directly.
const toolComponents: Record<string, import("vue").Component> = {
  Read: ReadCard,
  List: ListCard,
  Glob: GlobCard,
  Grep: GrepCard,
  CopyFile: CopyFileCard,
  SwitchWorkspace: SwitchWorkspaceCard,
  ChangeDirectory: ChangeDirectoryCard,
  Skill: SkillCard,
  WaitMailbox: WaitMailboxCard,
  ShellTaskList: ShellTaskListCard,
  ShellTaskKill: ShellTaskKillCard,
  DispatchSubagent: DispatchSubagentCard,
  SendSubagentMessage: SendSubagentMessageCard,
  SendParentMessage: SendParentMessageCard,
  StopSubagent: StopSubagentCard,
  ListSubagents: ListSubagentsCard,
  SubagentStatus: SubagentStatusCard,
};

/** Classes carrying **fixed copy**: being clipped means squeezing (ellipsis on variable segments is not in this set). */
const FIXED_TEXT_SELECTOR = [
  ".tool-row-state",
  ".tool-row-name.is-fixed",
  ".tool-row-duration",
  ".tool-wait-countdown",
  ".shell-action-label",
  ".file-operation-label",
  ".inbox-msg-lead",
  ".sa-state",
  ".dispatch-row-action",
].join(",");

/** Card row container: it must be wide enough for its content, otherwise the content is painted outside the row box and covers its neighbours.
 *  A thinking card's header is the same kind of "one-line summary", so it is covered here too. */
const ROW_SELECTOR = ".tool-row, .shell-header, .file-action-header, .inbox-msg-row, .think-header";

const LONG_FILE =
  "/workspace/anywhere/frontend/src/components/chat/ToolCallItem.vue";

function tool(patch: Partial<ToolCall>): ToolCall {
  return {
    id: "call_spec",
    name: "tool",
    source: "builtin",
    serverName: "",
    title: "",
    args: "",
    result: "",
    status: "done",
    ...patch,
  };
}

/** Inputs for the waiting tool: intent is the row-surface body (displayName is taken straight from it), the longest common source. */
const WAIT_INTENT =
  "等待子代理 explore 把 docs/07-引擎模块全景 下所有依赖文档读完，并给出「哪些包允许被谁依赖」的结论后再继续核对";

/** Subagent task body (the dispatch card's title row shows it directly). */
const DISPATCH_TASK =
  "你是执行者。请严格按下面的顺序完成这件事，并在最后如实汇报观察到的事实，不要编造结果。第 1 步：逐个读取 docs/00 与 docs/07 下的依赖宪法文档并记录每个包的职责与禁止方向；第 2 步：逐条与当前代码实际 import 情况比对；第 3 步：把结果整理成对照表。";

type Case = {
  id: string;
  idx: string;
  /** Message keys, not literal copy: the table stays reactive to a language switch. */
  titleKey: string;
  branchKey: string;
  render: "tool" | "shell" | "file" | "inbox" | "thinking";
  tool?: ToolCall;
  shell?: ShellCall;
  file?: FileAction;
  inbox?: { noticeKind: string; title: string; detail: string };
};

/** Provide a live dispatch fact so the preview uses the same identity path as ChatView. */
const dispatchFacts = ref<Map<string, DispatchFact>>(new Map([
  ["call_spec_running", {
    toolCallId: "call_spec_running",
    firstRoundState: null,
    firstRoundKnown: true,
    dispatchRunId: 'run-spec-running',
    state: "running",
    agentLabel: "代码审查员",
    agentKind: "builtin",
    firstRoundStartedAt: new Date(Date.now() - 192_000).toISOString(),
    firstRoundFinishedAt: null,
    awaitsProduct: false,
    todos: [],
  } satisfies DispatchFact],
]));
provide(SUBAGENT_FACTS_KEY, dispatchFacts);

const cases: Case[] = [
  {
    id: "dispatch",
    idx: "01",
    titleKey: "spec.caseTitle.dispatch",
    branchKey: "spec.branch.isDispatchTool",
    render: "tool",
    tool: tool({
      name: "DispatchSubagent",
      title: "派遣子代理",
      // Current engine contract: {name, task_title, inherit_context, task} — the title is task_title and
      // task is the full instruction body sent down. The card's row surface should only show the title.
      args: JSON.stringify({
        name: "code-reviewer",
        task_title: "核对 22 个工具卡分支在三档宽度下的收缩行为",
        inherit_context: false,
        task: DISPATCH_TASK,
      }),
      result: JSON.stringify({
        child_agent_id: "agent_spec_1",
        agent_label: "代码审查员-负责工具卡排版审查与结论输出",
        agent_kind: "builtin",
        status: "completed",
      }),
      executionTimeMs: 192000,
    }),
  },
  {
    id: "dispatch-running",
    idx: "02",
    titleKey: "spec.caseTitle.dispatchRunning",
    branchKey: "spec.branch.isDispatchTool",
    render: "tool",
    tool: tool({
      id: "call_spec_running",
      name: "DispatchSubagent",
      title: "派遣子代理",
      args: JSON.stringify({
        name: "code-reviewer",
        task_title: "核对 22 个工具卡分支在三档宽度下的收缩行为",
        inherit_context: false,
        task: DISPATCH_TASK,
      }),
      status: "running",
      result: "",
    }),
  },
  {
    id: "send",
    idx: "03",
    titleKey: "spec.caseTitle.send",
    branchKey: "spec.branch.isSendCard",
    render: "tool",
    tool: tool({
      name: "SendSubagentMessage",
      title: "发送消息",
      args: JSON.stringify({
        agent_id: "agent_spec_1",
        task_title: "取消第二段计数，只收尾第一段并把已核对过的依赖文档清单回报上来",
        task: "## 追加要求\n\n- 取消第二段从一数到二十的计数\n- 只收尾第一段\n- 把已经核对过的依赖文档清单回报上来\n",
      }),
      result: JSON.stringify({ status: "sent", agent_label: "代码审查员", agent_name: "code-reviewer" }),
    }),
  },
  {
    id: "report",
    idx: "04",
    titleKey: "spec.caseTitle.report",
    branchKey: "spec.branch.isReport",
    render: "tool",
    tool: tool({
      name: "SendParentMessage",
      title: "向上汇报",
      args: JSON.stringify({
        title: "第一段计数已完成，附上依赖宪法里三处已经漂移的包依赖结论与本轮核对范围",
        body: "## 观察\n\n1. routers 层直接 import 了 core 的内部结构体\n2. run_core 反向依赖 engine 的私有包\n",
        wake: true,
      }),
      result: JSON.stringify({ delivered: true }),
    }),
  },
  {
    id: "wait",
    idx: "05",
    titleKey: "spec.caseTitle.wait",
    branchKey: "spec.branch.isWaitTool",
    render: "tool",
    tool: tool({
      name: "WaitMailbox",
      title: "等待收件箱消息",
      args: JSON.stringify({ wait_for: WAIT_INTENT, timeout_ms: 180000 }),
      status: "running",
      result: "",
      startedAt: Math.floor(Date.now() / 1000) - 20,
      deadline: Math.floor(Date.now() / 1000) + 160,
    }),
  },
  {
    id: "read",
    idx: "06",
    titleKey: "spec.caseTitle.read",
    branchKey: "spec.branch.detailIsFileName",
    render: "tool",
    tool: tool({
      name: "Read",
      title: "读取文件",
      args: JSON.stringify({ file_path: LONG_FILE }),
      result: JSON.stringify({ ok: true }),
    }),
  },
  {
    id: "grep",
    idx: "07",
    titleKey: "spec.caseTitle.grep",
    branchKey: "spec.branch.inlineDetail",
    render: "tool",
    tool: tool({
      name: "Grep",
      title: "搜索内容",
      args: JSON.stringify({ path: "/workspace/anywhere/frontend/src", pattern: "dispatchCardStatus|lookupDispatchFact|subagentDispatchView|awaitsProduct" }),
      result: JSON.stringify({ matches: 4 }),
    }),
  },
  {
    id: "glob",
    idx: "08",
    titleKey: "spec.caseTitle.glob",
    branchKey: "spec.branch.inlineDetail",
    render: "tool",
    tool: tool({
      name: "Glob",
      title: "查找文件",
      args: JSON.stringify({ pattern: "**/*.{vue,ts,mjs,cjs,json,md,yaml,yml,toml}", path: "/workspace/anywhere" }),
      result: JSON.stringify({ files: [] }),
    }),
  },
  {
    id: "list",
    idx: "09",
    titleKey: "spec.caseTitle.list",
    branchKey: "spec.branch.inlineDetail",
    render: "tool",
    tool: tool({
      name: "List",
      title: "列出目录",
      args: JSON.stringify({ path: "/workspace/anywhere/frontend/src/components/chat" }),
      result: JSON.stringify({ entries: [] }),
    }),
  },
  {
    id: "skill",
    idx: "10",
    titleKey: "spec.caseTitle.skill",
    branchKey: "spec.branch.inlineDetail",
    render: "tool",
    tool: tool({
      name: "Skill",
      title: "查看技能",
      args: JSON.stringify({ skill: "dingtalk-aicard-extremely-long-skill-name-for-spec" }),
      result: JSON.stringify({ ok: true }),
    }),
  },
  {
    id: "copyfile",
    idx: "11",
    titleKey: "spec.caseTitle.copyFile",
    branchKey: "spec.branch.inlineDetail",
    render: "tool",
    tool: tool({
      name: "CopyFile",
      title: "复制文件",
      args: JSON.stringify({
        source_path: "/workspace/anywhere/frontend/src/components/chat/ToolCallItem.vue",
        target_path: "/tmp/toolcard-spec/ToolCallItem.copy.vue",
      }),
      result: JSON.stringify({ ok: true }),
    }),
  },
  {
    id: "switchworkspace",
    idx: "12",
    titleKey: "spec.caseTitle.switchWorkspace",
    branchKey: "spec.branch.switchWorkspace",
    render: "tool",
    tool: tool({
      name: "SwitchWorkspace",
      title: "切换空间",
      args: JSON.stringify({ workspace_id: "workspace-spec" }),
      result: JSON.stringify({ ok: true }),
    }),
  },
  {
    id: "shelltask",
    idx: "13",
    titleKey: "spec.caseTitle.shellTask",
    branchKey: "spec.branch.shellTaskTools",
    render: "tool",
    tool: tool({
      name: "ShellTaskList",
      title: "查看后台进程",
      args: JSON.stringify({ process_id: "proc_01M6B4HM7347WSX1RT11XNCC06" }),
      result: JSON.stringify({ lines: [] }),
    }),
  },
  {
    id: "mcp",
    idx: "14",
    titleKey: "spec.caseTitle.mcp",
    branchKey: "spec.branch.genericFallback",
    render: "tool",
    tool: tool({
      name: "mcp__doc_server__render_page",
      source: "mcp",
      serverName: "doc-server",
      title: "",
      args: JSON.stringify({ fullPage: true }),
      result: JSON.stringify({ ok: true }),
    }),
  },
  {
    id: "mcp-search",
    idx: "15",
    titleKey: "spec.caseTitle.mcpSearch",
    branchKey: "spec.branch.searchIcon",
    render: "tool",
    tool: tool({
      name: "mcp__web-search-prime__web_search_prime",
      source: "mcp",
      serverName: "web-search-prime",
      title: "",
      args: JSON.stringify({ search_query: "vite flexbox min-width 0 text-overflow ellipsis" }),
      result: JSON.stringify({ ok: true }),
    }),
  },
  {
    id: "longduration",
    idx: "16",
    titleKey: "spec.caseTitle.longDuration",
    branchKey: "spec.branch.longDurationLabel",
    render: "tool",
    tool: tool({
      name: "Grep",
      title: "搜索内容",
      args: JSON.stringify({ pattern: "dependency" }),
      result: JSON.stringify({ matches: 2 }),
      executionTimeMs: 245000,
    }),
  },
  {
    id: "error",
    idx: "17",
    titleKey: "spec.caseTitle.error",
    branchKey: "spec.branch.statusIcon",
    render: "tool",
    tool: tool({
      name: "Grep",
      title: "搜索内容",
      args: JSON.stringify({ pattern: "dependency" }),
      result: JSON.stringify({ error: "scan budget exceeded" }),
      status: "error",
    }),
  },
  {
    id: "shell",
    idx: "18",
    titleKey: "spec.caseTitle.shell",
    branchKey: "spec.branch.shellCard",
    render: "shell",
    shell: {
      id: "call_spec_shell",
      name: "Bash",
      title: "执行命令",
      command:
        "rg -n --no-heading -S 'text-overflow|white-space|min-width|flex-shrink' frontend/src/components/chat/*.vue | sed -E 's/^([^:]+):([0-9]+):/\\1:\\2\\t/' | sort -u | head -200",
      cwd: "/path/to/anywhere-code",
      purpose: "扫一遍全部工具卡组件的省略号与收缩声明，找出缺 flex:none / 缺 overflow 的行",
      output: "",
      backgrounded: false,
      status: "done",
      executionTimeMs: 12000,
    },
  },
  {
    id: "shell-no-intent-running",
    idx: "19",
    titleKey: "spec.caseTitle.shellNoIntentRunning",
    branchKey: "spec.branch.headerDetail",
    render: "shell",
    shell: {
      id: "call_spec_shell_running",
      name: "Bash",
      title: "执行命令",
      command:
        "rg -n --no-heading -S 'text-overflow|white-space|min-width|flex-shrink' frontend/src/components/chat/*.vue | sed -E 's/^([^:]+):([0-9]+):/\\1:\\2\\t/' | sort -u | head -200",
      cwd: "",
      purpose: "",
      output: "",
      backgrounded: false,
      status: "running",
    },
  },
  {
    id: "shell-no-intent-done",
    idx: "20",
    titleKey: "spec.caseTitle.shellNoIntentDone",
    branchKey: "spec.branch.headerDetail",
    render: "shell",
    shell: {
      id: "call_spec_shell_done",
      name: "Bash",
      title: "执行命令",
      command:
        "rg -n --no-heading -S 'text-overflow|white-space|min-width|flex-shrink' frontend/src/components/chat/*.vue | sed -E 's/^([^:]+):([0-9]+):/\\1:\\2\\t/' | sort -u | head -200",
      cwd: "",
      purpose: "",
      output: "",
      backgrounded: false,
      status: "done",
      executionTimeMs: 9000,
    },
  },
  {
    id: "file",
    idx: "21",
    titleKey: "spec.caseTitle.file",
    branchKey: "spec.branch.fileActionCard",
    render: "file",
    file: fileActionFromTool({
      toolName: "Edit",
      title: t("Edit File"),
      callId: "call_spec_file",
      arguments: JSON.stringify({ file_path: LONG_FILE, old_string: "a", new_string: "b" }),
      status: "completed",
      fileChange: {
        path: LONG_FILE,
        change: "modified",
        added: 12,
        removed: 3,
        patch:
          "@@ -1,3 +1,3 @@\n-const a = 1;\n+const a = 2;\n const b = 3;\n@@ -10,2 +10,2 @@\n-export default x;\n+export default y;\n",
      },
    }),
  },
  {
    id: "inbox",
    idx: "22",
    titleKey: "spec.caseTitle.inbox",
    branchKey: "spec.branch.inboxMessageCard",
    render: "inbox",
    inbox: {
      noticeKind: "inbox.subagent_result",
      title: "代码审查员已完成 frontend/src/components/chat 下全部工具卡的排版审查并给出三条结论",
      detail: "## 结论\n\n1. 待办清单头部固定标签被压到 16px\n2. 展开清单单行截断\n3. 发送卡在窄列溢出行框\n",
    },
  },
  {
    id: "thinking",
    idx: "23",
    titleKey: "spec.caseTitle.thinking",
    branchKey: "spec.branch.thinkPreviewLine",
    render: "thinking",
  },

  {
    id: "write", idx: "24", titleKey: "spec.caseTitle.write", branchKey: "spec.branch.fileActionWrite", render: "file",
    file: fileActionFromTool({
      toolName: "Write", title: t("Write File"), callId: "call_spec_write", status: "completed",
      arguments: JSON.stringify({ file_path: "/tmp/toolcard-spec/example.ts", content: "export const example = 1;\n" }),
      fileChange: { path: "/tmp/toolcard-spec/example.ts", change: "created", added: 1, removed: 0, patch: "@@ -0,0 +1 @@\n+export const example = 1;\n" },
    }),
  },
  {
    id: "changedirectory", idx: "25", titleKey: "spec.caseTitle.changeDirectory", branchKey: "spec.branch.changeDirectoryCard", render: "tool",
    tool: tool({ name: "ChangeDirectory", title: "设置工作目录", args: JSON.stringify({ path: "/tmp/toolcard-spec/project" }), result: JSON.stringify({ ok: true }),
      workspaces: { current_workspace_id: "workspace-spec", list: [{ id: "workspace-spec", cwd: "/tmp/toolcard-spec/project" }] } }),
  },
  {
    id: "shelltaskkill", idx: "26", titleKey: "spec.caseTitle.shellTaskKill", branchKey: "spec.branch.shellTaskKillCard", render: "tool",
    tool: tool({ name: "ShellTaskKill", title: "停止后台进程", args: JSON.stringify({ process_id: "proc_spec" }), result: JSON.stringify({ process_id: "proc_spec", state: "stopped" }) }),
  },
  {
    id: "stopsubagent", idx: "27", titleKey: "spec.caseTitle.stopSubagent", branchKey: "spec.branch.stopSubagentCard", render: "tool",
    tool: tool({ name: "StopSubagent", title: "停止子代理", args: JSON.stringify({ agent_id: "agent_spec_1" }), result: JSON.stringify({ status: "cancelled" }) }),
  },
  {
    id: "listsubagents", idx: "28", titleKey: "spec.caseTitle.listSubagents", branchKey: "spec.branch.listSubagentsCard", render: "tool",
    tool: tool({ name: "ListSubagents", title: "查看子代理", args: "{}", result: JSON.stringify({ items: [] }) }),
  },
  {
    id: "subagentstatus", idx: "29", titleKey: "spec.caseTitle.subagentStatus", branchKey: "spec.branch.subagentStatusCard", render: "tool",
    tool: tool({ name: "SubagentStatus", title: "查看子代理状态", args: JSON.stringify({ agent_id: "agent_spec_1" }), result: JSON.stringify({ state: "completed" }) }),
  },
];

// —— animation demo ——————————————————————————————————————————————————
//
// The thinking card transitions at the moment "one line of copy is replaced", which a static fixture never shows.
// So the same data is driven on a beat here: the thinking card's preview swaps line by line, making the
// `.think-line-*` transitions directly visible on the page.

/** One beat per swap; 1.6s is far longer than the 0.24s transition, so "finish, then next sentence" is clearly visible. */
const DEMO_TICK_MS = 1600;
const THINK_SCRIPT = [
  "正在核对 router 层的 import 方向与依赖宪法是否一致…",
  "engine 侧的 run_core 反过来依赖了 core 的私有结构体，先记下来…",
  "activity_delta 的折叠器需要补一组端口级回放测试…",
  "docstring 里还残留着旧文档路径和计划编号，按注释口径清一遍…",
  "最后把四条结论合成一份对照表，交给主代理汇报…",
];

const demoing = ref(false);
const thinkingStreaming = ref(true);
const thinkingStartedAt = Date.now() - 24_000;
const thinkingText = ref(THINK_SCRIPT[0]);
let thinkCursor = 0;
let demoTimer: ReturnType<typeof setInterval> | null = null;

/** Thinking card: append a new last line — changing `lastThinkLine` triggers one full-line transition. */
function rotateThinkingLine(): void {
  thinkCursor = (thinkCursor + 1) % THINK_SCRIPT.length;
  thinkingText.value = thinkCursor === 0
    ? THINK_SCRIPT[0]
    : `${thinkingText.value}\n${THINK_SCRIPT[thinkCursor]}`;
}

function setDemoing(on: boolean): void {
  demoing.value = on;
  if (demoTimer !== null) {
    clearInterval(demoTimer);
    demoTimer = null;
  }
  if (!on) return;
  demoTimer = setInterval(() => {
    rotateThinkingLine();
  }, DEMO_TICK_MS);
}

// —— automatic squeeze detection ————————————————————————————————————————

const rootEl = ref<HTMLElement | null>(null);
/** "caseId@width" → list of failure reasons (empty array = passed). */
const verdicts = ref<Record<string, string[]>>({});

function verdictOf(caseId: string, width: number): string[] {
  return verdicts.value[`${caseId}@${width}`] ?? [];
}

const total = computed(() => Object.keys(verdicts.value).length);
const failing = computed(() => Object.values(verdicts.value).filter((list) => list.length > 0).length);
const allPass = computed(() => total.value > 0 && failing.value === 0);

/** Single-cell verdict: three contracts, measured one by one. */
function auditLane(lane: HTMLElement): string[] {
  const failures: string[] = [];
  const row = lane.querySelector<HTMLElement>(ROW_SELECTOR);
  if (!row) return [t("spec.failNoRow")];
  // 1. a row container must not paint content outside its box (the "text spilling into the next column" seen in screenshots).
  if (row.scrollWidth > row.clientWidth + 1) {
    failures.push(t("spec.failRowOverflow", { n: row.scrollWidth - row.clientWidth }));
  }
  // 2. fixed copy must not be clipped (the ellipsis on variable segments is intentional and not covered here).
  lane.querySelectorAll<HTMLElement>(FIXED_TEXT_SELECTOR).forEach((el) => {
    if (el.clientWidth > 0 && el.scrollWidth > el.clientWidth + 1) {
      const name = typeof el.className === "string" ? el.className.split(/\s+/)[0] : "?";
      failures.push(t("spec.failClipped", { name, actual: el.clientWidth, needed: el.scrollWidth }));
    }
  });
  lane.querySelectorAll<HTMLElement>(".tool-path-name").forEach((el) => {
    if (el.getBoundingClientRect().height > parseFloat(getComputedStyle(el).lineHeight) + 1) {
      failures.push(t("spec.failPathWrap"));
    }
  });
  // 4. cards depending on global styles: when the style is not loaded the box model silently collapses (the thinking card header has no flex,
  //    so the preview row drops to the second line) — this "no overflow but all wrong" shape must be judged separately; this page once
  //    passed falsely only because the conversation page had been visited first.
  const thinkHeader = lane.querySelector<HTMLElement>(".think-header");
  if (thinkHeader && getComputedStyle(thinkHeader).display !== "flex") {
    failures.push(t("spec.failThinkStyle"));
  }
  return failures;
}

function auditAll(): void {
  const root = rootEl.value;
  if (!root) return;
  const next: Record<string, string[]> = {};
  root.querySelectorAll<HTMLElement>(".case").forEach((caseEl) => {
    const caseId = caseEl.dataset.caseId || "";
    caseEl.querySelectorAll<HTMLElement>(".lane").forEach((lane) => {
      const width = lane.dataset.width || "";
      if (!caseId || !width) return;
      next[`${caseId}@${width}`] = auditLane(lane);
    });
  });
  // Do not rewrite the same value: this stops the self-exciting ResizeObserver loop (write back → rerender → write back).
  if (JSON.stringify(next) !== JSON.stringify(verdicts.value)) verdicts.value = next;
}

/** Expand/collapse all: click each row once (a component's expanded state is internal and has no external input). */
function expandAll(open: boolean): void {
  rootEl.value?.querySelectorAll<HTMLElement>(".tool-row.is-expandable, .inbox-msg-row.is-expandable")
    .forEach((row) => {
      if (row.classList.contains("is-dispatch")) return;
      if ((row.getAttribute("aria-expanded") === "true") !== open) row.click();
    });
  void nextTick(auditAll);
}

let observer: ResizeObserver | null = null;
onMounted(() => {
  // The expanded state is the fold panel's content (how many lines list entries wrap to and how tall the body is both vary with width),
  // so everything starts expanded: the acceptance page must cover the "longest leg" shape.
  expandAll(true);
  void nextTick(auditAll);
  if (typeof ResizeObserver !== "undefined") {
    observer = new ResizeObserver(() => auditAll());
    if (rootEl.value) observer.observe(rootEl.value);
  }
});
onUnmounted(() => {
  observer?.disconnect();
  observer = null;
  if (demoTimer !== null) {
    clearInterval(demoTimer);
    demoTimer = null;
  }
});
</script>

<style scoped>
.spec {
  /* The whole app shell is `html/body/#app { height: 100%; overflow: hidden }`: a route-level page
     **must be its own scroll container**. With only `min-height: 100vh` the page is stretched past
     2500px by its content while every ancestor is overflow:hidden — the part beyond the viewport has no scrollbar at all and is simply unreachable.
     Three widths side by side also overflow horizontally, so both directions are scrolled by this layer. */
  height: 100vh;
  overflow: auto;
  /* The top margin is the toolbar's own responsibility: with padding-top on the scroll container, top-aligned elements stop at the
     padding's lower edge and scrolled content leaks through the 20px above them (like a pane of broken glass). */
  padding: 0 var(--space-6) var(--space-20);
  background: var(--color-bg-primary);
}
/* Toolbar sticks to the top: 22 card groups are long, so "expand all / re-check" must still be clickable when scrolled down. */
.spec-bar {
  position: sticky;
  top: 0;
  z-index: 1;
  display: flex;
  align-items: baseline;
  gap: var(--space-3);
  padding: var(--space-5) 0 var(--space-3);
  margin-bottom: var(--space-2);
  background: var(--color-bg-primary);
  border-bottom: 1px solid var(--color-border-light);
}
.spec-bar .meta { color: var(--color-text-tertiary); font-size: var(--font-size-xs); }
.spec-bar .actions { margin-left: auto; display: inline-flex; gap: var(--space-2); }
.spec-bar .actions button {
  padding: var(--space-0-75) var(--space-2-5);
  border: 1px solid var(--color-border-light);
  border-radius: var(--radius-compact);
  background: transparent;
  color: var(--color-text-secondary);
  font-size: var(--font-size-xs);
  cursor: pointer;
}
.spec-bar .actions button:hover { border-color: var(--color-border); color: var(--color-text-primary); }
/* Animation demo on: the same live colour as "timing", so it is obvious at a glance that the page is moving. */
.spec-bar .actions button.is-on {
  border-color: var(--color-primary);
  background: color-mix(in srgb, var(--color-primary) 12%, transparent);
  color: var(--color-primary);
}
.verdict {
  padding: var(--space-0-5) var(--space-2);
  border-radius: var(--radius-full);
  font-size: var(--font-size-xs);
  font-weight: 600;
}
.verdict.is-pass { background: color-mix(in srgb, var(--color-primary) 13%, transparent); color: var(--color-primary); }
.verdict.is-fail { background: color-mix(in srgb, var(--color-danger) 13%, transparent); color: var(--color-danger); }
.case { margin: var(--space-5-5) 0 0; }
.case-head { display: flex; align-items: baseline; gap: var(--space-2); margin-bottom: var(--space-2); }
.case-idx {
  color: var(--color-text-tertiary);
  font-family: var(--font-mono, monospace);
  font-size: var(--font-size-caption);
}
.case-title { font-size: var(--font-size-xs); font-weight: 600; color: var(--color-text-secondary); }
.case-branch {
  color: var(--color-text-tertiary);
  font-size: var(--font-size-caption);
  font-family: var(--font-mono, monospace);
}
/* Three columns side by side; they wrap when the host window cannot fit them (each width is a measurement basis and must not be scaled to fit). */
.lanes {
  display: flex;
  flex-wrap: wrap;
  gap: var(--space-5);
  align-items: flex-start;
}
.lane {
  flex: none;
  padding: var(--space-2);
  border: 1px dashed var(--color-border-light);
  border-radius: var(--radius-sm);
}
.lane.is-bad { border-color: color-mix(in srgb, var(--color-danger) 55%, transparent); }
.lane-head { display: flex; align-items: baseline; gap: var(--space-2); margin-bottom: var(--space-1-5); }
.lane-tag {
  color: var(--color-text-tertiary);
  font-size: var(--font-size-xxs);
  font-family: var(--font-mono, monospace);
}
.lane-ok { color: var(--color-primary); font-size: var(--font-size-xxs); }
.lane-bad { color: var(--color-danger); font-size: var(--font-size-xxs); }
</style>
