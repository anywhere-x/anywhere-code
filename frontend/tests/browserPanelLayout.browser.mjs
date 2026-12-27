import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { chromium, _electron } = require(process.env.PLAYWRIGHT_MODULE || '/tmp/anywhere-browser/node_modules/playwright');
const origin = process.env.CHAT_TEST_URL || 'http://127.0.0.1:9002';
const electronMode = process.env.BROWSER_LAYOUT_ELECTRON === '1';
let browser;
let profile;
try {
  if (electronMode) {
    profile = await mkdtemp(join(realpathSync(tmpdir()), 'anywhere-browser-layout-'));
    browser = await _electron.launch({
      executablePath: require('../../desktop/node_modules/electron'),
      args: [new URL('../../desktop/test/browser-layout.electron.cjs', import.meta.url).pathname],
      env: { ...process.env, ANYWHERE_TEST_PROFILE: profile },
    });
  } else {
    browser = await chromium.launch({ headless: true });
  }
  const page = electronMode ? await browser.firstWindow() : await browser.newPage({ viewport: { width: 1600, height: 1100 }, locale: 'zh-CN' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route(`${origin}/browser-layout-fixture`, route => route.fulfill({ contentType: 'text/html', body: '<html><body style="margin:0"><div id="root"></div></body></html>' }));
  await page.goto(`${origin}/browser-layout-fixture`);
  await page.evaluate(async (electronMode) => {
    await import('/src/styles/tokens.css');
    await import('/src/styles/theme/light.css');
    await import('/node_modules/element-plus/dist/index.css');
    const panelSource = await (await fetch('/src/components/workspace/BrowserPanel.vue')).text();
    const moduleUrl = name => panelSource.match(new RegExp(`from "([^"]*/${name}\\.ts[^"]*)"`))[1];
    const { createApp, h, ref } = await import(panelSource.match(/from "([^"]*deps\/vue.js[^"]*)"/)[1]);
    const storeSource = await (await fetch(moduleUrl('app'))).text();
    const { createPinia } = await import(storeSource.match(/from "([^"]*pinia.js[^"]*)"/)[1]);
    const { default: ElementPlus } = await import('/node_modules/.vite/deps/element-plus.js');
    const { default: Panel } = await import('/src/components/workspace/BrowserPanel.vue');
    const { default: Dock } = await import('/src/components/workspace/SideDock.vue');
    const { adoptUserScope } = await import('/src/utils/userScope.ts');
    adoptUserScope('browser-layout-fixture');
    const { appStorage } = await import('/src/utils/appStorage.ts');
    appStorage.removeItem('anywhere.browser.viewport');
    const width = ref(650), height = ref(700);
    const Surface = electronMode ? (await import('/src/components/workspace/BrowserGuestSurface.vue')).default : null;
    const title = ref('Browser');
    const app = createApp({ setup: () => () => h('div', {}, [h('div', { style: { marginLeft: '400px', width: `${width.value}px`, height: `${height.value}px`, display: 'flex' } }, [h(Dock, { modelValue: 'browser', panels: [{ id: 'browser', kind: 'browser', tabId: 'browser-layout-tab', guestId: 'browser-layout', title: title.value, icon: 'browser', stable: true }] }, { panel: ({ active }) => h(Panel, { sessionId: 'browser-layout', tabId: 'browser-layout-tab', guestId: 'browser-layout', active }) })]), Surface ? h(Surface, { sessionId: 'browser-layout' }) : null]) });
    app.use(createPinia());
    app.use(ElementPlus);
    app.use((await import('/src/i18n/index.ts')).i18n);
    const store = (await import(moduleUrl('app'))).useAppStore();
    store.currentSessionId = 'browser-layout';
    const embedded = await import(moduleUrl('useEmbeddedBrowser'));
    const guestIntent = { sessionId: 'browser-layout', productSessionId: 'browser-layout', tabId: 'browser-layout-tab', guestId: 'browser-layout', scopeId: 'fixture-scope', generation: 1, partition: 'persist:fixture', src: 'about:blank' };
    if (electronMode) {
      const stableCalls = [];
      window.anywhereDesktop = { browser: {
        onBrowserEvent: () => () => {},
        guestUserScope: async userId => ({ userId, scopeId: guestIntent.scopeId }),
        guestSnapshot: async () => ({ scopeId: guestIntent.scopeId, intents: [guestIntent], states: [], surfaceRequests: [] }),
        guestIntent: async () => guestIntent,
        guestAttach: async () => ({ ready: true, generation: guestIntent.generation }),
        guestPanelActive: async () => {},
        guestSurfaceStable: async input => { stableCalls.push(input); return true; },
        previewStop: async () => {},
      } };
      window.fixtureStableCalls = stableCalls;
    }
    embedded.browserGuestIntents.set('browser-layout', guestIntent);
    embedded.browserGuestStates.set('browser-layout', { sessionId: 'browser-layout', generation: 1, phase: 'ready', url: 'https://example.com', title: 'Fixture', loading: false });
    app.mount('#root');
    store.currentSessionId = 'browser-layout';
    embedded.browserGuestIntents.set('browser-layout', guestIntent);
    window.fixture = {
      width,
      title,
      height,
      placements: (await import('/src/composables/browserGuestPlacement.ts')).browserGuestPlacements,
      stableCalls: window.fixtureStableCalls ?? [],
    };
  }, electronMode);
  if (electronMode) await page.locator('.browser-guest-surface[data-phase="ready"]').waitFor({ state: 'visible' });
  // A page can replace its short initial title after navigation.
  for (const width of [1100, 360, 200]) {
    const title = 'Long browser page title '.repeat(10).trim();
    await page.evaluate(({ width, title }) => {
      window.fixture.width.value = width;
      window.fixture.title.value = title;
    }, { width, title });
    const close = await page.getByRole('button', { name: `关闭 ${title}`, exact: true }).boundingBox();
    const add = await page.getByRole('button', { name: '新建标签页', exact: true }).boundingBox();
    const gap = add.x - close.x - close.width;
    assert.ok(gap >= 0 && gap <= 10, `width ${width}: gap after last close button was ${gap}px`);
  }
  await page.evaluate(() => { window.fixture.title.value = 'Browser'; window.fixture.width.value = 650; });
  async function geometry(width, height, { fit = true } = {}) {
    await page.evaluate(({ width, height }) => { window.fixture.width.value = width; window.fixture.height.value = height; }, { width, height });
    await page.waitForFunction(fit => {
      const stage = document.querySelector('.bp-stage').getBoundingClientRect();
      const viewport = document.querySelector('.bp-viewport').getBoundingClientRect();
      const placement = window.fixture.placements.get('browser-layout');
      if (!placement || Math.abs(placement.rect.width - stage.width) > 0.1 || Math.abs(placement.rect.height - stage.height) > 0.1) return false;
      if (viewport.width === 0 || viewport.height === 0) return placement.active === false;
      if (placement.viewport.kind === 'adaptive') return Math.abs(stage.width - viewport.width) < 1 && Math.abs(stage.height - viewport.height) < 1;
      if (!fit) return placement.viewport.scale === 1 && Math.abs(stage.width - placement.viewport.width) < 1 && Math.abs(stage.height - placement.viewport.height) < 1;
      return Math.abs(placement.viewport.scale - Math.min(viewport.width / placement.viewport.width, viewport.height / placement.viewport.height)) < 0.001;
    }, fit, { timeout: 5000 }).catch(async error => {
      const state = await page.evaluate(() => ({ width: window.fixture.width.value, height: window.fixture.height.value, placement: window.fixture.placements.get('browser-layout'), boxes: [...document.querySelectorAll('.side-dock,.browser-panel,.bp-viewport,.bp-stage')].map(el => ({ className: el.className, rect: el.getBoundingClientRect().toJSON() })) }));
      throw new Error(`${error.message}: ${JSON.stringify(state)}`);
    });
    return page.evaluate(() => {
      const rect = selector => { const r = document.querySelector(selector).getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; };
      const webview = document.querySelector('webview');
      return {
        panel: rect('.browser-panel'),
        viewport: rect('.bp-viewport'),
        stage: rect('.bp-stage'),
        placement: window.fixture.placements.get('browser-layout'),
        guest: webview ? {
          ...rect('webview'),
          logicalWidth: Number.parseFloat(webview.style.width),
          logicalHeight: Number.parseFloat(webview.style.height),
          frameWidth: webview.shadowRoot?.querySelector('iframe')?.getBoundingClientRect().width,
          frameHeight: webview.shadowRoot?.querySelector('iframe')?.getBoundingClientRect().height,
        } : null,
      };
    });
  }
  for (const [width, height] of [[650, 700], [260, 400], [160, 180]]) {
    const g = await geometry(width, height);
    assert.ok(g.panel.w <= width + 1, `adaptive panel fits ${width}: ${JSON.stringify(g)}`);
    assert.ok(Math.abs(g.stage.w - g.viewport.w) < 1, 'adaptive page follows panel width');
    assert.ok(Math.abs(g.stage.h - g.viewport.h) < 1, 'adaptive page follows panel height');
    assert.ok(g.placement, JSON.stringify({ g, errors, text: await page.locator('#root').innerText() }));
    assert.ok(Math.abs(g.placement.rect.width - g.stage.w) < 1, `guest receives measured adaptive width: ${JSON.stringify(g)}`);
    if (electronMode) {
      assert.equal(g.guest.logicalWidth, Math.round(g.stage.w), `adaptive logical width follows the actual content slot: ${JSON.stringify(g)}`);
      assert.equal(g.guest.logicalHeight, Math.round(g.stage.h), `adaptive logical height follows the actual content slot: ${JSON.stringify(g)}`);
      assert.ok(Math.abs(g.guest.w - g.stage.w) < 1 && Math.abs(g.guest.h - g.stage.h) < 1, `adaptive webview fills the content slot: ${JSON.stringify(g)}`);
      assert.ok(Math.abs(g.guest.frameWidth - g.stage.w) < 1 && Math.abs(g.guest.frameHeight - g.stage.h) < 1, `adaptive native frame fills the content slot: ${JSON.stringify(g)}`);
    }
  }
  if (electronMode) {
    const adaptiveCalls = await page.evaluate(() => window.fixture.stableCalls.slice());
    assert.ok(adaptiveCalls.length > 0, 'adaptive panel reports a stable logical viewport');
    assert.ok(adaptiveCalls.every(call => call.kind === 'panel' && call.viewport.width > 0 && call.viewport.height > 0 && call.takeover !== true), JSON.stringify(adaptiveCalls));
    assert.ok(new Set(adaptiveCalls.map(call => `${call.viewport.width}x${call.viewport.height}`)).size > 1, 'adaptive stable reports follow content size changes');
  }
  await page.getByRole('button', { name: /切换为固定尺寸|Switch to fixed-size layout/ }).click();
  for (const [width, height] of [[650, 700], [1000, 300], [160, 180], [1500, 1050]]) {
    const g = await geometry(width, height);
    const visibleSlot = g.viewport.w > 0 && g.viewport.h > 0;
    if (visibleSlot) {
      assert.ok(g.stage.w <= g.viewport.w + 1 && g.stage.h <= g.viewport.h + 1, `fit stays inside ${width}x${height}: ${JSON.stringify(g)}`);
      assert.ok(Math.abs(g.stage.w / g.stage.h - 1280 / 800) < 0.02, 'fit preserves viewport aspect ratio');
      assert.ok(Math.abs(g.stage.x + g.stage.w / 2 - g.viewport.x - g.viewport.w / 2) < 1, 'fit centers horizontally');
      assert.ok(Math.abs(g.stage.y + g.stage.h / 2 - g.viewport.y - g.viewport.h / 2) < 1, 'fit centers vertically');
    } else {
      // The outer tabs and two chrome rows consume this tiny host's entire height.
      assert.equal(g.placement.active, false, 'zero content slot deactivates placement');
      assert.ok(g.placement.clip.width === 0 || g.placement.clip.height === 0, 'zero slot has no interactive guest clip');
    }
    if (electronMode) {
      assert.ok(Math.abs(g.guest.logicalWidth - 1280) < 1 && Math.abs(g.guest.logicalHeight - 800) < 1, `fixed/zero-size slots preserve the logical viewport: ${JSON.stringify(g)}`);
      if (visibleSlot) {
        const visualScale = Math.max(0.01, Math.min(g.stage.w / 1280, g.stage.h / 800));
        assert.ok(Math.abs(g.guest.w - 1280 * visualScale) < 1 && Math.abs(g.guest.h - 800 * visualScale) < 1, `real webview follows the bounded scaled stage: ${JSON.stringify(g)}`);
        assert.ok(Math.abs(g.guest.frameWidth - 1280 * visualScale) < 1 && Math.abs(g.guest.frameHeight - 800 * visualScale) < 1, `real guest frame follows the bounded scaled stage: ${JSON.stringify(g)}`);
      }
    }
    assert.equal(g.placement.viewport.width, 1280);
    assert.equal(g.placement.viewport.height, 800);
  }
  if (electronMode) {
    await page.waitForFunction(() => window.fixture.stableCalls.some(call => call.kind === 'panel' && call.takeover === true && call.viewport.width === 1280 && call.viewport.height === 800));
    const fixedCalls = await page.evaluate(() => window.fixture.stableCalls.filter(call => call.takeover === true));
    assert.ok(fixedCalls.some(call => call.viewport.width === 1280 && call.viewport.height === 800), JSON.stringify(fixedCalls));
  }
  // Large custom viewports must fit even when the required scale is below 10%.
  await page.getByRole('combobox', { name: /视口尺寸|Browser viewport size/ }).press('Enter');
  await page.getByRole('option', { name: /自定义|Custom/ }).click();
  await page.getByRole('spinbutton', { name: /自定义视口宽度|Custom viewport width/ }).fill('7680');
  await page.getByRole('spinbutton', { name: /自定义视口宽度|Custom viewport width/ }).press('Tab');
  await page.getByRole('spinbutton', { name: /自定义视口高度|Custom viewport height/ }).fill('4320');
  await page.getByRole('spinbutton', { name: /自定义视口高度|Custom viewport height/ }).press('Tab');
  if (electronMode) {
    await page.waitForFunction(() => Number.parseFloat(document.querySelector('webview')?.style.width ?? '') === 7680);
  }
  const large = await geometry(260, 400);
  assert.ok(large.placement.viewport.scale < 0.1, 'large viewport can scale below 10%');
  assert.ok(large.stage.w <= large.viewport.w + 1 && large.stage.h <= large.viewport.h + 1, 'large viewport fits small panel');
  if (electronMode) {
    assert.ok(Math.abs(large.guest.logicalWidth - 7680) < 1 && Math.abs(large.guest.logicalHeight - 4320) < 1, `custom takeover sets the logical viewport: ${JSON.stringify(large)}`);
    await page.waitForFunction(() => window.fixture.stableCalls.some(call => call.kind === 'panel' && call.takeover === true && call.viewport.width === 7680 && call.viewport.height === 4320));
  }
  await page.evaluate(async () => {
    window.fixture.width.value = 0;
    window.fixture.height.value = 0;
    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  });
  const restored = await geometry(650, 700);
  assert.ok(restored.stage.w <= restored.viewport.w + 1 && restored.stage.h <= restored.viewport.h + 1, 'fit recovers after hidden zero-size panel');
  if (electronMode) {
    assert.ok(Math.abs(restored.guest.logicalWidth - 7680) < 1 && Math.abs(restored.guest.logicalHeight - 4320) < 1, `fit does not replace the retained logical viewport: ${JSON.stringify(restored)}`);
  }
  const takeoverCountBeforeZoom = electronMode
    ? await page.evaluate(() => window.fixture.stableCalls.filter(call => call.takeover === true).length)
    : 0;
  await page.getByRole('combobox', { name: /浏览器页面缩放|Browser page zoom/ }).press('Enter');
  await page.getByRole('option', { name: '100%', exact: true }).click();
  await page.waitForFunction(() => window.fixture.placements.get('browser-layout')?.viewport.scale === 1);
  const explicitZoom = await page.locator('.bp-viewport').evaluate(el => ({ scrolls: el.scrollWidth > el.clientWidth, overflow: getComputedStyle(el).overflowX }));
  assert.deepEqual(explicitZoom, { scrolls: true, overflow: 'auto' }, 'explicit zoom keeps scrollable logical size');
  if (electronMode) {
    const zoomState = await geometry(260, 400, { fit: false });
    assert.ok(Math.abs(zoomState.guest.logicalWidth - 7680) < 1 && Math.abs(zoomState.guest.logicalHeight - 4320) < 1, `zoom keeps the logical viewport: ${JSON.stringify(zoomState)}`);
    const takeoverCountAfterZoom = await page.evaluate(() => window.fixture.stableCalls.filter(call => call.takeover === true).length);
    assert.equal(takeoverCountAfterZoom, takeoverCountBeforeZoom, 'zoom does not request a logical viewport takeover');
  }
  await page.getByRole('button', { name: /切换为自适应布局|Switch to adaptive layout/ }).click();
  const adaptiveAgain = await geometry(260, 400);
  assert.equal(adaptiveAgain.placement.viewport.kind, 'adaptive');
  if (electronMode) assert.ok(Math.abs(adaptiveAgain.guest.frameWidth - adaptiveAgain.viewport.w) < 1, 'switching from a large fixed viewport releases its width');
  assert.deepEqual(errors, []);
  console.log('Browser panel adaptive sizing and fixed fit/centering passed');
} finally {
  if (browser) await browser.close();
  if (profile) await rm(profile, { recursive: true, force: true });
}
