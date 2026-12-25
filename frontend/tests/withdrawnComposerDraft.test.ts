import assert from "node:assert/strict";
import test from "node:test";
import { useComposerDrafts, mergeComposerDraftState } from "../src/composables/useComposerDrafts";
import { withdrawnComposerDraft } from "../src/composables/withdrawnComposerDraft";
import { createInboxWithdrawal } from "../src/components/chat/inboxWithdrawal";
import { userMessageView } from "../src/view/entryViews";

const current = { text: "正在编辑的草稿", images: [] };
test("手动输入的 XML 字面量在气泡与撤回草稿中各还原一次", () => {
  const content = "x &lt;tag&gt; &amp;lt;";
  const metadata = { anywhere_text_format: "xml_text" };
  const view = userMessageView({ key: "user-input", rev: 1, kind: "userMessage", text: content, metadata });
  assert.equal(view.text.text, "x <tag> &lt;");
  assert.equal(view.source, undefined);
  assert.equal(withdrawnComposerDraft({ requestId: "user-input", content, metadata }).text, "x <tag> &lt;");
});
test("撤回草稿保留完整文本、图片、文件与压缩意图，使用新草稿身份", () => {
  const draft = withdrawnComposerDraft({ requestId: "old-request", content: "保留完整内容\n第二行", compactionIntent: true,
    attachments: [{ mime_type: "image/png", path: "/image.png", device_id: "remote", name: "图片" },
      { path: "/notes.md", device_id: "remote", name: "notes.md" }] });
  assert.ok(draft.text.startsWith("/compact 保留完整内容\n第二行"));
  assert.ok(draft.text.includes("notes.md"));
  assert.ok(!draft.text.includes("image.png"));
  assert.deepEqual(draft.images[0].location, { deviceId: "remote", path: "/image.png" });
  assert.equal(draft.sourceRequestId, "old-request");
  assert.notEqual(draft.id, "old-request");
});
test("撤回保留已有草稿为独立tab、空白复用、重复request去重且重新发送身份独立", () => {
  const drafts = useComposerDrafts();
  const old = drafts.activeId.value;
  const recovered = withdrawnComposerDraft({ requestId: "rq", content: "取回编辑" });
  drafts.add(current, recovered);
  assert.equal(drafts.drafts.value.length, 2);
  assert.equal(drafts.drafts.value[0].text, current.text);
  assert.notEqual(drafts.activeId.value, old);
  assert.equal(drafts.tabs.value[1].origin, "withdrawn");
  drafts.select(old, drafts.activeDraft.value);
  drafts.add(current, recovered);
  assert.equal(drafts.drafts.value.length, 2);
  assert.equal(drafts.activeDraft.value.text, "取回编辑");
  const empty = useComposerDrafts(); const emptyId = empty.activeId.value;
  empty.add({ text: "", images: [] }, recovered);
  assert.equal(empty.drafts.value.length, 1);
  assert.notEqual(empty.activeId.value, emptyId);
});
test("慢速恢复合并期间新输入保留为当前tab，原有文字和图片tab不会被覆盖", () => {
  const merged = mergeComposerDraftState({ activeId: "saved", drafts: [
    { id: "saved", text: "旧草稿", images: [{ location: { deviceId: "remote", path: "/old.png" } }] },
    { id: "withdrawn", text: "旧撤回", images: [], sourceRequestId: "rq" },
  ] }, { activeId: "typed", drafts: [{ id: "typed", text: "加载过程中写的新内容", images: [] }] });
  assert.equal(merged.drafts.length, 3);
  assert.equal(merged.activeId, "typed");
  assert.equal(merged.drafts[0].images[0].location?.path, "/old.png");
  const dedup = mergeComposerDraftState(merged, { activeId: "other", drafts: [
    { id: "other", text: "编辑后的撤回", images: [], sourceRequestId: "rq" },
  ] });
  assert.equal(dedup.drafts.filter(draft => draft.sourceRequestId === "rq").length, 1);
  assert.equal(dedup.drafts.at(-1)?.text, "编辑后的撤回");
});

test("只在服务器withdrawn成功恢复，提前捕获快照且卸载后仍投递到原草稿存储", async () => {
  let resolve!: (value: { status: "withdrawn" | "not_found" }) => void;
  let captured = 0, recovered = 0;
  const withdrawal = createInboxWithdrawal({ allowed: () => true, identity: () => "original",
    unreadArrival: () => 4, prepareRecovery: () => { captured++; return () => { recovered++; }; },
    withdraw: () => new Promise(done => { resolve = done; }),
    onMissing() {}, onError() {},
  });
  const pending = withdrawal.withdraw("rq");
  assert.equal(captured, 1); assert.equal(recovered, 0);
  withdrawal.dispose(); resolve({ status: "withdrawn" }); await pending;
  assert.equal(recovered, 1);
  const missing = createInboxWithdrawal({ allowed: () => true, identity: () => "x", unreadArrival: () => 4,
    prepareRecovery: () => () => { recovered++; }, withdraw: async () => ({ status: "not_found" }),
    onMissing() {}, onError() {}, });
  await missing.withdraw("rq"); assert.equal(recovered, 1);
});
