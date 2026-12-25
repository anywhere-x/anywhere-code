import assert from "node:assert/strict";
import test from "node:test";
import type { ProductQuestion } from "../../contracts/product-tools";
import { parseQuestionPayload, questionAnswers, serializeQuestionAnswers } from "../src/components/chat/questionPayload";
import type { TimelineItem } from "@anywhere-x/engine-sdk";
import { projectEntries, projectWithLive } from "./fixtures/chatProjection";
import { chatViewPolicy } from "../src/view/timelinePolicy";
import { toToolCallView } from "../src/view/contentAdapter";

const payload: ProductQuestion = {
  title: "确认发布计划",
  questions: [
    { id: "environment", title: "发布环境", type: "single_select", options: ["staging", "prod"] },
    { id: "checks", title: "发布检查", type: "multi_select", options: ["备份", "监控"] },
    { id: "notes", title: "发布备注", type: "text" },
  ],
};

test("structured questions preserve panel title, question identities, types and choices", () => {
  assert.deepEqual(parseQuestionPayload(payload), payload);
});

test("legacy questions retain optional choices, free-text answers and raw submission format", () => {
  const legacy = parseQuestionPayload({ question: "发布到哪里？", options: ["staging", "prod"] });
  assert.ok(legacy);
  assert.equal(legacy.title, "发布到哪里？");
  assert.deepEqual(legacy.questions, [{ id: "legacy", title: "发布到哪里？", type: "text", options: ["staging", "prod"] }]);
  const content = "prod，在维护窗口发布";
  assert.equal(serializeQuestionAnswers(legacy, { legacy: content }), content);
  assert.deepEqual(questionAnswers(legacy, content), { legacy: content });
  assert.ok(parseQuestionPayload({ question: "补充说明" }));
  assert.ok(parseQuestionPayload({ question: "补充说明", options: [] }));
  assert.deepEqual(questionAnswers(legacy, '{"answers":[]}'), { legacy: '{"answers":[]}' });
});

test("unreadable and malformed payloads never become partially rendered question lists", () => {
  const invalid: unknown[] = [null, undefined, [], "question", {},
    { title: " ", questions: payload.questions }, { title: "计划", questions: [] },
    { title: "计划", questions: {} },
    { question: " ", options: [] }, { question: "说明", options: [null] },
    { question: "说明", options: [" "] },
  ];
  const badItems = [null, {},
    { id: "", title: "说明", type: "text" },
    { id: "notes", title: " ", type: "text" },
    { id: "notes", title: "说明", type: "unknown" },
    { id: "notes", title: "说明", type: "text", options: [] },
    { id: "notes", title: "说明", type: "single_select" },
    { id: "notes", title: "说明", type: "multi_select", options: [] },
    { id: "notes", title: "说明", type: "single_select", options: ["prod", "prod"] },
    { id: "notes", title: "说明", type: "multi_select", options: [" "] },
    { id: "notes", title: "说明", type: "single_select", options: [1] },
  ];
  for (const item of badItems) invalid.push({ title: "计划", questions: [payload.questions[0], item] });
  invalid.push({ title: "计划", questions: [payload.questions[0], payload.questions[0]] });
  for (const value of invalid) assert.equal(parseQuestionPayload(value), null, JSON.stringify(value));
});

test("submission and history associate answers by question id rather than array order", () => {
  const answers = { notes: "维护窗口发布", checks: ["备份", "监控"], environment: "prod", unrelated: "ignore" };
  const serialized = serializeQuestionAnswers(payload, answers);
  assert.deepEqual(JSON.parse(serialized), { answers: [
    { id: "environment", answer: "prod" }, { id: "checks", answer: ["备份", "监控"] }, { id: "notes", answer: "维护窗口发布" },
  ] });
  const reversed = JSON.stringify({ answers: JSON.parse(serialized).answers.reverse() });
  assert.deepEqual({ ...questionAnswers(payload, reversed) }, { notes: "维护窗口发布", checks: ["备份", "监控"], environment: "prod" });
  assert.deepEqual({ ...questionAnswers({ ...payload, questions: [...payload.questions].reverse() }, serialized) }, {
    environment: "prod", checks: ["备份", "监控"], notes: "维护窗口发布",
  });
});

test("history ignores unrelated or invalid answer records and handles unreadable content", () => {
  for (const content of ["", "plain text", "null", "[]", "{}", '{"answers":{}}']) assert.deepEqual({ ...questionAnswers(payload, content) }, {});
  assert.deepEqual({ ...questionAnswers(payload, JSON.stringify({ answers: [
    null, {}, { id: "unknown", answer: "do not show" }, { id: "notes", answer: 1 },
    { id: "checks", answer: [null] }, { id: "environment", answer: "prod" },
  ] })) }, { environment: "prod" });
  assert.deepEqual(JSON.parse(serializeQuestionAnswers(payload, {})), { answers: payload.questions.map(q => ({ id: q.id, answer: "" })) });
});

test("a new multi-select question named legacy preserves structured answers", () => {
  const structured = parseQuestionPayload({ title: "选择发布检查", questions: [
    { id: "legacy", title: "检查项目", type: "multi_select", options: ["备份", "监控"] },
  ] });
  assert.ok(structured);
  assert.notEqual(structured.legacy, true);
  const serialized = serializeQuestionAnswers(structured, { legacy: ["备份", "监控"] });
  assert.deepEqual(JSON.parse(serialized), { answers: [{ id: "legacy", answer: ["备份", "监控"] }] });
  assert.deepEqual(questionAnswers(structured, serialized).legacy, ["备份", "监控"]);
});

test("special question ids remain ordinary answer identities through serialization and history", () => {
  const structured = parseQuestionPayload({ title: "特殊 ID", questions: [
    { id: "__proto__", title: "第一题", type: "multi_select", options: ["备份", "监控"] },
    { id: "constructor", title: "第二题", type: "text" },
  ] });
  assert.ok(structured);
  const answers = JSON.parse('{"__proto__":["备份","监控"],"constructor":"维护窗口"}');
  const serialized = serializeQuestionAnswers(structured, answers);
  assert.deepEqual(JSON.parse(serialized), { answers: [
    { id: "__proto__", answer: ["备份", "监控"] }, { id: "constructor", answer: "维护窗口" },
  ] });
  const recovered = questionAnswers(structured, serialized);
  assert.equal(Object.hasOwn(recovered, "__proto__"), true);
  assert.equal(Object.hasOwn(recovered, "constructor"), true);
  assert.deepEqual(recovered.__proto__, ["备份", "监控"]);
  assert.equal(recovered.constructor, "维护窗口");
  assert.deepEqual(JSON.parse(JSON.stringify(recovered)), answers);
});

function questionEntry(kind: string, name = "anywhere.ask_user_question"): TimelineItem {
  return { seq: 1, idx: 0, entry_key: "question:stored", last_seq: 1, rev: 1, run_id: "r", step: 1, kind,
    payload: { call_id: "question-call", name, arguments: payload, ...(kind === "tool.ended" ? { outcome: "completed" } : {}) } };
}

test("live argument projection reaches the question card as preparing, then stored dispatch reaches running", () => {
  const live = projectWithLive([], { rev: 2, items: { question: {
    key: "question:live", kind: "tool_call", run_id: "r", step: 1, call_id: "question-call",
    name: "anywhere.ask_user_question", arguments: '{"title":"确认发布计划","questions":[',
  } } }, chatViewPolicy);
  const preparing = live.find(node => node.kind === "toolCall");
  assert.ok(preparing);
  assert.equal(preparing.argumentsStreaming, true);
  assert.equal(toToolCallView(preparing).status, "preparing");
  assert.equal(preparing.cluster, undefined, "streaming question cannot join a process fold");

  const stored = projectEntries([questionEntry("tool.dispatched")], chatViewPolicy);
  const running = stored.find(node => node.kind === "toolCall");
  assert.ok(running);
  assert.notEqual(running.argumentsStreaming, true);
  assert.equal(toToolCallView(running).status, "running");
  assert.equal(running.cluster, undefined);
});

test("question tool policy keeps running and completed question cards out of process folds", () => {
  for (const kind of ["tool.dispatched", "tool.ended"]) {
    const question = projectEntries([questionEntry(kind)], chatViewPolicy).find(node => node.kind === "toolCall");
    assert.ok(question);
    assert.equal(question.cluster, undefined);
    assert.equal(question.gate, undefined);
    assert.equal(question.terminal, kind === "tool.ended");
    assert.equal(toToolCallView(question).status, kind === "tool.ended" ? "done" : "running");
  }
  const ordinary = projectEntries([questionEntry("tool.ended", "Read")], chatViewPolicy).find(node => node.kind === "toolCall");
  assert.ok(ordinary);
  assert.equal(ordinary.cluster, "process", "non-folding is specific to question tools");
});
