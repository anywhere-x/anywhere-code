import assert from "node:assert/strict";
import test from "node:test";

import { userMessageView } from "../src/components/chat/messageView.ts";

// 从 messageProjection.test.ts 迁出的用户消息渲染视图用例。
// 旧文件里的 userMessageBlocks(msg) 只是 userMessageView(msg).body 的包装
// （已随实现删除），这里按等价形式改写成 userMessageView(msg).body，
// 断言意图与期望值保持原样，不放宽、不迁就实现。

type UserMsg = Parameters<typeof userMessageView>[0];

test("userMessageView 识别引擎压缩卡片为 /compact 指令标签，instruction 作为正文渲染", () => {
  const msg = {
    message_id: "msg-c1",
    reply_id: "reply-1",
    role: "user",
    name: "user",
    created_at: "2026-01-01T00:00:00.000Z",
    blocks: [{ type: "text", text: "压缩上下文：着重保留数据库设计" }],
  } as unknown as UserMsg;
  const view = userMessageView(msg);
  // 指令提取到 commands（首部）
  assert.deepEqual(view.commands, [
    { kind: "command", command: "compact", label: "压缩上下文", instruction: "着重保留数据库设计" },
  ]);
  // instruction 作为正文渲染到 body（用户输入的压缩说明必须可见）
  assert.deepEqual(view.body, [{ kind: "text", text: "着重保留数据库设计" }]);
});

test("userMessageView 识别紧贴 @cmd[compact] 的说明（芯片后无空格）", () => {
  const msg = {
    message_id: "msg-cmd-nospace",
    reply_id: "reply-cmd-nospace",
    role: "user",
    name: "user",
    created_at: "2026-01-01T00:00:00.000Z",
    blocks: [{ type: "text", text: "@cmd[compact]压缩" }],
  } as unknown as UserMsg;
  const view = userMessageView(msg);
  assert.deepEqual(view.commands, [
    { kind: "command", command: "compact", label: "压缩上下文", instruction: "压缩" },
  ]);
  assert.deepEqual(view.body, [{ kind: "text", text: "压缩" }]);
});

test("userMessageView 识别 @cmd[compact] 为指令标签并保留说明正文", () => {
  const msg = {
    message_id: "msg-cmd-token",
    reply_id: "reply-cmd-token",
    role: "user",
    name: "user",
    created_at: "2026-01-01T00:00:00.000Z",
    blocks: [{ type: "text", text: "@cmd[compact] 着重保留数据库设计" }],
  } as unknown as UserMsg;
  const view = userMessageView(msg);
  assert.deepEqual(view.commands, [
    { kind: "command", command: "compact", label: "压缩上下文", instruction: "着重保留数据库设计" },
  ]);
  assert.deepEqual(view.body, [{ kind: "text", text: "着重保留数据库设计" }]);
});

test("userMessageView compact 无 instruction 时 body 为空", () => {
  const msg = {
    message_id: "msg-c1b",
    reply_id: "reply-1b",
    role: "user",
    name: "user",
    created_at: "2026-01-01T00:00:00.000Z",
    blocks: [{ type: "text", text: "压缩上下文" }],
  } as unknown as UserMsg;
  const view = userMessageView(msg);
  assert.deepEqual(view.commands, [
    { kind: "command", command: "compact", label: "压缩上下文", instruction: "" },
  ]);
  assert.deepEqual(view.body, []);
});

test("userMessageView 把 clear 字样作为普通文本渲染", () => {
  for (const text of ["清空会话", "/clear", "@cmd[clear]"]) {
    const msg = {
      message_id: `msg-clear-${text}`,
      reply_id: "reply-clear-1",
      role: "user",
      name: "user",
      created_at: "2026-01-01T00:00:00.000Z",
      blocks: [{ type: "text", text }],
    } as unknown as UserMsg;
    const view = userMessageView(msg);
    assert.deepEqual(view.commands, []);
    assert.deepEqual(view.body, [{ kind: "text", text }]);
  }
});

test("userMessageView 识别 @skill 为内联技能芯片（在 body 中，不在 commands）", () => {
  const msg = {
    message_id: "msg-c2",
    reply_id: "reply-2",
    role: "user",
    name: "user",
    created_at: "2026-01-01T00:00:00.000Z",
    blocks: [{ type: "text", text: "请用 @skill[git-workflow] 分析" }],
  } as unknown as UserMsg;
  const view = userMessageView(msg);
  // @skill 不是首部指令，而是内联技能芯片
  assert.deepEqual(view.commands, []);
  assert.deepEqual(view.body, [
    { kind: "text", text: "请用 " },
    { kind: "skill", name: "git-workflow" },
    { kind: "text", text: " 分析" },
  ]);
});

test("userMessageView 识别文件链接为内联文件引用（现行格式，目录=尾斜杠）", () => {
  const msg = {
    message_id: "msg-c1b",
    reply_id: "reply-c1b",
    role: "user",
    name: "user",
    created_at: "2026-01-01T00:00:00.000Z",
    blocks: [{ type: "text", text: "看 [a.py](file://local/tmp/a.py) 和 [charts](file://local/tmp/charts/) 目录" }],
  } as unknown as UserMsg;
  const view = userMessageView(msg);
  assert.deepEqual(view.body, [
    { kind: "text", text: "看 " },
    { kind: "file", filename: "a.py", path: "/tmp/a.py", deviceId: "local", isDir: false },
    { kind: "text", text: " 和 " },
    { kind: "file", filename: "charts", path: "/tmp/charts", deviceId: "local", isDir: true },
    { kind: "text", text: " 目录" },
  ]);
});

test("userMessageView 兼容旧 @file 标记（历史消息）", () => {
  const msg = {
    message_id: "msg-c1c",
    reply_id: "reply-c1c",
    role: "user",
    name: "user",
    created_at: "2026-01-01T00:00:00.000Z",
    blocks: [{ type: "text", text: "看 @file[local:a.py:/tmp/a.py] 这个" }],
  } as unknown as UserMsg;
  const view = userMessageView(msg);
  assert.deepEqual(view.body, [
    { kind: "text", text: "看 " },
    { kind: "file", filename: "a.py", path: "/tmp/a.py", deviceId: "local", isDir: false },
    { kind: "text", text: " 这个" },
  ]);
});

test("userMessageView.body 保持 text/file 交错顺序并识别指令", () => {
  const msg = {
    message_id: "msg-c3",
    reply_id: "reply-3",
    role: "user",
    name: "user",
    created_at: "2026-01-01T00:00:00.000Z",
    blocks: [
      { type: "text", text: "先看 " },
      { type: "file", location: { deviceId: "local", path: "/tmp/a.py" } },
      { type: "text", text: " 再看 " },
      { type: "file", location: { deviceId: "local", path: "/tmp/b.txt" } },
      { type: "text", text: "，对比" },
    ],
  } as unknown as UserMsg;
  const blocks = userMessageView(msg).body;
  assert.deepEqual(blocks, [
    { kind: "text", text: "先看 " },
    { kind: "file", filename: "a.py", path: "/tmp/a.py", deviceId: "local", isDir: false },
    { kind: "text", text: " 再看 " },
    { kind: "file", filename: "b.txt", path: "/tmp/b.txt", deviceId: "local", isDir: false },
    { kind: "text", text: "，对比" },
  ]);
});

test("userMessageView.body 纯文本不误判指令", () => {
  const msg = {
    message_id: "msg-c4",
    reply_id: "reply-4",
    role: "user",
    name: "user",
    created_at: "2026-01-01T00:00:00.000Z",
    blocks: [{ type: "text", text: "压缩上下文其实是普通讨论" }],
  } as unknown as UserMsg;
  const blocks = userMessageView(msg).body;
  assert.deepEqual(blocks, [{ kind: "text", text: "压缩上下文其实是普通讨论" }]);
});

test("userMessageView 识别引擎 user_command 投影文本（/compact 前缀），带/不带参数均同", () => {
  // 引擎 delivery.consumed(user_command) 投影的 USER_MSG 卡
  // content.text 形如 "/compact 偏好文本" 或裸 "/compact"——前端零改动
  // 复用既有指令解析（chip + 正文）。
  const withArg = {
    message_id: "msg-c2",
    reply_id: "reply-2",
    role: "user",
    name: "user",
    created_at: "2026-01-01T00:00:00.000Z",
    blocks: [{ type: "text", text: "/compact 压缩偏好：保留所有用户裁定的时间线" }],
  } as unknown as UserMsg;
  const withView = userMessageView(withArg);
  assert.equal(withView.commands.length, 1);
  assert.equal(withView.commands[0]!.command, "compact");
  assert.ok(withView.body.some((b) => b.kind === "text" && b.text.includes("保留所有用户裁定的时间线")));

  const bare = {
    message_id: "msg-c3",
    reply_id: "reply-3",
    role: "user",
    name: "user",
    created_at: "2026-01-01T00:00:00.000Z",
    blocks: [{ type: "text", text: "/compact" }],
  } as unknown as UserMsg;
  const bareView = userMessageView(bare);
  assert.equal(bareView.commands.length, 1);
  assert.equal(bareView.commands[0]!.command, "compact");
});

// 契约：压缩指令在「未读占位」与「消费后卡片」两个阶段的渲染必须一致。
// 未读占位把服务端收件箱条目的原文（含 @cmd token）直接塞进 text 块；
// 消费卡片的 content 是受理侧生成的展示文本（/compact ...）。两者是同一
// 条消息的前后形态，解析出的指令块与说明必须逐字相等——否则发送瞬间与
// 消费之后会出现两种长相。
test("压缩指令：未读占位（@cmd token）与消费卡（/compact）渲染一致", () => {
  const pending = {
    message_id: "msg-same-pending",
    reply_id: "reply-same",
    role: "user",
    name: "user",
    blocks: [{ type: "text", text: "@cmd[compact] 保留数据库设计" }],
  };
  const consumed = {
    message_id: "msg-same-consumed",
    reply_id: "reply-same",
    role: "user",
    name: "user",
    blocks: [{ type: "text", text: "/compact 保留数据库设计" }],
  };
  const left = userMessageView(pending as unknown as UserMsg);
  const right = userMessageView(consumed as unknown as UserMsg);
  assert.deepEqual(left.commands, right.commands);
  assert.deepEqual(left.body, right.body);
  assert.deepEqual(left.commands, [
    { kind: "command", command: "compact", label: "压缩上下文", instruction: "保留数据库设计" },
  ]);
  assert.deepEqual(left.body, [{ kind: "text", text: "保留数据库设计" }]);

  // 无说明形态同样一致：芯片在、正文空。
  const barePending = { ...pending, blocks: [{ type: "text", text: "@cmd[compact]" }] };
  const bareConsumed = { ...consumed, blocks: [{ type: "text", text: "/compact" }] };
  const bareLeft = userMessageView(barePending as unknown as UserMsg);
  const bareRight = userMessageView(bareConsumed as unknown as UserMsg);
  assert.deepEqual(bareLeft.commands, bareRight.commands);
  assert.deepEqual(bareLeft.body, bareRight.body);
  assert.deepEqual(bareLeft.body, []);
});
