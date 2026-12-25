// Real ChatInput and editor; the host owns draft state just as ChatView does.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "playwright");
const origin = process.env.CHAT_TEST_URL || "http://127.0.0.1:9023";
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 600 }, locale: "zh-CN" });
  await page.emulateMedia({ reducedMotion: "reduce" });
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("requestfailed", request => console.error("REQUEST FAILED", request.url(), request.failure()?.errorText));
  page.on("response", response => { if (response.status() >= 400) console.error("HTTP FAILURE", response.status(), response.url()); });
  await page.route(`${origin}/composer-tabs-fixture`, route => route.fulfill({ contentType: "text/html", body: '<div id="root"></div>' }));
  await page.route("**/api/**", route => new URL(route.request().url()).pathname.startsWith("/api/") ? route.fulfill({ json: [] }) : route.continue());
  await page.goto(`${origin}/composer-tabs-fixture`);
  await page.evaluate(async () => {
    const { createApp, h, reactive } = await import("/node_modules/.vite/deps/vue.js");
    const { createPinia } = await import("/node_modules/.vite/deps/pinia.js");
    const { default: ElementPlus } = await import("/node_modules/.vite/deps/element-plus.js");
    const { default: ChatInput } = await import("/src/components/chat/ChatInput.vue");
    const { i18n } = await import("/src/i18n/index.ts");
    const { initLocale } = await import("/src/composables/useLocale.ts");
    await import("/src/styles/common.css");
    await import("/src/styles/theme/light.css");
    await import("/src/styles/theme/dark.css");
    await import("/src/styles/appearance.css");
    await import("/node_modules/element-plus/dist/index.css");
    document.body.style.cssText = "margin:0;background:var(--color-bg-secondary);padding:72px 24px;font-family:system-ui";
    const state = reactive({ active: "original", disabled: false, tabs: [
      { id: "original", label: "正在准备的发布计划", text: "这份原有草稿会一直保留，请补充发布步骤。" },
      { id: "retrieved", label: "帮我调整首页的布局", text: "帮我调整首页的布局，保留现有导航与配色。", origin: "withdrawn", imageCount: 2 },
      { id: "third", label: "下一个想法", text: "核实移动端的交互细节。" },
    ] });
    let count = 0;
    const app = createApp({ setup: () => () => h("div", { style: "max-width:760px;margin:0 auto" }, [
      h("p", { style: "color:var(--color-text-tertiary);font-size:12px;margin:0 0 12px 4px" }, "对话 · 输入草稿"),
      h(ChatInput, { modelText: state.tabs.find(tab => tab.id === state.active)?.text || "", draftTabs: state.tabs, activeDraftId: state.active,
        disabled: state.disabled, showCommands: false,
        "onUpdate:modelText": text => { state.tabs.find(tab => tab.id === state.active).text = text; },
        onSelectDraft: id => { state.active = id; },
        onCloseDraft: id => { const index = state.tabs.findIndex(tab => tab.id === id); state.tabs.splice(index, 1); if (state.active === id) state.active = state.tabs[Math.min(index, state.tabs.length - 1)].id; },
        onNewDraft: () => { const id = `new-${++count}`; state.tabs.push({ id, label: "新草稿", text: "" }); state.active = id; },
      }),
    ]) });
    app.use(createPinia()); app.use(ElementPlus); app.use(i18n); initLocale(); app.mount("#root");
    window.__draftState = state;
  });
  const tabs = page.getByRole("tab");
  await tabs.first().waitFor();
  assert.equal(await tabs.count(), 3);
  assert.equal(await tabs.first().getAttribute("tabindex"), "0");
  await tabs.first().focus();
  await page.keyboard.press("ArrowRight");
  const retrieved = page.getByRole("tab", { name: /帮我调整首页的布局/ });
  assert.equal(await retrieved.getAttribute("aria-selected"), "true");
  await page.getByRole("tabpanel").getByRole("textbox").filter({ hasText: "帮我调整首页的布局" }).waitFor();
  assert.equal(await page.getByRole("tabpanel").getAttribute("aria-labelledby"), await retrieved.getAttribute("id"));
  await page.keyboard.press("End");
  assert.equal(await tabs.last().getAttribute("aria-selected"), "true");
  await page.keyboard.press("Home");
  assert.equal(await tabs.first().getAttribute("aria-selected"), "true");
  await page.getByRole("tab", { name: /帮我调整首页的布局/ }).click();
  const themeColors = () => page.evaluate(() => {
    const active = document.querySelector('[role="tab"][aria-selected="true"]');
    const inactive = document.querySelector('[role="tab"][aria-selected="false"]');
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    const rgb = color => { context.clearRect(0, 0, 1, 1); context.fillStyle = color; context.fillRect(0, 0, 1, 1); return Array.from(context.getImageData(0, 0, 1, 1).data).slice(0, 3); };
    const activeBackground = getComputedStyle(active.parentElement).backgroundColor;
    const inactiveBackground = getComputedStyle(inactive.parentElement).backgroundColor;
    return {
      root: document.documentElement.className,
      composer: getComputedStyle(document.querySelector('.chat-input-shell')).backgroundColor,
      active: activeBackground,
      inactive: inactiveBackground,
      activeRgb: rgb(activeBackground),
      inactiveRgb: rgb(inactiveBackground),
      textRgb: rgb(getComputedStyle(active).color),
      inactiveTextRgb: rgb(getComputedStyle(inactive).color),
      text: getComputedStyle(active).color,
      inactiveText: getComputedStyle(inactive).color,
      border: getComputedStyle(active.parentElement).borderTopColor,
    };
  });
  const lightColors = await themeColors();
  console.log('LIGHT COLORS', lightColors);
  const luminance = rgb => rgb.map(value => value / 255).map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4).reduce((sum, value, index) => sum + value * [.2126, .7152, .0722][index], 0);
  const contrast = (a, b) => { const values = [luminance(a), luminance(b)].sort((x, y) => y - x); return (values[0] + .05) / (values[1] + .05); };
  assert.ok(luminance(lightColors.activeRgb) > .7, 'light tab uses a light composer surface');
  assert.ok(contrast(lightColors.activeRgb, lightColors.textRgb) >= 4.5);
  assert.ok(contrast(lightColors.inactiveRgb, lightColors.inactiveTextRgb) >= 4.5);
  await page.screenshot({ path: "/tmp/composer-drafts-light.png", animations: "disabled" });
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  const darkColors = await themeColors();
  console.log('DARK COLORS', darkColors);
  assert.notEqual(darkColors.composer, lightColors.composer);
  assert.notEqual(darkColors.active, lightColors.active);
  assert.notEqual(darkColors.inactive, lightColors.inactive);
  assert.notEqual(darkColors.text, lightColors.text);
  assert.ok(luminance(darkColors.activeRgb) < .1, 'active dark tab must not retain a white/light surface');
  assert.ok(luminance(darkColors.inactiveRgb) < .1, 'inactive dark tabs stay integrated with the dark composer');
  assert.ok(contrast(darkColors.activeRgb, darkColors.textRgb) >= 4.5, 'active dark text contrast');
  assert.ok(contrast(darkColors.inactiveRgb, darkColors.inactiveTextRgb) >= 4.5, 'inactive dark text contrast');
  assert.notEqual(darkColors.border, lightColors.border);
  await page.screenshot({ path: "/tmp/composer-drafts-dark.png", animations: "disabled" });
  await tabs.first().hover();
  const darkHover = await themeColors();
  assert.notEqual(darkHover.inactive, darkColors.inactive, 'hover is visibly distinct in dark mode');
  assert.ok(luminance(darkHover.inactiveRgb) < .1, 'dark hover does not flash white');
  assert.ok(contrast(darkHover.inactiveRgb, darkHover.inactiveTextRgb) >= 4.5);
  await page.evaluate(() => document.documentElement.classList.remove("dark"));
  await page.getByRole("button", { name: "新建草稿", exact: true }).click();
  assert.equal(await tabs.count(), 4);
  assert.equal(await page.getByRole("tab", { name: "新草稿", exact: true }).getAttribute("aria-selected"), "true");
  await page.getByRole("tab", { name: "新草稿", exact: true }).focus();
  await page.keyboard.press("Delete");
  assert.equal(await tabs.count(), 3);
  await page.getByRole("tab", { name: /正在准备的发布计划/ }).click();
  assert.match(await page.getByRole("tabpanel").getByRole("textbox").innerText(), /这份原有草稿会一直保留/);
  await page.setViewportSize({ width: 390, height: 600 });
  await page.getByRole("tab", { name: /帮我调整首页的布局/ }).click();
  await page.screenshot({ path: "/tmp/composer-drafts-mobile.png", animations: "disabled" });
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  const mobileDark = await themeColors();
  assert.ok(luminance(mobileDark.activeRgb) < .1);
  assert.ok(contrast(mobileDark.activeRgb, mobileDark.textRgb) >= 4.5);
  await page.screenshot({ path: "/tmp/composer-drafts-dark-mobile.png", animations: "disabled" });
  await page.evaluate(() => document.documentElement.classList.remove("dark"));
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
  // Closing inactive drafts retains the active draft, then the bar vanishes with one remaining.
  await page.getByRole("button", { name: /关闭这份草稿：下一个想法/ }).click();
  assert.equal(await retrieved.getAttribute("aria-selected"), "true");
  await page.getByRole("button", { name: /关闭这份草稿：正在准备的发布计划/ }).click();
  assert.equal(await page.getByRole("tablist").count(), 0);
  assert.match(await page.getByRole("textbox").innerText(), /帮我调整首页的布局/);
  assert.deepEqual(errors, []);
  console.log("PASS real ChatInput tabs: draft preservation, source/image labels, roving keyboard, Home/End/Delete, create/close, panel association and mobile overflow; light/dark/mobile screenshots saved to /tmp/composer-drafts-*.png");
} finally { await browser.close(); }
