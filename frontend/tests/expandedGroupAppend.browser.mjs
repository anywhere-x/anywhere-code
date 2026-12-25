// Exercise the real summary component while an already-open process group receives entries.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const origin = process.env.CHAT_TEST_URL || 'http://127.0.0.1:9002';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  const errors = []; page.on('pageerror', error => errors.push(error.message));
  await page.route(`${origin}/expanded-group-contract`, route => route.fulfill({ contentType: 'text/html', body: '<html><body><div id="app"></div><div class="skeleton-timeline" style="width:800px;height:600px"><div id="group"></div></div></body></html>' }));
  await page.goto(`${origin}/expanded-group-contract`);
  await page.evaluate(async () => {
    await import('/src/styles/common.css'); await import('/src/styles/theme/light.css');
    await import('/src/components/chat/ChatSkeletonTimeline.vue');
    const main = await (await fetch('/src/main.ts')).text();
    const { createApp, h, nextTick } = await import(main.match(/from "([^"]*deps\/vue.js[^"]*)"/)[1]);
    const { default: ExplorationGroup } = await import('/src/components/chat/ExplorationGroup.vue');
    const { FoldPanel } = await import('/tests/fixtures/browserSkeleton.ts');
    const { renderVueComponent, setAppContext } = await import('/src/view/vueRender.ts');
    const app = createApp({ render: () => null }); app.use((await import('/src/i18n/index.ts')).i18n); app.mount('#app'); setAppContext(app._context);
    const group = new FoldPanel({
      entryMotion: { enterMs: 260 }, foldDurationMs: 180,
      renderItem(item, host) { const line = document.createElement('div'); line.textContent = item.key; line.style.height = '24px'; host.append(line); },
      renderFoldHead(ctx, target) {
        let own = target.querySelector('[data-fold-own-toggle]');
        if (!own) { own = document.createElement('span'); own.dataset.foldOwnToggle = 'true'; own.style.display = 'contents'; target.append(own); }
        return renderVueComponent(ExplorationGroup, { collapsible: true, counts: [{ label: '工具', count: ctx.items.length }], expanded: ctx.expanded, active: false, trailing: false, onToggle: ctx.onToggle }, own);
      },
    }, 'process', { runKey: 'run' });
    document.querySelector('#group').append(group.root);
    const entry = key => ({ key, kind: 'toolCall', rev: 1, terminal: true });
    group.update([entry('one'), entry('two')]); group.setExpanded(true);
    const slotHost = document.createElement('div'); document.body.append(slotHost);
    const disposeSlotted = renderVueComponent(ExplorationGroup, { collapsible: true, counts: [], expanded: true, active: false, trailing: false }, slotHost, () => ({ default: () => h('div', { id: 'slotted-process-content' }, 'existing standalone content') }));
    window.fixture = { group, entry, app, nextTick, disposeSlotted, slotHost };
  });
  await page.waitForFunction(() => window.fixture.group.root.dataset.hvPhase === 'open');
  const result = await page.evaluate(async () => {
    const { group, entry, nextTick } = window.fixture;
    const gap = () => group.root.querySelector('[data-hv="fold-inner"] [data-hv="entry"] > :not([data-hv="pin"])').getBoundingClientRect().top - group.root.querySelector('.exploration-header').getBoundingClientRect().bottom;
    const before = gap();
    group.update([entry('one'), entry('two'), entry('three')]); await nextTick();
    const samples = []; const start = performance.now();
    await new Promise(resolve => { const frame = now => { samples.push(gap()); if (now - start < 500) requestAnimationFrame(frame); else resolve(); }; requestAnimationFrame(frame); });
    group.update([entry('one'), entry('two'), entry('three'), entry('four')]); await nextTick();
    const repeated = gap();
    return { before, min: Math.min(...samples), max: Math.max(...samples), after: samples.at(-1), repeated, emptyBody: Boolean(group.root.querySelector('[data-hv="fold-head"] .exploration-body')) };
  });
  console.log('expanded group append spacing:', JSON.stringify(result));
  assert.ok(Math.abs(result.before - 18) < 1);
  assert.ok(Math.abs(result.min - result.before) < 1 && Math.abs(result.max - result.before) < 1, 'appending to an open group must not move the first entry away from its summary');
  assert.ok(Math.abs(result.repeated - result.before) < 1);
  assert.equal(result.emptyBody, false, 'header-only usage must not add an empty body');
  assert.deepEqual(errors, []);
  await page.locator('.exploration-body #slotted-process-content').waitFor({ state: 'visible' });
  await page.evaluate(() => { window.fixture.group.dispose(); window.fixture.disposeSlotted(); window.fixture.slotHost.remove(); window.fixture.app.unmount(); });
  console.log('PASS expanded process append: stable 18px summary-to-first-entry gap during repeated updates');
} finally { await browser.close(); }
