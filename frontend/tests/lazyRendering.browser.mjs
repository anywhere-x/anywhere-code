// Independent source-Vite regression. CHAT_TEST_URL must name an isolated server, never a profile/backend.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const origin = process.env.CHAT_TEST_URL;
assert.ok(origin, 'CHAT_TEST_URL must point to an isolated source Vite server');
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const browser = await chromium.launch({ headless: true });
const failures = [];
const fence = (language, source) => `\n\n\`\`\`${language}\n${source}\n\`\`\`\n\n`;
const flow = 'flowchart LR\n  a[Flow start] --> b[Flow complete]';
const heavyModule = /\/(?:mermaid|echarts(?:_core|_charts|_components|_features|_renderers)?)(?:\.js|\/)/;

// Observe genuine module requests without replacing product loaders or returning synthetic modules.
async function moduleGate(page, pattern, { failOnce = false } = {}) {
  let release;
  const barrier = new Promise(resolve => { release = resolve; });
  let entered;
  const requested = new Promise(resolve => { entered = resolve; });
  const urls = [];
  await page.route(url => pattern.test(url.pathname), async route => {
    urls.push(route.request().url());
    entered();
    if (failOnce && urls.length === 1) return route.abort('failed');
    await barrier;
    return route.continue();
  });
  return { requested, urls, release };
}

async function fixtureAPI(route, unexpected) {
  const request = route.request();
  unexpected.push(`${request.method()} ${new URL(request.url()).pathname}`);
  await route.fulfill({ status: 501, json: { code: 'UNEXPECTED_LAZY_RENDERING_FIXTURE_API' } });
}

async function fixture(run) {
  const context = await browser.newContext({ viewport: { width: 1200, height: 1000 } });
  const page = await context.newPage();
  const errors = [], warnings = [], unexpected = [], external = [], heavy = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'warning') warnings.push(message.text()); });
  page.on('request', request => {
    if (heavyModule.test(new URL(request.url()).pathname)) heavy.push(request.url());
  });
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.pathname.startsWith('/api/')) return fixtureAPI(route, unexpected);
    if (url.origin !== origin) {
      external.push(url.href);
      return route.abort('blockedbyclient');
    }
    return route.continue();
  });
  await page.route(`${origin}/lazy-rendering-contract`, route => route.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><html lang="en"><body><main id="app" style="width:900px;margin:24px"></main></body></html>',
  }));
  await page.goto(`${origin}/lazy-rendering-contract`);
  try {
    const bootstrap = () => page.evaluate(async () => {
      await Promise.all([
        import('/src/styles/common.css'), import('/src/styles/theme/light.css'),
        import('/src/styles/theme/dark.css'), import('/src/styles/appearance.css'),
        import('/node_modules/element-plus/dist/index.css'),
        import('/node_modules/element-plus/theme-chalk/dark/css-vars.css'),
      ]);
      // Resolve the same Vue singleton Vite chose for production imports, including a temporary cacheDir.
      const source = await (await fetch('/src/main.ts')).text();
      const vueURL = source.match(/from ["']([^"']*\/vue\.js[^"']*)["']/)?.[1];
      if (!vueURL) throw new Error('Cannot resolve the source entry Vue runtime');
      const vue = await import(vueURL);
      const piniaURL = source.match(/from ["']([^"']*\/pinia\.js[^"']*)["']/)?.[1];
      if (!piniaURL) throw new Error('Cannot resolve the source entry Pinia runtime');
      const pinia = (await import(piniaURL)).createPinia();
      const { setAppContext, setRenderPinia } = await import('/src/view/vueRender.ts');
      const { setModuleRecoveryAppContext } = await import('/src/utils/moduleRecoveryDialog.ts');
      const { installElementPlus } = await import('/src/elementPlus.ts');
      const installerSource = await (await fetch('/src/elementPlus.ts')).text();
      const elementPlusURL = installerSource.match(/from ["']([^"']*element-plus[^"']*)["']/)?.[1];
      if (!elementPlusURL) throw new Error('Cannot resolve the production Element Plus public entry');
      const elementPlus = await import(elementPlusURL);
      const officialElementPlusURL = new URL('element-plus.js', new URL(vueURL, location.origin)).href;
      const { i18n } = await import('/src/i18n/index.ts');
      const { setLocale } = await import('/src/composables/useLocale.ts');
      setLocale('en');
      window.lazyFixture = {
        vue, installElementPlus, elementPlus, officialElementPlusURL, i18n, apps: [], documentId: crypto.randomUUID(),
        mount(Component, props, id) {
          const state = vue.reactive(props);
          const host = document.createElement('section');
          host.id = id;
          document.querySelector('#app').append(host);
          const app = vue.createApp({ render: () => vue.h(Component, state) });
          app.use(pinia);
          app.use(i18n);
          setAppContext(app._context);
          setModuleRecoveryAppContext(app._context);
          setRenderPinia(pinia);
          installElementPlus(app);
          app.mount(host);
          this.apps.push(app);
          return { app, host, state };
        },
      };
    });
    await bootstrap();
    await run(page, { heavy, bootstrap });
    assert.deepEqual(errors, [], 'no uncaught browser errors');
    assert.deepEqual(warnings, [], 'no browser/product warnings');
    assert.deepEqual(unexpected, [], 'all API requests must be fixture-owned');
    assert.deepEqual(external, [], 'no external network or real profile access');
  } finally {
    await context.close();
  }
}

async function mountMarkdown(page, content, id = 'markdown') {
  await page.evaluate(async ({ content, id }) => {
    const f = window.lazyFixture;
    const Component = (await import('/src/components/chat/MarkdownRenderer.vue')).default;
    f[id] = f.mount(Component, { content }, id);
  }, { content, id });
}

async function svgText(page, id, words) {
  await page.waitForFunction(({ id, words }) => [...document.querySelectorAll(`#${id} svg`)].some(svg => {
    if (!words.every(word => svg.textContent.includes(word))) return false;
    const bounds = svg.getBoundingClientRect();
    return bounds.width > 0 && bounds.height > 0 && !!svg.querySelector('path, rect, circle, polygon');
  }), { id, words });
}

async function markdownLazy() {
  await fixture(async (page, { heavy }) => {
    const mermaid = await moduleGate(page, /\/mermaid\.js$/);
    const echarts = await moduleGate(page, /\/echarts_core\.js$/);
    try {
      await mountMarkdown(page, 'Ordinary text is immediately readable.');
      await page.getByText('Ordinary text is immediately readable.', { exact: true }).waitFor();
      assert.deepEqual(heavy, [], 'ordinary rich Markdown must not request either chart engine');
      await mountMarkdown(page, `Text beside delayed charts.${fence('mermaid', flow)}`, 'pending');
      await mermaid.requested;
      await page.getByText('Text beside delayed charts.', { exact: true }).waitFor();
      await mountMarkdown(page, `Will be removed.${fence('mermaid', flow)}`, 'disposed');
      await page.evaluate(() => {
        const f = window.lazyFixture;
        f.disposed.app.unmount();
        // Replace a pending chart through the component's public content prop.
        f.pending.state.content += 'Final streamed paragraph.\n\n';
      });
      await page.getByText('Final streamed paragraph.', { exact: true }).waitFor();
      assert.equal(await page.locator('#pending svg[aria-roledescription]').count(), 0, 'chart remains pending behind real module response');
      mermaid.release();
      await svgText(page, 'pending', ['Flow start', 'Flow complete']);
      assert.equal(await page.locator('#disposed').innerHTML(), '', 'late library completion cannot remount an unmounted component');
      assert.ok(await page.getByText('Final streamed paragraph.', { exact: true }).isVisible());

      const option = { animation: false, title: { text: 'Final lazy option' }, xAxis: { data: ['One', 'Two'] }, yAxis: {}, series: [{ type: 'bar', data: [3, 8] }] };
      await mountMarkdown(page, 'Chart option still streaming.\n\n```echarts\n' + JSON.stringify(option), 'chart');
      // Await-complete fences must not trigger chart libraries for partial JSON.
      assert.equal(echarts.urls.length, 0);
      await page.evaluate(() => { window.lazyFixture.chart.state.content += '\n```\n\n'; });
      await echarts.requested;
      await page.evaluate(() => { window.lazyFixture.chart.state.content += 'Option stream finished.\n\n'; });
      await page.getByText('Option stream finished.', { exact: true }).waitFor();
      echarts.release();
      await page.waitForFunction(async () => {
        const runtime = await (await import('/src/components/chat/echartsRuntime.ts')).loadEChartsRuntime();
        return [...document.querySelectorAll('#chart div')].some(node => runtime.getInstanceByDom(node)?.getOption().title?.[0]?.text === 'Final lazy option');
      });
      const canvas = page.locator('#chart canvas').first();
      await canvas.waitFor({ state: 'visible' });
      assert.ok(await canvas.evaluate(node => node.width > 0 && node.height > 0 && node.getContext('2d').getImageData(0, 0, node.width, node.height).data.some((value, index) => index % 4 === 3 && value > 0)), 'Markdown ECharts produces actual painted canvas pixels');
      console.log('PASS lazy Markdown: no eager engines, text during load, pending updates, disposed host, complete option and painted canvas');
    } finally { mermaid.release(); echarts.release(); }
  });
}

async function mermaidDiagrams() {
  await fixture(async page => {
    const diagrams = [
      ['flow', flow, ['Flow start', 'Flow complete']],
      ['sequence', 'sequenceDiagram\n  participant Alice\n  participant Bob\n  Alice->>Bob: Sequence delivered\n  Bob-->>Alice: Acknowledged', ['Alice', 'Bob', 'Sequence delivered', 'Acknowledged']],
      ['class', 'classDiagram\n  class Invoice {\n    +int total\n    +pay()\n  }\n  class Receipt\n  Invoice --> Receipt', ['Invoice', 'Receipt', 'total', 'pay']],
      ['pie', 'pie title Browser share\n  "Desktop" : 70\n  "Mobile" : 30', ['Browser share', 'Desktop', 'Mobile']],
      // mindmap uses Mermaid's newer diagram/parser loading path.
      ['mindmap', 'mindmap\n  root((Lazy parser))\n    Source\n      Rendered\n    Verified', ['Lazy parser', 'Source', 'Rendered', 'Verified']],
    ];
    for (const [id, source, words] of diagrams) {
      await mountMarkdown(page, fence('mermaid', source), id);
      await svgText(page, id, words);
      assert.equal(await page.locator(`#${id} svg[aria-roledescription]`).count(), 1, `${id} produces one complete diagram`);
    }
    console.log('PASS real Mermaid flowchart, sequence, class, pie and mindmap parser/renderers');
  });
}

async function echartsCapabilities() {
  await fixture(async page => {
    const result = await page.evaluate(async () => {
      const runtime = await (await import('/src/components/chat/echartsRuntime.ts')).loadEChartsRuntime();
      const report = [];
      for (const renderer of ['svg', 'canvas']) {
        const host = document.createElement('section');
        host.id = `runtime-${renderer}`;
        host.style.cssText = 'width:800px;height:400px';
        document.querySelector('#app').append(host);
        const chart = runtime.init(host, undefined, { renderer });
        chart.setOption({
          animation: false, title: { text: `Transforms ${renderer}` },
          dataset: [
            { source: [['name', 'value'], ['Beta', 8], ['Discard', 1], ['Alpha', 5]] },
            { fromDatasetIndex: 0, transform: [{ type: 'filter', config: { dimension: 'value', gte: 5 } }, { type: 'sort', config: { dimension: 'value', order: 'asc' } }] },
          ],
          xAxis: { type: 'category' }, yAxis: {},
          series: [{ type: 'bar', datasetIndex: 1, encode: { x: 'name', y: 'value' }, label: { show: true } }, { type: 'line', datasetIndex: 1, encode: { x: 'name', y: 'value' } }],
        });
        // Public ECharts model/data APIs verify the executed transform, not merely getOption's input.
        const series = chart.getModel().getSeriesByIndex(0);
        const data = series.getData();
        report.push({ renderer, rows: Array.from({ length: data.count() }, (_, i) => [data.getName(i), data.get(data.mapDimension('y'), i)]) });
        chart.setOption({ title: { text: `Updated ${renderer}` } });
        if (chart.getOption().title[0].text !== `Updated ${renderer}`) throw new Error('Asynchronous option update lost');
        const gaugeHost = document.createElement('section');
        gaugeHost.id = `gauge-${renderer}`;
        gaugeHost.style.cssText = 'width:600px;height:300px';
        document.querySelector('#app').append(gaugeHost);
        const gauge = runtime.init(gaugeHost, undefined, { renderer });
        gauge.setOption({ animation: false, series: [{ type: 'gauge', data: [{ name: 'Rare gauge series', value: 63 }], detail: { formatter: '{value}%' } }] });
        window.lazyFixture.apps.push({ unmount: () => { chart.dispose(); gauge.dispose(); } });
      }
      return report;
    });
    for (const entry of result) assert.deepEqual(entry.rows, [['Alpha', 5], ['Beta', 8]], `${entry.renderer}: real filter and sort transform results`);
    await svgText(page, 'runtime-svg', ['Updated svg', 'Alpha', 'Beta']);
    await svgText(page, 'gauge-svg', ['Rare gauge series', '63%']);
    for (const id of ['runtime-canvas', 'gauge-canvas']) {
      assert.ok(await page.locator(`#${id} canvas`).first().evaluate(canvas => {
        const pixels = canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height).data;
        return pixels.some((value, index) => index % 4 === 3 && value > 0);
      }), `${id} paints real pixels`);
    }
    console.log('PASS public ECharts runtime: SVG/canvas, filter+sort, bar+line, gauge, option update and actual graphics');
  });
}

async function reloadDialog(page, trigger, { repeat = false } = {}) {
  // Rapid native button activations exercise the public UI handler, including pending-request deduplication.
  if (repeat) await trigger.evaluate(button => { button.click(); button.click(); });
  else await trigger.click();
  const dialog = page.getByRole('dialog', { name: 'Reload the app?', exact: true });
  await dialog.waitFor();
  assert.equal(await dialog.count(), 1, 'pending recovery opens exactly one confirmation');
  assert.match(await dialog.textContent(), /discard unsaved file contents[\s\S]*Save or copy/);
  return dialog;
}

async function confirmReload(page, dialog, bootstrap) {
  await Promise.all([
    page.waitForEvent('domcontentloaded'),
    dialog.getByRole('button', { name: 'Reload app', exact: true }).click(),
  ]);
  assert.equal(await page.evaluate(() => typeof window.lazyFixture), 'undefined', 'confirmed recovery actually creates a new document');
  await bootstrap();
}

async function markdownReloadRecovery() {
  await fixture(async (page, { bootstrap }) => {
    const gate = await moduleGate(page, /\/mermaid\.js$/, { failOnce: true });
    gate.release();
    const content = fence('mermaid', flow);
    await mountMarkdown(page, content);
    await gate.requested;
    const status = page.locator('#markdown').getByRole('status');
    await status.waitFor();
    assert.match(await status.textContent(), /source remains available[\s\S]*Save or copy/);
    assert.ok(await page.locator('#markdown pre').filter({ hasText: flow }).first().isVisible(), 'failed preview keeps its original source readable');
    const documentId = await page.evaluate(() => window.lazyFixture.documentId);
    const action = page.locator('#markdown').getByRole('button', { name: 'Reload app', exact: true });
    let dialog = await reloadDialog(page, action, { repeat: true });
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => window.lazyFixture.documentId), documentId);
    assert.ok(await status.isVisible(), 'cancel preserves source and recovery affordance');
    dialog = await reloadDialog(page, action);
    await dialog.getByRole('button', { name: 'Close this dialog' }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => window.lazyFixture.documentId), documentId, 'closing confirmation does not reload');

    dialog = await reloadDialog(page, action);
    await page.evaluate(() => window.lazyFixture.markdown.app.unmount());
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => window.lazyFixture.documentId), documentId, 'an unmounted chart cannot confirm a late reload');
    assert.equal(await page.locator('#markdown').innerHTML(), '');
    await mountMarkdown(page, content, 'replacement');
    const replacementAction = page.locator('#replacement').getByRole('button', { name: 'Reload app', exact: true });
    dialog = await reloadDialog(page, replacementAction);
    await page.evaluate(async () => (await import('/src/utils/userScope.ts')).adoptUserScope('isolated-lazy-recovery-next-account'));
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => window.lazyFixture.documentId), documentId, 'changed user scope invalidates a late confirmation');
    assert.equal(gate.urls.length, 1, 'cancel/close/invalidated confirmation never refetch or automatically reload a failed module');

    dialog = await reloadDialog(page, replacementAction);
    await confirmReload(page, dialog, bootstrap);
    // The fixture supplies the same saved Markdown in the new document; recovery never claims to save drafts itself.
    await mountMarkdown(page, content);
    await svgText(page, 'markdown', ['Flow start', 'Flow complete']);
    assert.equal(gate.urls.length, 2, 'a user-confirmed new document fetches the genuine previously failed module');
    console.log('PASS chart module failure: readable source, warning, cancel/close, duplicate clicks, owner/scope invalidation and confirmed reload restores SVG');
  });
}

async function mountEditor(page, language = 'unknown-extension', { inDialog = false } = {}) {
  await page.evaluate(async ({ language, inDialog }) => {
    const f = window.lazyFixture;
    const CodeEditor = (await import('/src/components/common/CodeEditor.vue')).default;
    const Component = inDialog ? {
      inheritAttrs: false,
      setup(_, { attrs }) {
        return () => f.vue.h(f.vue.resolveComponent('ElDialog'), { modelValue: true, title: 'Editor parent dialog' }, {
          default: () => f.vue.h(CodeEditor, attrs),
        });
      },
    } : CodeEditor;
    f.editor = f.mount(Component, {
      modelValue: '', language, theme: 'dark', readonly: false,
      'onUpdate:modelValue': value => { f.editor.state.modelValue = value; },
      'onSelection-range': value => { f.selection = value; },
    }, 'editor');
  }, { language, inDialog });
  return page.getByRole('textbox');
}

async function keywordColor(page, text) {
  return page.getByRole('textbox').evaluate((element, text) => {
    const token = [...element.querySelectorAll('span')].find(node => node.textContent === text);
    return token ? getComputedStyle(token).color : null;
  }, text);
}

async function editorDelayedLanguage() {
  await fixture(async page => {
    const gate = await moduleGate(page, /\/@codemirror_lang-python\.js$/);
    try {
      const editor = await mountEditor(page);
      const original = 'def stable():\n    return 42';
      await editor.fill(original);
      await editor.press('ControlOrMeta+End');
      await page.keyboard.type(' # user edit');
      const edited = `${original} # user edit`;
      await page.waitForFunction(expected => window.lazyFixture.editor.state.modelValue === expected, edited);
      await page.evaluate(() => { window.lazyFixture.editor.state.language = 'py'; });
      await gate.requested;
      // Keyboard selection is left in the live editor while public props change.
      await editor.press('ControlOrMeta+Home');
      await editor.press('Shift+ArrowRight');
      await editor.press('Shift+ArrowRight');
      await editor.press('Shift+ArrowRight');
      await page.waitForFunction(() => getSelection()?.toString() === 'def');
      await page.evaluate(() => {
        const f = window.lazyFixture;
        f.editor.state.theme = 'light';
        f.editor.state.readonly = true;
        document.documentElement.classList.remove('dark');
      });
      await page.waitForFunction(() => document.querySelector('[role="textbox"]')?.getAttribute('aria-readonly') === 'true');
      await page.keyboard.type('BLOCKED');
      assert.equal(await page.evaluate(() => window.lazyFixture.editor.state.modelValue), edited, 'readonly acts before parser arrives');
      gate.release();
      await page.waitForFunction(() => [...document.querySelectorAll('[role="textbox"] span')].some(node => node.textContent === 'def' && getComputedStyle(node).color === 'rgb(0, 0, 255)'));
      assert.equal(await keywordColor(page, 'def'), 'rgb(0, 0, 255)', 'late parser respects latest light syntax theme');
      assert.equal(await page.evaluate(() => getSelection()?.toString()), 'def', 'late language installation preserves actual DOM selection');
      assert.equal(await page.evaluate(() => window.lazyFixture.editor.state.modelValue), edited);
      await page.keyboard.type('STILL BLOCKED');
      assert.equal(await page.evaluate(() => window.lazyFixture.editor.state.modelValue), edited, 'late parser preserves readonly');
      await page.evaluate(() => { window.lazyFixture.editor.state.readonly = false; });
      await page.waitForFunction(() => document.querySelector('[role="textbox"]')?.getAttribute('aria-readonly') !== 'true');
      await editor.press('ControlOrMeta+z');
      await page.waitForFunction(expected => window.lazyFixture.editor.state.modelValue === expected, original);
      await editor.press('ControlOrMeta+Shift+z');
      await page.waitForFunction(expected => window.lazyFixture.editor.state.modelValue === expected, edited);
      await page.evaluate(() => { const state = window.lazyFixture.editor.state; state.language = 'unknown-extension'; state.theme = 'dark'; });
      await editor.press('ControlOrMeta+End');
      await page.keyboard.type(' unknown still editable');
      await page.waitForFunction(expected => window.lazyFixture.editor.state.modelValue === expected, `${edited} unknown still editable`);
      console.log('PASS CodeEditor unknown/plain input, delayed Python, latest theme/readonly, real selection, undo/redo and unknown-language editing');
    } finally { gate.release(); }
  });
}

async function editorReloadRecovery() {
  await fixture(async (page, { bootstrap }) => {
    const gate = await moduleGate(page, /\/@codemirror_lang-python\.js$/, { failOnce: true });
    gate.release();
    let editor = await mountEditor(page, 'py', { inDialog: true });
    const parent = page.getByRole('dialog', { name: 'Editor parent dialog', exact: true });
    await parent.waitFor();
    await gate.requested;
    const draft = 'def recovered():\n    return 7';
    await editor.fill(draft);
    const status = page.locator('#editor').getByRole('status');
    await status.waitFor();
    assert.match(await status.textContent(), /keep editing[\s\S]*Save or copy/);
    const documentId = await page.evaluate(() => window.lazyFixture.documentId);
    const action = status.getByRole('button', { name: 'Reload app', exact: true });
    // Both opening and cancellation use trusted Playwright clicks through the real parent modal.
    let dialog = await reloadDialog(page, action);
    const overlayZ = locator => locator.evaluate(node => {
      let maximum = 0;
      for (let current = node; current; current = current.parentElement) {
        const z = Number.parseInt(getComputedStyle(current).zIndex, 10);
        if (Number.isFinite(z)) maximum = Math.max(maximum, z);
      }
      return maximum;
    });
    assert.ok(await overlayZ(dialog) > await overlayZ(parent), 'recovery must be above the already-open parent dialog, not merely above 5000');
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.ok(await parent.isVisible(), 'cancel closes only recovery and leaves the original parent dialog open');
    assert.equal(await page.evaluate(() => window.lazyFixture.editor.state.modelValue), draft, 'cancel preserves unsaved input');
    dialog = await reloadDialog(page, action, { repeat: true });
    await dialog.getByRole('button', { name: 'Close this dialog' }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.ok(await parent.isVisible(), 'closing recovery preserves its parent dialog');
    assert.equal(await page.evaluate(() => window.lazyFixture.editor.state.modelValue), draft, 'close preserves unsaved input');
    await editor.press('ControlOrMeta+End');
    await page.keyboard.type(' # retained');
    const savedDraft = `${draft} # retained`;
    await page.waitForFunction(expected => window.lazyFixture.editor.state.modelValue === expected, savedDraft);

    dialog = await reloadDialog(page, action);
    await page.evaluate(() => { window.lazyFixture.editor.state.language = 'unknown-extension'; });
    await status.waitFor({ state: 'hidden' });
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => window.lazyFixture.documentId), documentId, 'language switch invalidates its pending recovery owner');
    assert.equal(await page.evaluate(() => window.lazyFixture.editor.state.modelValue), savedDraft);
    assert.equal(gate.urls.length, 1, 'focus and invalidated recovery do not pretend to clear the native module map');
    await page.evaluate(() => { window.lazyFixture.editor.state.language = 'py'; });
    await status.waitFor();
    dialog = await reloadDialog(page, action);
    await confirmReload(page, dialog, bootstrap);
    editor = await mountEditor(page, 'py', { inDialog: true });
    // An explicitly saved/copied draft is supplied again by the caller after reload, not auto-saved by CodeEditor.
    await editor.fill(savedDraft);
    await page.waitForFunction(() => [...document.querySelectorAll('[role="textbox"] span')].some(node => node.textContent === 'def' && getComputedStyle(node).color === 'rgb(86, 156, 214)'));
    assert.equal(await page.evaluate(() => window.lazyFixture.editor.state.modelValue), savedDraft);
    assert.equal(gate.urls.length, 2, 'new document recovers the actual parser module');
    console.log('PASS CodeEditor module failure: parent-dialog stacking/trusted clicks, plain editing, cancel/close preserve parent and input, deduplication, owner invalidation and confirmed reload restores parser');
  });
}

async function elementPlusPublicInstall() {
  await fixture(async page => {
    await page.evaluate(async () => {
      const f = window.lazyFixture;
      const { h, resolveComponent, withDirectives, resolveDirective } = f.vue;
      const { ElMessage, ElMessageBox } = f.elementPlus;
      const Component = {
        render() {
          return h('div', [
            withDirectives(h('div', { style: 'height:80px', 'aria-label': 'Loading target' }, 'Loading content'), [[resolveDirective('loading'), true]]),
            h(resolveComponent('ElButton'), { onClick: () => ElMessage({ message: 'Registered message', duration: 0 }) }, () => 'Show message'),
            h(resolveComponent('ElButton'), { onClick: () => { ElMessageBox.alert('Registered alert', 'Service dialog', { callback: () => {} }); } }, () => 'Show alert'),
            h(resolveComponent('ElDialog'), { modelValue: true, title: 'Registered template dialog' }, () => 'Template dialog content'),
          ]);
        },
      };
      f.overlay = f.mount(Component, {}, 'overlays');
      if (!f.overlay.app.directive('loading')) throw new Error('Production installer must register v-loading');
      if (typeof f.overlay.app.config.globalProperties.$loading !== 'function') throw new Error('Production installer must expose $loading');
      const loading = f.overlay.app.config.globalProperties.$loading({ text: 'Service loading', fullscreen: true });
      f.loading = loading;
    });
    await page.getByText('Service loading', { exact: true }).waitFor();
    await page.evaluate(() => window.lazyFixture.loading.close());
    await page.getByRole('dialog', { name: 'Registered template dialog', exact: true }).waitFor();
    const dialog = page.getByRole('dialog', { name: 'Registered template dialog', exact: true });
    assert.ok(await dialog.evaluate(node => {
      for (let current = node; current; current = current.parentElement) if (Number(getComputedStyle(current).zIndex) >= 5000) return true;
      return false;
    }), 'template dialog uses production overlay z-index');
    await dialog.getByRole('button', { name: 'Close this dialog' }).click();
    await page.getByRole('button', { name: 'Show message', exact: true }).click();
    await page.getByRole('alert').filter({ hasText: 'Registered message' }).waitFor();
    assert.ok(await page.getByRole('alert').filter({ hasText: 'Registered message' }).evaluate(node => Number(getComputedStyle(node).zIndex) >= 5000));
    await page.getByRole('button', { name: 'Show alert', exact: true }).click();
    const alert = page.getByRole('dialog', { name: 'Service dialog', exact: true });
    await alert.waitFor();
    assert.ok(await alert.evaluate(node => {
      for (let current = node; current; current = current.parentElement) if (Number(getComputedStyle(current).zIndex) >= 5000) return true;
      return false;
    }), 'MessageBox shares production global config');
    await alert.getByRole('button', { name: 'OK', exact: true }).click();
    // The official root default export remains installable independently of our selective installer.
    assert.equal(await page.evaluate(async () => {
      const official = (await import(window.lazyFixture.officialElementPlusURL)).default;
      const app = window.lazyFixture.vue.createApp({ render: () => null });
      app.use(official);
      return !!app.component('ElDialog') && !!app.directive('loading') && typeof app.config.globalProperties.$message === 'function';
    }), true);
    console.log('PASS actual selective Element Plus installer: loading directive/service, Dialog/Message/MessageBox z-index and official root default plugin');
  });
}

async function mermaidInternalChunkRecovery() {
  // Dev has no Vite production preload helper: an unclassified render rejection must remain an honest render error.
  await fixture(async page => {
    const gate = await moduleGate(page, /\/flowDiagram-[^/]+\.js$/, { failOnce: true });
    gate.release();
    const sequence = 'sequenceDiagram\n  participant Before\n  participant After\n  Before->>After: Unrelated diagram remains';
    await mountMarkdown(page, fence('mermaid', sequence), 'unrelated');
    await svgText(page, 'unrelated', ['Before', 'After', 'Unrelated diagram remains']);
    await mountMarkdown(page, fence('mermaid', flow), 'internal-failure');
    await gate.requested;
    await page.locator('#internal-failure').getByRole('button', { name: 'Retry', exact: true }).waitFor();
    assert.ok(await page.locator('#internal-failure pre').filter({ hasText: flow }).evaluateAll(nodes => nodes.some(node => node.getBoundingClientRect().height > 0)), 'asynchronous diagram failure exposes readable source rather than a blank preview');
    assert.equal(await page.locator('#internal-failure').getByRole('button', { name: 'Reload app', exact: true }).count(), 0, 'dev does not classify an arbitrary rejection by its English error text');
    await svgText(page, 'unrelated', ['Before', 'After', 'Unrelated diagram remains']);
    assert.equal(gate.urls.length, 1, 'failure came from the genuine internal flow diagram module, after Mermaid entry and sequence succeeded');
  });

  // Production's generated preload helper dispatches the authoritative event itself when this real chunk fetch fails.
  const { startLazyRenderingProductionServer } = await import('./lazyRendering.production.mjs');
  const server = await startLazyRenderingProductionServer();
  const context = await browser.newContext({ viewport: { width: 1200, height: 1000 } });
  const page = await context.newPage();
  const errors = [], warnings = [], unexpected = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'warning') warnings.push(message.text()); });
  try {
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== server.origin || url.pathname.startsWith('/api/')) {
        unexpected.push(`${route.request().method()} ${url.href}`);
        return route.abort('blockedbyclient');
      }
      return route.continue();
    });
    await page.addInitScript(() => {
      window.actualPreloadFailures = 0;
      window.addEventListener('vite:preloadError', () => { window.actualPreloadFailures++; });
    });
    const gate = await moduleGate(page, /\/flowDiagram-[^/]+\.js$/, { failOnce: true });
    gate.release();
    await page.goto(`${server.origin}/lazy-rendering-production`);
    await page.waitForFunction(() => !!window.lazyProductionFixture);
    const documentId = await page.evaluate(() => window.lazyProductionFixture.documentId);
    await page.evaluate(content => window.lazyProductionFixture.setContent(content), fence('mermaid', flow));
    await gate.requested;
    const action = page.getByRole('button', { name: 'Reload app', exact: true });
    await action.waitFor();
    assert.ok(await page.evaluate(() => window.actualPreloadFailures > 0), 'the real generated production preload helper reported this actual failed internal chunk');
    assert.match(await page.getByRole('status').textContent(), /source remains available[\s\S]*Save or copy/);
    assert.ok(await page.locator('pre').filter({ hasText: flow }).evaluateAll(nodes => nodes.some(node => node.getBoundingClientRect().height > 0)));
    let dialog = await reloadDialog(page, action);
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click();
    await dialog.waitFor({ state: 'hidden' });
    assert.equal(await page.evaluate(() => window.lazyProductionFixture.documentId), documentId);
    dialog = await reloadDialog(page, action);
    await Promise.all([
      page.waitForEvent('domcontentloaded'),
      dialog.getByRole('button', { name: 'Reload app', exact: true }).click(),
    ]);
    await page.waitForFunction(() => !!window.lazyProductionFixture);
    assert.notEqual(await page.evaluate(() => window.lazyProductionFixture.documentId), documentId, 'production recovery creates an actual new document');
    await page.evaluate(content => window.lazyProductionFixture.setContent(content), fence('mermaid', flow));
    await svgText(page, 'app', ['Flow start', 'Flow complete']);
    assert.equal(gate.urls.length, 2, 'new document fetches the previously failed real production internal diagram chunk');
    assert.deepEqual(errors, []);
    assert.deepEqual(warnings, []);
    assert.deepEqual(unexpected, []);
    server.assertNoUnexpectedRequests();
    console.log('PASS internal Mermaid chunks: real dev rejection stays readable/per-mount; genuine production preloadError enables confirmed new-document SVG recovery');
  } finally {
    await context.close();
    await server.close();
  }
}

async function overlappingRecoveryOwners() {
  for (const invalidation of ['owner', 'scope']) {
    await fixture(async (page, { bootstrap }) => {
      const gate = await moduleGate(page, /\/mermaid\.js$/, { failOnce: true });
      gate.release();
      const content = fence('mermaid', flow);
      await mountMarkdown(page, content, 'ownerA');
      await gate.requested;
      await mountMarkdown(page, content, 'ownerB');
      const actionA = page.locator('#ownerA').getByRole('button', { name: 'Reload app', exact: true });
      const actionB = page.locator('#ownerB').getByRole('button', { name: 'Reload app', exact: true });
      await actionB.waitFor();
      const documentId = await page.evaluate(() => window.lazyFixture.documentId);
      const dialogA = await reloadDialog(page, actionA);
      const oldDialog = await dialogA.elementHandle();
      const buttonB = await actionB.elementHandle();
      // Invalidate A and activate B before the old pending task can settle on another turn.
      await page.evaluate(async ({ invalidation, buttonB }) => {
        if (invalidation === 'owner') window.lazyFixture.ownerA.app.unmount();
        else (await import('/src/utils/userScope.ts')).adoptUserScope('isolated-overlapping-recovery-account');
        buttonB.click();
      }, { invalidation, buttonB });
      const dialogB = page.getByRole('dialog', { name: 'Reload the app?', exact: true });
      await dialogB.waitFor();
      assert.equal(await dialogB.count(), 1, `${invalidation}: only the live owner's confirmation is visible`);
      assert.equal(await oldDialog.isVisible(), false, `${invalidation}: invalidation closes only the stale owner's prompt`);
      assert.equal(await page.evaluate(() => window.lazyFixture.documentId), documentId, 'stale confirmation cannot reload');
      await dialogB.getByRole('button', { name: 'Cancel', exact: true }).click();
      await dialogB.waitFor({ state: 'hidden' });
      assert.equal(await page.evaluate(() => window.lazyFixture.documentId), documentId);
      assert.ok(await actionB.isEnabled(), 'B retains a usable independent recovery action');
      const freshB = await reloadDialog(page, actionB, { repeat: true });
      await confirmReload(page, freshB, bootstrap);
      await mountMarkdown(page, content);
      await svgText(page, 'markdown', ['Flow start', 'Flow complete']);
      assert.equal(gate.urls.length, 2, `${invalidation}: live B independently confirms an effective reload`);
    });
  }
  console.log('PASS overlapping recovery owners: owner abort and scope change close only A, B has independent cancel/deduplicated confirm and actual reload');
}

try {
  for (const test of [markdownLazy, mermaidDiagrams, echartsCapabilities, markdownReloadRecovery, editorDelayedLanguage, editorReloadRecovery, elementPlusPublicInstall, mermaidInternalChunkRecovery, overlappingRecoveryOwners]) {
    try { await test(); }
    catch (error) { failures.push({ name: test.name, error }); console.error(`FAIL ${test.name}:`, error); }
  }
} finally { await browser.close(); }
if (failures.length) throw new AggregateError(failures.map(({ error }) => error), `lazyRendering: ${failures.map(({ name }) => name).join(', ')}`);
console.log('PASS all lazyRendering browser checks');
