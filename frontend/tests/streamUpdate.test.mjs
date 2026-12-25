/**
 * MarkdownRenderer 流式更新决策（streamUpdate.planStreamUpdate）纯逻辑测试。
 *
 * 覆盖组件 watch 非前缀分支的判定语义：
 * - 分歧判定（startsWith 前缀延伸 vs replace 跳变）；
 * - 一次性 append 决策（waitContent 积压超阈值整块落地）；
 * - waitContent 清空（flush 路径队列必须归零，防打字机重复输出）。
 *
 * 运行方式：node --test tests/streamUpdate.test.mjs（node 24 原生 type
 * stripping，不依赖 Vue 编译 / node_modules）；显式 .ts 后缀导入同时兼容
 * esbuild 打包体系。已纳入 package.json 的 test 脚本。
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  planStreamUpdate,
  WAIT_CONTENT_FLUSH_THRESHOLD,
} from "../src/components/chat/streamUpdate.ts";

test("前缀增量：chunk 为新增尾部，waitContent 累积，走插帧（flushNow=null）", () => {
  const plan = planStreamUpdate("你好", "", "你好，世界");
  assert.deepEqual(plan, {
    kind: "append",
    chunk: "，世界",
    waitContent: "，世界",
    flushNow: null,
  });
});

test("空增量（目标与当前相同）：append 空 chunk，既有队列原样保留", () => {
  const plan = planStreamUpdate("abc", "de", "abc");
  assert.deepEqual(plan, { kind: "append", chunk: "", waitContent: "de", flushNow: null });
});

test("空基线：任意目标都是前缀延伸（挂载/首轮语义）", () => {
  const plan = planStreamUpdate("", "", "abc");
  assert.deepEqual(plan, { kind: "append", chunk: "abc", waitContent: "abc", flushNow: null });
});

test("既有积压透传：队列保留并追加新 chunk", () => {
  const plan = planStreamUpdate("a", "bc", "ade");
  assert.deepEqual(plan, { kind: "append", chunk: "de", waitContent: "bcde", flushNow: null });
});

test("分歧判定：目标不是当前的前缀延伸 → diverged，携带完整目标内容", () => {
  const plan = planStreamUpdate("hello", "", "help");
  assert.deepEqual(plan, { kind: "diverged", content: "help" });
});

test("分歧判定：内容收缩（目标是当前前缀）同样是 replace 跳变", () => {
  const plan = planStreamUpdate("hello", "x", "hell");
  assert.deepEqual(plan, { kind: "diverged", content: "hell" });
});

test("一次性 append 决策：积压恰好等于阈值不落地，超出 1 即整块落地并清空队列", () => {
  // nextWait = 既有 49999 + 新增 1 = 50000，等于阈值（原实现语义为 > 判定）→ 仍走插帧。
  const atThreshold = planStreamUpdate("a", "b".repeat(WAIT_CONTENT_FLUSH_THRESHOLD - 1), "ac");
  assert.equal(atThreshold.kind, "append");
  assert.equal(atThreshold.flushNow, null);
  assert.equal(atThreshold.waitContent.length, WAIT_CONTENT_FLUSH_THRESHOLD);

  // 再多 1 个字符 → 超 50000：放弃插帧，flushNow 为全部积压（既有队列 + 新增），
  // waitContent 必须为 ""（否则残留内容会被下一轮打字机重复输出）。
  const overThreshold = planStreamUpdate("a", "b".repeat(WAIT_CONTENT_FLUSH_THRESHOLD - 1), "acd");
  assert.equal(overThreshold.kind, "append");
  assert.equal(overThreshold.flushNow?.length, WAIT_CONTENT_FLUSH_THRESHOLD + 1);
  assert.equal(overThreshold.waitContent, "");
  assert.equal(overThreshold.chunk, "cd");
});

test("一次性 append 决策：flush 阈值可显式注入（小阈值复现同一语义）", () => {
  const plan = planStreamUpdate("", "", "abcdef", 3);
  assert.deepEqual(plan, {
    kind: "append",
    chunk: "abcdef",
    waitContent: "",
    flushNow: "abcdef",
  });
  // 恰好等于注入阈值：不落地。
  const exact = planStreamUpdate("", "", "abc", 3);
  assert.equal(exact.flushNow, null);
  assert.equal(exact.waitContent, "abc");
});

test("代理对安全：chunk 按整体尾部截取，不切分增补平面字符", () => {
  // U+1D49C（𝒜）是代理对（2 个 code unit）；前缀延伸取整个尾部，
  // 不会出现半截代理对进入打字机队列。
  const emoji = "𝒜𝒜"; // 4 code units
  const plan = planStreamUpdate("𝒜", "", emoji);
  assert.deepEqual(plan, {
    kind: "append",
    chunk: "𝒜",
    waitContent: "𝒜",
    flushNow: null,
  });
  assert.equal(plan.kind === "append" ? plan.chunk.length : 0, 2);
});
