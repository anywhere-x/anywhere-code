// Real card renderers with isolated display facts; verify theme-relative emphasis, not hardcoded colours.
import assert from 'node:assert/strict';
import { exerciseSubagentStatusbarLayout } from './subagentStatusbarLayoutChecks.browser.mjs';
import { createRequire } from 'node:module';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright');
const origin = process.env.CHAT_TEST_URL || 'http://127.0.0.1:9002';
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage({ viewport: { width: 1100, height: 1400 } });
  const errors = [], unexpected = []; page.on('pageerror', e => errors.push(e.message));
  await page.route('**/api/**', route => {
    const request = route.request(), url = new URL(request.url());
    if (!url.pathname.startsWith('/api/')) return route.continue();
    // Dispatch cards read the definition catalog even when all displayed child identities are fixture-owned.
    if (request.method() === 'GET' && url.pathname === '/api/subagents') return route.fulfill({ json: { items: [] } });
    unexpected.push(`${request.method()} ${url.pathname}`);
    return route.fulfill({ status: 501, json: { code: 'UNEXPECTED_FIXTURE_API' } });
  });
  await page.route(`${origin}/card-colour-contract`, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body><div id="app"></div><main style="width:850px"></main></body></html>' }));
  await page.goto(`${origin}/card-colour-contract`);
  await page.evaluate(async () => {
    await Promise.all([import('/src/styles/common.css'), import('/src/styles/theme/light.css'), import('/src/styles/theme/dark.css'), import('/src/components/chat/MessageTimeline.css')]);
    const source = await (await fetch('/src/main.ts')).text();
    const { createApp, shallowRef } = await import(source.match(/from "([^"]*deps\/vue.js[^"]*)"/)[1]);
    const { createPinia } = await import(source.match(/from "([^"]*deps\/pinia.js[^"]*)"/)[1]);
    const rendererSource = await (await fetch('/src/view/renderers.ts')).text();
    const { setAppContext, setRenderPinia, renderVueComponent } = await import(rendererSource.match(/from "([^"]*vueRender.ts[^"]*)"/)[1]);
    const { renderContentItem } = await import('/src/view/renderers.ts');
    const app = createApp({ render: () => null }); const pinia = createPinia(); app.use(pinia);
    app.use((await import('/src/i18n/index.ts')).i18n); app.config.globalProperties.$t = (await import('/src/composables/useLocale.ts')).t;
    app.directive('scan', (await import('/src/directives/scan.ts')).vScan);
    app.mount('#app'); setAppContext(app._context); setRenderPinia(pinia);
    const tool = (key, name, args, extra = {}) => ({ key, kind: 'toolCall', rev: 1, name, callId: key, arguments: args, status: 'completed', result: 'done', terminal: true, ...extra });
    const nodes = [
      tool('read', 'Read', { path: '/tmp/colour.txt' }),
      tool('write', 'Write', { path: '/tmp/colour.txt', content: 'hello' }),
      tool('edit', 'Edit', { path: '/tmp/colour.txt', old_text: 'a', new_text: 'b' }),
      tool('bash', 'Bash', { command: 'pwd', intent: '检查当前目录' }),
      tool('generic', 'CustomTool', { title: '工具摘要' }),
      tool('processes', 'ShellTaskList', {}),
      tool('dispatch', 'DispatchSubagent', { name: 'child-reviewer', task: '检查卡片配色', task_title: '配色检查' }),
      tool('wait', 'WaitMailbox', { wait_for: '等待检查', timeout_ms: 60000 }, { status: 'dispatched', terminal: false }),
      tool('report', 'SendParentMessage', { title: '配色报告', message: '检查完成' }),
      { key: 'think', kind: 'thinking', rev: 1, text: '正在检查颜色层级', streaming: true },
      { key: 'inbox', kind: 'notice', rev: 1, noticeKind: 'inbox.subagent_message', sourceAgentId: 'child-reviewer', title: '收到配色检查结果', detail: '检查完成' },
      { key: 'inbox-final', kind: 'notice', rev: 1, noticeKind: 'inbox.subagent_result', sourceAgentId: 'child-reviewer', title: '最终检查结果', detail: '检查完成' },
      { key: 'inbox-process', kind: 'notice', rev: 1, noticeKind: 'inbox.background_process', title: '命令已结束', detail: 'done' },
      { key: 'compact', kind: 'notice', rev: 1, noticeKind: 'compaction', outcome: 'completed', trigger: 'manual', summary: '摘要内容' },
      tool('failed', 'Bash', { command: 'false' }, { status: 'failed', isError: true, result: '命令失败' }),
      tool('blocked', 'Write', { path: '/tmp/blocked.txt', content: 'hello' }, { status: 'awaitingApproval', terminal: false }),
    ];
    const disposers = [];
    const subagents = shallowRef([]);
    window.__setSubagents = rows => { subagents.value = rows; };
    for (const item of nodes) { const host = document.createElement('section'); host.id = item.key; document.querySelector('main').append(host); const dispose = renderContentItem(item, host, { sessionId: 'colour-fixture', subagents }); if (dispose) disposers.push(dispose); }
    const { default: Group } = await import('/src/components/chat/ExplorationGroup.vue');
    const group = document.createElement('section'); group.id = 'work'; document.querySelector('main').append(group);
    disposers.push(renderVueComponent(Group, { collapsible: true, expanded: false, counts: [{ label: '工具调用', count: 2 }] }, group));
    window.__colourDispose = () => { disposers.forEach(dispose => dispose()); app.unmount(); };
  });
  await page.locator('#think .think-preview').waitFor();
  await page.evaluate(async () => (await import('/src/composables/useLocale.ts')).setLocale('zh-CN'));
  assert.equal(await page.locator('#inbox .inbox-msg-lead').textContent(), '中途汇报');
  assert.equal(await page.locator('#inbox-final .inbox-msg-lead').textContent(), '最终答复');
  assert.equal(await page.locator('#inbox-process .inbox-msg-lead').textContent(), '进程通知');
  assert.deepEqual(await page.locator('.inbox-msg-sender').allTextContents(), ['child-reviewer', 'child-reviewer'], 'unresolved senders retain their actual identity instead of disappearing');
  await page.evaluate(() => window.__setSubagents([{ agentId: 'child-reviewer', label: '审查者', name: 'code-reviewer', status: 'completed' }]));
  await page.locator('#inbox .inbox-msg-sender').getByText('审查者', { exact: true }).waitFor();
  assert.equal(await page.locator('#inbox-final .inbox-msg-sender').textContent(), '审查者');
  assert.match(await page.locator('#inbox-final button').getAttribute('aria-label'), /最终答复.*审查者/);
  await page.locator('#inbox-final button').click();
  await page.locator('#inbox-final .inbox-msg-body').waitFor();
  await page.evaluate(() => window.__setSubagents([{ agentId: 'child-reviewer', label: '复核者', status: 'completed' }]));
  await page.locator('#inbox-final .inbox-msg-sender').getByText('复核者', { exact: true }).waitFor();
  assert.equal(await page.locator('#inbox-final button').getAttribute('aria-expanded'), 'true');
  await page.evaluate(() => window.__setSubagents([{ agentId: 'other-agent', label: '别的代理' }]));
  assert.deepEqual(await page.locator('.inbox-msg-sender').allTextContents(), ['child-reviewer', 'child-reviewer'], 'a different agent cannot replace the historical sender identity');
  const pairs = [
    ['read', '.tool-row-name', '.tool-path-name'],
    ['write', '.file-operation-label', '.file-path'],
    ['edit', '.file-operation-label', '.file-path'],
    ['bash', '.shell-action-label', '.shell-command-preview'],
    ['generic', '.tool-row-state', '.tool-row-name'],
    ['dispatch', '.dispatch-row-agent-name', '.dispatch-row-task'],
    ['think', '.think-label', '.think-preview'],
    ['inbox', '.inbox-msg-lead', '.inbox-msg-name'],
    ['work', '.exploration-action', '.exploration-summary'],
  ];
  const actionIcons = [
    ['read', '.tool-row-tool-icon', '.tool-row-name'],
    ['write', '.file-operation-icon', '.file-operation-label'],
    ['edit', '.file-operation-icon', '.file-operation-label'],
    ['bash', '.shell-icon', '.shell-action-label'],
    ['generic', '.tool-row-tool-icon', '.tool-row-state'],
    ['processes', '.tool-row-tool-icon', '.tool-row-name'],
    ['wait', '.wait-hourglass', '.tool-row-name'],
    ['think', '.think-icon', '.think-label'],
    ['inbox-process', '.inbox-msg-icon', '.inbox-msg-lead'],
    ['compact', '.compaction-icon', '.compaction-lead'],
    ['work', '.exploration-icon', '.exploration-action'],
  ];
  // The theme's medium weight, read once the way the colour tokens are read below: the name slot is asserted against
  // this value, so a theme that redefines "medium" keeps the test true without an edit here.
  const medium = await page.evaluate(() => {
    const probe = document.createElement('span'); probe.style.fontWeight = 'var(--font-weight-medium)'; document.body.append(probe);
    const weight = getComputedStyle(probe).fontWeight; probe.remove(); return weight;
  });
  assert.match(medium, /^\d+$/, `the theme declares --font-weight-medium as a number, got "${medium}"`);
  for (const dark of [false, true]) {
    await page.evaluate(dark => document.documentElement.classList.toggle('dark', dark), dark);
    for (const [id, left, right] of pairs) {
      await page.locator(`#${id}`).hover();
      const result = await page.locator(`#${id}`).evaluate((host, { left, right }) => {
        const a = host.querySelector(left), b = host.querySelector(right); if (!a || !b) return { missing: [!!a, !!b], html: host.innerHTML };
        const luminance = colour => { const c = colour.match(/[\d.]+/g).slice(0, 3).map(Number).map(v => { v /= 255; return v <= .04045 ? v / 12.92 : ((v + .055) / 1.055) ** 2.4; }); return c[0] * .2126 + c[1] * .7152 + c[2] * .0722; };
        const probe = document.createElement('span'); probe.style.color = 'var(--color-bg-primary)'; document.body.append(probe); const bg = luminance(getComputedStyle(probe).color); probe.remove();
        const contrast = el => { const l = luminance(getComputedStyle(el).color); return (Math.max(l, bg) + .05) / (Math.min(l, bg) + .05); };
        return { left: contrast(a), right: contrast(b), opacity: getComputedStyle(a).opacity, leftColour: getComputedStyle(a).color, rightColour: getComputedStyle(b).color };
      }, { left, right });
      assert.ok(!result.missing, `${id}: ${JSON.stringify(result)}`);
      assert.ok(result.left > result.right, `${dark ? 'dark' : 'light'} ${id}: ${JSON.stringify(result)}`);
      assert.equal(result.opacity, '1', `${id}: action must not be faded below its summary`);
    }
    for (const [id, icon, label] of actionIcons) {
      for (const hovered of [false, true]) {
        if (hovered) await page.locator(`#${id}`).hover();
        else await page.mouse.move(1090, 1390);
        const host = page.locator(`#${id}`);
        assert.equal(await host.locator(icon).count(), 1, `${id}: expected one current action icon (${icon})`);
        assert.equal(await host.locator(label).count(), 1, `${id}: expected one current action label (${label})`);
        const tones = await host.evaluate((host, { icon, label }) => {
          const effectiveOpacity = el => { let opacity = 1; for (; el; el = el.parentElement) opacity *= Number(getComputedStyle(el).opacity); return opacity; };
          const a = host.querySelector(icon), b = host.querySelector(label);
          return { icon: getComputedStyle(a).color, label: getComputedStyle(b).color, iconOpacity: effectiveOpacity(a), labelOpacity: effectiveOpacity(b) };
        }, { icon, label });
        assert.equal(tones.icon, tones.label, `${dark ? 'dark' : 'light'} ${id} icon must share action colour (hover=${hovered})`);
        assert.ok(tones.iconOpacity >= tones.labelOpacity - .001, `${id}: ${JSON.stringify(tones)}`);
      }
    }
    for (const [fontSize, size] of [['', 14], ['125%', 17.5]]) {
      await page.evaluate(fontSize => { document.documentElement.style.fontSize = fontSize; }, fontSize);
      const waitIcon = await page.locator('#wait .wait-hourglass').evaluate(svg => {
        const { width, height } = svg.getBoundingClientRect();
        const strokes = [...svg.querySelectorAll('path')].flatMap(path => {
          const { stroke, strokeOpacity, strokeWidth } = getComputedStyle(path);
          if (stroke === 'none') return [];
          let opacity = Number(strokeOpacity);
          for (let element = path; element !== svg.parentElement; element = element.parentElement) {
            opacity *= Number(getComputedStyle(element).opacity);
          }
          const lineWidth = Number.parseFloat(strokeWidth) * width / svg.viewBox.baseVal.width;
          return [{ stroke, opacity, lineWidth }];
        });
        return { width, height, strokes };
      });
      const peerIcon = await page.locator('#generic .tool-row-tool-icon').evaluate(svg => {
        const { width, height } = svg.getBoundingClientRect();
        return { width, height, color: getComputedStyle(svg).color };
      });
      assert.ok(waitIcon.strokes.length > 0, 'waiting icon must have a visible outline');
      for (const { stroke, opacity, lineWidth } of waitIcon.strokes) {
        assert.equal(stroke, peerIcon.color, 'hourglass outline uses the same theme colour as the other tool icons');
        assert.equal(opacity, 1, 'hourglass outline must not be faded');
        assert.ok(lineWidth > 0 && lineWidth <= 1.25 * size / 14, `hourglass outline must be visible and thin, got ${lineWidth}px at ${size}px`);
      }
      assert.deepEqual([waitIcon.width, waitIcon.height], [peerIcon.width, peerIcon.height], 'waiting icon matches the tool icon slot');
      assert.deepEqual([waitIcon.width, waitIcon.height], [size, size], `waiting icon scales with the ${fontSize || 'default'} font size`);
    }
    await page.evaluate(() => { document.documentElement.style.fontSize = ''; });
    // Structural alignment: the dispatch row and the two inbox rows lay their slots out in one order and one
    // rhythm — icon, action, dot, avatar, name, dot, title — with the same gap between neighbours. What is
    // **not** asserted is that a slot sits at the same x in every row: each slot's x is pushed along by the width
    // of the words before it, and the action words differ in length ("Create agent" / "Progress report" /
    // "Final reply"), so equal x would only ever hold for one language and one set of copy.
    for (const width of [250, 420]) {
      const rows = await page.evaluate(width => ['dispatch', 'inbox', 'inbox-final'].map(id => {
        const host = document.getElementById(id);
        const savedWidth = host.style.width;
        host.style.width = `${width}px`;
        const row = host.querySelector('button');
        const title = row.querySelector('.tool-row-title');
        const slots = [...title.children];
        const order = slots.map(element => element.classList.contains('tool-state-sep') ? 'dot'
          : element.classList.contains('tool-row-agent-identity') ? 'name' : element.querySelector('.tool-row-tool-icon') ? 'action' : 'title');
        // The distance from one slot's right edge to the next slot's left edge, for every pair of neighbours.
        const gaps = slots.slice(1).map((slot, index) => slot.getBoundingClientRect().left - slots[index].getBoundingClientRect().right);
        // Inside the name slot, the avatar and the name text have their own smaller gap.
        const identity = row.querySelector('.tool-row-agent-identity');
        const identityGap = identity
          ? row.querySelector('.tool-row-agent-label').getBoundingClientRect().left - row.querySelector('.tool-row-agent-avatar').getBoundingClientRect().right
          : null;
        const avatar = row.querySelector('.tool-row-agent-avatar').getBoundingClientRect();
        const label = row.querySelector('.tool-row-agent-label').getBoundingClientRect();
        const avatarOffset = avatar.top + avatar.height / 2 - (label.top + label.height / 2);
        // Typography of each slot, read as computed values: the action word, the name and the title must each be
        // set the same way in every row. It is compared **between rows**, never against a font name, so the
        // family can change without this test needing to.
        const typography = selector => { const style = getComputedStyle(row.querySelector(selector)); return `${style.fontFamily}|${style.fontWeight}|${style.fontSize}`; };
        const result = {
          order, gaps, identityGap, avatarOffset, height: row.getBoundingClientRect().height, overflow: row.scrollWidth > row.clientWidth + 1,
          type: { action: typography('.tool-row-state'), name: typography('.tool-row-agent-label'), title: typography('.tool-row-name') },
        };
        host.style.width = savedWidth;
        return result;
      }), width);
      for (const [index, row] of rows.entries()) {
        assert.equal(row.overflow, false, `row ${index} fits ${width}px`);
        assert.equal(row.height, rows[0].height, `row ${index} matches the dispatch row height`);
        assert.ok(Math.abs(row.avatarOffset + 1) <= 0.5, `row ${index} avatar sits slightly above the label center at ${width}px: ${row.avatarOffset}px`);
        assert.deepEqual(row.order, ['action', 'dot', 'name', 'dot', 'title'], `row ${index} lays its slots out as action · name · title at ${width}px`);
        // One rhythm: every neighbouring pair in a row is the same distance apart, and that distance is the
        // dispatch row's. The avatar-to-name gap is a different, smaller one and is checked against the dispatch row too.
        for (const [gapIndex, gap] of [...row.gaps, row.identityGap].entries()) {
          assert.ok(gap > 0 && gap <= 12, `row ${index}, gap ${gapIndex} is a real gap at ${width}px (dark=${dark}): ${gap}px`);
        }
        assert.ok(Math.max(...row.gaps) - Math.min(...row.gaps) <= 0.5, `row ${index} keeps one gap between neighbours at ${width}px: ${row.gaps.map(v => v.toFixed(1)).join(', ')}px`);
        for (const [gapIndex, gap] of row.gaps.entries()) {
          assert.ok(Math.abs(gap - rows[0].gaps[gapIndex]) <= 0.5, `row ${index}, gap ${gapIndex} matches the dispatch row at ${width}px (dark=${dark}): ${gap} vs ${rows[0].gaps[gapIndex]}`);
        }
        assert.ok(Math.abs(row.identityGap - rows[0].identityGap) <= 0.5, `row ${index} keeps the avatar-to-name gap of the dispatch row at ${width}px: ${row.identityGap} vs ${rows[0].identityGap}`);
        // One type: the same slot is set identically in every row. This is what stops a card drifting back to its own
        // font or weight — the drift this family of rows had before (one action word in the interface font, another in mono).
        for (const slot of ['action', 'name', 'title']) {
          assert.equal(row.type[slot], rows[0].type[slot], `row ${index}, ${slot} is set in the same type as the dispatch row (dark=${dark}): ${row.type[slot]} vs ${rows[0].type[slot]}`);
        }
        // Being alike is not enough for the name: it must also be the emphasised one. Comparing rows only catches drift
        // **between** cards, so all of them losing the weight together would pass — and an un-emphasised name is exactly the
        // flat look this family is not supposed to have. The target is read from the theme, not written as a number.
        assert.equal(row.type.name.split('|')[1], medium, `row ${index} sets the name in the theme's medium weight at ${width}px (dark=${dark}): ${row.type.name}`);
        assert.notEqual(row.type.action.split('|')[1], medium, `row ${index} keeps the action word lighter than the name at ${width}px (dark=${dark}): ${row.type.action}`);
      }
    }
    const toolTextColours = await page.locator('#generic .tool-row-title').evaluate(title => ({
      label: getComputedStyle(title.querySelector('.tool-row-state')).color,
      summary: getComputedStyle(title.querySelector('.tool-row-name')).color,
    }));
    const dispatch = page.locator('#dispatch');
    assert.equal(await dispatch.locator('.dispatch-row-action').evaluate(el => getComputedStyle(el).color), toolTextColours.label);
    // Dispatch = magic wand in the subagent purple; the message rows beside it keep the gold bubble. The colour is read from the
    // theme token the same way the file reads --color-danger / --color-warning below, so the assertions state the relationships
    // (one hue with the inbox rows that bring a subagent's result back; a different one from the message rows' gold) rather
    // than one theme's paint.
    const subagentPurple = await page.evaluate(() => { const probe = document.createElement('span'); probe.style.color = 'var(--color-subagent)'; document.body.append(probe); const colour = getComputedStyle(probe).color; probe.remove(); return colour; });
    assert.notEqual(subagentPurple, 'rgb(244, 182, 63)', 'the subagent purple is a different colour from the message rows\' brand gold');
    assert.equal(await dispatch.locator('.chat-icon-dispatch-subagent').count(), 1, 'dispatch leads with the magic-wand glyph');
    assert.equal(await dispatch.locator('.chat-icon-send-message').count(), 0, 'dispatch no longer borrows the message bubble');
    assert.equal(await dispatch.locator('.tool-row-tool-icon').evaluate(el => getComputedStyle(el).color), subagentPurple, 'dispatch wand wears the subagent purple (dark=${dark})');
    for (const id of ['inbox', 'inbox-final']) {
      assert.equal(await page.locator(`#${id} .inbox-msg-icon`).evaluate(el => getComputedStyle(el).color), subagentPurple, `${id}: a subagent's words come back in the same purple as the dispatch that sent it (dark=${dark})`);
    }
    for (const id of ['report']) {
      assert.equal(await page.locator(`#${id} .chat-icon-send-message`).count(), 1, `${id}: the message row keeps its bubble`);
      assert.equal(await page.locator(`#${id} .tool-row-tool-icon.is-dispatch`).evaluate(el => getComputedStyle(el).color), 'rgb(244, 182, 63)', `${id}: the message row keeps its brand gold (dark=${dark})`);
    }
    for (const id of ['inbox', 'inbox-final']) {
      for (const hovered of [false, true]) {
        if (hovered) await page.locator(`#${id}`).hover();
        else await page.mouse.move(1090, 1390);
        const inbox = page.locator(`#${id}`);
        const textColours = await inbox.evaluate(host => ({
          label: getComputedStyle(host.querySelector('.inbox-msg-lead')).color,
          summary: getComputedStyle(host.querySelector('.inbox-msg-name')).color,
          sender: getComputedStyle(host.querySelector('.inbox-msg-sender')).color,
        }));
        assert.deepEqual(textColours, { ...toolTextColours, sender: toolTextColours.label }, `${id}: text matches the tool row (dark=${dark}, hover=${hovered})`);
        const tone = await inbox.locator('.inbox-msg-icon').evaluate(el => {
          const colour = getComputedStyle(el).color;
          const luminance = value => {
            const [r, g, b] = value.match(/[\d.]+/g).slice(0, 3).map(Number).map(channel => {
              channel /= 255;
              return channel <= .04045 ? channel / 12.92 : ((channel + .055) / 1.055) ** 2.4;
            });
            return r * .2126 + g * .7152 + b * .0722;
          };
          const foreground = luminance(colour);
          const contrast = ['--color-bg-primary', '--color-bg-secondary', '--color-bg-tertiary'].map(token => {
            const probe = document.createElement('span'); probe.style.color = `var(${token})`; document.body.append(probe);
            const background = luminance(getComputedStyle(probe).color); probe.remove();
            return (Math.max(foreground, background) + .05) / (Math.min(foreground, background) + .05);
          });
          return { colour, contrast };
        });
        assert.equal(tone.colour, dark ? 'rgb(196, 181, 253)' : 'rgb(139, 92, 246)', `${id}: theme-aware purple (dark=${dark}, hover=${hovered})`);
        if (dark) assert.ok(tone.contrast.every(ratio => ratio >= 6), `${id}: purple must remain distinct on dark conversation backgrounds: ${JSON.stringify(tone)}`);
      }
    }
    const semantic = await page.locator('#failed .status-err').evaluate(el => ({ actual: getComputedStyle(el).color, expected: getComputedStyle(document.documentElement).getPropertyValue('--color-danger').trim() }));
    assert.ok(semantic.actual, JSON.stringify(semantic));
    assert.equal(await page.locator('#failed .status-err').evaluate(el => { const probe = document.createElement('span'); probe.style.color = 'var(--color-danger)'; document.body.append(probe); const match = getComputedStyle(probe).color === getComputedStyle(el).color; probe.remove(); return match; }), true);
    const warning = await page.locator('#blocked .file-state-warn').evaluate(el => { const probe = document.createElement('span'); probe.style.color = 'var(--color-warning)'; document.body.append(probe); const match = getComputedStyle(probe).color === getComputedStyle(el).color; probe.remove(); return match; });
    assert.equal(warning, true);
    assert.equal(await page.locator('#wait .tool-row-name').evaluate(el => { const probe = document.createElement('span'); probe.style.color = 'var(--color-text-secondary)'; document.body.append(probe); const match = getComputedStyle(probe).color === getComputedStyle(el).color; probe.remove(); return match; }), true);
    console.log(`PASS ${dark ? 'dark' : 'light'}: ${pairs.length} action/summary contrast pairs, ${actionIcons.length} matching action icons at rest/hover, disabled wait, subagent purple dispatch wand shared with the inbox rows, brand gold message rows, error and warning colours`);
  }
  await page.evaluate(() => window.__colourDispose());
  await exerciseSubagentStatusbarLayout(page, origin);
  assert.deepEqual(unexpected, [], 'all API requests must match the local fixture contract');
  assert.deepEqual(errors, []);
} finally { await browser.close(); }
