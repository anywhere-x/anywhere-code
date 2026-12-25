/**
 * markdownFrontmatter 解析行为测试。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { parseMarkdownFrontmatter } from "../src/utils/markdownFrontmatter";

test("拆出 frontmatter 条目与正文", () => {
  const raw = `---
name: demo
description: "hello world"
---
# Body

content
`;
  const parsed = parseMarkdownFrontmatter(raw);
  assert.deepEqual(parsed.entries, [
    { key: "name", value: "demo" },
    { key: "description", value: "hello world" },
  ]);
  assert.ok(parsed.body.startsWith("# Body"));
});

test("无 frontmatter 时 entries 为空、body 为原文", () => {
  const raw = "# Just markdown\n";
  const parsed = parseMarkdownFrontmatter(raw);
  assert.deepEqual(parsed.entries, []);
  assert.equal(parsed.body, raw);
});
