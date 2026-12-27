import assert from 'node:assert/strict';

// Imported by systemResourceI18n.spec.mjs; runs against the runner's fixture server.
export async function checkResourceDiscoveryLayout(browser, origin) {
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 3200, height: 1200 }, reducedMotion: 'reduce' });
  const writes = [], unexpected = [], errors = [];
  const description = '验证四类资源使用一致的描述行高与两行截断，长名称和多来源不挤压右侧操作。'.repeat(4);
  const sources = [
    { id: 'agents', label: 'Agents convention', root: '/fixture/.agents' },
    { id: 'cursor', label: 'Cursor', root: '/fixture/.cursor' },
    { id: 'codex', label: 'Codex', root: 'C:\\fixture\\.codex' },
    { id: 'claude', label: 'Claude Code', root: '/fixture/.claude' },
    { id: 'other', label: '/fixture/.agents-backup', root: '/fixture/.agents-backup' },
  ];
  const rows = (kind) => sources.flatMap(source => [0, 1].map(index => {
    const name = `${kind}-${source.id}-${index}-a-long-resource-name`;
    const path = `${source.root}/${kind}/${name}`;
    const row = { name, label: name, state_key: `discovered:${source.id}/${name}`, source: 'discovered', discovered_from: source.label, editable: false, enabled: index === 0, description };
    if (kind === 'skills') return { ...row, version: '1.0', location: { deviceId: 'fixture', path } };
    if (kind === 'rules') return { ...row, state_key: `discovered:${path}.md`, discovered_from: `${path}.md`, content: description, location: { deviceId: 'fixture', path: `${path}.md` } };
    if (kind === 'tools') return { ...row, source_path: `${source.root}/mcp.json`, resource_key: row.state_key, config: { transport: 'stdio', command: description } };
    return { ...row, system_prompt: description, model_mode: 'automatic', model_selection: null, model_source: 'inherit', definition: { name, system_prompt: description }, diagnostics: [{ code: 'missing_resource', message: 'Fixture diagnostic', source_path: `${path}.md` }] };
  }));
  const managed = kind => ({ ...rows(kind)[0], name: `${kind}-managed`, label: `${kind}-managed`, state_key: `product/${kind}-managed`, source: 'local', discovered_from: null, editable: true });
  const items = Object.fromEntries(['skills', 'rules', 'tools', 'subagents'].map(kind => [kind, [managed(kind), ...rows(kind)]]));
  for (const kind of ['skills', 'subagents']) items[kind].unshift({ ...managed(kind), name: `${kind}-builtin`, label: `${kind}-builtin`, state_key: `builtin/${kind}`, source: 'builtin', editable: false });
  page.setDefaultTimeout(10000);
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.route(`${origin}/resource-discovery-layout`, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><head><meta name="viewport" content="width=device-width,initial-scale=1"></head><body style="margin:0"><div id="app"></div></body></html>' }));
    await page.route('**/api/**', route => {
      const request = route.request(), path = new URL(request.url()).pathname;
      if (!path.startsWith('/api/')) return route.continue();
      if (request.method() !== 'GET') writes.push(`${request.method()} ${path}`);
      const kind = path.split('/').pop();
      const json = value => route.fulfill({ contentType: 'application/json', body: JSON.stringify(value) });
      if (items[kind]) return json({ items: items[kind] });
      if (path === '/api/models/available') return json({ items: [] });
      unexpected.push(path);
      return route.fulfill({ status: 501, body: '{}' });
    });
    await page.goto(`${origin}/resource-discovery-layout`);
    await page.evaluate(async items => {
      await Promise.all([import('/src/styles/tokens.css'), import('/src/styles/common.css'), import('/src/styles/theme/light.css'), import('/src/styles/theme/dark.css'), import('/node_modules/element-plus/dist/index.css')]);
      const source = await (await fetch('/src/components/settings/SkillsSettings.vue')).text();
      const cacheUrl = [...source.matchAll(/from\s+["']([^"']+)["']/g)].map(match => match[1]).find(url => url.includes('/caches/resources.ts'));
      const cache = await import(cacheUrl);
      for (const kind of ['skills', 'rules', 'tools', 'subagents']) cache[`${kind}Cache`].set(items[kind]);
      cache.availableModelsCache.set([]);
      const { createApp, h } = await import('/node_modules/.vite/deps/vue.js');
      const storeSource = await (await fetch('/src/stores/app.ts')).text();
      const piniaUrl = [...storeSource.matchAll(/from\s+["']([^"']+)["']/g)].map(match => match[1]).find(url => url.includes('pinia.js'));
      const { createPinia } = await import(piniaUrl);
      const { default: ElementPlus } = await import('/node_modules/.vite/deps/element-plus.js');
      const { setLocale } = await import('/src/composables/useLocale.ts');
      setLocale('zh-CN');
      const kinds = ['skills', 'rules', 'tools', 'subagents'];
      const components = await Promise.all(['SkillsSettings', 'RulesSettings', 'ToolsSettings', 'SubagentSettings'].map(async name => (await import(`/src/components/settings/${name}.vue`)).default));
      const style = document.createElement('style');
      style.textContent = '#resource-discovery-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:24px;padding:20px;box-sizing:border-box;background:var(--color-bg-primary)}.discovery-panel{min-width:0}.discovery-panel>h2{font-size:16px;margin:0 0 16px}@media(max-width:2400px){#resource-discovery-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}@media(max-width:800px){#resource-discovery-grid{grid-template-columns:minmax(0,1fr);padding:12px;gap:24px}}';
      document.head.append(style);
      const app = createApp({ render: () => h('div', { id: 'resource-discovery-grid' }, kinds.map((kind, index) => h('section', { class: 'discovery-panel', 'aria-label': kind }, [h('h2', kind), h(components[index])])) ) });
      app.use(createPinia()); app.use(ElementPlus); app.use((await import('/src/i18n/index.ts')).i18n);
      app.mount('#app');
      window.__discoveryLayout = { app, cache, setLocale };
    }, items);
    const resourceKinds = { skills: '技能', rules: '规则', tools: '工具', subagents: '子智能体' };
    for (const [kind, label] of Object.entries(resourceKinds)) {
      const panel = page.getByRole('region', { name: kind, exact: true });
      for (const source of ['通用', 'Cursor ', 'Codex ', 'Claude Code ', '其他 ']) {
        const heading = panel.getByRole('heading', { name: new RegExp(`^${source}${label}发现\\s*2$`) });
        await heading.waitFor();
      }
      assert.equal(await panel.locator('.resource-row').count(), items[kind].length);
      const first = panel.locator('.resource-row').filter({ has: page.getByRole('button', { name: `查看${kind}-agents-0-a-long-resource-name`, exact: true }) });
      assert.equal(await first.getByRole('switch').getAttribute('aria-checked'), 'true');
      const second = panel.locator('.resource-row').filter({ has: page.getByRole('button', { name: `查看${kind}-agents-1-a-long-resource-name`, exact: true }) });
      assert.equal(await second.getByRole('switch').getAttribute('aria-checked'), 'false');
      assert.ok((await first.locator('.resource-open').getAttribute('title')).includes('/.agents/'), 'real origin path remains available on hover');
    }
    for (const kind of ['skills', 'subagents']) {
      const builtin = page.getByRole('region', { name: kind, exact: true }).locator('.resource-row').filter({ hasText: `${kind}-builtin` });
      assert.equal(await builtin.getByRole('switch').count(), 0, 'builtin resources stay read-only');
    }
    for (const theme of ['light', 'dark']) {
      await page.evaluate(theme => { document.documentElement.setAttribute('data-theme', theme); document.documentElement.classList.toggle('dark', theme === 'dark'); }, theme);
      for (const width of [3200, 1440, 390]) {
        await page.setViewportSize({ width, height: 1100 });
        const geometry = await page.evaluate(() => {
          const rect = element => { const r = element.getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height, right: r.right, bottom: r.bottom }; };
          return [...document.querySelectorAll('.discovery-panel')].map(panel => {
            const row = [...panel.querySelectorAll('.resource-row')].find(row => row.textContent.includes('-agents-0-'));
            const controls = row.querySelector('.resource-controls');
            const allRows = [...panel.querySelectorAll('.resource-row')];
            const lead = row.querySelector('.resource-leading');
            return { kind: panel.getAttribute('aria-label'), panel: rect(panel), row: rect(row), lead: rect(lead), copy: rect(row.querySelector('.resource-copy')), controls: rect(controls), actions: rect(row.querySelector('.resource-actions')), descriptionLine: getComputedStyle(row.querySelector('.resource-description')).lineHeight,
              overflow: allRows.some(row => row.scrollWidth > row.clientWidth + 1),
              badControl: [...panel.querySelectorAll('.resource-controls button,.resource-controls .el-switch,.resource-actions button')].some(control => { const r = rect(control), parent = rect(control.closest('.resource-row')); return r.x < parent.x - 1 || r.right > parent.right + 1; }),
              contained: allRows.every(row => rect(row).right <= rect(panel).right + 1),
            };
          });
        });
        const base = geometry[0];
        for (const result of geometry) {
          assert.equal(result.overflow, false, `${theme}/${width}/${result.kind}: rows must not overflow`);
          assert.equal(result.badControl, false, `${theme}/${width}/${result.kind}: controls stay inside the row`);
          assert.equal(result.contained, true);
          assert.ok(Math.abs(result.row.height - base.row.height) <= 1, `${theme}/${width}: all four row heights match`);
          assert.equal(result.lead.width, 36); assert.equal(result.lead.height, 36);
          assert.equal(result.descriptionLine, base.descriptionLine);
          assert.ok(Math.abs((result.copy.x - result.row.x) - (base.copy.x - base.row.x)) <= 1, 'all four copy columns align');
          assert.ok(Math.abs((result.row.right - result.actions.right) - (base.row.right - base.actions.right)) <= 1, 'action columns align');
          assert.ok(Math.abs((result.row.right - result.controls.right) - (base.row.right - base.controls.right)) <= 1, 'switch/control columns align');
        }
        assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1), false, 'no page overflow');
      }
    }
    // The subagent settings page shows no avatar at all. Its rows lead with the same kind icon box the
    // skill, rule and tool rows use, and nothing on the page configures or opens an avatar picker.
    const subagents = page.getByRole('region', { name: 'subagents', exact: true });
    const rows = subagents.locator('.resource-row');
    assert.equal(await rows.count(), items.subagents.length);
    const leading = await page.evaluate(() => Object.fromEntries(['skills', 'rules', 'tools', 'subagents'].map(kind => {
      const box = document.querySelector(`section[aria-label="${kind}"] .resource-row .resource-leading`);
      const icon = box.querySelector('.resource-icon');
      return [kind, { hasIconBox: !!icon, width: icon?.getBoundingClientRect().width ?? null, height: icon?.getBoundingClientRect().height ?? null }];
    })));
    // The leading slot is the one shared icon box for all four kinds, so the rows keep aligning. What is drawn
    // inside it is each kind's own choice and is not this check's concern.
    for (const kind of ['skills', 'rules', 'tools', 'subagents']) {
      assert.equal(leading[kind].hasIconBox, true, `${kind}: rows lead with the kind icon box`);
      assert.equal(`${leading[kind].width}x${leading[kind].height}`, '36x36', `${kind}: the icon box keeps the shared 36px slot`);
    }
    assert.equal(await subagents.locator('.idle-character, [data-shape], .avatar-picker').count(), 0, 'the subagent page renders no avatar');
    assert.equal(await subagents.getByRole('button', { name: '配置头像', exact: true }).count(), 0, 'no avatar configuration entry');
    assert.equal(await subagents.locator('.resource-open button').count(), 0, 'no nested avatar/model buttons');
    assert.equal(await subagents.locator('.resource-icon .chat-icon-agent').count(), items.subagents.length, 'the subagent kind draws its own `agent` glyph in every row');
    await rows.first().locator('.resource-icon').click();
    await page.locator('.subagent-resource-dialog:visible .subagent-detail').waitFor();
    assert.equal(await page.locator('.el-popover:visible .avatar-picker').count(), 0, 'the leading icon opens details, never an avatar picker');
    assert.equal(await page.locator('.subagent-resource-dialog .idle-character, .subagent-resource-dialog [data-shape]').count(), 0, 'the details dialog shows no avatar');
    await page.keyboard.press('Escape');
    await page.locator('.subagent-resource-dialog:visible').waitFor({ state: 'hidden' });
    await page.evaluate(() => window.__discoveryLayout.setLocale('en'));
    for (const kind of Object.keys(resourceKinds)) {
      const noun = { skills: 'skill', rules: 'rule', tools: 'tool', subagents: 'subagent' }[kind];
      await page.getByRole('region', { name: kind, exact: true }).getByRole('heading', { name: new RegExp(`^Common ${noun} discovery\\s*2$`) }).waitFor();
      await page.getByRole('region', { name: kind, exact: true }).getByRole('heading', { name: new RegExp(`^Claude Code ${noun} discovery\\s*2$`) }).waitFor();
    }
    assert.deepEqual(writes, [], 'layout, locale changes and opening the details dialog do not mutate resources');
    assert.deepEqual(unexpected, []);
    assert.deepEqual(errors, []);
    await page.evaluate(() => window.__discoveryLayout.app.unmount());
    console.log('PASS four resource settings: source headings, per-source merging, read-only builtins, original toggles, real hover paths, no avatar on the subagent page, aligned rows/controls in light/dark and 3200/1440/390px');
  } finally { await page.close(); }
}
