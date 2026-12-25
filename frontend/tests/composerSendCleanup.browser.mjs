// Real ChatInput: match HomeView/ChatView's revision guard and asynchronous receipt.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const origin = process.env.CHAT_TEST_URL || "http://127.0.0.1:9133";
const browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH } : {}) });
try {
  const page = await browser.newPage({ locale: "zh-CN" });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await page.route(`${origin}/composer-send-fixture`, route => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }));
  await page.route("**/api/**", route => new URL(route.request().url()).pathname.startsWith("/api/") ? route.fulfill({ json: [] }) : route.continue());
  await page.goto(`${origin}/composer-send-fixture`);
  await page.evaluate(async () => {
    const { createApp, h, reactive, watch, nextTick } = await import("/node_modules/.vite/deps/vue.js");
    const { createPinia } = await import("/node_modules/.vite/deps/pinia.js");
    const { default: ElementPlus } = await import("/node_modules/.vite/deps/element-plus.js");
    const { default: ChatInput } = await import("/src/components/chat/ChatInput.vue");
    const { i18n } = await import("/src/i18n/index.ts");
    const { initLocale } = await import("/src/composables/useLocale.ts");
    const state = reactive({ text: "", revision: 0, sends: [], clears: 0 });
    watch(() => state.text, () => { state.revision++; }, { flush: "sync" });
    let composer;
    const app = createApp({ setup: () => () => h(ChatInput, {
      ref: value => { composer = value; }, modelText: state.text, clearOnSend: false, showCommands: false,
      "onUpdate:modelText": text => { state.text = text; },
      onSend: text => {
        // The page first synchronizes the event text, then captures its revision.
        state.text = text;
        const revision = state.revision;
        state.sends.push(text);
        window.__receipt = success => {
          if (success && revision === state.revision) { composer.clear(); state.clears++; }
        };
      },
    }) });
    app.use(createPinia()); app.use(ElementPlus); app.use(i18n); initLocale(); app.mount("#root");
    window.__composerState = state;
    const { EditorView } = await import("/node_modules/.vite/deps/@codemirror_view.js");
    window.__sameTurnSend = async (value, method) => {
      // Drive actual CodeMirror via its view, so the text change and submit share
      // one event turn (IME/completion paths can do this before Vue's queued sync).
      const editor = EditorView.findFromDOM(document.querySelector(".cm-content"));
      editor.dispatch({ changes: { from: 0, to: editor.state.doc.length, insert: value } });
      if (method === "enter") document.querySelector(".cm-content").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true, cancelable: true }));
      else document.querySelector(".send-btn").click();
      await nextTick();
    };
  });
  const editor = page.locator(".cm-content[contenteditable=true]");
  await editor.waitFor();
  for (const [index, method] of ["enter", "button"].entries()) {
    // A click requires an enabled button from the prior render; users already
    // have a draft before completion/IME changes the document in the send turn.
    await editor.fill("替换前的文本");
    await page.getByRole("button", { name: "发送 (Enter)", exact: true }).waitFor();
    await page.evaluate(method => window.__sameTurnSend("  已发送的消息  ", method), method);
    assert.equal(await page.evaluate(() => window.__composerState.sends.length), index + 1);
    // ChatInput preserves the exact Markdown document; whitespace only gates empty sends.
    assert.equal(await page.evaluate(() => window.__composerState.sends.at(-1)), "  已发送的消息  ");
    await page.evaluate(() => window.__receipt(true));
    assert.equal(await page.evaluate(() => window.__composerState.text), "", JSON.stringify(await page.evaluate(() => window.__composerState)));
    await editor.locator(".cm-placeholder").waitFor({ state: "visible" });
  }
  await page.evaluate(() => window.__sameTurnSend("保留失败消息", "enter"));
  await page.evaluate(() => window.__receipt(false));
  assert.equal(await editor.innerText(), "保留失败消息");
  await page.evaluate(() => window.__sameTurnSend("发送中的旧消息", "enter"));
  await editor.fill("发送期间新写的草稿");
  await page.evaluate(() => window.__receipt(true));
  assert.equal(await editor.innerText(), "发送期间新写的草稿");
  assert.equal(await page.evaluate(() => window.__composerState.clears), 2);
  assert.deepEqual(errors, []);
  console.log("composer send cleanup: Enter/button same-turn input, failure retention and newer draft preservation passed");
} finally {
  await browser.close();
}
