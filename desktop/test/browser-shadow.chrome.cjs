const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const path = require('node:path');
const { createRequire } = require('node:module');
// Playwright is a devDependency of `frontend` only; resolve it from there (never from an environment
// variable, and not from this package, where a bare require cannot find it).
const { chromium } = createRequire(path.join(__dirname, '../../frontend/package.json'))('playwright');
const { createBrowserOps } = require('../dist/browser/ops');
const { parseElementDescriptor } = require('../dist/browser/locator');
const fs = require('node:fs');
const vm = require('node:vm');
const ts = require('typescript');

// Read the real frontend formatter without writing or requiring its application runtime.
// Its pure relative helpers (e.g. utils/elementDescriptor) are transpiled the same way; package
// imports stay forbidden so a future runtime dependency fails loudly here instead of loading it.
const formatterPath = path.resolve(__dirname, '../../frontend/src/composables/browserPanelState.ts');
function loadFrontendModule(entry) {
  const cache = new Map();
  const load = (file) => {
    const exports = {};
    cache.set(file, exports);
    vm.runInNewContext(ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText, { exports, require: (specifier) => {
      if (!specifier.startsWith('.')) throw new Error(`frontend module must not require package "${specifier}"`);
      const target = path.resolve(path.dirname(file), `${specifier}.ts`);
      if (!fs.existsSync(target)) throw new Error(`missing relative dependency ${specifier} of ${path.basename(file)}`);
      return cache.get(target) ?? load(target);
    } }, { filename: file });
    return exports;
  };
  return load(entry);
}
const { buildBrowserElementDescriptor } = loadFrontendModule(formatterPath);

async function fixture(t) {
  const browser = await chromium.launch({ headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  await page.route('https://fixture.example/**', (route) => route.fulfill({ contentType: 'text/html', body: '<body></body>' }));
  await page.goto('https://fixture.example/');
  const install = () => {
    document.body.innerHTML = '<div id="host"></div>';
    const root = document.querySelector('#host').attachShadow({ mode: 'open' });
    root.innerHTML = `<style>button,input,select{display:block;margin:12px;padding:8px}</style>
      <button id="save">Save shadow</button><input id="name" aria-label="Shadow name">
      <select id="choice"><option value="one">One</option><option value="two">Two</option></select><div id="nested"></div>`;
    root.querySelector('#nested').attachShadow({ mode: 'open' }).innerHTML = '<button id="duplicate-one" class="duplicate">Duplicate</button><button id="duplicate-two" class="duplicate">Duplicate</button><button id="nested-save">Nested target</button>';
    root.querySelector('#nested').shadowRoot.querySelector('#nested-save').onclick = () => { document.body.dataset.nestedClicked = 'yes'; };
    for (const button of root.querySelector('#nested').shadowRoot.querySelectorAll('.duplicate')) button.onclick = () => { document.body.dataset.duplicateClicked = button.id; };
    root.querySelector('#save').onclick = () => { document.body.dataset.clicked = 'yes'; };
    root.querySelector('#save').onmouseover = () => { document.body.dataset.hovered = 'yes'; };
    const closedHost = document.createElement('aside');
    document.body.append(closedHost);
    closedHost.attachShadow({ mode: 'closed' }).innerHTML = '<button id="closed-target">Closed target</button>';
  };
  await page.evaluate(install);
  const attached = page.waitForEvent('frameattached');
  await page.evaluate(() => {
    const iframe = document.createElement('iframe');
    iframe.src = 'https://fixture.example/frame';
    iframe.style.cssText = 'width:700px;height:350px';
    document.body.append(iframe);
  });
  const frame = await attached;
  await frame.waitForURL('https://fixture.example/frame');
  await frame.evaluate(install);
  const cdp = await page.context().newCDPSession(page);
  const events = new EventEmitter();
  for (const event of ['Runtime.executionContextCreated', 'Runtime.executionContextDestroyed', 'Runtime.executionContextsCleared', 'Target.attachedToTarget', 'Target.detachedFromTarget']) cdp.on(event, (params) => events.emit('message', {}, event, params));
  const ops = createBrowserOps({ debugger: {
    attach() {}, detach() {}, on: events.on.bind(events), removeListener: events.removeListener.bind(events),
    sendCommand: (method, params) => cdp.send(method, params),
  } });
  t.after(() => ops.dispose());
  const snapshot = await ops.snapshot();
  const ref = (id, inFrame = false) => {
    const match = snapshot.elements.find((element) => element.id === id && Boolean(element.frame) === inFrame);
    assert.ok(match, `snapshot must expose ${inFrame ? 'iframe' : 'main'} shadow ${id}`);
    return match.ref;
  };
  return { page, frame, ops, snapshot, ref };
}

test('snapshot main shadow refs support real click, type, select and hover', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.ops.click(f.ref('save'))).clicked, true);
  assert.equal(await f.page.getAttribute('body', 'data-clicked'), 'yes');
  assert.equal((await f.ops.type(f.ref('name'), 'main shadow input')).typed, true);
  assert.equal(await f.page.locator('#name').inputValue(), 'main shadow input');
  assert.equal((await f.ops.selectOption(f.ref('choice'), ['two'])).selected, true);
  assert.equal(await f.page.locator('#choice').inputValue(), 'two');
  await f.page.mouse.move(999, 799);
  await f.page.locator('body').evaluate((body) => body.removeAttribute('data-hovered'));
  assert.equal((await f.ops.hover(f.ref('save'))).hovered, true);
  assert.equal(await f.page.getAttribute('body', 'data-hovered'), 'yes');
});

test('snapshot iframe shadow refs route click, type, select and hover to the correct frame', async (t) => {
  const f = await fixture(t);
  assert.equal((await f.ops.click(f.ref('save', true))).clicked, true);
  assert.equal(await f.frame.getAttribute('body', 'data-clicked'), 'yes');
  assert.equal(await f.page.getAttribute('body', 'data-clicked'), null);
  assert.equal((await f.ops.type(f.ref('name', true), 'iframe shadow input')).typed, true);
  assert.equal(await f.frame.locator('#name').inputValue(), 'iframe shadow input');
  assert.equal((await f.ops.selectOption(f.ref('choice', true), ['Two'])).selected, true);
  assert.equal(await f.frame.locator('#choice').inputValue(), 'two');
  assert.equal((await f.ops.hover(f.ref('save', true))).hovered, true);
  assert.equal(await f.frame.getAttribute('body', 'data-hovered'), 'yes');
});

test('CSS and text locators find nested open shadows and reject duplicate matches', async (t) => {
  const f = await fixture(t);
  await f.frame.locator('#nested-save').evaluate((element) => element.remove());
  const result = await f.ops.click('', { selector: 'button', text: 'Nested target' });
  assert.equal(result.clicked, true);
  assert.equal(result.frame, 'main');
  assert.equal(await f.page.getAttribute('body', 'data-nested-clicked'), 'yes');
  await assert.rejects(f.ops.click('', { selector: '.duplicate', text: 'Duplicate' }), /定位不唯一/);
});

test('CSS and text locators reach iframe shadows while closed shadows remain inaccessible', async (t) => {
  const f = await fixture(t);
  await f.page.locator('#save').evaluate((element) => element.remove());
  const result = await f.ops.click('', { selector: '#save', text: 'Save shadow' });
  assert.equal(result.clicked, true);
  assert.equal(result.trusted, false);
  assert.equal(await f.frame.getAttribute('body', 'data-clicked'), 'yes');
  assert.ok(!f.snapshot.elements.some((element) => element.id === 'closed-target'));
  assert.equal((await f.ops.click('', { selector: '#closed-target' })).clicked, false);
});


test('distinct snapshot refs disambiguate identical shadow button labels', async (t) => {
  const f = await fixture(t);
  assert.notEqual(f.ref('duplicate-one'), f.ref('duplicate-two'));
  assert.equal((await f.ops.click(f.ref('duplicate-two'))).clicked, true);
  assert.equal(await f.page.getAttribute('body', 'data-duplicate-clicked'), 'duplicate-two');
  assert.equal((await f.ops.click(f.ref('duplicate-one', true))).clicked, true);
  assert.equal(await f.frame.getAttribute('body', 'data-duplicate-clicked'), 'duplicate-one');
});

test('shadow locator hit testing still rejects a covering overlay', async (t) => {
  const f = await fixture(t);
  await f.frame.locator('#nested-save').evaluate((element) => element.remove());
  await f.page.evaluate(() => {
    const cover = document.createElement('div');
    cover.style.cssText = 'position:fixed;inset:0;z-index:999999;background:rgba(0,0,0,.1)';
    document.body.append(cover);
  });
  await assert.rejects(f.ops.click('', { selector: '#nested-save' }), /遮挡/);
  assert.equal(await f.page.getAttribute('body', 'data-nested-clicked'), null);
});


test('actual picker descriptors round-trip lowercase s and normalized whitespace into successful clicks', async (t) => {
  const f = await fixture(t);
  for (const text of ['Save results', 'Save   results\nstatus']) {
    await f.page.evaluate((label) => {
      document.querySelector('#picker-save')?.remove();
      const button = document.createElement('button');
      button.id = 'picker-save';
      button.textContent = label;
      button.style.cssText = 'position:fixed;left:720px;top:30px;white-space:pre;z-index:1000;padding:10px';
      button.onclick = () => { document.body.dataset.pickerClicked = label; };
      document.body.removeAttribute('data-picker-clicked');
      document.body.append(button);
    }, text);
    const box = await f.page.locator('#picker-save').boundingBox();
    assert.ok(box);
    const hit = await f.ops.inspectAt(box.x + box.width / 2, box.y + box.height / 2);
    assert.ok(hit);
    const descriptor = buildBrowserElementDescriptor(hit);
    const locator = parseElementDescriptor(descriptor);
    const clicked = await f.ops.click('', locator);
    assert.equal(clicked.clicked, true, JSON.stringify({ hit: hit.text, descriptor, locator }));
    assert.equal(hit.text, text.replace(/\s+/g, ' ').trim());
    assert.equal(locator.selector, 'button#picker-save');
    assert.equal(locator.text, text.replace(/\s+/g, ' ').trim());
    assert.equal(await f.page.getAttribute('body', 'data-picker-clicked'), text);
  }
});
