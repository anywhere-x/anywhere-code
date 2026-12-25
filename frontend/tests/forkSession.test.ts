import assert from "node:assert/strict";
import test from "node:test";
import { createRequire } from "node:module";
import { readFileSync } from "node:fs";
import * as Vue from "vue";
import { createForkAction } from "../src/composables/forkSession.ts";

const require = createRequire(import.meta.url);
const { parse, compileScript } = require("@vue/compiler-sfc") as typeof import("@vue/compiler-sfc");
const { transformSync } = require("esbuild") as typeof import("esbuild");

test("真实时间线 props：主对话省略 Fork 开关时默认开启，显式关闭和开启均保留", () => {
  const { descriptor } = parse(readFileSync(new URL("../src/components/chat/ChatSkeletonTimeline.vue", import.meta.url), "utf8"));
  const compiled = transformSync(compileScript(descriptor, { id: "fork-timeline-props" }).content, { loader: "ts", format: "cjs" });
  const module = { exports: {} as { default: { props: Vue.ComponentObjectPropsOptions } } };
  // Only the real SFC's compiled prop contract is mounted; its data source and DOM setup are not run.
  new Function("require", "module", "exports", compiled.code)(
    (name: string) => name === "vue" ? Vue : {}, module, module.exports,
  );
  const renderer = Vue.createRenderer<Record<string, never>, Record<string, never>>({
    createElement: () => ({}), createText: () => ({}), createComment: () => ({}),
    setText() {}, setElementText() {}, patchProp() {}, insert() {}, remove() {},
    parentNode: () => null, nextSibling: () => null,
  });
  for (const [input, expected] of [[{}, true], [{ allowFork: false }, false], [{ allowFork: true }, true]] as const) {
    let resolved: unknown;
    const probe = Vue.defineComponent({
      props: module.exports.default.props,
      setup(props) { resolved = props.allowFork; return () => null; },
    });
    const app = renderer.createApp(probe, { sessionId: "source", agentId: "main", ...input });
    try {
      app.mount({});
      assert.equal(resolved, expected, `Vue prop resolution for ${JSON.stringify(input)}`);
    } finally { app.unmount(); }
  }
});

test("双击合并，失败重试复用源会话、分叉检查点和请求身份", async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const calls: unknown[] = [];
  let fail = true;
  const action = createForkAction({
    requestId: () => "stable-request",
    fork: async (...args) => { calls.push(args); await gate; if (fail) throw new Error("断线"); return { id: "fork" }; },
    refresh: async () => {}, open: async () => {},
  });
  const checkpoint = "fixture-checkpoint/first-answer";
  const first = action("source", checkpoint);
  const double = action("source", checkpoint);
  assert.equal(first, double);
  release();
  await assert.rejects(first, /断线/);
  fail = false;
  await action("source", checkpoint);
  assert.deepEqual(calls, [["source", checkpoint, "stable-request"], ["source", checkpoint, "stable-request"]]);
});

test("列表刷新失败后重试直接打开已创建的分叉，不重复调用创建", async () => {
  let count = 0;
  let refreshFails = true;
  const opened: string[] = [];
  const action = createForkAction({
    requestId: () => "request",
    fork: async () => { count++; return { id: "fork" }; },
    refresh: async () => { if (refreshFails) throw new Error("列表离线"); },
    open: async (id, source) => { assert.equal(source, "source"); opened.push(id); },
  });
  const checkpoint = "fixture-checkpoint/first-answer";
  await assert.rejects(action("source", checkpoint), /列表离线/);
  refreshFails = false;
  await action("source", checkpoint);
  assert.equal(count, 1);
  assert.deepEqual(opened, ["fork"]);
});
