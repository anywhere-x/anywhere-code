import assert from "node:assert/strict";
import test from "node:test";
import type { TimelineItem } from "@anywhere-x/engine-sdk";
import { toItem } from "./fixtures/chatProjection";
import { chatViewPolicy } from "../src/view/timelinePolicy";
import { noticeView } from "../src/view/entryViews";
import type { NoticeItem } from "../src/view/items";
import {
  inboxLead,
  inboxMessageView,
  isInboxNotice,
} from "../src/components/chat/inboxMessageView";

// 设计契约：收件箱消息卡（引擎 inbox.message）是「机器投递的信」——行面先给
// 固定引导语与类型标签（一眼看出是什么投递），再给标题；正文非空才可原地展开。
// 下面是这条卡片的判定面（纯函数），锁住词表与三条边界：
//   类型映射 / 标题回退 / 空正文不可展开。

test("类型标签：三类投递各有中文名", () => {
  assert.equal(inboxMessageView({ noticeKind: "inbox.subagent_result" }).label, "子智能体结果");
  assert.equal(inboxMessageView({ noticeKind: "inbox.subagent_message" }).label, "子智能体消息");
  assert.equal(inboxMessageView({ noticeKind: "inbox.background_process" }).label, "后台进程");
});

test("类型标签：认不出的类型原样透出（不丢信、不猜语义）", () => {
  const view = inboxMessageView({ noticeKind: "inbox.mail_digest" });
  assert.equal(view.kind, "mail_digest");
  assert.equal(view.label, "mail_digest");
  // 认不出也仍然是一张可展开的卡，图标退回最中性的一个。
  assert.equal(view.icon, "tool");
  assert.equal(inboxMessageView({ noticeKind: "inbox.whatever", title: "t" }).title, "t");
});

test("类型图标：子代理投递保持身份，后台进程使用通知专用图标", () => {
  // 中途汇报与最终结果都是"子代理说的话"，图标不该分家——区别在标题。
  // 收件箱保持自己一贯的子代理字形（agent-inbox），不跟随调度行换成的新派发图标：
  // 派发行说的是"工作交出去了"，收件箱是一条"已经到了的话"，两者不该混成同一个形状。
  assert.equal(inboxMessageView({ noticeKind: "inbox.subagent_result" }).icon, "agent-inbox");
  assert.equal(inboxMessageView({ noticeKind: "inbox.subagent_message" }).icon, "agent-inbox");
  assert.equal(inboxMessageView({ noticeKind: "inbox.background_process" }).icon, "process-notification");
});

test("标题：有 title 就用 title", () => {
  const view = inboxMessageView({
    noticeKind: "inbox.subagent_result",
    title: "子代理 c-abc 执行完成",
  });
  assert.equal(view.title, "子代理 c-abc 执行完成");
  assert.equal(view.label, "子智能体结果");
  // 类型不上行面（由图标表达），但"真的有标题"要能被行面分辨出来
  assert.equal(view.hasTitle, true);
});

test("标题：没有 title 时退回类型标签（不留空行）", () => {
  for (const noticeKind of ["inbox.subagent_result", "inbox.subagent_message", "inbox.background_process"]) {
    const view = inboxMessageView({ noticeKind });
    assert.equal(view.title, view.label, `${noticeKind} 的标题应退回类型标签`);
    assert.equal(view.hasTitle, false, `${noticeKind} 没有真标题，行面不该画「· 标题」`);
    assert.notEqual(view.title, "");
  }
  // 纯空白也等于没有标题。
  const blank = inboxMessageView({ noticeKind: "inbox.background_process", title: "   " });
  assert.equal(blank.title, "后台进程");
  assert.equal(blank.hasTitle, false);
});

test("展开：detail 为空时不可展开，行面也没有箭头", () => {
  for (const detail of [undefined, "", "   \n\t "]) {
    const view = inboxMessageView({ noticeKind: "inbox.background_process", detail });
    assert.equal(view.canExpand, false, `detail=${JSON.stringify(detail)} 不应可展开`);
  }
});

test("展开：detail 非空时可展开，正文原样交给 Markdown 渲染器", () => {
  const detail = "## 结论\n\n- 改了 3 个文件\n- 测试全绿";
  const view = inboxMessageView({ noticeKind: "inbox.subagent_result", detail });
  assert.equal(view.canExpand, true);
  assert.equal(view.detail, detail);
});

test("呈现形态：子代理投递走 Markdown，后台进程走终端 pre（不经 Markdown）", () => {
  assert.equal(inboxMessageView({ noticeKind: "inbox.subagent_result" }).presentation, "markdown");
  assert.equal(inboxMessageView({ noticeKind: "inbox.subagent_message" }).presentation, "markdown");
  assert.equal(inboxMessageView({ noticeKind: "inbox.background_process" }).presentation, "shell");
  // 认不出的类型不猜语义：仍按正文渲染。
  assert.equal(inboxMessageView({ noticeKind: "inbox.mail_digest" }).presentation, "markdown");
});

test("呈现形态：detail 永远原样透传（不做任何包裹/预处理）", () => {
  const output = "[0.1s] task started\nPID 1234 exited with code 0";
  const view = inboxMessageView({ noticeKind: "inbox.background_process", detail: output });
  assert.equal(view.canExpand, true);
  assert.equal(view.detail, output);

  // 后台进程的终端输出含 ``` 也原样——不经过 Markdown，围栏无需处理。
  const tricky = inboxMessageView({ noticeKind: "inbox.background_process", detail: "```\nraw" });
  assert.equal(tricky.detail, "```\nraw");

  // 子代理正文同样原样。
  const md = inboxMessageView({ noticeKind: "inbox.subagent_result", detail: "# done" });
  assert.equal(md.detail, "# done");

  // 空白正文不可展开。
  const empty = inboxMessageView({ noticeKind: "inbox.background_process", detail: "  " });
  assert.equal(empty.canExpand, false);
});

test("前缀识别：只有 inbox. 才走消息卡", () => {
  assert.equal(isInboxNotice("inbox.subagent_result"), true);
  assert.equal(isInboxNotice("context.compaction"), false);
  assert.equal(isInboxNotice("notice"), false);
  assert.equal(isInboxNotice(""), false);
});

test("引导语：区分中途汇报、最终答复和进程通知，未知类型保留通用文案", () => {
  assert.equal(inboxLead("subagent_result"), "最终答复");
  assert.equal(inboxLead("subagent_message"), "中途汇报");
  assert.equal(inboxLead("background_process"), "进程通知");
  assert.equal(inboxLead("mail_digest"), "收到消息");
  assert.equal(inboxLead(), "收到消息");
});

test("发送者：中途与最终投递保留 origin.agent_id，旧消息与进程不猜代理身份", () => {
  for (const kind of ["subagent_message", "subagent_result", "background_process"]) {
    for (const origin of [undefined, { agent_id: "child-reviewer" }, { process_id: "proc-1" }]) {
      const entry = {
        entry_key: "inbox:sender", kind: "inbox.message", rev: 1, seq: 1, idx: 0,
        last_seq: 1, run_id: "run-1", step: 1,
        payload: { kind, source: "inbox", title: "标题", content: "正文", origin },
      } as unknown as TimelineItem;
      const node = toItem(entry, chatViewPolicy) as NoticeItem;
      assert.equal(node.sourceAgentId, origin && "agent_id" in origin ? origin.agent_id : undefined);
      assert.equal(noticeView(node).sourceAgentId, node.sourceAgentId);
      assert.equal(inboxLead(inboxMessageView(node).kind), {
        subagent_message: "中途汇报", subagent_result: "最终答复", background_process: "进程通知",
      }[kind]);
    }
  }
});

test("节点到卡片：引擎 notice 条目（转换层形状）的完整视图", () => {
  // 转换层（timeline-connector）产出的形状：kind=notice + noticeKind/title/detail。
  const node = {
    kind: "notice" as const,
    key: "inbox:1",
    rev: 1,
    seq: 7,
    noticeKind: "inbox.subagent_result",
    title: "子代理 c-9f3a 执行完成",
    hasTitle: true,
    detail: "处理了 2 个文件，结论见下：\n\n```\nok\n```",
  };
  const view = inboxMessageView(node);
  assert.deepEqual(view, {
    kind: "subagent_result",
    label: "子智能体结果",
    title: "子代理 c-9f3a 执行完成",
    hasTitle: true,
    detail: "处理了 2 个文件，结论见下：\n\n```\nok\n```",
    presentation: "markdown",
    icon: "agent-inbox",
    canExpand: true,
  });
});
