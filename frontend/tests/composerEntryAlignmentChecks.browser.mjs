import assert from 'node:assert/strict';

/** Real card/status geometry, shared by isolated ChatInput and the full conversation entries. */
export async function composerStatusPlacementChecks(composer, placement, { workspace = true, ring = true } = {}) {
  assert.equal(await composer.locator('.chat-status-bar').count(), placement === 'none' ? 0 : 1, 'only home has an external configuration bar');
  assert.equal(await composer.locator('.status-readout, .status-readouts, .chat-status-bar--below').count(), 0, 'retired performance readouts and bottom bar are absent');
  const facts = await composer.evaluate(root => {
    const card = root.querySelector('.chat-input-shell'), bar = root.querySelector('.chat-status-bar');
    const ring = root.querySelector('.cw-ring-btn');
    const rect = element => {
      const r = element.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
    };
    const style = bar ? getComputedStyle(bar) : null;
    const items = [...(bar?.querySelectorAll('.dw-chip') ?? [])].map(element => ({
      text: element.textContent.trim(), ...rect(element), display: getComputedStyle(element).display,
    }));
    return {
      root: rect(root), card: rect(card), bar: bar ? rect(bar) : null,
      inside: card.contains(bar),
      cardBorder: parseFloat(getComputedStyle(card).borderTopWidth),
      borders: style ? [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth] : [],
      background: style?.backgroundColor, shadow: style?.boxShadow,
      ring: ring ? rect(ring) : null, ringInFooter: Boolean(ring && card.querySelector('.composer-footer')?.contains(ring)),
      items,
      directory: bar?.querySelector('.dw-chip-label')?.textContent,
      labels: [...(bar?.querySelectorAll('.dw-chip-label') ?? [])].map(label => ({
        text: label.textContent, clipped: label.scrollWidth > label.clientWidth + 1,
        overflow: getComputedStyle(label).overflowX, ellipsis: getComputedStyle(label).textOverflow,
      })),
      overflow: { root: root.scrollWidth - root.clientWidth, bar: bar ? bar.scrollWidth - bar.clientWidth : 0 },
    };
  });
  const detail = JSON.stringify({ placement, facts });
  assert.ok(['above', 'none'].includes(placement), `known status placement: ${placement}`);
  assert.ok(facts.cardBorder > 0, `the composer remains a bordered card: ${detail}`);
  assert.ok(Math.abs(facts.root.bottom - facts.card.bottom) <= 1, `the shell ends at the container bottom: ${detail}`);
  assert.ok(facts.overflow.root <= 1, detail);
  if (placement === 'above') {
    assert.equal(facts.inside, false, detail);
    assert.ok(facts.bar.bottom <= facts.card.top, `metadata is geometrically above the card: ${detail}`);
    assert.deepEqual(facts.borders, ['0px', '0px', '0px', '0px'], detail);
    assert.equal(facts.background, 'rgba(0, 0, 0, 0)', detail);
    assert.equal(facts.shadow, 'none', detail);
  }
  if (ring) {
    assert.equal(facts.ringInFooter, true, `context ring remains in the card footer: ${detail}`);
    assert.ok(facts.ring?.width > 0 && facts.ring?.height > 0, detail);
    assert.ok(facts.ring.left >= facts.card.left - 1 && facts.ring.right <= facts.card.right + 1 && facts.ring.bottom <= facts.card.bottom + 1, detail);
  } else {
    assert.equal(facts.ring, null, `the home debug-ring default remains unchanged: ${detail}`);
  }
  if (workspace) {
    assert.ok(facts.directory?.length, `directory remains present: ${detail}`);
    for (const label of facts.labels) if (label.clipped) {
      assert.equal(label.overflow, 'hidden', detail);
      assert.equal(label.ellipsis, 'ellipsis', `long labels elide instead of spilling: ${detail}`);
    }
  } else {
    assert.equal(await composer.locator('.dw-directory-chip, .git-chip').count(), 0, 'retired directory and Git entries do not occupy the composer');
  }
  if (placement === 'above') {
    for (const item of facts.items) {
      assert.notEqual(item.display, 'none', detail);
      assert.ok(item.width > 0 && item.height > 0, `metadata stays visible at narrow widths: ${detail}`);
      assert.ok(item.left >= facts.bar.left - 1 && item.right <= facts.bar.right + 1 && item.top >= facts.bar.top - 1 && item.bottom <= facts.bar.bottom + 1, `metadata wraps or shrinks within the bar: ${detail}`);
    }
    assert.ok(facts.overflow.root <= 1 && facts.overflow.bar <= 1, `metadata does not create horizontal overflow: ${detail}`);
    for (let i = 0; i < facts.items.length; i++) for (let j = i + 1; j < facts.items.length; j++) {
      const a = facts.items[i], b = facts.items[j];
      assert.ok(Math.min(a.right, b.right) - Math.max(a.left, b.left) <= 1 || Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top) <= 1, `metadata items do not overlap: ${detail}`);
    }
  }
  return facts;
}

/** Directory rows put the device/name on one line and give the path its own full-width line. */
export async function directoryMenuLayoutChecks(menu) {
  await menu.evaluate(root => new Promise(resolve => {
    const painted = () => {
      let visible = true;
      for (let element = root; element; element = element.parentElement) {
        const css = getComputedStyle(element);
        if (Number(css.opacity) < 1 || css.visibility !== 'visible') visible = false;
      }
      if (visible) resolve();
      else requestAnimationFrame(painted);
    };
    painted();
  }));
  assert.equal(await menu.getByRole('heading', { name: '切换工作空间', exact: true }).count(), 1);
  assert.equal(await menu.locator('.dw-check').count(), 0, 'directory selection still uses row highlights instead of Check icons');
  const rows = await menu.locator('.dw-directory-option').evaluateAll(buttons => buttons.map(button => {
    const rect = element => {
      if (!element) return null;
      const r = element.getBoundingClientRect();
      return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height, centerY: r.top + r.height / 2 };
    };
    const css = getComputedStyle(button);
    const device = button.querySelector('.dw-device-tag'), deviceName = device?.querySelector('.dw-device-name'), dot = device?.querySelector('.dw-status-dot');
    return { row: rect(button), device: rect(device), deviceName: rect(deviceName), dot: rect(dot),
      name: rect(button.querySelector('.dw-option-name')), path: rect(button.querySelector('.dw-option-path')),
      rightInset: parseFloat(css.paddingRight) + parseFloat(css.borderRightWidth) };
  }));
  assert.ok(rows.length > 0, 'the menu exposes actual directory options');
  const detail = JSON.stringify(rows);
  for (const row of rows) {
    for (const part of ['device', 'name', 'path']) {
      const box = row[part];
      assert.ok(box?.width > 0 && box?.height > 0, `all directory row content is visible: ${detail}`);
      assert.ok(box.left >= row.row.left - 1 && box.right <= row.row.right + 1 && box.top >= row.row.top - 1 && box.bottom <= row.row.bottom + 1, `directory content fits inside its row: ${detail}`);
    }
    assert.ok(row.dot.left - row.deviceName.right >= -1 && row.dot.left - row.deviceName.right <= 8, `the device name and status dot stay compact: ${detail}`);
    const index = rows.indexOf(row);
    if (index) assert.ok(row.row.top - rows[index - 1].row.bottom >= 4, `directory option backgrounds have a visible gap between rows: ${detail}`);
    assert.ok(Math.abs(row.device.left - rows[0].device.left) <= 1, `device tags align at the left edge across rows: ${detail}`);
    assert.ok(Math.abs(row.name.centerY - row.device.centerY) <= 1, `device tag and directory name share the first-line center: ${detail}`);
    assert.ok(row.device.right <= row.name.left + 1, `the device tag appears before the directory name: ${detail}`);
    assert.ok(row.path.top >= Math.max(row.device.bottom, row.name.bottom) - 1, `the path occupies a separate second line: ${detail}`);
    assert.ok(Math.abs(row.path.left - row.device.left) <= 1, `the full-width path aligns with the device tag: ${detail}`);
    assert.ok(row.path.right >= row.row.right - row.rightInset - 1 && row.path.width > row.row.width / 2, `the path uses the available row width: ${detail}`);
  }
  return rows;
}

/** Check composer placement and independent workspace/path rendering. */
export async function composerPlacementChecks(browser, origin) {
  for (const deviceScaleFactor of [1, 2]) {
    const page = await browser.newPage({ deviceScaleFactor, viewport: { width: 1000, height: 600 } });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('requestfailed', request => errors.push(`${request.url()}: ${request.failure()?.errorText}`));
    await page.route(`${origin}/composer-placement`, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div id="app" style="width:800px"></div></body></html>' }));
    const unexpected = [];
    await page.route('**/api/**', route => {
      const url = new URL(route.request().url());
      if (!url.pathname.startsWith('/api/')) return route.continue();
      if (url.pathname === '/api/devices/status') return route.fulfill({ json: { devices: [{ device_id: 'layout-fixture-device', status: 'online' }], engine_reachable: true } });
      if (url.pathname === '/api/projects') return route.fulfill({ json: { items: [], total: 0 } });
      if (url.pathname === '/api/git/status') {
        assert.equal(url.searchParams.get('device_id'), 'layout-fixture-device');
        assert.equal(url.searchParams.get('path'), '/fixture/composer/a-very-long-project-directory-for-layout-regression');
        return route.fulfill({ json: { state: 'repo', branch: 'feature/a-very-long-branch-name-for-composer-layout-regression',
          detached: false, commit: '123abcd', upstream: '', ahead: 0, behind: 0, changed: 2, repo_root: '/fixture/composer' } });
      }
      unexpected.push(url.pathname);
      return route.fulfill({ status: 501, json: { code: 'UNEXPECTED_FIXTURE_API' } });
    });
    try {
      await page.goto(`${origin}/composer-placement`);
      await page.evaluate(async () => {
        await Promise.all([import('/src/styles/common.css'), import('/src/styles/theme/light.css'), import('/src/styles/theme/dark.css'), import('/node_modules/element-plus/dist/index.css')]);
        const { createApp, h, reactive } = await import('/node_modules/.vite/deps/vue.js');
        const storeSource = await (await fetch('/src/stores/app.ts')).text();
        const { createPinia } = await import(storeSource.match(/from "([^"]*pinia.js[^"]*)"/)[1]);
        const { installElementPlus: ElementPlus } = await import('/src/elementPlus.ts');
        const { default: ChatInput } = await import('/src/components/chat/ChatInput.vue');
        const { default: ComposerStatusBar } = await import('/src/components/chat/ComposerStatusBar.vue');
        const { default: DeviceWorkspaceBar } = await import('/src/components/chat/DeviceWorkspaceBar.vue');
        const { default: ProjectDirectoryGit } = await import('/src/components/chat/ProjectDirectoryGit.vue');
        const { i18n } = await import('/src/i18n/index.ts');
        const { setLocale } = await import('/src/composables/useLocale.ts');
        setLocale('zh-CN');
        const state = reactive({ placement: 'above', directoryName: undefined, readOnly: false });
        const workspace = { id: 'layout-workspace', device_id: 'layout-fixture-device',
          path: '/fixture/composer/a-very-long-project-directory-for-layout-regression',
          name: 'a-very-long-project-directory-for-layout-regression' };
        const app = createApp({ render: () => [
          h(ProjectDirectoryGit, { directory: workspace, deviceName: '本机', devicePresence: 'online',
            deviceStatus: '在线', primary: true, busy: false }),
          h('section', { id: 'composer-layout' }, [
          state.placement === 'above' ? h(ComposerStatusBar, null, { default: () => [
            h(DeviceWorkspaceBar, { controlledWorkspace: true, readOnly: state.readOnly,
              workspaceBindings: [{ ...workspace, name: state.directoryName ?? workspace.name }], activeWorkspaceId: workspace.id,
              variant: 'entry' }),
          ] }) : null,
          h(ChatInput, { showCommands: false, showDebug: true, large: state.placement === 'above' }),
          ]),
        ] });
        app.use(createPinia()).use(i18n).use(ElementPlus).mount('#app');
        window.__composerPlacementApp = app;
        window.__composerPlacementState = state;
      });
      const branch = page.locator('.directory-head');
      await branch.waitFor({ state: 'visible' });
      assert.equal(await branch.innerText(), 'feature/a-very-long-branch-name-for-composer-layout-regression');
      const composer = page.locator('#composer-layout');
      for (const placement of ['above', 'none']) {
        await page.evaluate(placement => { window.__composerPlacementState.placement = placement; }, placement);
        for (const dark of [false, true]) for (const fontSize of [15, 16, 17, 19, 20, 21, 24]) for (const width of [800, 560, 380, 320, 240]) {
          await page.evaluate(({ dark, fontSize, width }) => {
            document.documentElement.classList.toggle('dark', dark);
            document.documentElement.style.fontSize = `${fontSize}px`;
            document.querySelector('#app').style.width = `${width}px`;
          }, { dark, fontSize, width });
          const facts = await composerStatusPlacementChecks(composer, placement, { workspace: placement === 'above' });
          if (placement === 'above') {
            assert.equal(facts.directory, 'a-very-long-project-directory-for-layout-regression');
            assert.equal(await composer.locator('.git-chip').count(), 0, 'Git belongs to the project directory, not the composer');
            assert.ok(await branch.evaluate(label => label.scrollWidth <= label.clientWidth + 1 ||
              getComputedStyle(label).textOverflow === 'ellipsis'), 'long branches elide in the directory row');
          }
        }
      }
      await page.evaluate(() => { window.__composerPlacementState.placement = 'above'; });
      const workspaceGlyphs = [];
      for (const dark of [false, true]) for (const fontSize of [16, 20, 24]) {
        for (const readOnly of [false, true]) for (const directoryName of ['产品', 'Projects']) {
          await page.evaluate(({ dark, fontSize, readOnly, directoryName }) => {
            document.documentElement.classList.toggle('dark', dark);
            document.documentElement.style.fontSize = `${fontSize}px`;
            document.querySelector('#app').style.width = '800px';
            Object.assign(window.__composerPlacementState, { readOnly, directoryName });
          }, { dark, fontSize, readOnly, directoryName });
          const delta = await composer.locator('.dw-directory-chip').evaluate(chip => {
            const label = chip.querySelector('.dw-chip-label'), svg = chip.querySelector('svg');
            const probe = document.createElement('span');
            probe.style = 'display:inline-block;width:0;height:0;vertical-align:baseline';
            label.append(probe);
            const baseline = probe.getBoundingClientRect().top;
            probe.remove();
            const css = getComputedStyle(label);
            const context = document.createElement('canvas').getContext('2d');
            context.font = `${css.fontWeight} ${css.fontSize} ${css.fontFamily}`;
            const ink = context.measureText(label.textContent);
            const textCenter = baseline + (ink.actualBoundingBoxDescent - ink.actualBoundingBoxAscent) / 2;
            const rect = svg.getBoundingClientRect(), bbox = svg.getBBox(), view = svg.viewBox.baseVal;
            return rect.y + (bbox.y + bbox.height / 2 - view.y) * rect.height / view.height - textCenter;
          });
          workspaceGlyphs.push({ deviceScaleFactor, dark, fontSize, readOnly, directoryName, delta });
        }
      }
      assert.deepEqual(workspaceGlyphs.filter(({ delta }) => Math.abs(delta) > 1), [], 'workspace icon and label ink centers align');
      // The shared path renderer clips only visual prefixes and preserves exact text/copy semantics.
      const paths = [
        '/Users/developer/a-very-long-parent-directory/another-long-parent/client-repository-tail',
        'C:\\Users\\Developer\\a-very-long-parent-directory\\another-long-parent\\client-repository-tail',
        '/工作区/非常长的父目录名称用于路径展示回归/另一个很长的父目录/客户端仓库末级目录',
      ];
      await page.evaluate(async paths => {
        const { createApp, h } = await import('/node_modules/.vite/deps/vue.js');
        const { default: TailPath } = await import('/src/components/common/TailPath.vue');
        const host = document.createElement('div');
        host.id = 'tail-path-fixture';
        host.style = 'display:flex;flex-direction:column;gap:8px;padding:16px;font-family:system-ui';
        document.body.append(host);
        const app = createApp({ render: () => h('div', paths.flatMap(path => [120, 240].map(width =>
          h(TailPath, { path, style: `width:${width}px`, 'data-testid': 'tail-path', 'data-width': width })))) });
        app.mount(host);
        window.__tailPathFixture = { app, host };
      }, paths);
      try {
        for (const dark of [false, true]) {
          await page.evaluate(dark => {
            document.documentElement.classList.toggle('dark', dark);
            document.documentElement.style.fontSize = '16px';
          }, dark);
          const facts = await page.getByTestId('tail-path').evaluateAll(elements => elements.map(root => {
            const text = root.querySelector('.tail-path-text'), node = text.firstChild;
            const rect = element => { const r = element.getBoundingClientRect(); return { left: r.left, right: r.right, width: r.width }; };
            const range = document.createRange();
            range.setStart(node, 0); range.setEnd(node, 1);
            const first = rect(range);
            range.setStart(node, node.textContent.length - 1); range.setEnd(node, node.textContent.length);
            const last = rect(range);
            range.selectNodeContents(root);
            const selection = getSelection();
            selection.removeAllRanges(); selection.addRange(range);
            const copied = selection.toString();
            selection.removeAllRanges();
            const firstText = document.createRange();
            firstText.setStart(node, 0); firstText.setEnd(node, 1);
            const nextText = document.createRange();
            nextText.setStart(node, 1); nextText.setEnd(node, 2);
            return { width: Number(root.dataset.width), root: rect(root), first, last,
              text: root.textContent, title: root.title, copied, innerDirection: getComputedStyle(text).direction,
              outerDirection: getComputedStyle(root).direction, isolate: getComputedStyle(text).unicodeBidi,
              logicalOrder: nextText.getBoundingClientRect().left >= firstText.getBoundingClientRect().left };
          }));
          assert.equal(facts.length, paths.length * 2);
          for (const [index, fact] of facts.entries()) {
            const expected = paths[Math.floor(index / 2)], detail = JSON.stringify({ dark, deviceScaleFactor, fact });
            assert.equal(fact.text, expected, detail);
            assert.equal(fact.title, expected, detail);
            assert.equal(fact.copied, expected, 'selecting/copying keeps the entire original path');
            assert.equal(fact.innerDirection, 'ltr', detail);
            assert.equal(fact.outerDirection, 'rtl', detail);
            assert.equal(fact.isolate, 'isolate', detail);
            assert.equal(fact.logicalOrder, true, 'characters retain their original left-to-right order');
            assert.ok(Math.abs(fact.root.width - fact.width) <= 1, detail);
            assert.ok(fact.first.right <= fact.root.left + 1, `the oversized path prefix is clipped: ${detail}`);
            assert.ok(fact.last.left >= fact.root.left - 1 && fact.last.right <= fact.root.right + 1, `the path's final character remains visible: ${detail}`);
          }
        }
        console.log(`PASS real TailPath at DPR ${deviceScaleFactor}: POSIX/Windows/Unicode, 120/240px, light/dark, visible tail, clipped prefix, original title/DOM/selection text and character order`);
      } finally {
        await page.evaluate(() => { window.__tailPathFixture.app.unmount(); window.__tailPathFixture.host.remove(); });
      }
      assert.deepEqual(unexpected, [], 'the layout fixture owns all business API traffic');
      assert.deepEqual(errors, []);
      console.log(`PASS composer placement and workspace glyph alignment at DPR ${deviceScaleFactor}, light/dark, all product font presets and 100/125/150% font sizes; home configuration above and conversation without metadata at 800/560/380/320/240px without overflow`);
    } catch (error) {
      error.message += `\nBrowser errors: ${JSON.stringify(errors)}`;
      throw error;
    } finally {
      await page.evaluate(() => window.__composerPlacementApp?.unmount());
      await page.close();
    }
  }
}

/** Actual entry components, including icon ink and numeric cap alignment. */
export async function composerEntryAlignmentChecks(page) {
  await page.evaluate(async () => {
    await import('/src/styles/tokens.css');
    await import('/src/styles/theme/light.css');
    const { createApp, h } = await import('/node_modules/.vite/deps/vue.js');
    const { default: SubagentEntry } = await import('/src/components/chat/SubagentEntryChip.vue');
    const { default: Tasks } = await import('/src/components/chat/TaskStepList.vue');
    const { default: Processes } = await import('/src/components/chat/ActiveProcessList.vue');
    const host = document.createElement('div');
    host.id = 'entry-alignment-fixture';
    host.style = 'display:flex;gap:12px;padding:30px;font-family:system-ui';
    document.body.append(host);
    const app = createApp({ render: () => h('div', { style: 'display:flex;align-items:center;gap:12px' }, [
      h(SubagentEntry, { subagents: [{ agent_id: 'child' }] }),
      h(Tasks, { tasks: Array.from({length: 12}, (_, i) => ({ id: String(i), subject: 'task', state: i < 3 ? 'completed' : 'pending' })), open: false }),
      h(Processes, { processes: Array.from({length: 12}, (_, i) => ({ process_id: String(i) })) }),
    ]) });
    app.use((await import('/src/i18n/index.ts')).i18n);
    app.mount(host);
    window.__entryAlignment = { app, host };
  });
  try {
    const results = [];
    const trimsText = await page.evaluate(() => CSS.supports('text-box-trim', 'trim-both'));
    for (const scale of [1, 1.25, 1.5]) {
      await page.evaluate(scale => document.documentElement.style.fontSize = `${16 * scale}px`, scale);
      const geometry = await page.locator('#entry-alignment-fixture .composer-entry-trigger').evaluateAll(entries => entries.map(entry => {
        const icon = entry.querySelector('.composer-entry-icon');
        const count = entry.querySelector('.composer-entry-count');
        const i = icon.getBoundingClientRect(), c = count.getBoundingClientRect();
        const label = getComputedStyle(count);
        return { icon: {y: i.y, height: i.height}, count: {y: c.y, height: c.height}, lineHeight: label.lineHeight,
          delta: (i.y + i.height / 2) - (c.y + c.height / 2), height: entry.getBoundingClientRect().height };
      }));
      results.push({ scale, geometry });
    }
    for (const { geometry } of results) {
      assert.equal(geometry.length, 3);
      for (const item of geometry) {
        assert.ok(Math.abs(item.delta) <= 0.5, 'icon and numeric text centers align');
        if (trimsText) assert.ok(item.count.height < parseFloat(item.lineHeight), 'numbers center their cap-height ink instead of the full line box');
      }
      assert.ok(Math.max(...geometry.map(item => item.count.height)) - Math.min(...geometry.map(item => item.count.height)) <= 0.5, 'plain counts and task fractions share text geometry');
      assert.ok(Math.max(...geometry.map(item => item.height)) - Math.min(...geometry.map(item => item.height)) <= 0.5);
    }
    console.log('PASS composer entry icon/count cap alignment at default, 125% and 150% font sizes');
  } finally {
    await page.evaluate(() => { window.__entryAlignment.app.unmount(); window.__entryAlignment.host.remove(); document.documentElement.style.removeProperty('font-size'); });
  }
}
