import assert from "node:assert/strict";
import test from "node:test";

import { resolveEnv } from "../src/utils/windowEnv.ts";

type TestWindow = {
  anywhereDesktop?: { platform?: string };
};

function stubWindow(value: TestWindow | undefined): void {
  (globalThis as { window?: TestWindow }).window = value;
}

function restoreWindow(): void {
  delete (globalThis as { window?: TestWindow }).window;
}

test("无 preload 桥（纯浏览器）→ web", () => {
  stubWindow(undefined);
  try {
    assert.equal(resolveEnv(), "web");
  } finally {
    restoreWindow();
  }
});

test("桥 platform=darwin → darwin（控制行让位红绿灯）", () => {
  stubWindow({ anywhereDesktop: { platform: "darwin" } });
  try {
    assert.equal(resolveEnv(), "darwin");
  } finally {
    restoreWindow();
  }
});

test("桥 platform=win32 → win32（右上 WCO 预留）", () => {
  stubWindow({ anywhereDesktop: { platform: "win32" } });
  try {
    assert.equal(resolveEnv(), "win32");
  } finally {
    restoreWindow();
  }
});

test("未知桌面平台按 win32 布局策略兜底", () => {
  stubWindow({ anywhereDesktop: { platform: "linux" } });
  try {
    assert.equal(resolveEnv(), "win32");
  } finally {
    restoreWindow();
  }
});

test("旧壳缺 platform 字段（仅 mac 旧版存在）→ 按 darwin 兜底，控制行让位红绿灯", () => {
  stubWindow({ anywhereDesktop: {} });
  try {
    assert.equal(resolveEnv(), "darwin");
  } finally {
    restoreWindow();
  }
});
