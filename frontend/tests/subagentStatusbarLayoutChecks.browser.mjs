import assert from 'node:assert/strict';
import { installObservationFixture, observationOpening, waitForObservationSubscription } from './fixtures/sessionObservation.mjs';

const retiredWorkspaceSelector = '.device-workspace-bar, .git-chip, .sa-workspace-unknown';

/** Real ChatInput and child footer: one control row with no bottom metadata. */
export async function exerciseSubagentStatusbarLayout(page, origin) {
  const url = `${origin}/subagent-statusbar-contract`;
  const gitRequests = [];
  const gitRoute = async route => {
    gitRequests.push(route.request().url());
    return route.fulfill({ status: 501, json: { code: 'RETIRED_CHILD_WORKSPACE_GIT' } });
  };
  const isGitStatus = url => url.pathname === '/api/git/status';
  await page.route(isGitStatus, gitRoute);
  await page.route(url, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body style="margin:16px;background:var(--color-bg-primary)"><div id="statusbar-app"></div></body></html>' }));
  await page.route('**/api/permission/presets', route => route.fulfill({ contentType: 'application/json', body: JSON.stringify({ presets: [] }) }));
  await page.goto(url);
  await page.evaluate(async () => {
    const source = await (await fetch('/src/main.ts')).text();
    const { createApp, h, reactive } = await import(source.match(/from "([^"]*deps\/vue.js[^"]*)"/)[1]);
    const { default: ElementPlus } = await import('/node_modules/.vite/deps/element-plus.js');
    await Promise.all([
      import('/src/styles/common.css'), import('/src/styles/theme/light.css'), import('/src/styles/theme/dark.css'),
      import('/node_modules/element-plus/dist/index.css'),
    ]);
    const { i18n } = await import('/src/i18n/index.ts');
    const { setLocale } = await import('/src/composables/useLocale.ts');
    const { permissionForGroup, permissionSelectionId } = await import('/src/utils/permissionGroup.ts');
    const { default: StatusBar } = await import('/src/components/chat/SubagentStatusBar.vue');
    const { default: ChatInput } = await import('/src/components/chat/ChatInput.vue');
    const { createPinia } = await import(source.match(/from "([^"]*deps\/pinia.js[^"]*)"/)[1]);
    const { default: ScrollToBottomButton } = await import('/src/components/chat/ScrollToBottomButton.vue');
    setLocale('zh-CN');
    const state = reactive({ width: 760, permission: permissionForGroup('workspace_default'), permissionPolicy: null, model: 'deepseek-v4.1-flash', thinking: '低', pending: false });
    const events = { stop: 0, debug: 0, permission: 0 };
    const scrollState = reactive({ main: true, child: true, mainClicks: 0, childClicks: 0 });
    window.__scrollButtonState = scrollState;
    window.__statusbarEvents = events;
    window.__setStatusbar = values => {
      for (const [key, value] of Object.entries(values)) {
        state[key] = key === 'permission' && typeof value === 'string' ? permissionForGroup(value) : value;
      }
    };
    const app = createApp({ render: () => h('main', [
      h('section', { id: 'child-statusbar', style: { width: `${state.width}px`, maxWidth: '100%' } }, [h(StatusBar, {
        contextWindow: null, permission: state.permission, permissionPolicy: state.permissionPolicy, modelName: state.model, thinkingLabel: state.thinking,
        stoppable: true, stopPending: state.pending,
        onStop: () => { events.stop++; }, 'onOpen-debug': () => { events.debug++; },
      })]),
      h('section', { id: 'main-composer', style: { marginTop: '24px', width: `${state.width}px`, maxWidth: '100%' } }, [h(ChatInput, {
        running: true, showCommands: false, showDebug: true, showPermissionSelect: true, showModelSelect: true,
        permissionMode: permissionSelectionId(state.permission), selectedModelId: 'fixture-model',
        models: [{ id: 'fixture-model', model: state.model }], thinkingMode: 'low',
        thinkingOptions: [{ value: 'off', label: '无' }, { value: 'low', label: '低' }],
        'onUpdate:permission': () => { events.permission++; },
      })]),
      h('section', { id: 'main-scroll-fixture', style: { position: 'relative', display: 'inline-block', width: '200px', height: '80px' } }, [
        scrollState.main ? h(ScrollToBottomButton, { style: { bottom: '20px' }, onClick: () => { scrollState.mainClicks++; } }) : null,
      ]),
      h('section', { id: 'child-scroll-fixture', style: { position: 'relative', display: 'inline-block', width: '200px', height: '80px' } }, [
        scrollState.child ? h(ScrollToBottomButton, { style: { bottom: '20px' }, onClick: () => { scrollState.childClicks++; } }) : null,
      ]),
    ]) });
    app.use(createPinia()).use(i18n).use(ElementPlus).mount('#statusbar-app');
    window.__disposeStatusbar = () => app.unmount();
  });
  const bar = page.locator('#child-statusbar');
  await bar.locator('.sa-permission-chip').waitFor();
  assert.equal(await bar.locator(retiredWorkspaceSelector).count(), 0);
  const longModel = 'child-model-with-an-extremely-long-provider-qualified-identity-that-must-ellipsis';
  try {
    for (const dark of [false, true]) {
      await page.evaluate(dark => document.documentElement.classList.toggle('dark', dark), dark);
      for (const fontSize of [16, 20]) {
      await page.evaluate(size => { document.documentElement.style.fontSize = `${size}px`; }, fontSize);
      let singleRowHeight;
      for (const permission of ['workspace_default', 'ai_review', 'full_access']) {
        for (const width of [760, 600, 420, 320, 240, 200]) {
          await page.evaluate(values => window.__setStatusbar(values), { width, permission, model: longModel });
          // The real main trigger animates colour changes; compare the settled styles, not its previous frame.
          await page.waitForFunction(compareBackground => {
            const child = document.querySelector('#child-statusbar .sa-permission-chip');
            const main = document.querySelector('#main-composer .permission-trigger');
            if (!child || !main) return false;
            const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
            const context = canvas.getContext('2d', { willReadFrequently: true });
            const pixel = colour => { context.clearRect(0, 0, 1, 1); context.fillStyle = colour; context.fillRect(0, 0, 1, 1); return [...context.getImageData(0, 0, 1, 1).data].join(','); };
            const a = getComputedStyle(child), b = getComputedStyle(main);
            return a.color === b.color && (!compareBackground || pixel(a.backgroundColor) === pixel(b.backgroundColor));
          }, permission !== 'workspace_default');
          const metrics = await bar.evaluate((host, retiredSelector) => {
            const root = host.querySelector('.sa-status-shell'), container = host.querySelector('.sa-status-container');
            const rect = element => { const r = element.getBoundingClientRect(); return { x: r.x, y: r.y, right: r.right, bottom: r.bottom, width: r.width, height: r.height }; };
            const visible = el => el && getComputedStyle(el).display !== 'none' && el.getBoundingClientRect().width > 0 && el.getBoundingClientRect().height > 0;
            const controls = Object.fromEntries(Object.entries({ permission: '.sa-permission-chip', context: '.cw-ring-btn', model: '.sa-model-chip', thinking: '.sa-thinking-chip', stop: '.sa-stop-btn' })
              .map(([name, selector]) => [name, root.querySelector(selector)]).filter(([, el]) => visible(el)));
            const visibleHit = el => { const r = el.getBoundingClientRect(); const target = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2); return el === target || el.contains(target); };
            const permission = controls.permission, css = getComputedStyle(permission);
            const mainPermission = document.querySelector('#main-composer .permission-trigger'), mainCss = getComputedStyle(mainPermission);
            const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
            const pixelContext = canvas.getContext('2d', { willReadFrequently: true });
            const colourPixel = colour => { pixelContext.clearRect(0, 0, 1, 1); pixelContext.fillStyle = colour; pixelContext.fillRect(0, 0, 1, 1); return [...pixelContext.getImageData(0, 0, 1, 1).data]; };
            const model = root.querySelector('.sa-model-name'), shellCss = getComputedStyle(root);
            const contentRight = root.getBoundingClientRect().right - parseFloat(shellCss.paddingRight) - parseFloat(shellCss.borderRightWidth);
            const mainFooter = document.querySelector('#main-composer .chat-footer'), mainRight = mainFooter.querySelector('.footer-right');
            const stopInsets = button => {
              const frame = rect(button);
              const mark = rect(button.querySelector('.composer-footer-stop-mark'));
              return [mark.x - frame.x, mark.y - frame.y, frame.right - mark.right, frame.bottom - mark.bottom];
            };
            return { host: rect(host), root: rect(root), container: rect(container), contentRight,
              stopInsets: { main: stopInsets(mainRight.querySelector('.stop-btn')), child: stopInsets(controls.stop) },
              rightGroup: rect(root.querySelector('.sa-status-right')),
              main: { footer: rect(mainFooter), right: rect(mainRight), ring: rect(mainRight.querySelector('.cw-ring-btn')), stop: rect(mainRight.querySelector('.stop-btn')),
                model: rect(mainRight.querySelector('.model-trigger')), permission: rect(mainPermission), gap: getComputedStyle(mainRight).columnGap,
                overflow: mainFooter.scrollWidth > mainFooter.clientWidth + 1 },
              childGap: getComputedStyle(root.querySelector('.sa-status-right')).columnGap,
              controls: Object.fromEntries(Object.entries(controls).map(([name, el]) => [name, rect(el)])),
              overflow: [host, root, container].some(el => el.scrollWidth > el.clientWidth + 1),
              retiredMetadata: host.querySelectorAll('.chat-status-bar, .status-readout, .status-readouts').length,
              hitStop: visibleHit(controls.stop), hitContext: visibleHit(controls.context), permissionIcon: !!permission.querySelector('svg'),
              background: css.backgroundColor, borderWidth: parseFloat(css.borderTopWidth), colour: css.color, mainColour: mainCss.color,
              backgroundPixel: colourPixel(css.backgroundColor), mainBackgroundPixel: colourPixel(mainCss.backgroundColor),
              ellipsis: getComputedStyle(model).textOverflow, modelWidth: model.clientWidth, modelContentWidth: model.scrollWidth,
              modelTextVisible: visible(model), modelIconVisible: visible(root.querySelector('.sa-model-compact-icon')),
              modelAccessible: controls.model.getAttribute('aria-label') || controls.model.title,
              retiredWorkspaceEntries: host.querySelectorAll(retiredSelector).length,
            };
          }, retiredWorkspaceSelector);
          const context = JSON.stringify({ dark, fontSize, permission, width, metrics });
          const inside = (r, box) => r.x >= box.x - 1 && r.right <= box.right + 1 && r.y >= box.y - 1 && r.bottom <= box.bottom + 1;
          const noOverlap = (a, b) => Math.min(a.right, b.right) - Math.max(a.x, b.x) <= 1 || Math.min(a.bottom, b.bottom) - Math.max(a.y, b.y) <= 1;
          assert.equal(metrics.overflow, false, context);
          assert.equal(metrics.main.overflow, false, `real ChatInput footer must fit the same ${width}px container`);
          assert.equal(metrics.childGap, metrics.main.gap, 'main and child right controls share the footer spacing token');
          for (const name of ['permission', 'context', 'model', 'stop']) assert.ok(metrics.controls[name], `${name} remains visible: ${context}`);
          assert.equal(metrics.controls.permission.height, metrics.main.permission.height);
          assert.deepEqual([metrics.controls.context.width, metrics.controls.context.height], [metrics.main.ring.width, metrics.main.ring.height]);
          assert.deepEqual([metrics.controls.stop.width, metrics.controls.stop.height], [24, 24]);
          assert.deepEqual([metrics.main.stop.width, metrics.main.stop.height], [24, 24]);
          for (const [agent, insets] of Object.entries(metrics.stopInsets)) {
            assert.deepEqual(insets, [7, 7, 7, 7], `${agent} stop square has equal whole-pixel insets at DPR 1`);
          }
          assert.equal(metrics.controls.model.height, metrics.main.model.height);
          assert.ok(Math.abs(metrics.main.right.right - metrics.main.footer.right) <= 1);
          assert.ok(Math.abs(metrics.main.footer.right - metrics.main.stop.right - 2) <= 1, 'stop keeps a 2px inset in its action slot');
          const controlEntries = Object.entries(metrics.controls);
          for (const [name, r] of controlEntries) assert.ok(inside(r, metrics.root), `${name} fits framed row: ${context}`);
          for (const [aName, a] of controlEntries) for (const [bName, b] of controlEntries) {
            if (aName !== bName) assert.ok(noOverlap(a, b), `${aName}/${bName} overlap: ${context}`);
          }
          const centres = controlEntries.map(([, r]) => r.y + r.height / 2);
          assert.ok(Math.max(...centres) - Math.min(...centres) <= 1, `framed controls remain one row: ${context}`);
          singleRowHeight ??= metrics.root.height;
          assert.equal(metrics.root.height, singleRowHeight, 'the sole framed control row keeps its height');
          assert.ok(Math.abs(metrics.rightGroup.right - metrics.contentRight) <= 1);
          assert.ok(Math.abs(metrics.contentRight - metrics.controls.stop.right - 2) <= 1, 'subagent stop keeps the same 2px inset');
          assert.equal(metrics.retiredMetadata, 0, 'child status has no metadata bar or speed/cache readouts');
          assert.ok(Math.abs(metrics.root.bottom - metrics.container.bottom) <= 1 && Math.abs(metrics.root.bottom - metrics.host.bottom) <= 1, `shell ends at the container bottom: ${context}`);
          assert.equal(metrics.retiredWorkspaceEntries, 0, `directory and old Git entries stay absent: ${context}`);
          assert.ok(metrics.hitStop && metrics.hitContext, `controls are obscured: ${context}`);
          assert.ok(metrics.permissionIcon && metrics.borderWidth >= 1);
          assert.notEqual(metrics.background, 'rgba(0, 0, 0, 0)');
          if (permission !== 'workspace_default') {
            assert.equal(metrics.colour, metrics.mainColour, context);
            assert.deepEqual(metrics.backgroundPixel, metrics.mainBackgroundPixel);
          }
          assert.equal(metrics.modelAccessible, longModel, 'model identity remains fully available even in compact/icon form');
          assert.equal(metrics.ellipsis, 'ellipsis');
          if (metrics.modelTextVisible && width <= 600) assert.ok(metrics.modelWidth < metrics.modelContentWidth, 'long model truncates before fixed controls');
          else if (!metrics.modelTextVisible) assert.ok(metrics.modelIconVisible, 'a hidden model label retains its model icon');
          await bar.locator('.sa-permission-chip').click();
          assert.equal(await page.locator('[role="listbox"]').count(), 0, 'read-only child permission must not open a picker');
        }
      }
      for (const width of [760, 200]) {
        await page.evaluate(width => window.__setStatusbar({ width, permission: 'ai_review', model: 'deepseek-v4.1-flash' }), width);
        await page.mouse.move(1090, 1390);
        await bar.screenshot({ path: `/tmp/anywhere-subagent-statusbar-${dark ? 'dark' : 'light'}-${fontSize}-${width}.png`, animations: 'disabled' });
      }
      }
      await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
      for (const hovered of [false, true]) {
        const appearances = [];
        for (const id of ['main-scroll-fixture', 'child-scroll-fixture']) {
          const button = page.locator(`#${id} button`);
          if (hovered) await button.hover();
          else await page.mouse.move(1090, 1390);
          await page.waitForFunction(({ id, hovered }) => {
            const button = document.querySelector(`#${id} button`);
            // Wait for **both** transitioned properties, not the text colour alone: `color` and `border-color` run as two
            // separate 0.15s transitions that start a few milliseconds apart, so a sample taken once the text is settled can
            // still catch the border one frame from the end (alpha 254 against 255). The assertion below compares the border
            // too, so the border has to be settled before it is read. Targets come from the theme, never hardcoded.
            const token = (name, value) => { const probe = document.createElement('span'); probe.style[name] = value; document.body.append(probe); const resolved = getComputedStyle(probe)[name]; probe.remove(); return resolved; };
            const style = getComputedStyle(button);
            return style.color === token('color', hovered ? 'var(--color-primary)' : 'var(--color-text-secondary)')
              && style.borderTopColor === token('borderTopColor', hovered ? 'var(--color-primary)' : 'var(--color-border)');
          }, { id, hovered });
          appearances.push(await button.evaluate(el => {
            const r = el.getBoundingClientRect(), icon = el.querySelector('svg').getBoundingClientRect(), css = getComputedStyle(el);
            const target = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2);
            const rgba = colour => {
              const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
              const context = canvas.getContext('2d'); context.fillStyle = colour; context.fillRect(0, 0, 1, 1);
              return Array.from(context.getImageData(0, 0, 1, 1).data);
            };
            return { width: r.width, height: r.height, iconWidth: icon.width, iconHeight: icon.height,
              background: rgba(css.backgroundColor), border: { width: css.borderTopWidth, style: css.borderTopStyle, colour: rgba(css.borderTopColor) },
              colour: rgba(css.color), radius: css.borderRadius, shadow: css.boxShadow,
              hit: el === target || el.contains(target) };
          }));
        }
        assert.deepEqual(appearances[0], appearances[1], `main and child scroll controls share geometry and theme state (dark=${dark}, hover=${hovered})`);
        assert.equal(appearances[0].width, 36, 'the child must match the existing main 36px hit area');
        assert.equal(appearances[0].height, 36);
        assert.equal(appearances[0].iconWidth, 16);
        assert.equal(appearances[0].iconHeight, 16);
        assert.ok(appearances[0].hit);
      }
    }
    await page.locator('#main-scroll-fixture button').click();
    await page.locator('#child-scroll-fixture button').click();
    assert.deepEqual(await page.evaluate(() => ({ main: window.__scrollButtonState.mainClicks, child: window.__scrollButtonState.childClicks })), { main: 1, child: 1 });
    await page.evaluate(() => { window.__scrollButtonState.main = false; });
    assert.equal(await page.locator('#main-scroll-fixture button').count(), 0);
    assert.equal(await page.locator('#child-scroll-fixture button').count(), 1, 'main follow-state visibility does not hide the child control');
    await page.evaluate(() => { window.__scrollButtonState.main = true; window.__scrollButtonState.child = false; });
    assert.equal(await page.locator('#main-scroll-fixture button').count(), 1);
    assert.equal(await page.locator('#child-scroll-fixture button').count(), 0, 'child follow-state visibility does not hide the main control');
    await page.evaluate(() => window.__setStatusbar({ width: 760, permissionPolicy: null, permission: { preset: 'workspace_default', name: 'raw-child-name', presence: 'attended', attitude: 'ai_review' } }));
    await bar.getByRole('note', { name: 'AI审批', exact: true }).waitFor();
    const legacyTitle = await bar.locator('.sa-permission-chip').getAttribute('title');
    assert.ok(legacyTitle.includes('workspace_default') && legacyTitle.includes('raw-child-name'), 'effective AI display preserves the actual preset and name in its tooltip');
    await page.evaluate(() => window.__setStatusbar({ permissionPolicy: 'inherit' }));
    await bar.getByRole('note', { name: '继承权限', exact: true }).waitFor();
    await page.evaluate(() => window.__setStatusbar({ width: 240, permissionPolicy: null, permission: { preset: null, name: 'A very long custom effective permission label', presence: 'attended', attitude: 'cautious' } }));
    await bar.locator('.sa-permission-chip').getAttribute('title');
    await bar.getByRole('button', { name: '停止子智能体', exact: true }).click();
    await bar.locator('.cw-ring-btn').click();
    assert.deepEqual(await page.evaluate(() => window.__statusbarEvents), { stop: 1, debug: 1, permission: 0 });
    await page.evaluate(() => window.__setStatusbar({ pending: true }));
    assert.equal(await bar.getByRole('button', { name: '停止子智能体', exact: true }).isDisabled(), true);
    assert.deepEqual(gitRequests, [], 'the status bar does not read the retired Git status');
    console.log('PASS subagent status bar: 72 theme/font/permission/width cases; one framed control row; no metadata or bottom gap; retired directory/Git; stop/ring and shared scroll contracts');
  } finally {
    await page.evaluate(() => window.__disposeStatusbar());
    await page.unroute(url);
    await page.unroute('**/api/permission/presets');
    await page.unroute(isGitStatus, gitRoute);
  }
  await exerciseSubagentWorkspaceSnapshots(page, origin);
}

/** Integration boundary: the real nested timeline projects the child's raw engine snapshot, never host defaults. */
async function exerciseSubagentWorkspaceSnapshots(page, origin) {
  const url = `${origin}/subagent-workspace-snapshot-contract`;
  const own = { deviceId: 'snapshot-child-device', path: '/child/snapshot/actual-cwd' };
  const declared = { id: 'child-space-id-not-a-device', cwd: '/child/declared-root', device: own.deviceId, name: 'Child snapshot directory' };
  const cases = [
    { id: 'missing-workspace', workspace: null },
    { id: 'dangling-id', workspace: { id: own.deviceId, cwd: '/unconfirmed/dangling', list: [declared] } },
    { id: 'missing-device', workspace: { id: 'undeclared-device', cwd: '/unconfirmed/no-device', list: [{ id: 'undeclared-device', cwd: '/declared', name: 'Unconfirmed workspace' }] } },
    { id: 'empty-cwd', workspace: { id: declared.id, cwd: '', list: [declared] } },
    { id: 'confirmed-child', workspace: { id: declared.id, cwd: own.path, list: [
      { id: 'parent-space', cwd: '/parent/wrong-directory', device: 'parent-device', name: 'Parent workspace' }, declared,
    ] } },
    { id: 'unknown-after-confirmed', workspace: null },
  ];
  const byId = new Map(cases.map(item => [item.id, item]));
  const requests = [], unexpected = [];
  const snapshot = item => ({ rev: 1, status: 'running', run_id: `run-${item.id}`, last_title: `Snapshot ${item.id}`, last_outcome: null,
    suspended: false, step: 1, stage: null, tool_sources: [], config_request_id: null,
    model: { id: null, name: `child-model-${item.id}`, provider: 'child-provider', thinking_level: 'low' },
    permission: { preset: 'workspace_default', presence: 'attended', attitude: 'ai_review' }, workspace: item.workspace,
    context_usage: { used: 12000, window: 128000, compact_at: 96000, basis: 'usage', complete: true, reason: null },
    last_call: { duration_ms: 1000, completion_tokens: 129, prompt_tokens: 100, cached_tokens: 42, tokens_per_s: 128.7 }, todos: [] });
  const isApiRequest = url => url.pathname.startsWith('/api/');
  const apiRoute = async route => {
    const request = route.request(), url = new URL(request.url());
    const body = request.postData() ? request.postDataJSON() : null;
    const actual = { method: request.method(), path: url.pathname, query: Object.fromEntries(url.searchParams), body };
    requests.push(actual);
    if (url.pathname === '/api/sessions/timeline/read' && request.method() === 'POST'
      && body?.session_id === 'child-workspace-session' && body.run_id === undefined && body.before === undefined) {
      const item = byId.get(body.agent_id);
      if (item) {
        const agent = snapshot(item);
        return route.fulfill({ json: observationOpening(body.session_id, item.id, {
          agent, mainAgentId: 'parent', runId: agent.run_id,
        }) });
      }
    }
    if (request.method() === 'GET' && ['/api/subagents', '/api/models/available'].includes(url.pathname)) return route.fulfill({ json: { items: [] } });
    if (request.method() === 'GET' && url.pathname === '/api/permission/presets') return route.fulfill({ json: { presets: [] } });
    unexpected.push(actual);
    return route.fulfill({ status: 501, json: { code: 'UNEXPECTED_CHILD_SNAPSHOT_API' } });
  };
  await installObservationFixture(page);
  await page.route(isApiRequest, apiRoute);
  await page.route(url, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body style="margin:16px"><div id="child-workspace-app"></div></body></html>' }));
  await page.goto(url);
  await page.evaluate(async initialId => {
    await Promise.all([import('/src/styles/common.css'), import('/src/styles/theme/light.css'), import('/src/styles/theme/dark.css'), import('/node_modules/element-plus/dist/index.css')]);
    const source = await (await fetch('/src/main.ts')).text();
    const { createApp, h, ref } = await import(source.match(/from "([^"]*deps\/vue.js[^"]*)"/)[1]);
    const { createPinia } = await import(source.match(/from "([^"]*deps\/pinia.js[^"]*)"/)[1]);
    const { default: Detail } = await import('/src/components/chat/SubagentDetailPanel.vue');
    const { default: ElementPlus } = await import('/node_modules/.vite/deps/element-plus.js');
    const { i18n } = await import('/src/i18n/index.ts');
    const { setLocale } = await import('/src/composables/useLocale.ts');
    setLocale('zh-CN');
    const id = ref(initialId);
    const app = createApp({ render: () => h('main', { id: 'child-workspace-detail', style: 'width:420px;height:460px;display:flex' }, [h(Detail, {
      sessionId: 'child-workspace-session', childAgentId: id.value, currentDeviceId: 'parent-device',
      subagent: { id: id.value, task: 'Parent click payload must not supply workspace', status: 'running', agentKind: 'custom', agentLabel: '独立子代理' },
    })]) });
    app.directive('scan', (await import('/src/directives/scan.ts')).vScan);
    app.use(createPinia()).use(i18n).use(ElementPlus).mount('#child-workspace-app');
    window.__setWorkspaceChild = value => { id.value = value; };
    window.__disposeWorkspaceChild = () => app.unmount();
  }, cases[0].id);
  try {
    const detail = page.locator('#child-workspace-detail');
    for (const item of cases) {
      await page.evaluate(id => window.__setWorkspaceChild(id), item.id);
      await waitForObservationSubscription(page, 'child-workspace-session', 1, item.id);
      await detail.locator('.sa-model-chip').getByText(`child-model-${item.id}`, { exact: true }).waitFor({ state: 'attached' });
      await page.evaluate(() => { window.dispatchEvent(new Event('focus')); });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await detail.locator('.chat-status-bar, .status-readout, .status-readouts').count(), 0, `${item.id}: the status bar does not render retired metadata`);
      assert.equal(await detail.locator(retiredWorkspaceSelector).count(), 0, `${item.id}: directory and Git entries stay retired`);
      assert.equal(requests.filter(request => request.path === '/api/git/status').length, 0, `${item.id}: the retired badge never queries Git`);
      if (item.id === 'confirmed-child') {
        for (const dark of [false, true]) {
          await page.evaluate(dark => document.documentElement.classList.toggle('dark', dark), dark);
          assert.equal(await detail.locator('.timeline-read-error').count(), 0, 'the child timeline loads without a fixture protocol error');
          const bottom = await detail.locator('.sa-detail-body').evaluate(body => ({
            padding: parseFloat(getComputedStyle(body).paddingBottom),
            gap: body.getBoundingClientRect().bottom - body.querySelector('.sa-status-shell').getBoundingClientRect().bottom,
          }));
          assert.equal(bottom.padding, 6, 'the detail body uses 6px bottom padding at the default font size');
          assert.ok(Math.abs(bottom.gap - bottom.padding) <= 1, 'the framed status shell ends at the padded bottom of the detail');
          await detail.screenshot({ path: `/tmp/anywhere-subagent-detail-workspace-${dark ? 'dark' : 'light'}.png`, animations: 'disabled' });
        }
      }
      assert.doesNotMatch(await detail.locator('.sa-status-shell').innerText(), /Child snapshot directory|Parent workspace|wrong-directory|parent-device/);
    }
    assert.deepEqual(unexpected, [], 'real child detail API requests match strict isolated snapshot fixtures');
    assert.ok(requests.some(request => request.path === '/api/sessions/timeline/read'), 'integration exercised the real nested timeline');
    console.log('PASS child workspace snapshots: the nested timeline and status identity remain scoped to the current child, with no directory/Git entries or status requests');
  } finally {
    await page.evaluate(() => window.__disposeWorkspaceChild());
    await page.unroute(isApiRequest, apiRoute);
    await page.unroute(url);
  }
}
