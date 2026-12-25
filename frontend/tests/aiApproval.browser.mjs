// Isolated Vite + API/SSE fixtures: never contacts a product backend or an existing dev server.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";
import { installObservationFixture, observationOpening, waitForObservationSubscription } from "./fixtures/sessionObservation.mjs";
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || "/tmp/anywhere-browser/node_modules/playwright");
const cacheDir = await mkdtemp(join(tmpdir(), "ai-approval-vite-"));
const evidenceDir = process.env.AI_APPROVAL_EVIDENCE_DIR || await mkdtemp(join(tmpdir(), "ai-approval-evidence-"));
await mkdir(evidenceDir, { recursive: true });
console.log(`Visual evidence: ${evidenceDir}`);
const entry = (id, kind, payload, seq, rev = 1) => ({ entry_key: id, kind, payload, seq, idx: 0, last_seq: seq, rev, run_id: "r", step: 1, replaces: [] });
const run = entry("r", "run", { title: "AI approval fixture", started_at: 100 }, 1);
const start = (id) => entry(`tool:${id}`, "approval.started", {
  call_id: id, name: id === "file" ? "Write" : "Bash",
  arguments: id === "file" ? { file_path: "/workspace/approval-preview.ts", content: "export const reviewed = true;\nexport const preserved = true;\n" }
    : { command: `echo ${id}`, description: `Review ${id}` },
  approval_request: { block_id: `b-${id}`, call_id: id, reviewer: "ai", deadline: 1, reason: { reason: "outside workspace" } },
}, 2);
const ordinary = (id, rev = 1) => {
  const { approval_request, ...payload } = start(id).payload;
  return { ...start(id), kind: "model.call.tool_call", rev, replaces: [`live:tool_call:${id}`], payload };
};
const cards = { main: ordinary("main"), file: start("file"), child: start("child") };
function observationItem(entry, agentId) {
  return {
    ...entry.payload, item_id: entry.entry_key, agent_id: agentId, kind: entry.kind,
    run_id: entry.run_id, step: entry.step, seq: entry.seq, idx: entry.idx,
    rev: entry.rev, replaces: entry.replaces,
  };
}

const openings = ["main", "file"].map(id => observationOpening(id, id, {
  runId: "r",
  items: (id === "main" ? [run] : [run, cards[id]]).map(entry => observationItem(entry, id)),
}));
openings[0].preview = [{
  item_id: "live:tool_call:main", kind: "tool_call", agent_id: "main", call_id: "main",
  name: "Bash", run_id: "r", step: 1, started_at: 100,
  arguments: { command: "echo streamed-main", description: "Streaming command" },
}];
const childOpening = observationOpening("main", "child", {
  mainAgentId: "main", runId: "r",
  items: [run, cards.child].map(entry => observationItem(entry, "child")),
});
const fixtureModule = `
import 'element-plus/dist/index.css';
import '/src/styles/common.css';
import '/src/styles/theme/light.css';
import '/src/styles/theme/dark.css';
import '/src/styles/appearance.css';
import { createApp, h, ref } from 'vue';
import { createPinia } from 'pinia';
import Timeline from '/src/components/chat/ChatSkeletonTimeline.vue';
import DecisionPanel from '/src/components/chat/DecisionPanel.vue';
import { setRenderPinia, setAppContext } from '/src/view/vueRender.ts';
import { i18n } from '/src/i18n/index.ts';
import { setLocale } from '/src/composables/useLocale.ts';
import { vScan as scanDirective } from '/src/directives/scan.ts';
export function mount() {
  const refs = {main:ref(), file:ref(), child:ref()};
  const app = createApp({setup(){return () => h('main', {style:'display:flex;height:640px;gap:24px;padding:24px;background:var(--color-bg-primary);color:var(--color-text-primary)'}, Object.keys(refs).map(id =>
    h('section', {'data-testid':id, style:'flex:1;min-width:0;display:flex;flex-direction:column'}, [
      h('h3', {style:'font:500 13px sans-serif'}, id === 'file' ? 'Write / File' : id === 'main' ? 'Bash' : 'Independent child'),
      h(Timeline, {sessionId:id === 'child' ? 'main' : id, agentId:id, ref:refs[id]}),
      h(DecisionPanel, {pending:[], selfAgentId:id, onAnswer:()=>{throw Error('AI approval must not be answered by human')}})
    ])));
  }});
  window.__toolInstances = {};
  window.__toolMounted = 0;
  window.__toolUnmounted = 0;
  const instanceId = vm => {
    const name = vm.$options.name || vm.$options.__name;
    return name === 'ShellCard' ? vm.$props.shell.id : name === 'FileActionCard' ? vm.$props.file.id : null;
  };
  app.mixin({
    mounted() { const id = instanceId(this); if (id) { window.__toolInstances[this.$.uid] = id; window.__toolMounted++; } },
    unmounted() { const id = instanceId(this); if (id) { delete window.__toolInstances[this.$.uid]; window.__toolUnmounted++; } },
  });
  app.directive('scan', scanDirective);
  const pinia=createPinia(); app.use(pinia); setRenderPinia(pinia); setAppContext(app._context);
  app.use(i18n).mount('#root'); window.__assembly={app, refs, setLocale};
}`;
const server = await createServer({
  root: fileURLToPath(new URL("..", import.meta.url)), cacheDir,
  server: { host: "127.0.0.1", port: 0, hmr: false, proxy: {} },
  plugins: [{ name: "ai-approval-fixture", resolveId(id) { if (id === "virtual:ai-approval-fixture" || id === "\0ai-approval-fixture") return "\0ai-approval-fixture"; }, load(id) { if (id === "\0ai-approval-fixture") return fixtureModule; } }],
});
let browser;
try {
  await server.listen();
  const origin = `http://127.0.0.1:${server.httpServer.address().port}`;
  assert.ok(![9001, 9002].includes(server.httpServer.address().port));
  browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH } : {}) });
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1440, height: 760 } });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  page.on("response", response => { if (response.status() >= 400) console.error(response.status(), response.url()); });
  await page.route(`${origin}/approval-test`, route => route.fulfill({ contentType: "text/html", body: '<html><body style="margin:0"><div id="root"></div></body></html>' }));
  const unexpected = [];
  await page.route(`${origin}/api/**`, route => {
    const { pathname } = new URL(route.request().url());
    if (pathname === "/api/sessions/timeline/read" && route.request().method() === "POST") {
      const { session_id, agent_id } = route.request().postDataJSON();
      if (session_id === "main" && agent_id === "child") {
        return route.fulfill({ json: childOpening });
      }
    }
    unexpected.push(pathname);
    return route.fulfill({ status: 501, body: "unexpected API request" });
  });
  await installObservationFixture(page, openings);
  await page.goto(`${origin}/approval-test`);
  await page.evaluate(async () => (await import("/@id/__x00__ai-approval-fixture")).mount());
  const main = page.getByTestId("main"), file = page.getByTestId("file"), child = page.getByTestId("child");
  const cursors = {
    main: await waitForObservationSubscription(page, "main", 1, "main"),
    file: await waitForObservationSubscription(page, "file", 1, "file"),
  };
  assert.equal(await waitForObservationSubscription(page, "main", 1, "child"), childOpening.observation_cursor);
  const emit = async (id, card) => {
    cards[id] = card;
    const key = id === "child" ? JSON.stringify(["main", "child"]) : id;
    cursors[id] = await page.evaluate(({ key, item }) =>
      window.__observationFixture.update(key, { upsert_items: [item] }), { key, item: observationItem(card, id) });
  };
  const capture = name => page.screenshot({path:join(evidenceDir, name), fullPage:true});
  const runningButtons = new Map();
  const assertRunningHeader = async (target, headerSelector) => {
    const indicator = target.getByRole("button", {name:"AI审批中", exact:true});
    await indicator.waitFor();
    assert.equal(await target.getByRole('status').count(), 0, 'running approval adds no independent status line');
    assert.equal(await target.getByText('AI审批中', {exact:true}).count(), 0, 'running state has no visible text below the card');
    const header = await target.locator(headerSelector).boundingBox(), mark = await indicator.boundingBox();
    assert.ok(mark.y >= header.y - 1 && mark.y + mark.height <= header.y + header.height + 1 && mark.x + mark.width <= header.x + header.width + 1, 'thinking avatar stays in the current tool header');
    assert.equal(await indicator.locator('svg').count(), 1, 'running uses the same single avatar widget');
    runningButtons.set(await target.getAttribute('data-testid'), await indicator.elementHandle());
    const color = await indicator.evaluate(el => getComputedStyle(el).color.match(/[\d.]+/g).slice(0,3).map(Number));
    assert.ok(color[2] > color[0] && color[0] > color[1], 'thinking avatar is purple');
    await indicator.hover();
    const tooltip = page.getByRole('tooltip').filter({hasText:'AI审批中'});
    await tooltip.waitFor();
    await page.mouse.move(1400,730);
    await tooltip.waitFor({state:'hidden'});
  };
  const uids = {};
  const assertSingleInstance = async () => {
    for (const id of ["main", "file"]) {
      const ids = await page.evaluate(id => Object.entries(window.__toolInstances).filter(([,value]) => value === id).map(([uid]) => uid), id);
      assert.equal(ids.length, 1, `one live card instance for ${id}`);
      if (uids[id]) assert.equal(ids[0], uids[id], `${id}: live/persisted/approval/terminal patch the original card`);
      else uids[id] = ids[0];
    }
  };
  const resultIcon = (target, label) => target.getByRole("button", {name:`审批结果：${label}`, exact:true});
  const buttonVisual = icon => icon.evaluate(el => {
    const style = getComputedStyle(el);
    const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
    const context = canvas.getContext('2d');
    const alpha = color => { context.clearRect(0,0,1,1); context.fillStyle = color; context.fillRect(0,0,1,1); return context.getImageData(0,0,1,1).data[3]; };
    return {background:style.backgroundColor, border:style.borderTopColor, backgroundAlpha:alpha(style.backgroundColor), borderAlpha:alpha(style.borderTopColor)};
  });
  const assertTooltipScrolling = async (tooltip, long = false) => {
    const geometry = await tooltip.evaluate(el => {
      const body = el.querySelector('.ai-approval-tooltip-body');
      const arrow = el.querySelector('.el-popper__arrow');
      const rect = arrow.getBoundingClientRect();
      return {
        overflowX:getComputedStyle(el).overflowX, overflowY:getComputedStyle(el).overflowY,
        shellWidth:el.clientWidth, shellScrollWidth:el.scrollWidth,
        bodyHeight:body.clientHeight, bodyScrollHeight:body.scrollHeight,
        bodyWidth:body.clientWidth, bodyScrollWidth:body.scrollWidth,
        arrow:{x:rect.x, y:rect.y, width:rect.width, height:rect.height}, viewport:{width:innerWidth,height:innerHeight},
      };
    });
    assert.equal(geometry.overflowX, 'visible', 'tooltip shell never becomes a scroll or clipping container');
    assert.equal(geometry.overflowY, 'visible', 'tooltip arrow remains outside the scrolling content');
    assert.ok(geometry.shellScrollWidth <= geometry.shellWidth, 'tooltip shell has no horizontal overflow');
    assert.ok(geometry.bodyScrollWidth <= geometry.bodyWidth, 'reason wraps inside the tooltip body');
    assert.ok(geometry.bodyHeight <= 320, 'only tooltip content has a height limit');
    assert.equal(geometry.bodyScrollHeight > geometry.bodyHeight, long, long ? 'long reason scrolls inside the body' : 'short reason has no scrollbar');
    const {arrow,viewport} = geometry;
    assert.ok(arrow.width > 0 && arrow.height > 0 && arrow.x >= 0 && arrow.y >= 0 && arrow.x + arrow.width <= viewport.width && arrow.y + arrow.height <= viewport.height, 'tooltip arrow is fully visible within the viewport and not clipped by the shell');
  };
  const expressions = new Map();
  const assertResult = async (target, label, reason, headerSelector) => {
    const icon = resultIcon(target, label);
    await icon.waitFor();
    const previousButton = runningButtons.get(await target.getAttribute('data-testid'));
    if (previousButton) assert.equal(await icon.evaluate((el, previous) => el === previous, previousButton), true, 'ended expression patches the original running header button');
    assert.equal(await target.getByRole("status").count(), 0, "settled approval leaves no full status row");
    assert.equal(await target.getByText(label, {exact:true}).count(), 0, "conclusion is not printed in the tool row");
    assert.ok(!(await target.innerText()).includes(reason), "reason stays outside the visible tool row");
    const header = await target.locator(headerSelector).boundingBox(), mark = await icon.boundingBox();
    assert.equal(await icon.locator('svg').count(), 1, "approval result uses one complete avatar glyph, without separate status symbols");
    assert.equal(await icon.locator('.ai-approval-spark').evaluate(el => getComputedStyle(el).animationName), 'none', 'settled avatar stops the thinking animation');
    const avatar = await icon.locator('svg').boundingBox();
    expressions.set(label, await icon.locator('svg').innerHTML());
    assert.ok(avatar.width >= 18 && avatar.width <= 20 && avatar.height >= 18 && avatar.height <= 20, "single expressive avatar is clearly visible at 18–20px");
    assert.equal(await icon.innerText(), "", "avatar button has no visible AI text");
    assert.ok(mark.width >= 24 && mark.width <= 28 && mark.height >= 24 && mark.height <= 28, "single-avatar button is compact and square");
    assert.equal(mark.width, mark.height);
    const tone = await icon.evaluate(el => getComputedStyle(el).color.match(/[\d.]+/g).slice(0,3).map(Number));
    if (label === "AI审批允许") assert.ok(tone[1] > tone[0] && tone[1] > tone[2], "approved expression uses calm green");
    if (label === "AI审批拒绝") assert.ok(tone[0] > tone[1] && tone[0] > tone[2], "rejected expression uses red");
    if (["AI审批超时", "AI审批不可用"].includes(label)) assert.ok(tone[0] > tone[2] && tone[1] > tone[2], "uncertain expression uses amber");
    if (label === "AI审批已取消") assert.ok(Math.max(...tone) - Math.min(...tone) <= 24, "cancelled expression uses neutral grey");
    assert.ok(mark.y >= header.y - 1 && mark.y + mark.height <= header.y + header.height + 1, "AI marker belongs to the header, not expanded content");
    assert.ok(mark.x + mark.width <= header.x + header.width + 1, "AI marker stays within the header");
    const toolCard = target.locator('.shell-action, .file-action-card, .tool-row-wrap').first();
    const expandedContent = await toolCard.innerText();
    const expandedBodies = await target.locator('.shell-body:visible, .file-action-body:visible, .tool-row-body:visible').count();
    await icon.click();
    assert.equal(await toolCard.innerText(), expandedContent, "clicking the AI marker leaves expanded content unchanged");
    assert.equal(await target.locator('.shell-body:visible, .file-action-body:visible, .tool-row-body:visible').count(), expandedBodies, "AI marker click does not toggle tool expansion");
    await page.locator('body').evaluate(el => { el.tabIndex = -1; el.focus(); });
    await page.mouse.move(1400, 730);
    const resting = await buttonVisual(icon);
    assert.ok(resting.backgroundAlpha > 0 && resting.borderAlpha > 0, "result button has a visible purple background and subtle border at rest");
    await icon.hover();
    const hovered = await buttonVisual(icon);
    assert.ok(hovered.backgroundAlpha >= resting.backgroundAlpha * 1.8, "real hover strengthens the purple background visibly");
    assert.ok(hovered.borderAlpha >= resting.borderAlpha * 1.5, "real hover strengthens the purple border visibly");
    const tooltip = page.getByRole("tooltip").filter({hasText:reason});
    await tooltip.waitFor();
    await tooltip.getByText(label, {exact:true}).waitFor();
    await tooltip.getByText('审批结果', {exact:true}).waitFor();
    await tooltip.getByText('原因', {exact:true}).waitFor();
    const resultBounds = await tooltip.getByText(label, {exact:true}).boundingBox();
    const reasonLabelBounds = await tooltip.getByText('原因', {exact:true}).boundingBox();
    const reasonBounds = await tooltip.getByText(reason, {exact:true}).boundingBox();
    assert.ok(reasonLabelBounds.y >= resultBounds.y + resultBounds.height + 12, 'reason is separated from the result by whitespace and a divider');
    assert.ok(reasonBounds.y >= reasonLabelBounds.y + reasonLabelBounds.height + 5, 'reason label and content have clear spacing');
    assert.equal(await tooltip.getByText(reason, {exact:true}).innerText(), reason, "engine reason is preserved verbatim");
    await assertTooltipScrolling(tooltip);
    await page.mouse.move(1400, 730);
    await tooltip.waitFor({state:"hidden"});
    // Use actual keyboard Tab navigation, not a synthetic focus event.
    await page.locator('body').evaluate(el => { el.tabIndex = -1; el.focus(); });
    let focused = false;
    for (let count = 0; count < 30; count++) {
      await page.keyboard.press("Tab");
      if (await icon.evaluate(el => el === document.activeElement)) { focused = true; break; }
    }
    assert.ok(focused, "result marker is keyboard reachable");
    assert.ok((await buttonVisual(icon)).backgroundAlpha >= resting.backgroundAlpha * 1.8, "keyboard focus visibly strengthens the result button background");
    await tooltip.waitFor();
    for (const key of ["Enter", "Space"]) {
      await page.keyboard.press(key);
      assert.equal(await toolCard.innerText(), expandedContent, `${key} on the result button preserves tool expansion`);
    }
    await page.keyboard.press("Escape");
    await tooltip.waitFor({state:"hidden"});
    await page.locator('body').focus();
    assert.deepEqual(await buttonVisual(icon), resting, "blur and pointer exit restore the subtle default background and border");
    return icon;
  };
  await main.getByText("Streaming command", { exact: true }).waitFor();
  await child.getByRole("button", { name: "AI审批中", exact: true }).waitFor();
  await assertRunningHeader(file, ".file-action-header");
  await capture("01-write-running-collapsed-light.png");
  await assertSingleInstance(); // Capture live uid before the persisted model-call handoff.
  await file.getByText("approval-preview.ts", {exact:true}).click();
  await file.getByText("export const preserved = true;", {exact:true}).waitFor();
  for (const [index, outcome, label] of [[0,"approved","AI审批允许"],[1,"rejected","AI审批拒绝"],[2,"timed_out","AI审批超时"],[3,"unavailable","AI审批不可用"],[4,"cancelled","AI审批已取消"],[5,"other","AI审批已结束"]]) {
    const rev = index * 5 + 2;
    for (const id of ["main", "file"]) {
      const card = ordinary(id, rev);
      if (id === "main") card.payload.arguments.description = `Normal transition ${index}`;
      await emit(id, card);
    }
    await main.getByText(`Normal transition ${index}`, {exact:true}).waitFor();
    await assertSingleInstance();
    if (index === 0) await main.getByText("Normal transition 0", {exact:true}).click();
    await main.getByText("echo main", {exact:true}).waitFor();
    for (const id of ["main", "file"]) await emit(id, { ...cards[id], rev:rev+1, kind:"approval.started", payload:{...cards[id].payload, approval_request:start(id).payload.approval_request} });
    await assertRunningHeader(main, ".shell-header");
    await assertRunningHeader(file, ".file-action-header");
    assert.equal(await main.getByText(`Normal transition ${index}`, {exact:true}).count(), 1, "no stale normal card alongside review");
    await main.getByText("echo main", {exact:true}).waitFor();
    await file.getByText("export const preserved = true;", {exact:true}).waitFor();
    await assertSingleInstance();
    for (const target of [main, file, child]) assert.equal(await target.getByRole("button", {name:/批准|允许|拒绝/}).count(), 0);
    assert.equal(await main.getByText("AI审批超时", {exact:true}).count(), 0, "deadline alone cannot resolve review");
    if (index === 0) {
      await capture("02-bash-write-running-expanded-light.png");
      const thinkingSpark = file.getByRole('button', {name:'AI审批中',exact:true}).locator('.ai-approval-spark');
      assert.notEqual(await thinkingSpark.evaluate(el => getComputedStyle(el).animationName), 'none', 'thinking avatar has a subtle breathing sparkle');
      await file.locator('.file-action-header').screenshot({path:join(evidenceDir, 'state-running-default.png')});
      await file.getByRole('button', {name:'AI审批中',exact:true}).hover();
      await page.getByRole('tooltip').filter({hasText:'AI审批中'}).waitFor();
      await file.locator('.file-action-header').screenshot({path:join(evidenceDir, 'state-running-hover.png')});
      await page.mouse.move(1400,730);
      await page.getByRole('tooltip').filter({hasText:'AI审批中'}).waitFor({state:'hidden'});
      await page.emulateMedia({reducedMotion:"reduce"});
      assert.equal(await thinkingSpark.evaluate(el => getComputedStyle(el).animationName), "none", 'reduced motion keeps a static thoughtful avatar');
      await page.emulateMedia({reducedMotion:"no-preference"});
      await page.evaluate(() => window.__assembly.setLocale('en'));
      await main.getByRole('button', {name:'AI approval in progress',exact:true}).waitFor();
      await main.getByRole('button', {name:'AI approval in progress',exact:true}).hover();
      await page.getByRole('tooltip').filter({hasText:'AI approval in progress'}).waitFor();
      await page.mouse.move(1400,730);
      await page.getByRole('tooltip').filter({hasText:'AI approval in progress'}).waitFor({state:'hidden'});
      await page.evaluate(() => window.__assembly.setLocale('zh-CN'));
    }
    const reason = `Authoritative reason ${outcome}`;
    for (const id of ["main", "file"]) await emit(id, { ...cards[id], rev:rev+2, kind:"approval.ended", payload:{...cards[id].payload, approval_result:{outcome, reason}} });
    await assertResult(main, label, reason, ".shell-header");
    await assertResult(file, label, reason, ".file-action-header");
    await file.locator('.file-action-header').screenshot({path:join(evidenceDir, `state-${outcome}-default.png`)});
    await resultIcon(file, label).hover();
    await page.getByRole('tooltip').filter({hasText:reason}).waitFor();
    await file.locator('.file-action-header').screenshot({path:join(evidenceDir, `state-${outcome}-hover.png`)});
    await page.mouse.move(1400,730);
    await page.getByRole('tooltip').filter({hasText:reason}).waitFor({state:'hidden'});
    assert.equal(await child.getByRole("button", {name:"AI审批中", exact:true}).count(), 1, "child review is independent");
    await assertSingleInstance();
    if (index === 0) {
      await capture("03-result-default-light.png");
      await resultIcon(file, label).hover();
      await page.getByRole("tooltip").filter({hasText:reason}).waitFor();
      await capture("03-result-hover-light.png");
      await page.evaluate(() => document.documentElement.classList.add("dark"));
      await page.mouse.move(1400,730);
      await page.getByRole("tooltip").filter({hasText:reason}).waitFor({state:"hidden"});
      const darkResting = await buttonVisual(resultIcon(file, label));
      assert.ok(darkResting.backgroundAlpha > 0 && darkResting.borderAlpha > 0, "dark default button background and border are visible");
      await capture("04-result-default-dark.png");
      await resultIcon(file, label).hover();
      await page.getByRole("tooltip").filter({hasText:reason}).waitFor();
      const darkHovered = await buttonVisual(resultIcon(file, label));
      assert.ok(darkHovered.backgroundAlpha >= darkResting.backgroundAlpha * 1.8 && darkHovered.borderAlpha >= darkResting.borderAlpha * 1.5, "dark hover visibly strengthens the default purple background and border");
      await capture("04-result-hover-dark.png");
      await assertTooltipScrolling(page.getByRole("tooltip").filter({hasText:reason}));
      const darkTone = await resultIcon(file, label).evaluate(el => getComputedStyle(el).color.match(/[\d.]+/g).slice(0,3).map(Number));
      assert.ok(darkTone[1] > darkTone[0] && darkTone[1] > darkTone[2], "dark approved avatar retains readable green");
      assert.notEqual(await resultIcon(file, label).evaluate(el => getComputedStyle(el).backgroundColor), "rgba(0, 0, 0, 0)", "dark hover background is visible");
      await page.mouse.move(1400,730);
      // Locale changes without a new tool event: labels and info aria copy must update reactively.
      await page.evaluate(() => window.__assembly.setLocale("en"));
      const englishIcon = file.getByRole("button", {name:"Review result: AI approval: allowed", exact:true});
      await englishIcon.waitFor();
      await englishIcon.focus();
      await page.getByRole("tooltip").filter({hasText:reason}).getByText("AI approval: allowed", {exact:true}).waitFor();
      await capture("05-result-keyboard-english-dark.png");
      await page.locator('body').focus();
      await page.evaluate(() => { window.__assembly.setLocale("zh-CN"); document.documentElement.classList.remove("dark"); });
      await resultIcon(file, label).waitFor();
      await assertSingleInstance();
    }
    if (index === 1) {
      await capture("05-rejected-default-light.png");
      await resultIcon(file, label).hover();
      await page.getByRole("tooltip").filter({hasText:reason}).waitFor();
      await capture("05-rejected-hover-light.png");
      await page.mouse.move(1400,730);
    }
    for (const id of ["main", "file"]) await emit(id, { ...cards[id], rev:rev+3, kind:"tool.ended", payload:{...cards[id].payload, outcome:outcome === "approved" ? "completed" : "denied", message:{content:`Terminal output ${outcome}`}} });
    await main.getByText(`Terminal output ${outcome}`, {exact:true}).waitFor();
    await file.getByText("export const preserved = true;", {exact:true}).waitFor();
    await assertSingleInstance();
    // Transport reconnection resumes at the last applied cursor without another opening read.
    for (const id of ["main", "file"]) {
      await page.evaluate(id => window.__observationFixture.reconnect(id), id);
      const cursor = await waitForObservationSubscription(page, id, index + 2, id);
      assert.equal(cursor, cursors[id], `${id}: reconnect resumes from the terminal update cursor`);
      await resultIcon(id === "main" ? main : file, label).waitFor();
    }
    await main.getByText(`Terminal output ${outcome}`, {exact:true}).waitFor();
    await file.getByText("export const preserved = true;", {exact:true}).waitFor();
    await assertSingleInstance();
  }
  assert.equal(new Set(expressions.values()).size, 5, "approved, rejected, uncertain, cancelled and neutral states have distinct facial expressions");
  assert.equal(expressions.get("AI审批超时"), expressions.get("AI审批不可用"), "timeout and unavailable share the hesitant expression");
  // Long, unbroken engine text stays in a bounded tooltip and never changes the header geometry.
  const longReason = `Long reason\n${"unbroken-engine-reason-".repeat(180)}`;
  const before = await file.locator(".file-action-header").boundingBox();
  await emit("file", {...cards.file, rev:100, payload:{...cards.file.payload, approval_result:{outcome:"approved", reason:longReason}}});
  const longIcon = resultIcon(file, "AI审批允许");
  await longIcon.hover();
  const longTooltip = page.getByRole("tooltip").filter({hasText:"Long reason"});
  await longTooltip.waitFor();
  const bounds = await longTooltip.boundingBox();
  assert.ok(bounds.width <= 362 && bounds.height <= 346, "long reason has bounded tooltip dimensions");
  await assertTooltipScrolling(longTooltip, true);
  assert.deepEqual(await file.locator(".file-action-header").boundingBox(), before, "reason length does not change tool row geometry");
  assert.ok(!(await file.innerText()).includes("Long reason"));
  await capture("06-long-reason-contained.png");
  await page.evaluate(() => document.documentElement.classList.add("dark"));
  await assertTooltipScrolling(longTooltip, true);
  await capture("06-long-reason-contained-dark.png");
  await page.evaluate(() => document.documentElement.classList.remove("dark"));
  await page.mouse.move(1400,730);
  await page.setViewportSize({width:320, height:760});
  await page.evaluate(() => {
    for (const id of ['main', 'child']) document.querySelector(`[data-testid="${id}"]`).style.display = 'none';
    window.__assembly.setLocale('en');
  });
  const narrowIcon = file.getByRole('button', {name:'Review result: AI approval: allowed', exact:true});
  await narrowIcon.hover();
  const narrowTooltip = page.getByRole('tooltip').filter({hasText:'Long reason'});
  await narrowTooltip.waitFor();
  await narrowTooltip.getByText('Review result', {exact:true}).waitFor();
  await narrowTooltip.getByText('Reason', {exact:true}).waitFor();
  await page.waitForFunction(() => [...document.querySelectorAll('[role="tooltip"]')].some(el => {
    const rect = el.getBoundingClientRect();
    return el.textContent.includes('Long reason') && rect.width > 0 && rect.x >= 0 && rect.right <= innerWidth;
  }));
  const narrowBounds = await narrowTooltip.boundingBox();
  assert.ok(narrowBounds.x >= 0 && narrowBounds.x + narrowBounds.width <= 320, 'structured English tooltip stays within a narrow viewport');
  await assertTooltipScrolling(narrowTooltip, true);
  await capture('08-structured-narrow-english.png');
  await page.mouse.move(300,730);
  await page.setViewportSize({width:1440, height:760});
  await page.evaluate(() => {
    for (const id of ['main', 'child']) document.querySelector(`[data-testid="${id}"]`).style.display = 'flex';
    window.scrollTo(0, 0);
    window.__assembly.setLocale('zh-CN');
  });
  await page.mouse.move(1400,730);
  // Shared generic header outlet (via ToolWithDeviceContext + ReadCard wrappers).
  await emit("child", { ...start("child"), rev:100, payload:{...start("child").payload, name:"Read", arguments:{file_path:"/workspace/read.ts"}, approval_result:{outcome:"approved", reason:"Generic header reason"}} });
  await assertResult(child, "AI审批允许", "Generic header reason", ".tool-row-header");
  // Standalone cards with no shared header use the compact in-flow fallback.
  await emit("child", { ...start("child"), rev:101, payload:{...start("child").payload, name:"Skill", arguments:{skill:"review"}, approval_result:{outcome:"rejected", reason:"Standalone fallback reason"}} });
  const fallback = resultIcon(child, "AI审批拒绝");
  await fallback.waitFor();
  assert.equal(await child.getByRole("status").count(), 0);
  assert.ok(!(await child.innerText()).includes("Standalone fallback reason"));
  await fallback.focus();
  await page.getByRole("tooltip").filter({hasText:"Standalone fallback reason"}).waitFor();
  await capture("07-generic-and-standalone-fallback.png");
  await assertSingleInstance();
  await page.evaluate(() => window.__assembly.app.unmount());
  const lifecycle = await page.evaluate(() => ({ active:Object.keys(window.__toolInstances).length, mounted:window.__toolMounted, unmounted:window.__toolUnmounted }));
  assert.equal(lifecycle.active, 0, "no leaked tool instances after timeline disposal");
  assert.equal(lifecycle.mounted, lifecycle.unmounted, "all tracked tool lifecycles are balanced");
  assert.equal(await page.getByRole("tooltip").count(), 0, "teleported tooltips are disposed with their owner");
  assert.deepEqual(errors, []);
  assert.deepEqual(unexpected, [], "all API requests must be explicitly fixture-owned");
  console.log("PASS AI approval: Bash + Write live/persisted/started/ended/terminal; single UID and preserved expansion; all outcomes; hover/keyboard tooltip; reactive locale; light/dark; reduced motion; long reason; session opening/committed cursor reconnect; child isolation; generic header/fallback; balanced unmounts");
  console.log(`Visual evidence: ${evidenceDir}`);
} catch (error) {
  await browser?.contexts()[0]?.pages()[0]?.screenshot({path:join(evidenceDir, "failure.png"), fullPage:true});
  throw error;
} finally {
  await browser?.close();
  await server.close();
  await rm(cacheDir, { recursive: true, force: true });
}
