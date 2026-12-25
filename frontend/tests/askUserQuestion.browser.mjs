// Real SDK/SSE consumer, question component, API adapter and history renderer.
// All server facts and writes belong to this isolated fixture.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { installObservationFixture, observationOpening, waitForObservationSubscription } from "./fixtures/sessionObservation.mjs";
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const origin = process.env.CHAT_TEST_URL || "http://127.0.0.1:9002";
const question = {
  block_id: "engine-question-1", kind: "wait", call_id: "question-call", run_id: "r", agent_id: "child-1", deadline: null,
  block: { kind: "question", payload: { question: "发布到哪里？", options: ["staging", "prod"] } },
};
const structuredQuestion = {
  ...question, block_id: "engine-question-structured", call_id: "structured-call",
  block: { kind: "question", payload: { title: "确认发布计划", questions: [
    { id: "environment", title: "发布环境", type: "single_select", options: ["staging", "prod"] },
    { id: "checks", title: "发布检查", type: "multi_select", options: ["备份", "监控", "通知"] },
    { id: "notes", title: "发布备注", type: "text" },
  ] } },
};
const confirmations = [], unexpected = [], errors = [];
let failNext = true, resumeUnconfirmed = true;
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 900, height: 700 } });
  page.setDefaultTimeout(12000);
  page.on("pageerror", error => { errors.push(error.message); console.error("question fixture page error:", error.message); });
  await page.route("**/question-fixture", route => route.fulfill({ contentType: "text/html", body: '<!doctype html><div id="root" style="max-width:640px;margin:30px auto"></div>' }));
  await page.route("**/api/**", async route => {
    const path = new URL(route.request().url()).pathname;
    if (!path.startsWith("/api/")) return route.continue();
    const json = (data, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(data) });
    if (path.endsWith("/sessions/confirm-environment")) {
      const body = route.request().postDataJSON();
      confirmations.push(body);
      if (resumeUnconfirmed) {
        resumeUnconfirmed = false;
        return json({ error: "Environment confirmation failed", code: "ENV_SAVED_RESUME_UNCONFIRMED", retryable: true }, 503);
      }
      return json({ status: "recorded", block_id: body.block_id });
    }
    if (path.endsWith("/sessions/confirm")) {
      const body = route.request().postDataJSON();
      confirmations.push(body);
      if (failNext) { failNext = false; return json({ error: "暂时无法提交，请重试", code: "INTERNAL_ERROR", retryable: true }, 503); }
      return json({ status: "recorded", block_id: body.block_id });
    }
    unexpected.push(path); return json({ error: "unexpected fixture request" }, 501);
  });
  await installObservationFixture(page, [observationOpening("fixture", "main", { pending: [question] })]);
  async function mount() {
    await page.goto(`${origin}/question-fixture`);
    await page.evaluate(async () => {
      const { createApp, h, ref } = await import("/node_modules/.vite/deps/vue.js");
      const { createPinia } = await import("/node_modules/.vite/deps/pinia.js");
      const { i18n } = await import("/src/i18n/index.ts");
      const { default: QuestionPanel } = await import("/src/components/chat/QuestionPanel.vue");
      const { default: ToolCallItem } = await import("/src/components/chat/ToolCallItem.vue");
      const { useSessionSync } = await import("/src/composables/useSessionSync.ts");
      const { sessions } = await import("/src/api/index.ts");
      const { toToolCallView } = await import("/src/view/contentAdapter.ts");
      const { vScan } = await import("/src/directives/scan.ts");
      const { useAppStore } = await import("/src/stores/app.ts");
      await import("/src/styles/common.css"); await import("/src/styles/theme/light.css");
      const history = ref(null), toolView = ref(null);
      const app = createApp({ setup() {
        const sync = useSessionSync(); void sync.open("fixture", "main");
        const onAnswer = (blockId, content, outcome) => sessions.confirm({
          session_id: "fixture", block_id: blockId,
          response: outcome === "resolved" ? { kind: "tool_result", outcome, content } : { kind: "tool_result", outcome },
        });
        return () => h("main", [h(QuestionPanel, { pending: sync.pending.value, onAnswer, onEnvironment: (blockId, values) => sessions.confirmEnvironment({ session_id: "fixture", block_id: blockId, values }) }),
          toolView.value || history.value ? h(ToolCallItem, { toolCall: toolView.value || toToolCallView(history.value) }) : null]);
      } });
      const pinia = createPinia(); app.use(pinia).use(i18n); useAppStore(pinia);
      app.directive("scan", vScan); app.mount("#root");
      window.__publishQuestions = items => window.__observationFixture.pending("fixture", items);
      window.__questionApp = app; window.__history = history; window.__toolView = toolView;
    });
    await waitForObservationSubscription(page, "fixture");
  }
  const panel = page.getByRole("region", { name: "需要你的回答" });
  await mount();
  await panel.getByText("发布到哪里？", { exact: true }).first().waitFor();
  // Reload recovers the pending question from the authoritative opening read.
  await mount();
  await panel.getByRole("button", { name: "prod", exact: true }).click();
  await panel.getByRole("button", { name: "提交回答", exact: true }).click();
  await panel.getByRole("alert").filter({ hasText: "暂时无法提交" }).waitFor();
  assert.equal(await panel.getByLabel("你的回答", { exact: true }).inputValue(), "prod");
  await panel.getByLabel("你的回答", { exact: true }).fill("prod，在维护窗口发布");
  await panel.getByRole("button", { name: "提交回答", exact: true }).click();
  await panel.getByRole("button", { name: "已提交", exact: true }).waitFor();
  assert.equal(await panel.count(), 1, "HTTP acknowledgement cannot clear pending");
  assert.equal(await panel.getByRole("button", { name: "已提交", exact: true }).isDisabled(), true);
  assert.deepEqual(confirmations[1], { session_id: "fixture", block_id: question.block_id, response: { kind: "tool_result", outcome: "resolved", content: "prod，在维护窗口发布" } });
  await page.evaluate(() => window.__publishQuestions([]));
  await panel.waitFor({ state: "hidden" });
  await page.evaluate(question => {
    window.__history.value = { key: "tool:question-call", kind: "toolCall", rev: 1, name: "anywhere.ask_user_question", callId: "question-call", status: "completed", arguments: {}, result: "prod，在维护窗口发布",
      waitRequest: { block_id: question.block_id, block: question.block }, waitResult: { outcome: "resolved", result: { content: "prod，在维护窗口发布" } } };
  }, question);
  const history = page.getByRole("region", { name: "问题与回答" });
  await history.getByText("发布到哪里？", { exact: true }).first().waitFor();
  const legacyToggle = history.getByRole("button");
  await legacyToggle.waitFor();
  assert.equal(await legacyToggle.getAttribute("aria-expanded"), "false");
  assert.equal(await history.getByText("prod，在维护窗口发布", { exact: true }).isVisible(), false);
  await legacyToggle.focus();
  await page.keyboard.press("Enter");
  assert.equal(await legacyToggle.getAttribute("aria-expanded"), "true");
  const legacyBodyId = await legacyToggle.getAttribute("aria-controls");
  assert.ok(legacyBodyId, "the disclosure identifies its controlled question results");
  assert.equal(await page.locator(`[id="${legacyBodyId}"]`).isVisible(), true);
  await history.getByText("prod，在维护窗口发布", { exact: true }).waitFor();
  await page.keyboard.press("Space");
  assert.equal(await legacyToggle.getAttribute("aria-expanded"), "false");
  assert.equal(await history.getByText("prod，在维护窗口发布", { exact: true }).isVisible(), false);
  assert.equal(await page.getByRole("main").getByRole("button").count(), 1, "only the independent question disclosure is rendered");

  // Before dispatch the row shows its title and can display the received question.
  await page.evaluate(payload => {
    window.__history.value = null;
    window.__toolView.value = { id: "structured-call", name: "anywhere.ask_user_question", source: "mcp", serverName: "anywhere", title: "Ask the user", args: JSON.stringify(payload), result: "", status: "preparing" };
  }, structuredQuestion.block.payload);
  await page.getByRole("status").getByText("向用户提问", { exact: true }).waitFor();
  assert.equal(await page.getByRole("status").getByText("准备向用户提问", { exact: true }).count(), 0);
  const preparingMetrics = await page.getByRole("status").evaluate(el => {
    const style = getComputedStyle(el);
    return { height: el.getBoundingClientRect().height, border: style.borderTopWidth, padding: style.padding };
  });
  assert.equal(await page.getByRole("main").getByRole("button").count(), 0, "preparing questions cannot expand");
  assert.equal(await page.getByRole("main").locator("[aria-expanded]").count(), 0);
  await page.evaluate(() => { window.__toolView.value = { ...window.__toolView.value, status: "running" }; });
  await page.getByRole("status").getByText("正在向用户提问", { exact: true }).waitFor();
  assert.equal(await page.getByRole("main").getByRole("button").count(), 0);
  await page.evaluate(() => {
    window.__toolView.value = { ...window.__toolView.value, id: "invalid-call", status: "preparing", args: '{"questions":[' };
  });
  await page.getByRole("status").getByText("正在生成提问参数", { exact: true }).waitFor();
  assert.equal(await panel.count(), 0);
  const rejection = 'Invalid parameters: required property "title" is missing. The tool was not dispatched.';
  await page.evaluate(async result => {
    const { projectEntries } = await import("/tests/fixtures/chatProjection.ts");
    const { chatViewPolicy } = await import("/src/view/timelinePolicy.ts");
    window.__toolView.value = null;
    window.__history.value = projectEntries([{
      entry_key: "invalid-call-entry", kind: "tool.ended", seq: 2, last_seq: 2, rev: 2, idx: 0, run_id: "r", step: 2,
      payload: { call_id: "invalid-call", name: "anywhere.ask_user_question", outcome: "failed", message: { content: result, status: "invalid_params" },
        arguments: { questions: [{ id: "target", title: "发布到哪里？", type: "single_select", options: [{ label: "prod" }] }] } },
    }], chatViewPolicy).find(node => node.kind === "toolCall");
  }, rejection);
  await history.getByRole("button", { name: /向用户提问.*未能完成/ }).click();
  await history.getByText(rejection, { exact: true }).waitFor();
  assert.equal(await page.getByRole("status").count(), 0);
  assert.equal(await panel.count(), 0);
  await page.evaluate(question => {
    window.__toolView.value = null;
    window.__history.value = null;
    window.__publishQuestions([question]);
  }, structuredQuestion);
  await panel.getByRole("heading", { name: "确认发布计划", exact: true }).waitFor();
  const navigation = panel.getByRole("navigation");
  const goTo = title => navigation.getByRole("button", { name: title, exact: true }).click();
  assert.equal(await panel.getByRole("radio").count(), 3);
  assert.equal(await panel.getByRole("checkbox").count(), 0, "only the current question is rendered");
  assert.equal(await panel.getByRole("textbox").count(), 0);
  const submit = panel.getByRole("button", { name: "提交回答", exact: true });
  assert.equal(await submit.count(), 0, "the submit action belongs to the last question");
  const advanceToChecks = panel.getByRole("button", { name: "发布检查", exact: true }).last();
  assert.equal(await advanceToChecks.isDisabled(), true, "the current question must be answered to advance");
  // Refresh recovers the complete typed question list from the authoritative snapshot.
  await mount();
  await panel.getByRole("heading", { name: "确认发布计划", exact: true }).waitFor();
  await panel.getByRole("radio", { name: "staging", exact: true }).check();
  await panel.getByRole("radio", { name: "prod", exact: true }).check();
  assert.equal(await panel.getByRole("radio", { name: "staging", exact: true }).isChecked(), false);
  assert.equal(await panel.getByRole("radio", { name: "prod", exact: true }).isChecked(), true);
  await advanceToChecks.focus();
  await page.keyboard.press("Enter");
  assert.equal(await panel.getByRole("checkbox").count(), 4);
  assert.equal(await panel.getByRole("checkbox", { name: "备份", exact: true }).evaluate(el => document.activeElement === el), true, "keyboard advance focuses the new question's first control");
  await page.keyboard.press("Space");
  assert.equal(await panel.getByRole("checkbox", { name: "备份", exact: true }).isChecked(), true, "keyboard answering continues after navigation");
  await panel.getByRole("checkbox", { name: "监控", exact: true }).check();
  await panel.getByRole("checkbox", { name: "通知", exact: true }).check();
  await panel.getByRole("checkbox", { name: "通知", exact: true }).uncheck();
  await panel.getByRole("button", { name: "发布备注", exact: true }).last().focus();
  await page.keyboard.press("Enter");
  assert.equal(await panel.getByRole("textbox", { name: "你的回答", exact: true }).evaluate(el => document.activeElement === el), true, "replacing Next with Submit on the final page keeps focus in the answer field");
  const textAnswer = panel.getByRole("textbox", { name: "你的回答", exact: true });
  await page.evaluate(() => import("/src/styles/theme/dark.css"));
  const borderStyle = () => textAnswer.evaluate(field => {
    const style = getComputedStyle(field);
    return { width: style.borderTopWidth, color: style.borderTopColor, outline: style.outlineStyle };
  });
  for (const dark of [false, true]) {
    await page.evaluate(dark => document.documentElement.classList.toggle("dark", dark), dark);
    await textAnswer.blur();
    const resting = await borderStyle();
    await textAnswer.focus();
    const focused = await borderStyle();
    assert.equal(resting.width, "1px", "the resting answer field has a fine border");
    assert.equal(focused.width, resting.width, "focus preserves the border thickness");
    assert.notEqual(resting.color, "rgba(0, 0, 0, 0)", "the resting border is visible");
    assert.notEqual(focused.color, resting.color, "focus is shown by a distinct border color");
    assert.equal(focused.outline, "none", "focus uses a single border");
  }
  await page.evaluate(() => document.documentElement.classList.remove("dark"));
  assert.equal(await submit.isDisabled(), true, "text question is required");
  await panel.getByRole("textbox", { name: "你的回答", exact: true }).fill("   ");
  assert.equal(await submit.isDisabled(), true, "whitespace does not answer a required text question");
  await panel.getByRole("textbox", { name: "你的回答", exact: true }).fill("维护窗口发布");
  assert.equal(await submit.isEnabled(), true);
  await goTo("发布检查");
  await panel.getByRole("checkbox", { name: "备份", exact: true }).uncheck();
  await panel.getByRole("checkbox", { name: "监控", exact: true }).uncheck();
  await goTo("发布备注");
  assert.equal(await submit.isDisabled(), true, "multi-select requires at least one choice");
  await goTo("发布检查");
  await panel.getByRole("checkbox", { name: "备份", exact: true }).check();
  await panel.getByRole("checkbox", { name: "监控", exact: true }).check();
  await goTo("发布备注");
  failNext = true;
  const structuredStart = confirmations.length;
  await submit.click();
  await panel.getByRole("alert").filter({ hasText: "暂时无法提交" }).waitFor();
  await goTo("发布检查");
  await goTo("发布环境");
  assert.equal(await panel.getByRole("radio", { name: "prod", exact: true }).isChecked(), true);
  await goTo("发布检查");
  assert.equal(await panel.getByRole("checkbox", { name: "备份", exact: true }).isChecked(), true);
  assert.equal(await panel.getByRole("checkbox", { name: "监控", exact: true }).isChecked(), true);
  assert.equal(await panel.getByRole("checkbox", { name: "通知", exact: true }).isChecked(), false);
  await goTo("发布备注");
  assert.equal(await panel.getByRole("textbox", { name: "你的回答", exact: true }).inputValue(), "维护窗口发布");
  await panel.getByRole("textbox", { name: "你的回答", exact: true }).fill("维护窗口发布，先验证备份");
  await submit.click();
  await panel.getByRole("button", { name: "已提交", exact: true }).waitFor();
  assert.equal(confirmations.length, structuredStart + 2);
  const confirmation = confirmations.at(-1);
  assert.deepEqual({ ...confirmation, response: { ...confirmation.response, content: undefined } }, {
    session_id: "fixture", block_id: structuredQuestion.block_id, response: { kind: "tool_result", outcome: "resolved", content: undefined },
  });
  const structuredAnswers = { answers: [
    { id: "environment", answer: "prod" },
    { id: "checks", answer: ["备份", "监控"] },
    { id: "notes", answer: "维护窗口发布，先验证备份" },
  ] };
  assert.deepEqual(JSON.parse(confirmation.response.content), structuredAnswers);
  assert.equal(await panel.count(), 1, "successful HTTP response still waits for authoritative SSE removal");
  assert.equal(await panel.getByRole("button", { name: "已提交", exact: true }).isDisabled(), true);
  await goTo("发布检查");
  await goTo("发布环境");
  assert.equal(await panel.getByRole("radio", { name: "prod", exact: true }).isDisabled(), true);
  await page.evaluate(({ question, content }) => {
    window.__publishQuestions([]);
    window.__history.value = { key: "tool:structured-call", kind: "toolCall", rev: 2, name: "anywhere.ask_user_question", callId: "structured-call", status: "completed", arguments: question.block.payload, result: content,
      waitRequest: { block_id: question.block_id, block: question.block }, waitResult: { outcome: "resolved" } };
  }, { question: structuredQuestion, content: JSON.stringify({ answers: [...structuredAnswers.answers].reverse() }) });
  await panel.waitFor({ state: "hidden" });
  await history.getByText("确认发布计划", { exact: true }).waitFor();
  await history.getByText("已回答", { exact: true }).waitFor();
  const structuredToggle = history.getByRole("button", { name: /向用户提问.*确认发布计划.*已回答/ });
  const settledMetrics = await structuredToggle.evaluate(el => {
    const style = getComputedStyle(el), outer = getComputedStyle(el.parentElement);
    return { height: el.getBoundingClientRect().height, border: style.borderTopWidth, padding: style.padding, outerBorder: outer.borderTopWidth };
  });
  assert.equal(settledMetrics.height, preparingMetrics.height, "settled entry retains the preparing tool row height");
  assert.equal(settledMetrics.padding, preparingMetrics.padding);
  assert.equal(settledMetrics.border, "0px", "the collapsed tool entry has no card border");
  assert.equal(settledMetrics.outerBorder, "0px", "the entry wrapper has no card border");
  assert.equal(await structuredToggle.getAttribute("aria-expanded"), "false");
  assert.equal(await history.getByText("维护窗口发布，先验证备份", { exact: true }).isVisible(), false);
  await structuredToggle.click();
  assert.equal(await structuredToggle.getAttribute("aria-expanded"), "true");
  const expandedBodyId = await structuredToggle.getAttribute("aria-controls");
  const expandedBody = page.locator(`[id="${expandedBodyId}"]`);
  const bodyMetrics = await expandedBody.evaluate(el => {
    const style = getComputedStyle(el);
    return { border: parseFloat(style.borderTopWidth), width: el.getBoundingClientRect().width, maxWidth: parseFloat(style.maxWidth), parentWidth: el.parentElement.getBoundingClientRect().width };
  });
  assert.ok(bodyMetrics.border > 0, "only the expanded question body has a card border");
  assert.ok(Number.isFinite(bodyMetrics.maxWidth), "the expanded body has a composer width limit");
  assert.ok(bodyMetrics.width <= bodyMetrics.maxWidth && bodyMetrics.width <= bodyMetrics.parentWidth);
  const resultCards = history.getByRole("article");
  assert.equal(await resultCards.count(), 3);
  for (const [title, answers] of [["发布环境", ["prod"]], ["发布检查", ["备份", "监控"]], ["发布备注", ["维护窗口发布，先验证备份"]]]) {
    const result = resultCards.filter({ has: page.getByText(title, { exact: true }) });
    assert.equal(await result.count(), 1);
    for (const answer of answers) await result.getByText(answer, { exact: true }).waitFor();
  }
  assert.equal(await history.getByRole("button").count(), 1, "only the question card disclosure is interactive");
  assert.equal(await page.getByRole("main").getByRole("button").count(), 1, "no generic tool row is appended to the answer card");
  assert.equal(await history.getByText(/^(参数|结果|Arguments|Result)$/).count(), 0, "the disclosure shows question answers rather than generic arguments/result details");
  await structuredToggle.click();
  assert.equal(await structuredToggle.getAttribute("aria-expanded"), "false");
  assert.equal(await history.getByText("维护窗口发布，先验证备份", { exact: true }).isVisible(), false);
  await structuredToggle.click();
  await history.getByText("维护窗口发布，先验证备份", { exact: true }).waitFor();
  // A new tool identity reuses this component instance but must not inherit its open state.
  await page.evaluate(() => { window.__history.value = { ...window.__history.value, callId: "structured-next", key: "tool:structured-next", rev: 3 }; });
  await page.waitForFunction(() => document.querySelector('button[aria-expanded="false"]'));
  assert.equal(await structuredToggle.getAttribute("aria-expanded"), "false");
  assert.equal(await history.getByText("维护窗口发布，先验证备份", { exact: true }).isVisible(), false);
  const customQuestion = { ...structuredQuestion, block_id: "custom-choice-block", call_id: "custom-choice-call",
    block: { kind: "question", payload: { title: "自定义发布计划", questions: structuredQuestion.block.payload.questions.slice(0, 2) } } };
  await page.evaluate(question => { window.__history.value = null; window.__publishQuestions([question]); }, customQuestion);
  const customLabel = { name: "自定义回答", exact: true };
  const customText = panel.getByRole("textbox", { name: "你的回答", exact: true });
  const defaultRadio = panel.getByRole("radio", { name: "prod", exact: true });
  await defaultRadio.check();
  await panel.getByRole("radio", customLabel).check();
  assert.equal(await defaultRadio.isChecked(), false);
  assert.equal(await advanceToChecks.isDisabled(), true);
  await customText.fill("灰度环境");
  await defaultRadio.check();
  assert.equal(await customText.count(), 0);
  await panel.getByRole("radio", customLabel).check();
  assert.equal(await customText.inputValue(), "灰度环境");
  await advanceToChecks.click();
  const customCheckbox = panel.getByRole("checkbox", customLabel);
  const backup = panel.getByRole("checkbox", { name: "备份", exact: true });
  await backup.check();
  await customCheckbox.check();
  assert.equal(await backup.isChecked(), true);
  await customText.fill("   ");
  assert.equal(await submit.isDisabled(), true);
  await customText.fill("回滚演练");
  await customCheckbox.uncheck();
  assert.equal(await customText.count(), 0);
  await customCheckbox.check();
  assert.equal(await customText.inputValue(), "回滚演练");
  await goTo("发布环境");
  assert.equal(await customText.inputValue(), "灰度环境");
  await goTo("发布检查");
  assert.equal(await customText.inputValue(), "回滚演练");
  await submit.click();
  await panel.getByRole("button", { name: "已提交", exact: true }).waitFor();
  const customResponse = confirmations.at(-1).response;
  assert.deepEqual(JSON.parse(customResponse.content), { answers: [
    { id: "environment", answer: "灰度环境" }, { id: "checks", answer: ["备份", "回滚演练"] },
  ] });
  await page.evaluate(({ question, content }) => {
    window.__publishQuestions([]);
    window.__history.value = { key: `tool:${question.call_id}`, kind: "toolCall", rev: 2, name: "anywhere.ask_user_question",
      callId: question.call_id, status: "completed", arguments: question.block.payload, result: content,
      waitRequest: { block_id: question.block_id, block: question.block }, waitResult: { outcome: "resolved" } };
  }, { question: customQuestion, content: customResponse.content });
  await history.getByRole("button", { name: /自定义发布计划.*已回答/ }).click();
  const singleResult = resultCards.filter({ hasText: "发布环境" });
  const multiResult = resultCards.filter({ hasText: "发布检查" });
  await singleResult.getByText("灰度环境", { exact: true }).waitFor();
  await multiResult.getByText("备份", { exact: true }).waitFor();
  await multiResult.getByText("回滚演练", { exact: true }).waitFor();
  const specialQuestion = { ...structuredQuestion, block_id: "special-question", block: { kind: "question", payload: { title: "特殊问题身份", questions: [
    { id: "__proto__", title: "特殊选择题", type: "single_select", options: ["确认", "稍后"] },
    { id: "constructor", title: "特殊填空题", type: "text" },
  ] } } };
  await page.evaluate(question => { window.__history.value = null; window.__publishQuestions([question]); }, specialQuestion);
  await panel.getByRole("radio", { name: "确认", exact: true }).check();
  await panel.getByRole("navigation").getByRole("button", { name: "特殊填空题", exact: true }).click();
  await panel.getByRole("textbox", { name: "你的回答", exact: true }).fill("特殊身份也能回答");
  await panel.getByRole("button", { name: "提交回答", exact: true }).click();
  await panel.getByRole("button", { name: "已提交", exact: true }).waitFor();
  assert.deepEqual(JSON.parse(confirmations.at(-1).response.content), { answers: [
    { id: "__proto__", answer: "确认" }, { id: "constructor", answer: "特殊身份也能回答" },
  ] });
  for (const [status, outcome, label, rawError] of [
    ["completed", "cancelled", "跳过回答", "The wait was cancelled"],
    ["completed", "timed_out", "已超时", "The wait timed out"],
    ["interrupted", null, "已打断", "The wait was interrupted"],
    ["failed", null, "未能完成", "The wait failed"],
    ["completed", null, "未能完成", "No answer was returned"],
    ["dispatched", "cancelled", "跳过回答", "The wait was cancelled"],
  ]) {
    const callId = `special-${status}-${outcome ?? "none"}`;
    await page.evaluate(({ question, status, outcome, rawError, callId }) => {
      window.__publishQuestions([]);
      window.__history.value = { key: `tool:${callId}`, kind: "toolCall", rev: 4, name: "anywhere.ask_user_question", callId, status, arguments: question.block.payload, result: rawError,
        waitRequest: { block_id: question.block_id, block: question.block }, ...(outcome ? { waitResult: { outcome, result: {} } } : {}) };
    }, { question: specialQuestion, status, outcome, rawError, callId });
    await history.getByText(label, { exact: true }).waitFor();
    const toggle = history.getByRole("button");
    assert.equal(await toggle.getAttribute("aria-expanded"), "false", `${status}/${outcome} starts collapsed`);
    assert.equal(await history.getByText(rawError, { exact: true }).count(), 0, "raw tool errors never duplicate the card status");
    await toggle.click();
    assert.equal(await toggle.getAttribute("aria-expanded"), "true", `${status}/${outcome} can expand`);
    assert.equal(await history.getByText("未作答", { exact: true }).count(), 2, "empty answers never read inherited object fields");
    assert.equal(await history.getByText(/function|native code/).count(), 0);
    assert.equal(await history.getByText(rawError, { exact: true }).count(), 0, "expanding does not reveal redundant raw errors");
    assert.equal(await history.getByRole("button").count(), 1);
  }
  await page.evaluate(question => window.__publishQuestions([{ ...question, block_id: "engine-question-cancel" }]), question);
  await panel.getByRole("button", { name: "跳过回答", exact: true }).click();
  await panel.getByRole("button", { name: "已提交", exact: true }).waitFor();
  assert.equal(await panel.getByRole("button", { name: "跳过回答", exact: true }).isDisabled(), true);
  assert.deepEqual(confirmations.at(-1).response, { kind: "tool_result", outcome: "cancelled" });
  assert.equal(confirmations.at(-1).block_id, "engine-question-cancel");
  await page.evaluate(question => window.__publishQuestions([{ ...question, agent_id: "main", block_id: "env-form",
    block: { kind: "question", payload: { form: "environment", scope: "device", device_id: "test-device", keys: ["ENV_A", "ENV_B"], replacing: ["ENV_A"], proof: "fixture" } } }]), question);
  await panel.getByText(/test-device/).waitFor();
  await panel.getByText(/智能体只能查看变量名/).waitFor();
  const field = panel.getByLabel("ENV_A", { exact: true });
  assert.equal(await field.getAttribute("type"), "password");
  await field.fill("synthetic-one");
  const save = panel.getByRole("button", { name: "加密保存并继续" });
  assert.equal(await save.isDisabled(), true);
  await panel.getByLabel("ENV_B", { exact: true }).fill("synthetic-two");
  await save.click();
  await panel.getByRole("alert").filter({ hasText: "设置已保存" }).waitFor();
  assert.equal(await field.inputValue(), "synthetic-one");
  await save.click();
  await panel.getByText("已提交", { exact: true }).waitFor();
  assert.equal(await field.inputValue(), "");
  assert.deepEqual(confirmations.at(-1), { session_id: "fixture", block_id: "env-form", values: { ENV_A: "synthetic-one", ENV_B: "synthetic-two" } });
  await page.evaluate(question => window.__publishQuestions([{ ...question, agent_id: "main", block_id: "env-cancel",
    block: { kind: "question", payload: { form: "environment", scope: "public", keys: ["ENV_C"], replacing: [], proof: "fixture" } } }]), question);
  await panel.getByRole("heading", { name: "公共脚本环境变量" }).waitFor();
  await panel.getByLabel("ENV_C", { exact: true }).fill("synthetic-cancel");
  await panel.getByRole("button", { name: "取消", exact: true }).click();
  await panel.getByText("已提交", { exact: true }).waitFor();
  assert.deepEqual(confirmations.at(-1), { session_id: "fixture", block_id: "env-cancel", response: { kind: "tool_result", outcome: "cancelled" } });
  await page.evaluate(question => window.__publishQuestions([{ ...question, block_id: "unknown-component", block: { kind: "custom-canvas", payload: { nodes: [1] } } }]), question);
  await panel.waitFor({ state: "hidden" });
  // Timeline rows are separate Vue roots, including when the same call is visible in two panels.
  await page.evaluate(async payload => {
    const { renderVueComponent, setAppContext } = await import("/src/view/vueRender.ts");
    const { default: ToolCallItem } = await import("/src/components/chat/ToolCallItem.vue");
    setAppContext(window.__questionApp._context);
    const container = document.createElement("div");
    container.id = "independent-question-roots";
    container.style.width = "1100px";
    document.body.append(container);
    const toolCall = { id: "same-call-id", name: "anywhere.ask_user_question", source: "mcp", serverName: "anywhere", title: "Ask the user", args: JSON.stringify(payload), result: "", status: "done", waitResult: { outcome: "resolved", result: { content: JSON.stringify({ answers: [{ id: "environment", answer: "prod" }] }) } } };
    window.__independentQuestionDisposers = [0, 1].map(() => {
      const host = document.createElement("div"); container.append(host);
      return renderVueComponent(ToolCallItem, { toolCall }, host);
    });
  }, structuredQuestion.block.payload);
  const independentRoots = page.locator("#independent-question-roots");
  const independentToggles = independentRoots.getByRole("button");
  assert.equal(await independentToggles.count(), 2);
  const controlIds = await independentToggles.evaluateAll(buttons => buttons.map(button => button.getAttribute("aria-controls")));
  assert.ok(controlIds.every(Boolean));
  assert.equal(new Set(controlIds).size, 2, "separate renderVueComponent roots with the same call id have unique controls");
  for (const [index, id] of controlIds.entries()) {
    assert.equal(await independentToggles.nth(index).getAttribute("aria-expanded"), "false");
    await independentToggles.nth(index).click();
    const body = page.locator(`[id="${id}"]`);
    assert.equal(await body.count(), 1, "each disclosure controls exactly one body");
    await body.getByText("prod", { exact: true }).waitFor();
    const metrics = await body.evaluate(el => {
      const style = getComputedStyle(el), rect = el.getBoundingClientRect(), parent = el.parentElement.getBoundingClientRect();
      return { width: rect.width, maxWidth: parseFloat(style.maxWidth), border: parseFloat(style.borderTopWidth), centerOffset: (rect.left + rect.right - parent.left - parent.right) / 2 };
    });
    assert.equal(metrics.width, bodyMetrics.maxWidth, "wide timeline body is capped at the same composer width");
    assert.equal(metrics.maxWidth, bodyMetrics.maxWidth);
    assert.ok(metrics.border > 0);
    assert.ok(Math.abs(metrics.centerOffset) < 1, "expanded question card is centered within the timeline entry");
    if (index === 0) assert.equal(await independentToggles.nth(1).getAttribute("aria-expanded"), "false", "each root keeps its own disclosure state");
  }
  await page.evaluate(() => {
    window.__independentQuestionDisposers.forEach(dispose => dispose());
    document.getElementById("independent-question-roots").remove();
  });
  assert.deepEqual(unexpected, []); assert.deepEqual(errors, []);
  await page.evaluate(() => window.__questionApp.unmount());
  console.log("PASS product question: actual session opening and SDK/SSE, simple question compatibility, typed multi-question reload, required fields, single/multiple choices, retry preservation, structured answers, child ownership, HTTP/SSE boundary, per-question disclosures with keyboard/collapse and identity reset, all settled outcomes without duplicate raw errors, non-expandable progress states, cancellation and opaque unknown kind");
} finally { await browser.close(); }
