import assert from "node:assert/strict";
import test from "node:test";

import { parseElementDescriptor } from "../src/browser/locator.js";

test("parses browser picker descriptor into CSS selector and text", () => {
  assert.deepEqual(
    parseElementDescriptor('@element[div .SearchResultBox_item "项目工时 项目过程>项目资源"]'),
    {
      selector: "div.SearchResultBox_item",
      text: "项目工时 项目过程>项目资源",
    },
  );
});

test("parses tag, id, and multiple classes", () => {
  assert.deepEqual(
    parseElementDescriptor('button #submit .wui-button .primary "保存并提交"'),
    {
      selector: "button#submit.wui-button.primary",
      text: "保存并提交",
    },
  );
});

test("normalizes and unescapes quoted text", () => {
  assert.deepEqual(parseElementDescriptor('span .item "项目  \\"甲\\""'), {
    selector: "span.item",
    text: '项目 "甲"',
  });
});

test("ignores unsupported selector tokens instead of executing arbitrary CSS", () => {
  assert.deepEqual(parseElementDescriptor('div[data-secret] > span "目标"'), {
    selector: undefined,
    text: "目标",
  });
});

test("uses a plain human-readable description as text", () => {
  assert.deepEqual(parseElementDescriptor("项目工时"), {
    selector: undefined,
    text: "项目工时",
  });
});

test("returns an empty locator for empty input", () => {
  assert.deepEqual(parseElementDescriptor(undefined), {});
  assert.deepEqual(parseElementDescriptor("   "), {});
});
