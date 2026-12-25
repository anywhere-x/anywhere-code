import assert from "node:assert/strict";
import test from "node:test";

import {
  _resetDesktopNotifyForTest,
  _setDesktopNotifySenderForTest,
  notifySessionDone,
  notifySessionPaused,
  setDesktopNotifyEnabled,
  type DesktopNotifyPayload,
} from "../src/composables/desktopNotify.ts";
import { installSessionStatusDesktop } from "./fixtures/sessionStatusDesktop.mjs";

function capture(): { sent: DesktopNotifyPayload[] } {
  const sent: DesktopNotifyPayload[] = [];
  _resetDesktopNotifyForTest();
  _setDesktopNotifySenderForTest((p) => sent.push(p));
  return { sent };
}

test("任务完成：双源重复到达（SSE + 轮询）只发送一条", () => {
  const { sent } = capture();
  notifySessionDone("s1", "重构数据库");
  notifySessionDone("s1", "重构数据库");
  assert.equal(sent.length, 1);
  assert.equal(sent[0].kind, "done");
  assert.equal(sent[0].title, "任务完成");
  assert.ok(sent[0].body.includes("重构数据库"));
});

test("不同会话互不去重", () => {
  const { sent } = capture();
  notifySessionDone("s1", "A");
  notifySessionDone("s2", "B");
  assert.equal(sent.length, 2);
});

test("paused：user_confirm/user_input 分别有明确文案", () => {
  const { sent } = capture();
  notifySessionPaused("s1", "user_confirm", "登录爬取");
  notifySessionPaused("s2", "user_input", "需求澄清");
  assert.equal(sent.length, 2);
  assert.equal(sent[0].title, "需要你的确认");
  assert.equal(sent[1].title, "需要你的输入");
  assert.ok(sent[0].body.includes("登录爬取"));
});

test("paused：external_execution（子代理等待）不通知", () => {
  const { sent } = capture();
  notifySessionPaused("s1", "external_execution", "任何会话");
  notifySessionPaused("s1", null, "任何会话");
  notifySessionPaused("s1", "unknown_reason", "任何会话");
  assert.equal(sent.length, 0);
});

test("会话标题超长截断，空标题回退为「会话」", () => {
  const { sent } = capture();
  const long = "很长".repeat(30);
  notifySessionDone("s1", long);
  notifySessionDone("s2", "");
  assert.equal(sent.length, 2);
  assert.ok(sent[0].body.includes("…"));
  assert.ok(sent[0].body.length < 80);
  assert.ok(sent[1].body.includes("「会话」"));
});

test("同一会话的不同等待身份不会互相吞掉，重复身份只通知一次", () => {
  const { sent } = capture();
  notifySessionPaused("s", "user_input", "question", "block:s:m:first");
  notifySessionPaused("s", "user_input", "question", "block:s:m:second");
  notifySessionPaused("s", "user_input", "question", "block:s:m:first");
  assert.equal(sent.length, 2);
  assert.notEqual(sent[0].identity, sent[1].identity);
});

test("会话状态夹具通过 Anywhere 桌面桥发送通知并持久化通知设置与去重身份", () => {
  const globals = ["window", "localStorage"] as const;
  const descriptors = globals.map(key => Object.getOwnPropertyDescriptor(globalThis, key));
  const data = new Map<string, string>();
  const fixtureWindow = { __notifications: [] as DesktopNotifyPayload[] };
  Object.defineProperty(globalThis, "window", { configurable: true, value: fixtureWindow });
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => data.get(key) ?? null,
    setItem: (key: string, value: string) => data.set(key, value),
    removeItem: (key: string) => data.delete(key),
  } });
  try {
    installSessionStatusDesktop();
    _resetDesktopNotifyForTest();
    _setDesktopNotifySenderForTest(null);
    setDesktopNotifyEnabled(false);
    assert.deepEqual(window.anywhereDesktop?.storageRead?.("anywhere.desktop.notify"), { status: "read", value: "0" });
    notifySessionPaused("status-fixture", "user_input", "test", "first");
    assert.deepEqual(fixtureWindow.__notifications, []);

    setDesktopNotifyEnabled(true);
    notifySessionPaused("status-fixture", "user_input", "test", "first");
    assert.deepEqual(fixtureWindow.__notifications.map(payload => payload.identity), ["first"]);
    installSessionStatusDesktop(); // Simulate another document using the same isolated storage.
    _resetDesktopNotifyForTest();
    notifySessionPaused("status-fixture", "user_input", "test", "first");
    notifySessionPaused("status-fixture", "user_input", "test", "second");
    assert.deepEqual(fixtureWindow.__notifications.map(payload => payload.identity), ["second"]);
  } finally {
    _resetDesktopNotifyForTest();
    globals.forEach((key, index) => {
      const descriptor = descriptors[index];
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
});

test("稳定通知身份跨刷新继续去重", () => {
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  } });
  try {
    const { sent } = capture();
    notifySessionPaused("persistent", "user_input", "question", "block:persistent:m:question");
    _resetDesktopNotifyForTest();
    notifySessionPaused("persistent", "user_input", "question", "block:persistent:m:question");
    assert.equal(sent.length, 1);
  } finally {
    if (descriptor) Object.defineProperty(globalThis, "localStorage", descriptor);
    else Reflect.deleteProperty(globalThis, "localStorage");
  }
});
