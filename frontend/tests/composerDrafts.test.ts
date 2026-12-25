import assert from "node:assert/strict";
import test from "node:test";

import {
  composerDraftLabel,
  useComposerDrafts,
} from "../src/composables/useComposerDrafts.ts";

// inbox 撤回链（removeInboxItem / recall 编辑器回流 / inboxRestore）不存在——
// 本文件锁定草稿语义（Tab 标签、选择/关闭/发送后收口）。

test("草稿 Tab 标签（链接与旧标记都剔除）", () => {
  assert.equal(composerDraftLabel({
    id: "1",
    text: "[a.py](file://local/tmp/a.py) 请检查这段",
    images: [],
  }), "请检查这段");
  assert.equal(composerDraftLabel({
    id: "1b",
    text: "@file[local:a.py:/tmp/a.py] 请检查这段",
    images: [],
  }), "请检查这段");
  assert.equal(composerDraftLabel({
    id: "2",
    text: "",
    images: [{ id: "img", name: "a.png" }],
  }), "图片");
});

test("多草稿选择与关闭：commit 当前快照后切换，活动草稿跟随", () => {
  const drafts = useComposerDrafts();
  drafts.select("不存在的id", { text: "", images: [] });
  assert.equal(drafts.drafts.value.length, 1);
  const first = drafts.activeDraft.value.id;
  drafts.commitActive({ text: "第一份", images: [] });
  drafts.reset();
  assert.equal(drafts.drafts.value.length, 1);
  assert.notEqual(drafts.activeDraft.value.id, first);
  drafts.commitActive({ text: "重置后", images: [] });
  assert.equal(drafts.activeDraft.value.text, "重置后");
  assert.equal(drafts.showTabs.value, false);
});
