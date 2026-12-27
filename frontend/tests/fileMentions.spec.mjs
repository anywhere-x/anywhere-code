import { test } from "@playwright/test";
import assert from 'node:assert/strict';
test.use({"locale":"zh-CN","viewport":{"width":900,"height":760}});
test("fileMentions", async ({ page }) => {
  const origin = test.info().project.use.baseURL;
  try {
    const requests = [], errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('requestfailed', request => console.error('request failed', request.url(), request.failure()));
    page.on('response', response => {
      if (response.status() >= 400) console.error('HTTP error', response.status(), response.url());
    });
    page.on('console', message => {
      if (message.type() === 'error') console.error('browser console', message.text());
    });
    await page.route(`${origin}/file-mention-fixture`, route => route.fulfill({ contentType: 'text/html', body: '<html><body><div id="root"></div><button id="outside">Outside</button></body></html>' }));
    await page.route('**/api/**', async route => {
      const url = new URL(route.request().url());
      if (!url.pathname.startsWith('/api/')) return route.continue();
      if (url.pathname !== '/api/files/search') return route.fulfill({ json: { items: [] } });
      const input = route.request().postDataJSON(); requests.push(input);
      if (input.query === 'slow') await new Promise(resolve => setTimeout(resolve, 450));
      if (input.query === 'error' && !globalThis.mentionRetried) {
        globalThis.mentionRetried = true;
        return route.fulfill({ status: 503, json: { error: 'fixture device offline', code: 'DEVICE_UNAVAILABLE', retryable: true } });
      }
      const names = input.query === 'empty' ? [] : input.query === 'many' ? Array.from({ length: 40 }, (_, i) => i === 1 ? '很长的目录名称-'.repeat(12) : `file-${i}.ts`) : ['src', '中文 (draft).ts'];
      const items = names.map((name, i) => ({ name, path: `${input.workspace}/${name}`, relativePath: input.query === 'many' ? `packages/deeply/nested/project/${name}` : name, type: i === 0 && name === 'src' ? 'directory' : 'file' }));
      return route.fulfill({ json: { items, incomplete: input.query === 'partial', errors: [] } });
    });
    await page.goto(`${origin}/file-mention-fixture`);
    await page.evaluate(async () => {
      await import('/src/styles/tokens.css'); await import('/src/styles/common.css'); await import('/src/styles/theme/light.css'); await import('/src/styles/theme/dark.css');
      const { createApp, h, ref } = await import('/node_modules/.vite/deps/vue.js');
      const { default: ChatEditor } = await import('/src/components/chat/ChatEditor.vue');
      const text = ref(''), workspace = ref('/work'), device = ref('remote'), session = ref('one'), disabled = ref(false), sends = ref(0), editorComponent = ref();
      const app = createApp({ setup: () => () => h('div', { class: 'chat-input-shell', style: 'margin:300px 12px 0;width:calc(100% - 24px)' }, h(ChatEditor, {
        ref: editorComponent, modelValue: text.value, 'onUpdate:modelValue': value => { text.value = value; }, currentWorkspace: workspace.value, currentDeviceId: device.value,
        currentSessionId: session.value, disabled: disabled.value, onSend: () => sends.value++,
      })) });
      app.use((await import('/src/i18n/index.ts')).i18n); app.mount('#root');
      window.mentionFixture = { app, text, workspace, device, session, disabled, sends, editorComponent };
    });
    const editor = page.locator('.cm-content'), panel = page.getByRole('dialog', { name: '引用文件或文件夹' });
    const categories = page.getByRole('dialog', { name: '添加', exact: true });
    const setText = async text => { await page.evaluate(value => { window.mentionFixture.text.value = value; }, text); await editor.click(); await page.keyboard.press('ControlOrMeta+End'); };
    const openFiles = async (activation = 'Enter') => {
      const count = requests.length;
      await page.keyboard.type('@'); await categories.getByRole('option', { name: '文件和文件夹', exact: true }).waitFor();
      assert.equal(requests.length, count, 'the category menu does not read the filesystem');
      assert.equal(await categories.getByRole('button', { name: '关闭', exact: true }).count(), 0);
      if (activation === 'click') await categories.getByRole('option', { name: '文件和文件夹', exact: true }).click();
      else await page.keyboard.press(activation);
      await panel.waitFor();
      assert.equal(await editor.evaluate(element => document.activeElement === element), true);
    };
    await setText('restored @'); assert.equal(await categories.count(), 0); assert.equal(await panel.count(), 0);
    await setText(''); await page.keyboard.type('@'); await categories.waitFor(); await page.keyboard.press('Escape'); assert.equal(await categories.count(), 0);
    await setText(''); await page.keyboard.type('@'); await categories.waitFor(); await page.locator('#outside').click(); assert.equal(await categories.count(), 0);
    await setText(''); await openFiles(); await page.getByRole('option', { name: 'src', exact: true }).waitFor();
    assert.equal(await page.getByRole('option', { name: 'src', exact: true }).locator('.mention-path').innerText(), 'work', 'root entries show the workspace instead of repeating the name');
    await page.keyboard.press('ArrowUp');
    assert.equal(await page.getByRole('option', { name: '中文 (draft).ts', exact: true }).getAttribute('aria-selected'), 'true');
    await page.keyboard.press('ArrowDown');
    assert.equal(await page.getByRole('option', { name: 'src', exact: true }).getAttribute('aria-selected'), 'true');
    await page.keyboard.press('ArrowDown'); await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => window.mentionFixture.text.value), '[中文 (draft).ts](file://remote/work/%E4%B8%AD%E6%96%87%20%28draft%29.ts)');
    await page.keyboard.press('ControlOrMeta+z'); assert.equal(await page.evaluate(() => window.mentionFixture.text.value), '@');
    await page.keyboard.press('Escape'); assert.equal(await categories.count(), 0); assert.equal(await panel.count(), 0);
    await page.keyboard.press('ArrowLeft'); await page.keyboard.press('ArrowRight'); assert.equal(await panel.count(), 0); assert.equal(await categories.count(), 0);
    await page.keyboard.type('s'); await page.getByRole('option', { name: 'src', exact: true }).waitFor();
    await page.keyboard.press('Tab'); assert.equal(await page.evaluate(() => window.mentionFixture.text.value), '[src](file://remote/work/src/)');
    await setText(''); await openFiles('Tab'); await page.getByRole('option', { name: 'src', exact: true }).waitFor();
    await page.evaluate(() => window.mentionFixture.editorComponent.value.clear());
    assert.equal(await page.evaluate(() => window.mentionFixture.text.value), ''); assert.equal(await panel.count(), 0);
    await page.keyboard.press('ControlOrMeta+z'); assert.equal(await page.evaluate(() => window.mentionFixture.text.value), '@');
    await categories.getByRole('option', { name: '文件和文件夹', exact: true }).waitFor();
    await setText('external @restored'); assert.equal(await panel.count(), 0); assert.equal(await categories.count(), 0);
    await setText('');
    await editor.evaluate(element => element.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '' })));
    await editor.evaluate(element => element.dispatchEvent(new CompositionEvent('compositionupdate', { bubbles: true, data: '@中' })));
    await page.keyboard.insertText('@中'); assert.equal(await panel.count(), 0); assert.equal(await categories.count(), 0);
    await editor.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 229, isComposing: true });
    assert.equal(await page.evaluate(() => window.mentionFixture.sends.value), 0);
    await editor.evaluate(element => element.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '@中' })));
    await page.getByRole('option', { name: 'src', exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.mentionFixture.text.value), '@中');
    await setText('before  after'); await page.keyboard.press('ControlOrMeta+Home'); for (let i = 0; i < 7; i++) await page.keyboard.press('ArrowRight');
    await page.keyboard.type('@src'); await page.getByRole('option', { name: 'src', exact: true }).click();
    assert.equal(await page.evaluate(() => window.mentionFixture.text.value), 'before [src](file://remote/work/src/) after');
    for (const literal of ['user@example.com', '`@src`', '```ts\n@src\n```', '@skill[name @src]']) {
      await setText(''); await page.keyboard.insertText(literal); assert.equal(await panel.count(), 0, literal); assert.equal(await categories.count(), 0, literal);
    }
    await setText(''); await page.keyboard.type('@empty'); await panel.getByText('没有匹配的文件或文件夹').waitFor(); await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => window.mentionFixture.sends.value), 0);
    await page.keyboard.press('Tab'); assert.equal(await panel.count(), 0); assert.equal(await page.evaluate(() => window.mentionFixture.text.value), '@empty');
    for (const activation of ['Enter', 'Space']) {
      globalThis.mentionRetried = false;
      await setText(''); await page.keyboard.type('@error'); await panel.getByText('fixture device offline').waitFor(); await page.keyboard.press('Enter');
      assert.equal(await page.evaluate(() => window.mentionFixture.sends.value), 0);
      assert.equal(await panel.getByRole('button', { name: '关闭', exact: true }).count(), 0);
      await page.keyboard.press('Tab');
      assert.equal(await panel.getByRole('button', { name: '重试' }).evaluate(element => document.activeElement === element), true);
      await page.keyboard.press(activation);
      assert.equal(await editor.evaluate(element => document.activeElement === element), true, 'keyboard retry restores editor focus before the button disappears');
      await page.getByRole('option', { name: 'src', exact: true }).waitFor();
      await page.keyboard.press('Escape'); assert.equal(await panel.count(), 0);
      assert.equal(await editor.evaluate(element => document.activeElement === element), true);
    }
    globalThis.mentionRetried = false;
    await setText(''); await page.keyboard.type('@error'); await panel.getByRole('button', { name: '重试' }).waitFor();
    await page.keyboard.press('Tab'); await page.keyboard.press('Escape');
    assert.equal(await panel.count(), 0); assert.equal(await editor.evaluate(element => document.activeElement === element), true);
    await page.keyboard.type('s'); await page.getByRole('option', { name: 'src', exact: true }).waitFor();
    await page.keyboard.press('Shift+Enter'); assert.equal(await panel.count(), 0);
    await setText(''); await page.keyboard.type('@slow'); await page.waitForTimeout(160); await page.keyboard.press('Enter');
    assert.equal(await page.evaluate(() => window.mentionFixture.sends.value), 0);
    assert.equal(await page.evaluate(() => window.mentionFixture.text.value), '@slow');
    await page.evaluate(() => { window.mentionFixture.session.value = 'two'; });
    await page.waitForTimeout(500); assert.equal(await panel.count(), 0);
    const count = requests.length; await page.evaluate(() => { window.mentionFixture.workspace.value = ''; });
    await setText(''); await openFiles('click'); await panel.getByText('请先选择带工作目录的项目，或开始对话后再引用文件').waitFor(); assert.equal(requests.length, count);
    await page.keyboard.press('Enter'); assert.equal(await page.evaluate(() => window.mentionFixture.sends.value), 0);
    await page.locator('#outside').click(); assert.equal(await panel.count(), 0);
    await page.evaluate(() => { window.mentionFixture.workspace.value = '/work'; });
    await setText(''); await page.keyboard.type('@many'); await page.getByRole('option', { name: 'packages/deeply/nested/project/file-39.ts', exact: true }).waitFor();
    assert.equal(await page.getByRole('option', { name: 'packages/deeply/nested/project/file-39.ts', exact: true }).locator('.mention-path').innerText(), 'work/packages/deeply/nested/project');
    for (const width of [360, 900]) {
      await page.setViewportSize({ width, height: 760 });
      for (const theme of ['light', 'dark']) {
        await page.evaluate(value => { document.documentElement.setAttribute('data-theme', value); }, theme);
        await page.waitForTimeout(50); const bounds = await panel.boundingBox();
        assert.ok(bounds && bounds.x >= 0 && bounds.x + bounds.width <= width + 1 && bounds.y >= 0 && bounds.y + bounds.height <= 761);
        const rows = await panel.getByRole('option').evaluateAll(elements => elements.map(element => {
          const name = element.querySelector('.mention-name'), path = element.querySelector('.mention-path');
          const n = name.getBoundingClientRect(), p = path.getBoundingClientRect();
          return { nameTop: n.top, pathTop: p.top, nameRight: n.right, pathLeft: p.left, pathWidth: p.width, overflow: element.scrollWidth > element.clientWidth, nameColor: getComputedStyle(name).color, pathColor: getComputedStyle(path).color };
        }));
        for (const row of rows) {
          assert.ok(Math.abs(row.nameTop - row.pathTop) < 1, 'name and path stay on one line');
          assert.ok(row.pathLeft >= row.nameRight && row.pathWidth > 0, 'path remains to the right, including long names');
          assert.equal(row.overflow, false); assert.notEqual(row.nameColor, row.pathColor, 'paths use secondary colour');
        }
      }
    }
    await editor.click(); await page.keyboard.press('End'); for (let i = 0; i < 39; i++) await page.keyboard.press('ArrowDown');
    await page.waitForFunction(() => {
      const row = document.querySelector('.file-mention-panel [role="option"][aria-selected="true"]');
      const list = document.querySelector('.file-mention-panel .mention-body');
      if (!row || !list) return false;
      const item = row.getBoundingClientRect(), viewport = list.getBoundingClientRect();
      return item.top >= viewport.top - 1 && item.bottom <= viewport.bottom + 1;
    });
    assert.equal(await page.locator('[role="option"][aria-selected="true"]').getAttribute('aria-label'), 'packages/deeply/nested/project/file-39.ts');
    await page.keyboard.press('Escape');
    for (const top of [12, 300]) {
      await page.locator('.chat-input-shell').evaluate((element, value) => { element.style.marginTop = `${value}px`; }, top);
      await setText(''); await page.keyboard.type('@many'); await panel.waitFor();
      await page.waitForFunction(expectBelow => {
        const panel = document.querySelector('.file-mention-panel')?.getBoundingClientRect();
        const editor = document.querySelector('.chat-editor')?.getBoundingClientRect();
        return panel && editor && (expectBelow ? panel.top >= editor.bottom : panel.bottom <= editor.top);
      }, top === 12);
      await page.keyboard.press('Escape');
    }
    await setText(''); await page.keyboard.type('/'); await page.locator('.slash-panel').waitFor();
    await page.keyboard.press('Escape'); assert.equal(await page.locator('.slash-panel').count(), 0);
    for (const method of ['paste', 'drop']) {
      await setText('');
      await editor.evaluate(async (element, method) => {
        const { encodeFileHtml, setDragData } = await import('/src/utils/fileClipboard.ts');
        const data = { deviceId: 'remote', path: '/work/from-tree.ts', name: 'from-tree.ts', type: 'file' };
        const transfer = new DataTransfer();
        if (method === 'paste') {
          transfer.setData('text/html', encodeFileHtml(data));
          element.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData: transfer }));
        } else {
          setDragData(transfer, data);
          element.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: transfer }));
        }
      }, method);
      assert.equal(await page.evaluate(() => window.mentionFixture.text.value), '[from-tree.ts](file://remote/work/from-tree.ts)', method);
      assert.equal(await editor.locator('.cm-chip--file').count(), 1, method);
    }
    assert.deepEqual(errors, []); console.log('file mention browser checks passed: category keyboard/click, no eager search, single-line name/path, keyboard, IME, retry, context isolation, light/dark narrow geometry, above/below placement, scrolling, slash, paste and drop');
  } finally {
    delete globalThis.mentionRetried;
  }
});
