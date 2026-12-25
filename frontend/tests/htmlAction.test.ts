import assert from "node:assert/strict";
import test from "node:test";
import { htmlAnswerInfo } from "../src/view/htmlAnswer";

import { visibleProductMessage } from "../../backend/src/services/app-message";
import { userMessageView } from "../src/view/entryViews";
import { withdrawnComposerDraft } from "../src/composables/withdrawnComposerDraft";

const answer = { kind: "answer", key: "a", rev: 1 };
const action = { answer_id: "a", block: 1, data: { choice: "B" } };
const reply = { kind: "userMessage", key: "i", rev: 2, metadata: { anywhere_html: action } };
test("HTML replies belong to one block and survive inbox promotion", () => {
  assert.deepEqual(htmlAnswerInfo([answer], "a", 1), { status: "open" });
  for (const unread of [true, false]) {
    const nodes = [answer, { ...reply, unread }];
    assert.deepEqual(htmlAnswerInfo(nodes, "a", 1), { status: "answered", data: action.data });
    assert.deepEqual(htmlAnswerInfo(nodes, "a", 0), { status: "skipped" });
  }
});
test("only the first user input counts, never expose typed text or another card's data", () => {
  for (const metadata of [undefined, { anywhere_html: {} }, { anywhere_html: { ...action, answer_id: "b" } }]) {
    const nodes = [answer, { kind: "toolCall", key: "t", rev: 2 }, { ...reply, metadata, text: "private" }, reply];
    assert.deepEqual(htmlAnswerInfo(nodes, "a", 1), { status: "skipped" });
  }
  assert.deepEqual(htmlAnswerInfo([], "a", 1), { status: "unavailable" });
});

test("a replaced show file cannot read a previous choice and inline and file ordinals stay separate", () => {
  const digest = "a".repeat(64);
  const file = { ...reply, metadata: { anywhere_html: { ...action, file_sha256: digest } } };
  assert.deepEqual(htmlAnswerInfo([answer, file], "a", 1, digest), { status: "answered", data: action.data });
  assert.deepEqual(htmlAnswerInfo([answer, file], "a", 1, "b".repeat(64)), { status: "changed" });
  assert.deepEqual(htmlAnswerInfo([answer, file], "a", 1), { status: "skipped" });
  assert.deepEqual(htmlAnswerInfo([answer, reply], "a", 1, digest), { status: "skipped" });
});

test("the model text survives copy, editing and withdrawal independently of HTML and replay data", () => {
  const visible = "Choice B, ref=b<3";
  const html = '<strong style="color:purple">B</strong>';
  const metadata = { anywhere_html: { ...action, text: visible, html } };
  const text = "Choice B, ref=b&lt;3";
  assert.equal(visibleProductMessage(text, metadata)?.text, visible);
  const view = userMessageView({ ...reply, kind: "userMessage", metadata, text });
  assert.equal(view.text.text, visible);
  assert.equal(view.htmlReply?.html, html);
  const draft = withdrawnComposerDraft({ requestId: "r", content: text, metadata });
  assert.equal(draft.text, visible);
  assert.equal(draft.metadata?.anywhere_html, undefined);
  assert.deepEqual(htmlAnswerInfo([answer, { ...reply, metadata }], "a", 1), { status: "answered", data: action.data });
});
