import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { closeFixturePage } from './fixtures/browserPage.mjs';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const origin = process.env.CHAT_TEST_URL;
assert.ok(origin, 'CHAT_TEST_URL must point to an isolated source Vite server');

function assertRingPaint(paint, expected, message) {
  assert.equal(paint.pct, expected, `${message}: actual child computed --ring-pct`);
  const stops = [...paint.gradient.matchAll(/(-?\d+(?:\.\d+)?)%/g)].map(match => Number(match[1]));
  assert.match(paint.gradient, /^conic-gradient\(/, `${message}: actual child paints a conic gradient`);
  assert.equal(stops.length, 2, `${message}: both conic stops are resolved percentages`);
  assert.ok(Math.abs(stops[0] - expected) < 0.01, `${message}: arc stop ${stops[0]}% matches ${expected}%`);
  assert.ok(Math.abs(stops[1] - expected - 1.5) < 0.01, `${message}: transparent stop follows the arc by 1.5%`);
}

async function settledPaint(circle) {
  return circle.evaluate(async element => {
    // Flush the real CSS transition, then await its own lifecycle rather than a guessed delay.
    getComputedStyle(element).getPropertyValue('--ring-pct');
    await Promise.all(element.getAnimations().map(animation => animation.finished));
    return window.__distribution.readPaint(element);
  });
}

const browser = await chromium.launch({ headless: true });
const requests = [];
let fail = false, holdRefresh = false, unattributedTokens = 0, incomplete = false, release, page;
try {
  page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 900, height: 650 } });
  page.setDefaultTimeout(10000);
  await page.route(`${origin}/distribution-fixture`, route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<html><body><textarea aria-label="消息草稿"></textarea><div id="root"></div></body></html>' }));
  await page.route('**/api/sessions/context_detail?**', async route => {
    const request = route.request(), url = new URL(request.url());
    requests.push({ method: request.method(), session: url.searchParams.get('session_id'), agent: url.searchParams.get('agent_id') });
    if (requests.length === 1 || holdRefresh) await new Promise(resolve => { release = resolve; });
    if (fail) return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'unavailable' }) });
    const child = url.searchParams.get('agent_id') === 'child';
    const parts = [
      { kind: 'system_prompt', tokens_estimated: child ? 6001 : 6251 },
      { kind: 'builtin_tools', tokens_estimated: child ? 1200 : 1250 },
      { kind: 'mcp_tools', tokens_estimated: child ? 1800 : 1875 },
      { kind: 'skills', tokens_estimated: child ? 2400 : 2500 },
      { kind: 'context', tokens_estimated: child ? 4601 : 3125 },
    ];
    parts.at(-1).tokens_estimated -= unattributedTokens;
    return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ wire: { token_distribution: {
      basis: 'usage', total_estimated: parts.reduce((sum, part) => sum + part.tokens_estimated, 0) + unattributedTokens,
      parts, unattributed_tokens: unattributedTokens, complete: !incomplete && unattributedTokens === 0,
    } } }) });
  });
  await page.goto(`${origin}/distribution-fixture`);
  await page.evaluate(async () => {
    await import('/src/styles/common.css'); await import('/src/styles/theme/light.css');
    const { createApp, h, ref, nextTick } = await import('/node_modules/.vite/deps/vue.js');
    const { default: Ring } = await import('/src/components/chat/ContextWindowRing.vue');
    // Deliberately differ from the detail response: an independently read detail must never own the total.
    const snapshot = ref({ used: 14001, total: 100000, basis: 'estimate', complete: true,
      identity: { sessionId: 'session', agentId: 'main', revision: 1 } });
    const app = createApp({ setup: () => () => h('div', { style: { position: 'fixed', bottom: '10px', left: '10px' } }, [h(Ring, { contextWindow: snapshot.value })]) });
    app.use((await import('/src/i18n/index.ts')).i18n).mount('#root');
    window.__distribution = { snapshot, app, nextTick, readPaint(element) {
      const style = getComputedStyle(element);
      return { pct: Number(style.getPropertyValue('--ring-pct')), gradient: style.backgroundImage };
    } };
  });
  await page.getByRole('button', { name: /上下文窗口.*14% 已使用.*估算用量/ }).waitFor();
  const ring = page.getByRole('button', { name: /上下文窗口/ });
  const circle = ring.locator('.cw-ring');
  const tooltip = page.getByRole('tooltip');
  const before = await circle.getAttribute('style');
  assert.equal(requests.length, 0, 'hover 前不读取，推送的估算已能绘制圆环');
  assert.match(before, /--ring-pct:\s*14/);
  assertRingPaint(await settledPaint(circle), 14, 'hover 前推送总量已在实际圆环绘制');
  await ring.hover();
  const loadingStatus = page.getByRole('status', { name: '正在读取分布…', exact: true });
  await loadingStatus.waitFor();
  assert.equal(await page.locator('.cw-popover-header').getByRole('status').count(), 1, '初次加载图标紧跟标题');
  assert.doesNotMatch(await tooltip.innerText(), /正在读取分布/);
  release();
  await page.locator('.distribution-row').last().waitFor();
  await loadingStatus.waitFor({ state: 'hidden' });
  assert.equal(await page.locator('.distribution-row').count(), 5);
  assert.deepEqual(await page.locator('.distribution-row dt').allTextContents(), ['系统提示词', '内置工具', 'MCP 工具', '技能清单', '其他上下文']);
  assert.equal(await page.locator('.distribution-bar span').count(), 5);
  assert.match(await page.locator('.cw-popover-header').innerText(), /14K.*14%/s);
  assert.match(await page.locator('.distribution-heading strong').innerText(), /15K/);
  assert.equal(await circle.getAttribute('style'), before, '详情响应不能覆盖圆环总量');
  assertRingPaint(await settledPaint(circle), 14, '详情响应不能覆盖实际绘制的总量');

  // Refreshing must occupy the reserved header slot without changing the measured panel geometry.
  await ring.evaluate(async element => { await Promise.all(element.getAnimations().map(animation => animation.finished)); });
  await page.evaluate(() => window.dispatchEvent(new Event('resize')));
  await tooltip.evaluate(async element => { await Promise.all(element.getAnimations().map(animation => animation.finished)); });
  const settledBox = await tooltip.boundingBox();
  const settledText = await tooltip.innerText();
  const totalBox = await page.locator('.cw-popover-header strong').boundingBox();
  holdRefresh = true;
  unattributedTokens = 1000;
  const refreshRequest = page.waitForRequest(request => request.url().includes('/context_detail?'));
  await page.evaluate(() => { const state = window.__distribution.snapshot;
    state.value = { ...state.value, identity: { ...state.value.identity, revision: state.value.identity.revision + 1 } }; });
  await refreshRequest;
  const refreshingStatus = page.getByRole('status', { name: '正在刷新分布，显示上次读取结果…', exact: true });
  await refreshingStatus.waitFor();
  assert.equal(await page.locator('.cw-popover-header').getByRole('status').count(), 1);
  assert.deepEqual(await tooltip.boundingBox(), settledBox, '刷新中的面板位置与高度保持不变');
  assert.deepEqual(await page.locator('.cw-popover-header strong').boundingBox(), totalBox, '加载图标不挤动标题行数字');
  assert.equal(await tooltip.innerText(), settledText, '刷新不插入额外文字行');
  holdRefresh = false;
  release();
  await refreshingStatus.waitFor({ state: 'hidden' });
  assert.deepEqual(await tooltip.boundingBox(), settledBox, '刷新完成后也不跳动高度');
  assert.equal(await tooltip.innerText(), settledText, '未分类占用合入原上下文后仍覆盖相同总量');
  assert.equal(await page.locator('.distribution-row').count(), 5);
  assert.equal(await page.locator('.distribution-bar span').count(), 5);
  assert.match(await page.locator('.distribution-row').last().innerText(), /其他上下文.*3.1K.*20.8%/s);
  assert.doesNotMatch(await tooltip.innerText(), /未知|未分类|正在刷新/);
  assert.match(await page.getByRole('region', { name: '上下文占用分布' }).getAttribute('aria-description'), /无法单独计量或归类/);
  unattributedTokens = 0;
  assert.equal(await ring.getAttribute('aria-describedby'), await tooltip.getAttribute('id'));
  await page.getByRole('textbox', { name: '消息草稿' }).focus();
  await page.keyboard.press('Escape');
  await tooltip.waitFor({ state: 'hidden' });
  assert.equal(await page.getByRole('textbox').evaluate(element => element === document.activeElement), true,
    '纯鼠标打开的浮层可用 Escape 关闭且不抢走草稿焦点');
  await page.mouse.move(700, 200);
  await ring.hover();
  await tooltip.waitFor();
  await page.waitForFunction(() => {
    const rect = document.querySelector('[role="tooltip"]')?.getBoundingClientRect();
    return rect && rect.top >= 7 && rect.bottom <= innerHeight - 7 && rect.left >= 7;
  });
  const rect = await tooltip.boundingBox();
  await page.mouse.move(rect.x + rect.width / 2, rect.y + rect.height / 2, { steps: 10 });
  // Time itself is the behavior here: crossing the gap must cancel the delayed close.
  await page.waitForTimeout(200);
  assert.equal(await tooltip.isVisible(), true, '从按钮跨过间隙移入浮层后仍可阅读');
  await page.mouse.move(700, 200);
  await tooltip.waitFor({ state: 'hidden' });
  assert.equal(await circle.getAttribute('style'), before, '移开后仍保留同一个占比');

  // Observe actual style writes as well as the final value: integer quantisation must not restart animation.
  const jitter = await circle.evaluate(async element => {
    const { snapshot, nextTick, readPaint } = window.__distribution;
    const mutations = [];
    const observer = new MutationObserver(records => mutations.push(...records.map(record => record.attributeName)));
    observer.observe(element, { attributes: true, attributeFilter: ['style'] });
    snapshot.value = { ...snapshot.value, used: 14048 };
    await nextTick();
    mutations.push(...observer.takeRecords().map(record => record.attributeName));
    observer.disconnect();
    const paint = readPaint(element);
    return { mutations, paint, animations: element.getAnimations().length };
  });
  assert.equal(await circle.getAttribute('style'), before, '亚百分点用量抖动不得改变圆环样式');
  assert.deepEqual(jitter.mutations, [], '亚百分点用量抖动不得改写实际圆环 inline style');
  assert.equal(jitter.animations, 0, '亚百分点用量抖动不得重启动画');
  assertRingPaint(jitter.paint, 14, '亚百分点用量抖动保持实际绘制占比');

  await page.evaluate(async () => {
    const { snapshot, nextTick } = window.__distribution;
    snapshot.value = { ...snapshot.value, used: 25000 };
    await nextTick();
  });
  assert.match(await circle.getAttribute('style'), /--ring-pct:\s*25/);
  assertRingPaint(await settledPaint(circle), 25, '25% 起点');
  const motion = await circle.evaluate(async element => {
    const { snapshot, nextTick, readPaint } = window.__distribution;
    // Establish the painted start before changing the real pushed usage, without injecting CSS values.
    const from = readPaint(element);
    snapshot.value = { ...snapshot.value, used: 75000 };
    await nextTick();
    readPaint(element); // Materialise the production CSS transition in this same task.
    const transition = element.getAnimations().find(animation => animation.transitionProperty === '--ring-pct');
    const supportsProperty = typeof CSS.registerProperty === 'function';
    if (!transition) return { supportsProperty, from, transition: null, end: readPaint(element) };
    transition.pause();
    await transition.ready;
    const timing = transition.effect.getTiming();
    transition.currentTime = 0;
    const start = readPaint(element);
    transition.currentTime = Number(timing.duration) / 2;
    const middle = readPaint(element);
    transition.finish();
    await transition.finished;
    return { supportsProperty, from, transition: {
      property: transition.transitionProperty, targetIsCircle: transition.effect.target === element,
      duration: timing.duration, easing: timing.easing, start, middle,
      playState: transition.playState,
    }, end: readPaint(element) };
  });
  assertRingPaint(motion.from, 25, '真实 transition 的起点');
  assert.match(await circle.getAttribute('style'), /--ring-pct:\s*75/);
  if (motion.supportsProperty) {
    assert.ok(motion.transition, '支持 @property 的浏览器必须在实际子圆环产生 --ring-pct transition');
    assert.equal(motion.transition.property, '--ring-pct');
    assert.equal(motion.transition.targetIsCircle, true);
    assert.equal(motion.transition.duration, 350, '保留生产 0.35s 动画时长');
    assert.equal(motion.transition.easing, 'ease');
    assertRingPaint(motion.transition.start, 25, '暂停采样的动画起点');
    assert.ok(motion.transition.middle.pct > 25 && motion.transition.middle.pct < 75,
      '真实动画中间帧必须位于 25% 与 75% 之间');
    assertRingPaint(motion.transition.middle, motion.transition.middle.pct, '中间帧的渐变随 computed property 插值');
    assert.equal(motion.transition.playState, 'finished', '按真实动画生命周期完成');
  }
  assertRingPaint(motion.end, 75, '真实 transition 完成后的 75%');
  console.log('PASS child ring 25% -> 75% computed property + conic stops + WebAnimations lifecycle:', JSON.stringify(motion));
  await page.evaluate(async () => {
    const { snapshot, nextTick } = window.__distribution;
    snapshot.value = { ...snapshot.value, used: 14048 };
    await nextTick();
  });
  assertRingPaint(await settledPaint(circle), 14, '回到原业务夹具占比');

  await ring.focus();
  await tooltip.waitFor();
  await page.keyboard.press('Escape');
  await tooltip.waitFor({ state: 'hidden' });
  await ring.blur();
  await ring.hover();
  await tooltip.waitFor();
  incomplete = true;
  await page.evaluate(() => { window.__distribution.snapshot.value = { ...window.__distribution.snapshot.value,
    used: 5000, basis: 'estimate', complete: true, identity: { sessionId: 'session', agentId: 'child', revision: 2 } }; });
  await page.waitForFunction(() => document.querySelector('.distribution-row:last-child dd')?.textContent.includes('4.6K'));
  assert.equal(requests.at(-1).agent, 'child');
  assert.match(await page.locator('.cw-popover-header').innerText(), /5K.*5%/s);
  assert.doesNotMatch(await tooltip.innerText(), /未知|未分类|无法单独计量/);
  assert.match(await page.getByRole('region', { name: '上下文占用分布' }).getAttribute('aria-description'), /无法单独计量或归类/);
  assert.match(await circle.getAttribute('style'), /--ring-pct:\s*5/);
  assertRingPaint(await settledPaint(circle), 5, 'child 独立总量实际绘制 5%');
  fail = true;
  await page.evaluate(() => { window.__distribution.snapshot.value = { ...window.__distribution.snapshot.value,
    identity: { sessionId: 'session', agentId: 'child', revision: 3 } }; });
  await page.getByText('分布读取失败', { exact: true }).waitFor();
  assert.match(await page.locator('.cw-popover-header').innerText(), /5K/);
  assert.equal(await page.locator('.distribution-row').count(), 5, '刷新失败保留最近一次有效分项');
  fail = false;
  await page.evaluate(() => { window.__distribution.snapshot.value = { ...window.__distribution.snapshot.value,
    identity: { sessionId: 'session', agentId: 'child', revision: 4 } }; });
  await page.locator('.distribution-row').last().waitFor();
  await page.evaluate(async () => {
    const { snapshot, nextTick } = window.__distribution;
    snapshot.value = { ...snapshot.value, used: 1 };
    await nextTick();
  });
  await page.getByRole('button', { name: /0% 已使用/ }).waitFor();
  assert.match(await circle.getAttribute('style'), /--ring-pct:\s*5/);
  assertRingPaint(await settledPaint(circle), 5, '低于 5% 的实际圆环保留可见 floor');
  await page.evaluate(() => { window.__distribution.snapshot.value = { ...window.__distribution.snapshot.value, used: 120000 }; });
  await page.getByRole('button', { name: /120% 已使用/ }).waitFor();
  assert.match(await page.locator('.cw-popover-header').innerText(), /120%/);
  assertRingPaint(await settledPaint(circle), 100, '超限总量文字不截断、实际圆弧封顶 100%');
  await page.evaluate(() => { window.__distribution.snapshot.value = { ...window.__distribution.snapshot.value, used: null }; });
  await page.getByRole('button', { name: /用量未知/ }).waitFor();
  assert.doesNotMatch(await circle.getAttribute('style') || '', /--ring-pct/);
  const unknown = await settledPaint(circle);
  assert.equal(unknown.pct, 0, 'unknown 清除实际子圆环占比');
  assert.doesNotMatch(unknown.gradient, /conic-gradient/, 'unknown 绘制空环');
  assert.match(await page.locator('.cw-popover-header').innerText(), /用量未知/);
  assert.ok(requests.every(request => request.method === 'GET'));
  await page.evaluate(() => window.__distribution.app.unmount());
  console.log('PASS distribution ring: pushed total is stable before/during/after hover, sub-percent jitter repaints nothing, real child 25% -> 75% transition, delayed hover handoff, accessible name+tooltip+Escape, estimate completeness, child isolation, failure recovery, low-usage floor, overflow and unknown');
} finally {
  try { if (page) await closeFixturePage(page); }
  finally { await browser.close(); }
}
