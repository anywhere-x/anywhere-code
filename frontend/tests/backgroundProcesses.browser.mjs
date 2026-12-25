// Real process dock/composable/xterm and real ChatView; every API is intercepted.
import { fulfillSessionCatalog, isSessionCatalogRequest } from './fixtures/sessionCatalog.mjs';
import { installObservationFixture, observationOpening } from './fixtures/sessionObservation.mjs';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || '/tmp/anywhere-browser/node_modules/playwright');
const origin = process.env.CHAT_TEST_URL || 'http://127.0.0.1:9002';
const browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH } : {}) });
const startedAt = Math.floor(Date.now() / 1000) - 125;
const row = (agent, note, state = 'running', extra = {}) => ({ agent_id: agent, process_id: 'shared-id', device: 'local', note, registered_at: startedAt - 300, started_at: startedAt, finished_at: null, duration_ms: null, call_id: `${agent}-${note}`, registered: state === 'running', state, active: state === 'running', ...extra });
const longCwd = '/tmp/anywhere-code-dev/devices/local/workspaces/ws-UYSKKG-rZzGUC-with-a-much-longer-segment';
const longCommand = 'i=1; while [ $i -le 20 ]; do echo $i; i=$((i+1)); sleep 1; done';
// The directory read surface declares the start command and its working directory (BP-02); historical rows without them stay covered by the other rows.
const initialRows = [row('main', 'Main watcher', 'running', { call_id: 'new-call', cwd: longCwd, command: longCommand }), row('child-a', 'Child A watcher'), row('child-b', 'Child B watcher')];
const historyRows = [
  row('main', 'Completed build', 'completed', { call_id: 'old-call', finished_at: startedAt + 90, duration_ms: 65000 }),
  row('child-a', 'Instant build', 'completed', { finished_at: startedAt, duration_ms: 0 }),
  row('child-a', 'Failed build', 'failed', { duration_ms: 12000 }),
  row('child-b', 'Stopped build', 'stopped', { finished_at: startedAt + 42 }), row('child-a', 'Unknown outcome', 'unknown'),
  row('child-b', 'Lost process', 'lost'), row('main', 'Device exited before settle', 'exited', { registered: true }),
  row('main', 'Inactive running record', 'running', { active: false }),
];
const allRows = [...initialRows, ...historyRows];
// A command far longer than the facts block can show: the block must bound it (scroll inside) instead of
// pushing the output off the panel. It belongs to its own scene only, so it stays out of `allRows` (whose
// length other scenes assert) and is added to the log fixture's identity table on its own.
const hugeCommand = `${Array.from({ length: 40 }, (_, index) => `--flag-${index}=value_${index}_with_a_tail`).join(' ')} /tmp/anywhere-code-dev/devices/local/workspaces/${'x'.repeat(160)}/entry`;
const hugeCommandNote = 'Long command build';
const hugeCommandRow = row('main', hugeCommandNote, 'running', { call_id: 'huge-call', cwd: longCwd, command: hugeCommand });
const logIdentity = [...allRows, hugeCommandRow];
const directoryPage = (entries, before = null) => ({ entries: entries.map(item => ({ revision: 1, ...item })), before });
const processResponse = (records, request, pageHistory = false) => {
  const registered = records.filter(item => item.registered);
  const history = records.filter(item => !item.registered);
  if (request.observation_cursor) return pageHistory
    ? { entries: records.filter(item => item.revision > 1), observation_cursor: 'fixture-process-current' }
    : { reset: { reason: 'directory_changed' } };
  if (request.before === 'older-processes') return { page: directoryPage(history.slice(1)) };
  return {
    registered: directoryPage(registered),
    history: pageHistory && history.length > 1 ? directoryPage(history.slice(0, 1), 'older-processes') : directoryPage(history),
    observation_cursor: 'fixture-process-position',
  };
};
const stateLabels = { running: '运行中', completed: '已完成', failed: '异常退出', stopped: '已停止', lost: '状态不可获取', exited: '已结束', unknown: '状态待确认' };
const frame = value => `event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`;
const deferredRoute = () => {
  let enter, release;
  const entered = new Promise(resolve => { enter = resolve; });
  const response = new Promise(resolve => { release = resolve; });
  return { entered, response, enter, release };
};
// Compare visible geometry and retain the actual terminal nodes across async updates.
const layout = (page, selectors, remember = false) => page.evaluate(async ({ selectors, remember }) => {
  await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
  const nodes = selectors.flatMap(selector => [...document.querySelectorAll(selector)]);
  const terminal = [...document.querySelectorAll('.process-output-terminal, .process-output-terminal .xterm')];
  if (remember) window.processLayoutTerminal = terminal;
  else if (terminal.length !== window.processLayoutTerminal.length || terminal.some((node, index) => node !== window.processLayoutTerminal[index])) {
    throw new Error('Registry refresh or SSE reconnect remounted xterm');
  }
  return nodes.map(node => {
    const { x, y, width, height } = node.getBoundingClientRect();
    return { x, y, width, height };
  });
}, { selectors, remember });
const stableRefresh = async (page, selectors, setGate, label, triggerRefresh) => {
  const before = await layout(page, selectors, true);
  assert(before.length > 0, `${label}: visible layout exists`);
  const gate = deferredRoute();
  setGate(gate);
  const pendingRefresh = triggerRefresh ? triggerRefresh() : page.getByRole('button', { name: '刷新列表', exact: true }).click();
  await gate.entered;
  try {
    if (!triggerRefresh) assert(await page.getByRole('button', { name: '刷新列表', exact: true }).isDisabled());
    if (await page.locator('.process-output-terminal .xterm').count()) await page.waitForTimeout(1150);
    assert.deepEqual(await layout(page, selectors), before, `${label}: pending refresh preserves geometry`);
  } finally { gate.release(); }
  await pendingRefresh;
  if (!triggerRefresh) await page.waitForFunction(() => !document.querySelector('.processes-toolbar button:last-child')?.disabled);
  assert.deepEqual(await layout(page, selectors), before, `${label}: completed refresh preserves geometry`);
};
// Assert visible placement rather than a particular flex/grid implementation.
// `rowDevice` is what every row's device tag must resolve to in this scene: the catalog display
// name when the panel knows the device, otherwise the raw id (a name is never invented).
// `named` says whether the panel is wide enough to show that name beside the icon.
const compactRows = async (page, rowDevice = { name: 'Fixture device', title: 'Fixture device · local' }, named = true) => {
  const centerY = box => box.y + box.height / 2;
  const cards = [];
  for (const processRow of await page.locator('.processes-row').all()) {
    // Raw identifiers never reach the row; the device does, as the name the user gave it. Custom
    // agent names stay out: the row says main or child, not the definition's name.
    assert.doesNotMatch(await processRow.innerText(), /shared-id|child-a|child-b|main|Researcher|Builder/,
      'row hides raw process and agent identities and custom agent names');
    const deviceTag = processRow.locator('.processes-row-device');
    assert.equal(await deviceTag.count(), 1, 'each row carries the device it runs on');
    assert.equal(await deviceTag.getAttribute('title'), rowDevice.title, 'the device tag tooltip carries the device name and its raw id');
    assert.equal(await deviceTag.locator('svg').count(), 1, 'the device tag carries its type icon');
    // The name follows the panel width: shown beside the icon on a wide panel, icon alone on a
    // narrow one. The tooltip keeps the name in both cases.
    assert.equal(await deviceTag.locator('.processes-row-device-name').isVisible(), named, named
      ? 'a wide panel shows the device name beside the icon'
      : 'a narrow panel shrinks the tag to its icon so the title keeps one line');
    const main = await processRow.getByRole('button').first().boundingBox();
    const bounds = await processRow.boundingBox();
    const card = await processRow.evaluate(node => {
      const style = getComputedStyle(node);
      return { padding: [style.paddingTop, style.paddingRight, style.paddingBottom, style.paddingLeft],
        border: [style.borderTopWidth, style.borderRightWidth, style.borderBottomWidth, style.borderLeftWidth], radius: style.borderRadius };
    });
    cards.push(card);
    assert.deepEqual(card.padding, ['8px', '8px', '8px', '8px'], 'every task has compact padding');
    assert.deepEqual(card.border, ['1px', '1px', '1px', '1px'], 'each card has its own border');
    assert(parseFloat(card.radius) > 0, 'each card has rounded corners');
    const inset = 9;
    const owner = await processRow.locator('.processes-owner').boundingBox();
    // The row reads device · title · owner: the device tag opens the row, the title follows it, and
    // the owner marker keeps its place at the right edge.
    const tagBox = await deviceTag.boundingBox();
    assert(Math.abs(tagBox.x - bounds.x - inset) <= 1, 'device tag starts at the card content edge');
    if (!named) assert(tagBox.width <= 24, `a narrow panel keeps the tag to an icon (width ${tagBox.width})`);
    assert(main.x >= tagBox.x + tagBox.width, 'title follows the device tag');
    // Centred on the title's first line means the icon's middle meets the middle of the title's
    // glyphs, not merely of its line box. The tolerance is half a pixel: a 1.4px offset passes a
    // 2px check but is visible as an icon riding high.
    const centring = await processRow.evaluate(row => {
      const middle = el => { const r = el.getBoundingClientRect(); return r.top + r.height / 2; };
      const title = row.querySelector('.processes-row-description');
      const text = title.firstChild;
      const glyphs = document.createRange();
      if (text && text.nodeType === Node.TEXT_NODE && text.textContent.trim()) {
        const start = text.textContent.indexOf(text.textContent.trim());
        glyphs.setStart(text, start); glyphs.setEnd(text, start + 1);
      } else glyphs.selectNodeContents(title);
      const box = glyphs.getBoundingClientRect();
      return { icon: middle(row.querySelector('.processes-row-device svg')), tag: middle(row.querySelector('.processes-row-device')),
        name: row.querySelector('.processes-row-device-name').getBoundingClientRect().height ? middle(row.querySelector('.processes-row-device-name')) : null,
        glyphs: box.top + box.height / 2 };
    });
    for (const [part, value] of Object.entries(centring)) {
      if (value == null) continue;
      assert(Math.abs(value - centring.glyphs) <= 0.5, `${part} of the device tag is centred on the title glyphs within half a pixel (off by ${(value - centring.glyphs).toFixed(2)}px)`);
    }
    // The whole card is the click target and already reacts on hover (border and tint), so the
    // title does not turn blue on its own: that would single out one part of a uniformly
    // clickable card.
    const titleColour = await processRow.locator('.processes-row-description').evaluate(node => getComputedStyle(node).color);
    await processRow.locator('.processes-row-main').hover();
    assert.equal(await processRow.locator('.processes-row-description').evaluate(node => getComputedStyle(node).color), titleColour, 'hovering the title leaves its colour unchanged');
    assert(tagBox.x + tagBox.width <= bounds.x + bounds.width - inset + 1, 'device tag stays inside the card');
    assert(owner.x >= main.x + main.width && Math.abs(owner.x + owner.width - bounds.x - bounds.width + inset) <= 1,
      'owner marker sits to the right of the title at the content edge');
    assert(Math.abs(owner.y - main.y) <= 3, 'owner marker stays at the top of the title');
    const metadata = await processRow.locator('.processes-row-meta').evaluate(node => [...node.children].map(child => {
      const { x, y, width, height } = child.getBoundingClientRect();
      return { x, y, width, height };
    }));
    assert(metadata.length >= 2, 'metadata contains state and timing');
    assert(metadata.every(box => box.y >= main.y + main.height), 'metadata follows the title');
    assert(metadata.every(box => Math.abs(centerY(box) - centerY(metadata[0])) <= 1),
      'state, timing and any stop action share the second line');
    const link = processRow.getByRole('button', { name: '查看子代理对话', exact: true });
    const stop = processRow.getByRole('button', { name: /^(停止|正在停止…)$/ });
    const child = (await processRow.innerText()).includes('子代理');
    assert.equal(await link.count(), child ? 1 : 0, 'only child markers link to a conversation');
    if (child) {
      assert.equal(await link.locator('svg').count(), 1, 'child marker includes its icon');
      assert((await link.boundingBox()).height >= 28, 'child marker retains a 28px click target');
    }
    if (await stop.count()) {
      const box = await stop.boundingBox();
      assert(box.height >= 28, 'stop retains a 28px click target');
      const timing = await processRow.locator('.processes-timing').boundingBox();
      assert(box.x >= timing.x + timing.width + 5, 'stop stays separate from the timing');
      assert(Math.abs(box.x + box.width - bounds.x - bounds.width + inset) <= 1, 'stop aligns to the right edge');
    }
    const meta = await processRow.locator('.processes-row-meta').boundingBox();
    assert(Math.abs(bounds.y + bounds.height - meta.y - meta.height - inset) <= 1, 'card ends after the second line without a separate action row');
    assert.equal(await processRow.evaluate(node => getComputedStyle(node).cursor), 'pointer', 'entire card indicates it is clickable');
  }
  for (const card of cards) assert.deepEqual(card, cards[0], 'main and child cards use identical padding, borders and radius');
  const boxes = await page.locator('.processes-row').evaluateAll(nodes => nodes.map(node => {
    const { y, height } = node.getBoundingClientRect(); return { y, height };
  }));
  for (let index = 1; index < boxes.length; index++) assert.equal(boxes[index].y - boxes[index - 1].y - boxes[index - 1].height, 8, 'task cards are separated by an 8px gap');
};
const timingText = item => {
  if (item.active && item.state === 'running') return null;
  const duration = item.duration_ms ?? (item.started_at != null && item.finished_at != null ? (item.finished_at - item.started_at) * 1000 : null);
  if (duration == null) return '时长未记录';
  const seconds = Math.floor(duration / 1000);
  return `耗时 ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`;
};
const timingPattern = /^已运行 (\d+):(\d{2})$/;
const elapsedSeconds = text => {
  const match = text.match(timingPattern);
  assert(match, `running timing is visible: ${text}`);
  return Number(match[1]) * 60 + Number(match[2]);
};
// `device` is what the summary's device tag must show for this item's device: the display name
// when the panel was given a catalog that knows the device, or the raw id when it was not (a name
// is never invented). It defaults to the raw id, which is the fallback every scene must honour.
const detailChrome = async (page, item, device = { name: item.device, title: item.device, icon: '.device-type-icon-fallback' }) => {
  const toolbar = page.locator('.processes-toolbar');
  const child = item.agent_id !== 'main' && item.agent_id !== 'same-agent-id';
  const ownerName = child ? '子代理' : '主代理';
  // The back row carries who owns the process and how it ended, at its right.
  // The row is headed by this process's own title and clicking it returns to the list: the title
  // moves up here, so no separate "back" caption and no repeated panel title. The action keeps an
  // accessible name of its own.
  assert.equal((await toolbar.innerText()).trim().replace(/\s+/g, ' '), `${item.note} ${ownerName} ${stateLabels[item.state]}${child ? ' 查看子代理对话' : ''}`, 'detail toolbar reads the process title, then owner and state');
  assert.equal(await toolbar.getByText('返回列表', { exact: true }).count(), 0, 'no separate back caption is rendered');
  assert.equal(await toolbar.getByText('后台进程', { exact: true }).count(), 0, 'the panel title is not repeated inside the row');
  assert.doesNotMatch(await toolbar.innerText(), /\d|shared-id|local|child-a|child-b|main/, 'the toolbar never exposes a raw identity or a time');
  assert.equal(await toolbar.getByRole('button', { name: /刷新/ }).count(), 0);
  assert.equal(await toolbar.getByRole('button').count(), child ? 2 : 1, 'the toolbar holds only the back action and, for a child, the conversation action');
  const bounds = await toolbar.boundingBox();
  const back = await toolbar.getByRole('button', { name: '返回列表', exact: true }).boundingBox();
  assert(back.height >= 28, 'the back action keeps a 28px hit target');
  assert(back.x < bounds.x + bounds.width / 2, 'back action is on the left');
  const title = toolbar.locator('.processes-back-title');
  assert.equal((await title.innerText()).trim(), item.note, 'the back action carries the process title');
  assert.equal(await title.count(), 1, 'the process title is rendered once');
  assert.equal((await page.locator('.processes-detail').innerText()).split(item.note).length - 1, 0, 'the facts and output repeat no process description');
  const owner = toolbar.locator('.processes-detail-owner');
  const state = owner.locator('.processes-state');
  assert.equal(await state.getAttribute('data-state'), item.state, 'the state in the back row is this record\'s own state');
  assert.equal((await owner.locator('.processes-detail-owner-name').innerText()).trim(), ownerName, 'the back row names the owning agent');
  const ownerBox = await owner.boundingBox(), stateBox = await state.boundingBox();
  const titleBox = await title.boundingBox();
  assert(titleBox.x + titleBox.width <= ownerBox.x + 1, 'a long title ends before the owner group instead of pushing it off the row');
  assert(Math.abs((titleBox.y + titleBox.height / 2) - (back.y + back.height / 2)) <= 1, 'the title is centred on the back arrow');
  assert(ownerBox.x + ownerBox.width > bounds.x + bounds.width / 2, 'owner and state sit in the right half of the back row');
  assert(Math.abs((stateBox.y + stateBox.height / 2) - (back.y + back.height / 2)) <= 4, 'the state badge is centred on the back row');
  assert(stateBox.x >= ownerBox.x && stateBox.x + stateBox.width <= ownerBox.x + ownerBox.width + 1, 'the state badge stays inside the owner group');
  if (child) {
    const link = await toolbar.getByRole('button', { name: '查看子代理对话', exact: true }).boundingBox();
    assert(link.x >= stateBox.x + stateBox.width, 'the conversation action follows the state badge');
    assert(link.x + link.width > bounds.x + bounds.width / 2, 'child conversation action is on the right');
  }
  // The description appears once in the detail — as the back action — and never again below the facts.
  const summary = page.locator('.processes-detail-summary');
  const timing = (await summary.locator('.processes-timing').innerText()).trim();
  const fixedTiming = timingText(item);
  if (fixedTiming === null) {
    const elapsed = elapsedSeconds(timing);
    const expected = await page.evaluate(async started => Math.max(0, (await import('/src/utils/serverClock.ts')).serverNow() / 1000 - started), item.started_at);
    assert(Math.abs(elapsed - expected) < 5, 'running detail uses SDK start time and the server clock rather than registration time');
  } else assert.equal(timing, fixedTiming, 'detail preserves fixed or unavailable historical timing');
  const started = summary.locator('time');
  const startLabel = item.started_at == null ? '' : await page.evaluate(start => `开始时间：${new Date(start * 1000).toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  })}`, item.started_at);
  if (startLabel) {
    assert.equal((await started.innerText()).trim(), startLabel, 'detail directly displays the full local start date and time');
    const timeBox = await started.boundingBox();
    const summaryBox = await summary.boundingBox();
    assert(Math.abs(timeBox.x + timeBox.width - summaryBox.x - summaryBox.width + 12) <= 1, 'full start time aligns to the top-right summary edge');
    assert.equal(await started.getAttribute('datetime'), new Date(item.started_at * 1000).toISOString());
  } else assert.equal(await started.count(), 0, 'missing start time is not fabricated');
  // The row under the back row holds which device ran it, how long it took and when it started —
  // the device appears here once, as a tag ahead of the timing.
  const deviceTag = summary.locator('.processes-detail-device');
  assert.equal((await summary.innerText()).trim().replace(/\s+/g, ' '), `${device.name} ${timing}${startLabel ? ` ${startLabel}` : ''}`, 'summary reads device, duration, then start time');
  assert.equal((await deviceTag.innerText()).trim(), device.name, 'the device tag shows the resolved device name');
  assert.equal(await deviceTag.getAttribute('title'), device.title, 'the device tag tooltip carries the resolved name and the raw device id');
  assert.equal(await deviceTag.locator('svg').count(), 1, 'the device tag carries its type icon');
  assert.equal(await deviceTag.locator(device.icon).count(), 1, 'the device tag shows the icon of the device type');
  assert.equal(await summary.locator('.processes-detail-device').count(), 1, 'the device is shown once in the summary');
  const deviceBox = await deviceTag.boundingBox(), timingBox = await summary.locator('.processes-timing').boundingBox();
  assert(deviceBox.x + deviceBox.width <= timingBox.x + 1, 'the device tag precedes the timing on the row');
  assert.equal(await summary.locator('.processes-state').count(), 0, 'the state is not repeated under the back row');
  assert.equal(await summary.getByRole('button').count(), 0, 'summary does not duplicate the conversation action');
  assert.equal(await page.locator('.processes-metadata').count(), 0, 'old metadata table is removed');
  await assertDetailFacts(page, item, `detail of "${item.note}"`);
};
// Each fact (directory, command) is running text that starts with its label: the value begins right
// after the label, and as soon as it has to wrap every wrapped line starts from the beginning of
// the row. The device is not repeated here — it is the tag in the summary row above — so the
// directory is the bare path. The two values must also be told apart: a path and a command are
// both monospace, so the command is the brighter one.
const assertDetailFacts = async (page, item, label) => {
  const facts = page.locator('.processes-detail-facts');
  if (!item.cwd && !item.command) {
    assert.equal(await facts.count(), 0, `${label}: no fabricated facts for a row without declared command/cwd`);
    return;
  }
  assert.equal(await facts.count(), 1, `${label}: exactly one facts block`);
  const geometry = await facts.evaluate(node => {
    const rect = el => { const r = el.getBoundingClientRect(); return { x: r.x, right: r.right, width: r.width, height: r.height, y: r.y, bottom: r.bottom }; };
    // Visible text lines of an element, one entry per visual row.
    const linesOf = el => {
      const range = document.createRange(); range.selectNodeContents(el);
      const rows = new Map();
      for (const line of range.getClientRects()) {
        if (line.width <= 1) continue;
        const key = Math.round(line.top / 4);
        const row = rows.get(key) ?? { x: line.left, right: line.right };
        row.x = Math.min(row.x, line.left); row.right = Math.max(row.right, line.right);
        rows.set(key, row);
      }
      return [...rows.entries()].sort((a, b) => a[0] - b[0]).map(([, row]) => row);
    };
    const row = selector => {
      const el = node.querySelector(selector);
      if (!el) return null;
      const value = el.querySelector('code'), labelEl = el.querySelector('.processes-detail-fact-label');
      return { label: labelEl.textContent, labelBox: rect(labelEl), box: rect(el), lines: linesOf(value), text: value.textContent,
        color: getComputedStyle(value).color, labelColor: getComputedStyle(labelEl).color };
    };
    const block = rect(node), style = getComputedStyle(node);
    return { block, contentLeft: block.x + parseFloat(style.paddingLeft), contentRight: block.right - parseFloat(style.paddingRight),
      overflow: node.scrollWidth > node.clientWidth + 1, order: [...node.querySelectorAll('.processes-detail-fact-label')].map(el => el.textContent),
      cwd: row('.processes-detail-fact:has(.processes-detail-cwd)'), command: row('.processes-detail-fact:has(.processes-detail-command)'),
      deviceTags: node.querySelectorAll('.device-dir-tag, .processes-detail-device').length };
  });
  const near = (a, b) => Math.abs(a - b) <= 1;
  const checkRow = (fact, what, text) => {
    assert.equal(fact.text, text, `${what}: the value is shown whole`);
    assert.equal(Math.round(fact.labelBox.height), 17, `${what}: the label stays on one line`);
    assert(near(fact.labelBox.x, geometry.contentLeft), `${what}: the label starts the row`);
    assert(near(fact.lines[0].x, fact.labelBox.right + 8), `${what}: the value begins right after its label`);
    for (const line of fact.lines.slice(1)) assert(near(line.x, geometry.contentLeft), `${what}: a wrapped line starts from the beginning of the row`);
    assert(fact.lines.every(line => line.right <= geometry.contentRight + 1), `${what}: no line runs past the content edge`);
    assert(fact.lines.every(line => line.x >= geometry.contentLeft - 1), `${what}: no line starts before the content edge`);
  };
  assert.equal(geometry.overflow, false, `${label}: facts do not overflow the panel`);
  assert.equal(geometry.deviceTags, 0, `${label}: the device is not repeated among the facts`);
  const expected = [item.cwd && '目录', item.command && '命令'].filter(Boolean);
  assert.deepEqual(geometry.order, expected, `${label}: directory then command, each with its label`);
  if (item.cwd) checkRow(geometry.cwd, `${label} · directory`, item.cwd);
  if (item.command) checkRow(geometry.command, `${label} · command`, item.command);
  if (item.cwd && item.command) {
    assert(geometry.command.box.y >= geometry.cwd.box.bottom - 1, `${label}: the command is its own row below the directory`);
    assert.equal(geometry.cwd.color, geometry.command.color, `${label}: the path and the command share one value colour`);
  }
  // Both values share one quiet grey; the label at the start of each row is what marks it. The
  // label must stand clearly brighter than its value, or label and value read as one run of text
  // with no hierarchy.
  const lum = color => { const [r, g, b] = color.match(/\d+(\.\d+)?/g).slice(0, 3).map(Number); return 0.2126 * r + 0.7152 * g + 0.0722 * b; };
  const dark = await page.evaluate(() => document.documentElement.classList.contains('dark'));
  for (const fact of [geometry.cwd, geometry.command].filter(Boolean)) {
    const gap = Math.abs(lum(fact.labelColor) - lum(fact.color));
    assert(fact.labelColor !== fact.color && gap >= 40, `${label}: the label stands clearly apart from its value (gap ${gap.toFixed(0)})`);
    assert(dark ? lum(fact.labelColor) > lum(fact.color) : lum(fact.labelColor) < lum(fact.color), `${label}: the label is the more prominent of the two`);
  }
  // A long value fills its lines instead of stopping early: with break-all every line but the
  // last reaches the right edge.
  for (const [fact, what] of [[geometry.cwd, 'directory'], [geometry.command, 'command']]) {
    if (!fact || fact.lines.length < 2) continue;
    const wrapped = fact.lines.slice(1, -1);
    assert(wrapped.every(line => geometry.contentRight - line.right < 12), `${label} · ${what}: a full line reaches the right edge`);
  }
};
let fixtureServer;
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN' });
  page.setDefaultTimeout(10000);
  const errors = [], calls = [], unexpected = [];
  page.on('pageerror', error => errors.push(error.message));
  let rows = [...initialRows], listError = false, logMode = 'normal', heldLog, listGate, logGate;
  const output = new Map(initialRows.map(item => [item.agent_id, `\x1b[31m${item.agent_id} ANSI红色\x1b[0m\r\nprogress 1\rprogress 2\r\n`]));
  const historicalOutput = new Map(historyRows.map(item => [item.call_id, `${item.call_id}: ${item.note} isolated historical output\r\n`]));
  await page.route(`${origin}/background-processes-fixture`, route => route.fulfill({ contentType: 'text/html', body: '<html><body><div id="root"></div></body></html>' }));
  await page.route('**/api/**', async route => {
    const req = route.request(), path = new URL(req.url()).pathname;
    if (!path.startsWith('/api/')) return route.continue();
    const body = req.postData() ? req.postDataJSON() : null;
    calls.push({ path, method: req.method(), body });
    const json = (value, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(value) });
    if (path === '/api/sessions/processes') {
      assert.equal(req.method(), 'POST');
      assert.equal(typeof body.session_id, 'string');
      if (listGate) { const gate = listGate; listGate = undefined; gate.enter(); await gate.response; }
      return listError ? json({ error: 'registry temporarily unavailable', code: 'SERVICE_UNAVAILABLE' }, 503) : json(processResponse(rows, body));
    }
    if (path === '/api/sessions/processes/log') {
      if (logGate) { const gate = logGate; logGate = undefined; gate.enter(); await gate.response; }
      const candidates = logIdentity.filter(item => item.agent_id === body.agent_id && item.process_id === body.process_id);
      if (!body.call_id && candidates.length > 1) return json({ error: 'Process identity is ambiguous', code: 'INVALID_ARGUMENT' }, 400);
      const addressed = candidates.find(item => item.call_id === body.call_id);
      assert(addressed, `log fixture requires the exact call_id: ${JSON.stringify(body)}`);
      if (logMode === 'hold') { heldLog = route; return; }
      let data = '';
      if (logMode === 'ended') data = frame({ type: 'end', reason: 'exited' });
      else if (logMode === 'error') data = frame({ type: 'error', code: 'LOG_READ_FAILED' });
      else if (logMode === 'device_unreachable') data = frame({ type: 'end', reason: 'device_unreachable' });
      else {
        const text = historicalOutput.get(addressed.call_id) ?? output.get(addressed.agent_id) ?? `${body.session_id} isolated output\r\n`;
        const bytes = Buffer.from(text);
        assert(body.offset <= bytes.length, 'offset must be an actual consumed byte cursor');
        if (body.offset < bytes.length) data = frame({ type: 'log', data: bytes.subarray(body.offset).toString(), next_offset: bytes.length });
      }
      return route.fulfill({ contentType: 'text/event-stream', body: data });
    }
    unexpected.push({ path, body });
    return json({ error: 'Unexpected fixture API', code: 'FIXTURE_UNEXPECTED_API' }, 501);
  });
  await page.goto(`${origin}/background-processes-fixture`);
  await page.evaluate(async () => {
    await import('/src/styles/tokens.css'); await import('/src/styles/common.css'); await import('/src/styles/theme/light.css'); await import('/src/styles/theme/dark.css');
    const { createApp, h, ref } = await import('/node_modules/.vite/deps/vue.js');
    const { default: Panel } = await import('/src/components/chat/ProcessesDockPanel.vue');
    const { useSessionProcesses } = await import('/src/composables/useSessionProcesses.ts');
    const { i18n } = await import('/src/i18n/index.ts');
    (await import('/src/utils/userScope.ts')).adoptUserScope('background-process-fixture');
    const session = ref('fixture'), active = ref(true), focus = ref(null), stoppingKeys = ref([]), openedAgents = [];
    const app = createApp({ setup() {
      const registry = useSessionProcesses(session);
      window.processFixture = { session, active, focus, stoppingKeys, registry, openedAgents };
      return () => h('div', { style: 'height:800px;width:100%;max-width:800px' }, h(Panel, {
        sessionId: session.value, mainAgentId: 'main', processes: registry.items.value,
        loading: registry.loading.value, loaded: registry.loaded.value, error: registry.error.value?.message || null,
        active: active.value, focus: focus.value, stoppingKeys: stoppingKeys.value, devices: [{ device_id: 'local', name: 'Fixture device', type: 'builtin' }],
        agentLabels: { 'child-a': 'Researcher', 'child-b': 'Builder' }, onRefresh: registry.refresh,
        onOpenAgent: agentId => openedAgents.push(agentId),
      }));
    } });
    app.use(i18n); app.mount('#root');
  });
  const refresh = () => page.evaluate(() => window.processFixture.registry.refresh());
  const logs = () => calls.filter(call => call.path === '/api/sessions/processes/log');
  const text = () => page.locator('.process-output-terminal .xterm-rows').innerText();
  const waitOutput = value => page.waitForFunction(value => document.querySelector('.process-output-terminal .xterm-rows')?.textContent.includes(value), value);
  await page.locator('.processes-row').nth(2).waitFor();
  assert.equal(await page.locator('.processes-group').count(), 0, 'processes form a flat list without per-agent groups');
  assert.match(await page.locator('.processes-row').first().innerText(), /主代理/);
  assert.doesNotMatch(await page.locator('.processes-list').innerText(), /Researcher|Builder|child-a|child-b|main/);
  await page.locator('.processes-row').filter({ hasText: 'Child A watcher' }).getByRole('button', { name: '查看子代理对话' }).click();
  assert.deepEqual(await page.evaluate(() => window.processFixture.openedAgents), ['child-a']);
  assert.equal(await page.locator('.processes-row').filter({ hasText: 'Main watcher' }).getByRole('button', { name: '查看子代理对话' }).count(), 0);
  assert.equal(logs().length, 0, 'listing every agent never opens child timelines or logs');
  assert.deepEqual(calls.map(call => call.path), ['/api/sessions/processes']);
  assert.equal(await page.locator('.processes-list').count(), 1, 'conversation link stops row selection and leaves the list open');
  for (const item of initialRows) {
    const processRow = page.locator('.processes-row').filter({ hasText: item.note });
    assert.equal(await processRow.getByRole('button', { name: '停止', exact: true }).count(), 1);
    assert.match(await processRow.locator('.processes-timing').getAttribute('title'), /开始时间：/);
    const expectedStart = await page.evaluate(start => new Date(start * 1000).toLocaleTimeString('zh-CN', { hour12: false }), item.started_at);
    assert.equal(await processRow.locator('.processes-start-time').innerText(), `${expectedStart} 开始`, 'card directly displays its recorded start time');
    for (const target of ['metadata', 'padding']) {
      if (target === 'metadata') await processRow.locator('.processes-row-meta').click({ position: { x: 2, y: 2 } });
      else await processRow.click({ position: { x: 3, y: 3 } });
      await waitOutput(`${item.agent_id} ANSI红色`);
      assert.equal(await page.locator('.processes-detail').count(), 1, 'metadata and card padding select output');
      await page.getByRole('button', { name: '返回列表', exact: true }).click();
    }
  }
  assert.deepEqual(await page.evaluate(() => window.processFixture.openedAgents), ['child-a'], 'card clicks never open an agent conversation');
  rows = [...initialRows, historyRows[0], historyRows[1], historyRows.find(item => item.note === 'Unknown outcome')];
  await refresh();
  const runningTiming = page.locator('.processes-row').filter({ hasText: 'Main watcher' }).locator('.processes-timing');
  const beforeElapsed = elapsedSeconds((await runningTiming.innerText()).trim());
  assert(Math.abs(beforeElapsed - (Date.now() / 1000 - startedAt)) < 5, 'running card uses SDK started_at epoch seconds, not registration time');
  const historicalTimings = () => Promise.all(rows.filter(item => !item.active).map(async item => {
    const visible = (await page.locator('.processes-row').filter({ hasText: item.note }).locator('.processes-timing').innerText()).trim();
    assert.equal(visible, timingText(item), `${item.note}: duration is authoritative, including zero and missing values`);
    return visible;
  }));
  const fixedBefore = await historicalTimings();
  await page.waitForFunction(before => {
    const row = [...document.querySelectorAll('.processes-row')].find(node => node.textContent.includes('Main watcher'));
    const match = row?.querySelector('.processes-timing')?.textContent.match(/已运行 (\d+):(\d{2})/);
    return match && Number(match[1]) * 60 + Number(match[2]) > before;
  }, beforeElapsed);
  assert(elapsedSeconds((await runningTiming.innerText()).trim()) > beforeElapsed, 'one real UI heartbeat increases running time');
  assert.deepEqual(await historicalTimings(), fixedBefore, 'completed durations and missing timing remain fixed while running time grows');
  for (const theme of ['light', 'dark']) {
    await page.setViewportSize({ width: 320, height: 900 });
    await page.evaluate(theme => document.documentElement.classList.toggle('dark', theme === 'dark'), theme);
    await compactRows(page, undefined, false);
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), '320px list has no horizontal overflow');
    await page.screenshot({ path: `/tmp/process-cards-timing-${theme}.png`, fullPage: true });
    await page.screenshot({ path: '/tmp/process-actions-separated.png', fullPage: true });
    for (const item of initialRows.slice(0, 2)) {
      await page.locator('.processes-row').filter({ hasText: item.note }).getByRole('button', { name: item.note, exact: true }).click();
      await waitOutput(`${item.agent_id} ANSI红色`);
      await detailChrome(page, item, { name: 'Fixture device', title: 'Fixture device · local', icon: '.device-type-icon-local' });
      assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), '320px detail has no horizontal overflow');
      await page.screenshot({ path: `/tmp/process-detail-facts-${item.agent_id}-${theme}.png`, fullPage: true });
      await page.getByRole('button', { name: '返回列表', exact: true }).click();
    }
  }
  // The device tag follows the panel's own width: a narrow panel keeps it to the type icon so a
  // short title stays on one line, and a wide one brings the name back. The tooltip carries the
  // name in both states, and nothing else in the row moves.
  {
    const rowOf = note => page.locator('.processes-row').filter({ hasText: note });
    const short = 'Child A watcher';
    const read = async () => ({
      panel: Math.round((await page.locator('.processes-panel').boundingBox()).width),
      nameVisible: await rowOf(short).locator('.processes-row-device-name').isVisible(),
      tagWidth: Math.round((await rowOf(short).locator('.processes-row-device').boundingBox()).width),
      titleHeight: Math.round((await rowOf(short).locator('.processes-row-description').boundingBox()).height),
    });
    const states = [];
    for (const width of [320, 440, 460, 600]) {
      await page.setViewportSize({ width, height: 900 });
      await compactRows(page, undefined, width >= 460);
      const state = await read();
      assert.equal(state.panel, width, `the panel takes the ${width}px viewport`);
      assert.equal(state.nameVisible, width >= 460, `${width}px: the device name is ${width >= 460 ? 'shown' : 'hidden'}`);
      if (width < 460) assert(state.tagWidth <= 24, `${width}px: the tag is the icon alone (${state.tagWidth}px)`);
      states.push(state);
    }
    // A short title never wraps in either state.
    assert(states.every(state => state.titleHeight === states[0].titleHeight), 'a short title keeps one line at every panel width');
    // Crossing the threshold is the only thing that changes: the name returns and the tag grows.
    assert.equal(states[1].nameVisible, false); assert.equal(states[2].nameVisible, true);
    assert(states[2].tagWidth > states[1].tagWidth + 40, 'the tag grows by the name when the name returns');
    console.log('PASS device tag follows the panel width: icon only below 460px, icon and name above it, short titles never wrap');
    // Leave the viewport narrow, as the loop above left it: the next block is a 320px check too.
    await page.setViewportSize({ width: 320, height: 900 });
  }
  rows = initialRows.map(item => ({ ...item, started_at: startedAt - 12 * 60 * 60 }));
  await refresh();
  await page.evaluate(async () => {
    (await import('/src/composables/useLocale.ts')).setLocale('en');
    window.processFixture.stoppingKeys.value = window.processFixture.registry.items.value.map(process =>
      JSON.stringify(['fixture', process.agent_id, process.device_id, process.process_id, process.call_id]));
  });
  await page.getByRole('button', { name: 'Stopping…', exact: true }).first().waitFor();
  for (const card of await page.locator('.processes-row').all()) {
    const boxes = await card.locator('.processes-row-meta > *').evaluateAll(nodes => nodes.map(node => {
      const rect = node.getBoundingClientRect();
      return { y: rect.y + rect.height / 2, right: rect.right };
    }));
    assert(boxes.every(box => Math.abs(box.y - boxes[0].y) <= 1), '320px English long duration and stopping remain on one metadata line');
    assert(boxes.every(box => box.right <= 320), 'English stopping controls remain inside the narrow panel');
    assert.match(await card.locator('.processes-timing').getAttribute('title'), /Running for 12:/, 'truncated duration remains available in the tooltip');
  }
  await page.evaluate(async () => {
    window.processFixture.stoppingKeys.value = [];
    (await import('/src/composables/useLocale.ts')).setLocale('zh-CN');
  });
  rows = [
    row('main', 'Unregistered running record', 'running', { registered: false }),
    row('main', 'Empty call identity', 'running', { call_id: '' }),
    row('main', 'Whitespace call identity', 'running', { call_id: '   ' }),
  ];
  await refresh();
  assert.equal(await page.getByRole('button', { name: '停止', exact: true }).count(), 0, 'unregistered and empty/whitespace call identities cannot stop');
  rows = [...initialRows]; await refresh();
  console.log('PASS task card layout, live elapsed timing, fixed/zero/missing historical durations and 320px light/dark screenshots');
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.evaluate(() => document.documentElement.classList.remove('dark'));
  // A long command is bounded: the facts block keeps a ceiling and scrolls inside it, so the
  // output area below stays visible instead of being pushed off the panel.
  {
    rows = [hugeCommandRow];
    await refresh();
    await page.locator('.processes-row').filter({ hasText: hugeCommandNote }).locator('.processes-row-meta').click({ position: { x: 2, y: 2 } });
    await page.locator('.processes-detail-facts').waitFor();
    const facts = page.locator('.processes-detail-facts');
    const { panelHeight, factsHeight, scrollable, outputHeight, commandText } = await page.evaluate(() => {
      const box = el => el.getBoundingClientRect().height;
      const block = document.querySelector('.processes-detail-facts');
      return {
        panelHeight: box(document.querySelector('.processes-panel')),
        factsHeight: box(block), scrollable: block.scrollHeight > block.clientHeight + 1,
        outputHeight: box(document.querySelector('.process-output-terminal')),
        commandText: document.querySelector('.processes-detail-command').textContent,
      };
    });
    assert.equal(commandText, hugeCommand, 'the long command is shown whole');
    assert.ok(factsHeight <= 250 + 1, `the facts block is bounded (${Math.round(factsHeight)}px of a ${Math.round(panelHeight)}px panel)`);
    assert.ok(scrollable, 'the command that does not fit scrolls inside the facts block');
    assert.ok(outputHeight >= 120, `the output area stays visible below the facts (${Math.round(outputHeight)}px)`);
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true, 'the long command causes no horizontal overflow');
    await facts.evaluate(block => { block.scrollTop = block.scrollHeight; });
    const scrolled = await facts.evaluate(block => ({ top: block.scrollTop, text: block.querySelector('.processes-detail-command').textContent }));
    assert(scrolled.top > 0 && scrolled.text === hugeCommand, 'scrolling reaches the rest of the command without altering it');
    await page.getByRole('button', { name: '返回列表', exact: true }).click();
    console.log('PASS long command: the facts block is bounded and scrollable, and the output stays visible');
  }
  await compactRows(page);
  const listLayout = ['.processes-toolbar', '.processes-list', '.processes-rows', '.processes-row'];
  const detailLayout = ['.processes-toolbar', '.processes-detail', '.processes-detail-summary', '.processes-detail-output', '.process-output-status', '.process-output-terminal', '.process-output-terminal .xterm'];
  await stableRefresh(page, listLayout, gate => { listGate = gate; }, 'populated registry');
  rows = []; await refresh();
  await page.locator('.processes-empty').waitFor();
  await stableRefresh(page, ['.processes-toolbar', '.processes-list', '.processes-empty'], gate => { listGate = gate; }, 'loaded empty registry');
  assert.equal(await page.locator('.processes-empty').count(), 1, 'loaded empty result remains visible throughout refresh');
  rows = [...initialRows]; await refresh();
  await page.locator('.processes-row').nth(2).waitFor();
  for (const item of initialRows) {
    await page.locator('.processes-row').filter({ hasText: item.note }).locator('.processes-row-main').click();
    await waitOutput(`${item.agent_id} ANSI红色`);
    assert.deepEqual(logs().at(-1).body, { session_id: 'fixture', agent_id: item.agent_id, process_id: 'shared-id', call_id: item.call_id, offset: 0 });
    assert.match(await text(), /progress 2/); assert.doesNotMatch(await text(), /progress 1|\x1b/);
    assert(await page.locator('.xterm-rows .xterm-fg-1').count() > 0, 'ANSI is rendered by xterm');
    await page.locator('.processes-toolbar button').first().click();
  }
  await page.locator('.processes-row').filter({ hasText: 'Child A watcher' }).getByRole('button', { name: 'Child A watcher', exact: true }).click();
  await waitOutput('child-a ANSI红色');
  output.set('child-a', output.get('child-a') + 'incremental 更新\r\n');
  await waitOutput('incremental 更新');
  const consumed = Buffer.byteLength(output.get('child-a'));
  let refreshLogCheckpoint = logs().length;
  await stableRefresh(page, detailLayout, gate => { listGate = gate; }, 'selected registered output', refresh);
  assert(logs().length > refreshLogCheckpoint, 'selected log continues reconnecting during delayed registry refresh');
  assert(logs().slice(refreshLogCheckpoint).every(call => call.body.offset >= consumed), 'registry refresh never resets the selected log cursor');

  // A completed SSE response reconnects using the same xterm and reserved status row.
  await page.waitForFunction(() => document.querySelector('.process-output-status')?.textContent.trim() === '');
  const streamLayout = await layout(page, detailLayout, true);
  assert.equal((await page.locator('.process-output-status').boundingBox()).height, 28, 'streaming reserves a 28px status bar');
  const reconnectGate = deferredRoute(); logGate = reconnectGate;
  await reconnectGate.entered;
  try {
    await page.locator('.process-output-status').filter({ hasText: '正在获取最新输出' }).waitFor();
    assert.deepEqual(await layout(page, detailLayout), streamLayout, 'SSE reconnect status does not move or resize xterm');
    assert.equal(logs().at(-1).body.offset, consumed, 'SSE reconnect uses the consumed byte cursor');
  } finally { reconnectGate.release(); }
  await page.waitForFunction(() => document.querySelector('.process-output-status')?.textContent.trim() === '');
  assert.deepEqual(await layout(page, detailLayout), streamLayout, 'SSE streaming recovery preserves terminal geometry');
  await page.evaluate(() => { window.processFixture.active.value = false; });
  await page.locator('.process-output-terminal').waitFor({ state: 'detached' });
  let checkpoint = logs().length;
  await page.waitForTimeout(1150);
  assert.equal(logs().length, checkpoint, 'inactive dock pauses SSE reconnects');
  output.set('child-a', output.get('child-a') + 'resumed exactly once\r\n');
  await page.evaluate(() => { window.processFixture.active.value = true; });
  await waitOutput('resumed exactly once');
  assert.equal(logs()[checkpoint].body.offset, 0, 'returning to the selected process rebuilds its display from the output stream');
  assert.equal((await text()).split('incremental 更新').length - 1, 1);
  assert.equal((await text()).split('resumed exactly once').length - 1, 1);
  await page.locator('.xterm-helper-textarea').focus(); await page.keyboard.type('do not execute'); await page.keyboard.press('Enter');
  await page.setViewportSize({ width: 1100, height: 800 });
  assert.equal(await page.locator('.processes-panel input, .processes-panel [contenteditable="true"]').count(), 0);
  assert.equal(await page.getByRole('button', { name: /新建终端|New terminal|停止|Stop process/i }).count(), 0);
  assert.doesNotMatch(await text(), /do not execute/, 'disableStdin prevents command echo as well as API input');
  assert.equal(calls.filter(call => /\/terminals\/|\/processes\/stop/.test(call.path)).length, 0, 'typing/resizing read-only xterm cannot write to a terminal or process');

  // A failed registry read retains the latest facts; a retry uses the same real API.
  listError = true; await refresh();
  await page.locator('.processes-notice[role="alert"]').filter({ hasText: 'registry temporarily unavailable' }).waitFor();
  assert.equal(await page.evaluate(() => window.processFixture.registry.items.value.length), 3);
  assert.match(await text(), /incremental 更新/);
  listError = false;
  await page.locator('.processes-notice[role="alert"] button').click();
  await page.locator('.processes-notice[role="alert"]').waitFor({ state: 'detached' });
  rows = rows.filter(item => item.agent_id !== 'child-a'); await refresh();
  assert.match(await page.locator('.processes-detail-owner .processes-state').innerText(), /运行中/);
  assert.match(await text(), /incremental 更新/);
  assert.doesNotMatch(await page.locator('.processes-detail').innerText(), /已完成|成功|completed|succeeded/i);
  refreshLogCheckpoint = logs().length;
  await stableRefresh(page, detailLayout, gate => { listGate = gate; }, 'selected output removed from registry', refresh);
  assert(logs().length > refreshLogCheckpoint, 'unregistered selected log keeps observing during delayed refresh');
  assert(logs().slice(refreshLogCheckpoint).every(call => call.body.offset >= Buffer.byteLength(output.get('child-a'))), 'unregistered selected output retains its log cursor');
  assert.match(await text(), /incremental 更新/);
  console.log('PASS delayed populated/empty/unregistered registry refresh and SSE reconnect preserve geometry, xterm identity and log cursor');
  console.log('PASS all-agent registry, exact identities, ANSI updates, readonly output, pause/resume and registry retry/missing facts');

  // Historical records remain distinct by call, including reused process IDs.
  await page.locator('.processes-toolbar button').first().click();
  rows = [...allRows]; await refresh();
  assert.equal(await page.locator('.processes-row').count(), allRows.length);
  assert.equal(await page.evaluate(() => window.processFixture.registry.activeItems.value.length), 3, 'only active running records enter the chip projection');
  logMode = 'normal';
  const ambiguous = await page.evaluate(async () => {
    const response = await fetch('/api/sessions/processes/log', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ session_id: 'fixture', agent_id: 'main', process_id: 'shared-id', offset: 0 }) });
    return { status: response.status, data: await response.json() };
  });
  assert.equal(ambiguous.status, 400, 'reused pid without a call_id must be rejected rather than guessing');
  assert.equal(ambiguous.data.code, 'INVALID_ARGUMENT');
  for (const item of historyRows) {
    const processRow = page.locator('.processes-row').filter({ hasText: item.note });
    assert.equal(await processRow.locator('.processes-state').getAttribute('data-state'), item.state);
    assert.equal((await processRow.locator('.processes-state').innerText()).trim(), stateLabels[item.state]);
    assert.equal(await processRow.getByRole('button', { name: '停止', exact: true }).count(), 0, `${item.note}: terminal, unknown and inactive records cannot stop`);
    await processRow.locator('.processes-row-main').click();
    assert.equal(await page.locator('.processes-detail-owner .processes-state').getAttribute('data-state'), item.state, 'same pid across calls must not borrow the running record state');
    await detailChrome(page, item, { name: 'Fixture device', title: 'Fixture device · local', icon: '.device-type-icon-local' });
    await waitOutput(`${item.call_id}: ${item.note} isolated historical output`);
    assert.equal(logs().at(-1).body.call_id, item.call_id, 'historical output is routed by the selected call');
    assert.doesNotMatch(await text(), /main ANSI红色|child-a ANSI红色|child-b ANSI红色/, 'historical selection cannot display the newer call output');
    assert.doesNotMatch(await page.locator('.processes-detail').innerText(), /日志流已结束/);
    await page.locator('.processes-toolbar button').first().click();
  }
  await page.locator('.processes-row').filter({ hasText: 'Main watcher' }).locator('.processes-row-main').click();
  await waitOutput('main ANSI红色');
  assert.equal(logs().at(-1).body.call_id, 'new-call', 'returning to the reused pid routes to the new call');
  assert.doesNotMatch(await text(), /old-call|isolated historical output/);
  await page.locator('.processes-toolbar button').first().click();
  rows = [...initialRows]; await refresh();
  logMode = 'ended';
  const endedListCheckpoint = calls.filter(call => call.path === '/api/sessions/processes').length;
  await page.locator('.processes-row').filter({ hasText: 'Main watcher' }).locator('.processes-row-main').click();
  await page.waitForFunction(() => document.querySelector('.process-output-status')?.textContent.trim() === '');
  assert(calls.filter(call => call.path === '/api/sessions/processes').length > endedListCheckpoint, 'an ended log refreshes authoritative lifecycle records');
  assert.equal(await page.locator('.processes-detail-owner .processes-state').getAttribute('data-state'), 'running', 'log end cannot settle the process');
  assert.doesNotMatch(await page.locator('.processes-detail').innerText(), /日志流已结束/);
  console.log('PASS historical lifecycle states, active-only projection, reused-pid call selection and authoritative end refresh');

  // Error frames and unreachable devices are retryable failures, never successful endings.
  for (const mode of ['error', 'device_unreachable']) {
    await page.locator('.processes-toolbar button').first().click();
    logMode = mode;
    await page.locator('.processes-row').filter({ hasText: 'Main watcher' }).getByRole('button', { name: 'Main watcher', exact: true }).click();
    const alert = page.locator('.process-output-status[role="alert"]');
    await alert.waitFor();
    assert.match(await alert.innerText(), mode === 'error' ? /LOG_READ_FAILED/ : /当前设备无法连接，请确认设备服务已启动且网络正常后重试/);
    assert.doesNotMatch(await alert.innerText(), /已结束|成功|completed|succeeded/i);
    logMode = 'normal'; checkpoint = logs().length;
    await alert.getByRole('button').click(); await waitOutput('main ANSI红色');
    assert(logs().length > checkpoint, 'retry reopens actual log endpoint');
  }
  // Hold an old-session response across navigation, then release it after the new output renders.
  await page.locator('.processes-toolbar button').first().click();
  logMode = 'hold'; await page.locator('.processes-row').filter({ hasText: 'Main watcher' }).getByRole('button', { name: 'Main watcher', exact: true }).click();
  await page.waitForFunction(() => document.querySelector('.process-output-terminal .xterm'));
  await assert.doesNotReject(async () => { for (let n = 0; !heldLog && n < 100; n++) await page.waitForTimeout(20); assert(heldLog); });
  logMode = 'normal';
  output.set('main', 'new session clean output\r\n');
  await page.evaluate(() => { window.processFixture.session.value = 'next-session'; });
  await page.locator('.processes-row').filter({ hasText: 'Main watcher' }).getByRole('button', { name: 'Main watcher', exact: true }).click();
  await waitOutput('new session clean output');
  await heldLog.fulfill({ contentType: 'text/event-stream', body: frame({ type: 'log', data: 'STALE SESSION OUTPUT\r\n', next_offset: 22 }) }).catch(error => { if (!/closed|handled|abort/i.test(error.message)) throw error; });
  await page.waitForTimeout(150);
  assert.doesNotMatch(await text(), /STALE SESSION OUTPUT|main ANSI红色/);
  assert.deepEqual(logs().at(-1).body, { session_id: 'next-session', agent_id: 'main', process_id: 'shared-id', call_id: 'new-call', offset: 0 });
  assert.deepEqual(unexpected, []); assert.deepEqual(errors, []);
  await page.close();
  console.log('PASS retryable log errors/device-unreachable and stale-session stream isolation');

  // Serve current source with Vite, reuse only isolated API responses from the common server.
  // No common fixture file or generated build needs to change for this scenario.
  fixtureServer = spawn(process.execPath, [fileURLToPath(new URL('./engineConnections.fixture-server.mjs', import.meta.url))], { stdio: ['ignore', 'pipe', 'pipe'] });
  const apiOrigin = await new Promise((resolve, reject) => {
    let out = ''; const timer = setTimeout(() => reject(new Error('API fixture startup timed out')), 10000);
    fixtureServer.once('error', reject);
    fixtureServer.stdout.on('data', chunk => { out += chunk; const match = out.match(/ENGINE_FIXTURE_URL=(http:\/\/127\.0\.0\.1:\d+)/); if (match) { clearTimeout(timer); resolve(match[1]); } });
  });
  const chat = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1500, height: 1000 } });
  chat.setDefaultTimeout(20000);
  const chatCalls = [], chatErrors = [], chatUnexpected = [];
  let chatListGate, chatStopGate;
  let chatStopFailure = false, chatStopSettle = false;
  const directoryUpdatesPath = '/api/sessions/processes/directory/updates';
  const completionFixtures = new Map();
  chat.on('pageerror', error => chatErrors.push(error.message));
  const chatRows = allRows.map(item => ({ ...item, agent_id: item.agent_id === 'main' ? 'same-agent-id' : item.agent_id }));
  // AgentSnapshot todos use content/status, not the TaskItem subject/state view fields.
  const childTodos = [
    { id: 'child-done', content: '子任务已完成', status: 'completed' },
    { id: 'child-active', content: '子任务进行中', status: 'in_progress' },
    { id: 'child-pending', content: '子任务待处理', status: 'pending' },
  ];
  const mainAgentId = 'same-agent-id';
  const children = ['child-a', 'child-b'].map(agentId => ({
    agent_id: agentId,
    parent_call_id: `dispatch-${agentId}`,
    name: 'custom',
    label: `Fixture ${agentId}`,
    status: 'running',
    run_id: `run-${agentId}`,
    last_title: `观察 ${agentId}`,
    last_outcome: null,
    suspended: false,
    dispatch_run: null,
    started_at: null,
    finished_at: null,
    last_reason: null,
    result_preview: '',
  }));
  await installObservationFixture(chat);
  await chat.route('**/api/**', async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname;
    if (!path.startsWith('/api/')) return route.continue();
    const body = req.postData() ? req.postDataJSON() : null;
    chatCalls.push({ path, body, method: req.method() });
    const json = value => route.fulfill({ contentType: 'application/json', body: JSON.stringify(value) });
    // The independently mounted child detail loads the current custom-agent catalogue.
    if (path === '/api/subagents' && req.method() === 'GET') return json({ items: [] });
    if (isSessionCatalogRequest(path) && req.method() === 'GET') {
      const response = await route.fetch({ url: apiOrigin + '/api/sessions' });
      const result = await response.json();
      const local = result.items.find(item => item.id === 'local-history');
      if (local) result.items.push({ ...local, id: 'next-local-history', title: 'Next local fixture history' });
      if (local) {
        for (const id of completionFixtures.keys()) result.items.push({ ...local, id, title: 'Process completion fixture' });
      }
      return fulfillSessionCatalog(route, result.items);
    }
    if (path === '/api/sessions/processes') {
      const fixture = completionFixtures.get(body.session_id);
      if (fixture) {
        if (body.before === 'fixture-completion-page-2') return json({ page: directoryPage(fixture.history.slice(64, 128), 'fixture-completion-page-3') });
        assert.deepEqual(body, { session_id: body.session_id }, 'settlement must arrive through directory SSE');
        return json({ registered: directoryPage(fixture.running),
          history: directoryPage(fixture.history.slice(0, 64), 'fixture-completion-page-2'),
          observation_cursor: 'fixture-completion-before' });
      }
      if (chatListGate) { const gate = chatListGate; chatListGate = undefined; gate.enter(); await gate.response; }
      return json(processResponse(chatRows, body, true));
    }
    if (path === directoryUpdatesPath) {
      const fixture = completionFixtures.get(body.session_id);
      if (fixture) {
        if (body.observation_cursor === 'fixture-completion-after') {
          return route.fulfill({ contentType: 'text/event-stream', body: ': keep-alive\n\n' });
        }
        assert.deepEqual(body, { session_id: body.session_id, observation_cursor: 'fixture-completion-before' });
        assert.equal(++fixture.deliveries, 1, 'only one observation may receive this completion');
        fixture.gate.enter();
        await fixture.gate.response;
        return route.fulfill({ contentType: 'text/event-stream', body: `event: changes\ndata: ${fixture.data}\n\n` });
      }
      assert.equal(body.session_id === 'local-history' || body.session_id === 'next-local-history', true);
      assert.equal(typeof body.observation_cursor, 'string');
      const entries = chatRows.filter(item => item.revision && item.revision > 1);
      return route.fulfill({ contentType: 'text/event-stream',
        body: 'event: changes\ndata: ' + JSON.stringify({ entries, observation_cursor: 'fixture-process-current' }) + '\n\n' });
    }
    if (path === '/api/sessions/processes/stop') {
      assert.equal(req.method(), 'POST');
      assert.deepEqual(Object.keys(body).sort(), ['agent_id', 'call_id', 'process_id', 'session_id'], 'stop has exactly four identity fields and no grace_seconds');
      const addressed = chatRows.find(item => item.agent_id === body.agent_id && item.process_id === body.process_id && item.call_id === body.call_id);
      assert(addressed, 'stop addresses one exact lifecycle call');
      const fail = chatStopFailure, settle = chatStopSettle;
      if (chatStopGate) { const gate = chatStopGate; chatStopGate = undefined; gate.enter(); await gate.response; }
      if (fail) return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'fixture stop unavailable', code: 'SERVICE_UNAVAILABLE' }) });
      if (settle) Object.assign(addressed, { revision: 2, state: 'stopped', active: false, registered: false, finished_at: startedAt + 150, duration_ms: 150000 });
      return json({ stopped: true });
    }
    if (path === '/api/sessions/processes/log') {
      const addressed = chatRows.find(item => item.agent_id === body.agent_id && item.process_id === body.process_id && item.call_id === body.call_id);
      assert(addressed, `real ChatView must include the exact selected call_id: ${JSON.stringify(body)}`);
      const bytes = Buffer.from(`${addressed.agent_id} ChatView log\r\n`);
      assert(body.offset <= bytes.length);
      return route.fulfill({ contentType: 'text/event-stream', body: body.offset < bytes.length ? frame({ type: 'log', data: bytes.subarray(body.offset).toString(), next_offset: bytes.length }) : '' });
    }
    if (path === '/api/sessions/timeline/read' && req.method() === 'POST'
      && (['local-history', 'next-local-history'].includes(body?.session_id) || completionFixtures.has(body?.session_id))
      && body.run_id === undefined && body.before === undefined) {
      const isMain = body.agent_id === mainAgentId;
      const child = children.find(item => item.agent_id === body.agent_id);
      if (isMain || child) {
        return json(observationOpening(body.session_id, body.agent_id, {
          mainAgentId,
          runId: child?.run_id,
          subagents: isMain ? children : [],
          agent: child?.agent_id === 'child-b' ? { todos: childTodos } : undefined,
        }));
      }
    }
    // Only known read endpoints and the read marker may reach the disposable API server.
    const allowed = ['/api/auth/me', '/api/engine-connections', '/api/sessions', '/api/sessions/status', '/api/sessions/accepted-rules', '/api/sessions/mark-read', '/api/permission/presets', '/api/models', '/api/models/available', '/api/models/model-policy', '/api/devices', '/api/devices/status', '/api/settings', '/api/projects', '/api/providers', '/api/tools', '/api/skills', '/api/agents', '/api/terminals/list'];
    if (!allowed.includes(path)) {
      chatUnexpected.push({ path, body });
      return route.fulfill({ status: 501, contentType: 'application/json', body: '{"error":"Unexpected chat fixture API","code":"FIXTURE_UNEXPECTED_API"}' });
    }
    const response = await route.fetch({ url: apiOrigin + path + url.search });
    if (response.status() >= 400) chatUnexpected.push({ path, status: response.status() });
    return route.fulfill({ response });
  });
  await chat.goto(`${origin}/#/chat/local-history`);
  await chat.locator('.process-header').waitFor();
  assert.equal(chatCalls.filter(call => call.path === '/api/sessions/timeline/read' && call.body.agent_id !== 'same-agent-id').length, 0, 'child timelines were never opened');
  assert.equal((await chat.locator('.process-header').innerText()).trim(), '1', 'main chip counts only its own active running records, excluding child agents, historical and device-exited records');
  await chat.locator('.process-header').click();
  const moreHistory = chat.getByRole('button', { name: '加载更早的进程' });
  await moreHistory.click();
  await moreHistory.waitFor({ state: 'hidden' });
  await chat.locator('.sd-tab.active').filter({ hasText: /后台进程/ }).waitFor();
  assert.equal(await chat.locator('.sd-tab.active').filter({ hasText: /^终端$/ }).count(), 0);
  await chat.locator('.sd-panel-body.is-active .processes-row').nth(chatRows.length - 1).waitFor();
  assert.equal(await chat.locator('.sd-panel-body.is-active .processes-row').count(), chatRows.length);
  assert.equal(await chat.locator('.processes-group').count(), 0);
  for (const item of chatRows) {
    const processRow = chat.locator('.sd-panel-body.is-active .processes-row').filter({ hasText: item.note });
    assert.equal(await processRow.locator('.processes-state').getAttribute('data-state'), item.state);
    assert.equal((await processRow.locator('.processes-state').innerText()).trim(), stateLabels[item.state]);
    assert.match(await processRow.innerText(), item.agent_id === 'same-agent-id' ? /主代理/ : /子代理/);
    // The real ChatView resolves devices through the product catalog; this session's device is not
    // a managed one there, so the tag falls back to the raw id instead of an invented name.
    const deviceTag = processRow.locator('.processes-row-device');
    // Read the text content rather than the visible text: on a narrow panel the name is hidden
    // and only the icon shows, but what the row resolves to must still be the raw id.
    assert.equal((await deviceTag.textContent()).trim(), item.device, `${item.note}: a device outside the catalog resolves to its raw id`);
    assert.equal(await deviceTag.getAttribute('title'), item.device, `${item.note}: no invented name in the tooltip`);
    assert.equal(await deviceTag.locator('.device-type-icon-fallback').count(), 1, `${item.note}: an unknown device type takes the fallback icon`);
  }
  assert.doesNotMatch(await chat.locator('.sd-panel-body.is-active .processes-list').innerText(), /same-agent-id|child-a|child-b/);
  assert.equal(chatCalls.filter(call => call.path === '/api/sessions/processes/log').length, 0, 'chip opens the list without observing arbitrary logs');
  await stableRefresh(chat, listLayout, gate => { chatListGate = gate; }, 'real ChatView populated registry');
  await chat.locator('.sd-panel-body.is-active .processes-row').filter({ hasText: 'Child B watcher' }).getByRole('button', { name: 'Child B watcher', exact: true }).click();
  await chat.waitForFunction(() => document.querySelector('.sd-panel-body.is-active .xterm-rows')?.textContent.includes('child-b ChatView log'));
  assert.deepEqual(chatCalls.find(call => call.path === '/api/sessions/processes/log').body, { session_id: 'local-history', agent_id: 'child-b', process_id: 'shared-id', call_id: initialRows[2].call_id, offset: 0 });
  const chatLogCheckpoint = chatCalls.filter(call => call.path === '/api/sessions/processes/log').length;
  // The fixture invokes the real panel refresh handler while detail intentionally has no refresh action.
  const refreshChatRegistry = () => chat.evaluate(() => {
    const panel = document.querySelector('.sd-panel-body.is-active .processes-panel').__vueParentComponent;
    return panel.vnode.props.onRefresh();
  });
  await stableRefresh(chat, detailLayout, gate => { chatListGate = gate; }, 'real ChatView selected output', refreshChatRegistry);
  const chatLogBytes = Buffer.byteLength('child-b ChatView log\r\n');
  assert(chatCalls.filter(call => call.path === '/api/sessions/processes/log').length > chatLogCheckpoint, 'real ChatView keeps observing selected output while registry refresh is pending');
  assert(chatCalls.filter(call => call.path === '/api/sessions/processes/log').slice(chatLogCheckpoint).every(call => call.body.offset === chatLogBytes), 'real ChatView refresh retains the log cursor');
  await detailChrome(chat, chatRows.find(item => item.note === 'Child B watcher'));
  await chat.locator('.sd-panel-body.is-active .processes-toolbar').getByRole('button', { name: '查看子代理对话' }).click();
  await chat.locator('.sd-panel-body.is-active .sa-detail').waitFor();
  const childChip = chat.locator('.sd-panel-body.is-active .sa-detail .process-header');
  await childChip.waitFor();
  assert.equal((await childChip.innerText()).trim(), '1', 'child entry uses the injected active projection, excluding historical records for the same agent');
  assert(chatCalls.some(call => call.path === '/api/sessions/timeline/read' && call.body.agent_id === 'child-b'), 'process agent action opens the real child conversation');
  assert.equal(await chat.locator('.sa-detail .process-popover').count(), 0, 'child process entry has no local popup');
  async function childFooter(label, { wide = false } = {}) {
    const detail = chat.locator('.sa-detail');
    const task = detail.getByRole('button', { name: /\(2\/3\)/ });
    await task.waitFor();
    await chat.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const geometry = await detail.evaluate(root => {
      const bounds = selector => {
        const node = selector === ':scope' ? root : root.querySelector(selector), r = node.getBoundingClientRect();
        return { x: r.x, width: r.width, right: r.right, client: node.clientWidth, scroll: node.scrollWidth };
      };
      return { detail: bounds(':scope'), chips: bounds('.sa-detail-footer-chips'), shell: bounds('.sa-status-shell'), task: bounds('.task-step-header'),
        pageOverflow: document.documentElement.scrollWidth > innerWidth + 1 };
    });
    if (wide) assert(geometry.detail.width >= 1100, `${label}: genuinely wide child detail exercises the centered maximum width`);
    assert(Math.abs(geometry.chips.x - geometry.shell.x) <= 1, `${label}: chips and status shell share left edge: ${JSON.stringify(geometry)}`);
    assert(Math.abs(geometry.chips.width - geometry.shell.width) <= 1, `${label}: chips and status shell share border-box width`);
    assert(Math.abs(geometry.task.x - geometry.shell.x) <= 1, `${label}: task border starts at the status shell border`);
    for (const [name, rect] of Object.entries(geometry).filter(([name]) => name !== 'pageOverflow')) {
      assert(rect.x >= geometry.detail.x - 1 && rect.right <= geometry.detail.right + 1, `${label}: ${name} stays within detail bounds`);
      assert(rect.scroll <= rect.client + 1, `${label}: ${name} has no horizontal overflow`);
    }
    assert.equal(geometry.pageOverflow, false, `${label}: no page overflow`);
    const colors = await task.evaluate(el => {
      const actual = ['.task-progress-done', '.task-progress-divider', '.task-progress-total'].map(selector => getComputedStyle(el.querySelector(selector)).color);
      const probe = document.createElement('span'); el.append(probe);
      const expected = ['--color-primary', '--color-text-tertiary', '--color-text-secondary'].map(token => {
        probe.style.color = `var(${token})`; return getComputedStyle(probe).color;
      });
      probe.remove(); return { actual, expected };
    });
    assert.notEqual(colors.actual[0], colors.actual[2], `${label}: N and M have distinct computed colors`);
    assert.deepEqual(colors.actual, colors.expected, `${label}: primary N, tertiary slash and secondary M`);
    assert.equal((await task.innerText()).replace(/\s/g, ''), '2/3');
    assert.match(await task.getAttribute('aria-label'), /2\/3/);
    assert.match(await task.getAttribute('title'), /2\/3/);
    await task.click();
    const dialog = chat.getByRole('dialog').filter({ hasText: '子任务已完成' });
    await dialog.waitFor();
    for (const todo of childTodos) await dialog.getByText(todo.content, { exact: true }).waitFor();
    assert.equal(await task.getAttribute('aria-expanded'), 'true', `${label}: task selection opens details`);
    await task.click(); await dialog.waitFor({ state: 'hidden' });
    console.log(`PASS ${label}: footer geometry ${JSON.stringify(geometry)}, progress colors ${JSON.stringify(colors.actual)}`);
  }
  for (const theme of ['light', 'dark']) {
    await chat.evaluate(theme => document.documentElement.classList.toggle('dark', theme === 'dark'), theme);
    await childFooter(`real ChatView ${theme}`);
  }
  await chat.evaluate(() => document.documentElement.classList.remove('dark'));
  const beforeChildEntryLogs = chatCalls.filter(call => call.path === '/api/sessions/processes/log').length;
  await childChip.click();
  await chat.locator('.sd-tab.active').filter({ hasText: /后台进程/ }).waitFor();
  await chat.locator('.sd-panel-body.is-active .processes-row').nth(chatRows.length - 1).waitFor();
  assert.equal(await chat.locator('.sd-panel-body.is-active .processes-row').count(), chatRows.length, 'child entry opens the same complete session process history as the main chip');
  assert.equal(chatCalls.filter(call => call.path === '/api/sessions/processes/log').length, beforeChildEntryLogs, 'child entry opens the list without choosing a log');
  assert.equal(await chat.locator('.process-popover').count(), 0, 'unified process tab replaces the former popup');
  assert.equal(chatCalls.filter(call => /\/terminals\/(open|create|input|resize|close)|\/processes\/stop/.test(call.path)).length, 0);
  assert.equal(await chat.locator('.sd-panel-body.is-active').getByRole('button', { name: /新建终端|New terminal/i }).count(), 0);
  // Exercise the real ChatView handler, including its synchronous guard beyond disabled UI.
  const stopCalls = () => chatCalls.filter(call => call.path === '/api/sessions/processes/stop');
  const listCalls = () => chatCalls.filter(call => call.path === '/api/sessions/processes');
  const stopRow = note => chat.locator('.sd-panel-body.is-active .processes-row').filter({ hasText: note });
  const emitStopTwice = note => chat.evaluate(note => {
    const panel = document.querySelector('.sd-panel-body.is-active .processes-panel').__vueParentComponent;
    const process = panel.props.processes.find(item => item.description === note);
    panel.emit('stop', process); panel.emit('stop', process);
  }, note);
  const noStopNavigation = async (logsBefore, timelinesBefore) => {
    assert.equal(await chat.locator('.sd-panel-body.is-active .processes-list').count(), 1, 'stop leaves the process list open');
    assert.equal(chatCalls.filter(call => call.path === '/api/sessions/processes/log').length, logsBefore, 'stop never opens output');
    assert.equal(chatCalls.filter(call => call.path === '/api/sessions/timeline/read').length, timelinesBefore, 'stop never opens an agent');
  };
  for (const item of chatRows) {
    assert.equal(await stopRow(item.note).getByRole('button', { name: '停止', exact: true }).count(), item.active && item.registered && item.state === 'running' && item.call_id.trim() ? 1 : 0, `${item.note}: stop follows authoritative eligibility`);
  }
  for (const target of ['metadata', 'padding']) {
    if (target === 'metadata') await stopRow('Child A watcher').locator('.processes-row-meta').click({ position: { x: 2, y: 2 } });
    else await stopRow('Child A watcher').click({ position: { x: 3, y: 3 } });
    await chat.locator('.sd-panel-body.is-active .processes-detail').waitFor();
    await chat.getByRole('button', { name: '返回列表', exact: true }).click();
  }
  const stopLogsBefore = chatCalls.filter(call => call.path === '/api/sessions/processes/log').length;
  const stopTimelinesBefore = chatCalls.filter(call => call.path === '/api/sessions/timeline/read').length;
  await noStopNavigation(stopLogsBefore, stopTimelinesBefore);
  // A successful acknowledgement alone must not synthesize a stopped record.
  let stopGate = deferredRoute(); chatStopGate = stopGate;
  const listsBeforeAck = listCalls().length;
  await stopRow('Main watcher').getByRole('button', { name: '停止', exact: true }).click();
  await stopGate.entered;
  assert(await stopRow('Main watcher').getByRole('button', { name: '正在停止…', exact: true }).isDisabled());
  await emitStopTwice('Main watcher');
  assert.equal(stopCalls().length, 1, 'pending repeated events cannot send another request');
  assert.deepEqual(stopCalls()[0].body, { session_id: 'local-history', process_id: 'shared-id', agent_id: 'same-agent-id', call_id: 'new-call' });
  await noStopNavigation(stopLogsBefore, stopTimelinesBefore);
  stopGate.release();
  await stopRow('Main watcher').getByRole('button', { name: '停止', exact: true }).waitFor();
  assert(listCalls().length > listsBeforeAck, 'successful stop only refreshes authoritative records');
  assert.equal(await stopRow('Main watcher').locator('.processes-state').getAttribute('data-state'), 'running', 'acknowledgement cannot invent stopped state');
  // Child failure remains on precisely its row, and a second click retries the same identity.
  chatStopFailure = true; stopGate = deferredRoute(); chatStopGate = stopGate;
  const listsBeforeFailure = listCalls().length;
  await stopRow('Child A watcher').getByRole('button', { name: '停止', exact: true }).click();
  await stopGate.entered;
  assert(await stopRow('Child A watcher').getByRole('button', { name: '正在停止…', exact: true }).isDisabled());
  assert(await stopRow('Child B watcher').getByRole('button', { name: '停止', exact: true }).isEnabled(), 'another child sharing pid stays independently actionable');
  await emitStopTwice('Child A watcher');
  assert.equal(stopCalls().length, 2);
  const childStopIdentity = { session_id: 'local-history', process_id: 'shared-id', agent_id: 'child-a', call_id: initialRows[1].call_id };
  assert.deepEqual(stopCalls().at(-1).body, childStopIdentity);
  stopGate.release();
  await stopRow('Child A watcher').getByRole('alert').filter({ hasText: 'fixture stop unavailable' }).waitFor();
  assert.equal(await stopRow('Main watcher').getByRole('alert').count(), 0);
  assert.equal(await stopRow('Child B watcher').getByRole('alert').count(), 0);
  assert.equal(listCalls().length, listsBeforeFailure, 'failure does not refresh or settle records');
  chatStopFailure = false; chatStopSettle = true;
  stopGate = deferredRoute(); chatStopGate = stopGate;
  await stopRow('Child A watcher').getByRole('button', { name: '停止', exact: true }).click();
  await stopGate.entered;
  assert.equal(await stopRow('Child A watcher').getByRole('alert').count(), 0, 'retry clears only the addressed row error');
  assert.deepEqual(stopCalls().at(-1).body, childStopIdentity);
  stopGate.release();
  await stopRow('Child A watcher').locator('.processes-state[data-state="stopped"]').waitFor();
  assert.equal(await stopRow('Child A watcher').getByRole('button', { name: '停止', exact: true }).count(), 0, 'fixture inactive stopped records remove the action');
  assert.equal(await stopRow('Child B watcher').getByRole('button', { name: '停止', exact: true }).count(), 1, 'another child with the same pid stays running');
  await noStopNavigation(stopLogsBefore, stopTimelinesBefore);
  chatStopSettle = false;
  // Switch session while a failed stop is in flight; old completion cannot poison new state.
  chatStopFailure = true; stopGate = deferredRoute(); chatStopGate = stopGate;
  await stopRow('Child B watcher').getByRole('button', { name: '停止', exact: true }).click();
  await stopGate.entered;
  await chat.evaluate(async () => {
    const panel = document.querySelector('.sd-panel-body.is-active .processes-panel').__vueParentComponent;
    await panel.appContext.config.globalProperties.$router.push('/chat/next-local-history');
  });
  await chat.locator('.process-header').first().click();
  await chat.waitForFunction(() => {
    const panel = document.querySelector('.sd-panel-body.is-active .processes-panel')?.__vueParentComponent;
    return panel?.props.sessionId === 'next-local-history' && panel.props.processes.length > 0;
  }).catch(async error => {
    console.log('Session switch diagnostic', await chat.evaluate(() => ({ url: location.href, text: document.body.innerText, panels: [...document.querySelectorAll('.processes-panel')].map(node => ({ session: node.__vueParentComponent.props.sessionId, rows: node.__vueParentComponent.props.processes.length })) })), chatUnexpected);
    throw error;
  });
  await stopRow('Child B watcher').getByRole('button', { name: '停止', exact: true }).waitFor();
  chatStopFailure = false;
  const newSessionGate = deferredRoute(); chatStopGate = newSessionGate;
  await stopRow('Child B watcher').getByRole('button', { name: '停止', exact: true }).click();
  await newSessionGate.entered;
  assert.equal(stopCalls().at(-1).body.session_id, 'next-local-history');
  stopGate.release();
  await chat.waitForTimeout(150);
  assert.equal(await stopRow('Child B watcher').getByRole('alert').count(), 0, 'old session failure cannot set a new session error');
  assert(await stopRow('Child B watcher').getByRole('button', { name: '正在停止…', exact: true }).isDisabled(), 'old completion cannot clear the current session pending key');
  newSessionGate.release();
  await stopRow('Child B watcher').getByRole('button', { name: '停止', exact: true }).waitFor();
  console.log('PASS real ChatView stop pending/double guard, exact main/child identities, failure retry, authoritative refresh and stale-session isolation');

  const finishedSizes = [];
  const currentProcess = row(mainAgentId, 'Measured process', 'running', { call_id: 'measured-start' });
  const siblingProcess = row('child-b', 'Still running');
  const completedProcess = { ...currentProcess, revision: 2, state: 'completed', active: false, registered: false,
    finished_at: startedAt + 100, duration_ms: 100000 };
  for (const historyCount of [136, 1136]) {
    const id = `process-measure-${historyCount}`;
    const gate = deferredRoute();
    const history = Array.from({ length: historyCount }, (_, i) => {
      const number = 1136 - i;
      return row(mainAgentId, `Cold process ${number}`, 'completed', {
        call_id: `cold-call-${number}`, started_at: startedAt - 2000 + number, duration_ms: 1,
      });
    });
    const data = JSON.stringify({ entries: [completedProcess], observation_cursor: 'fixture-completion-after' });
    const fixture = { gate, history, deliveries: 0, running: [currentProcess, siblingProcess], data };
    completionFixtures.set(id, fixture);
    try {
      await chat.goto(`${origin}/#/chat/${id}`);
      await Promise.all([
        chat.waitForRequest(request => new URL(request.url()).pathname === directoryUpdatesPath
          && request.postDataJSON()?.session_id === id
          && request.postDataJSON().observation_cursor === 'fixture-completion-before'),
        chat.locator('.process-header').first().click(),
      ]);
      const completedRow = stopRow(currentProcess.note);
      await completedRow.locator('.processes-state[data-state="running"]').waitFor();
      assert.equal(await chat.locator('.sd-panel-body.is-active .processes-row').count(), 66);
      await moreHistory.click();
      await stopRow('Cold process 1009').waitFor();
      assert.equal(await chat.locator('.sd-panel-body.is-active .processes-row').count(), 130);
      assert.equal(await stopRow('Cold process 1008').count(), 0);
      await gate.entered;

      const settlementResponse = chat.waitForResponse(response => new URL(response.url()).pathname === directoryUpdatesPath
        && response.request().postDataJSON()?.session_id === id
        && response.request().postDataJSON().observation_cursor === 'fixture-completion-before');
      const started = performance.now();
      gate.release();
      const [response, elapsed] = await Promise.all([
        settlementResponse,
        completedRow.locator('.processes-state[data-state="completed"]').waitFor({ state: 'visible' })
          .then(() => performance.now() - started),
      ]);
      assert.equal(response.status(), 200);
      const body = await response.text();
      assert.equal(body, `event: changes\ndata: ${fixture.data}\n\n`);
      assert.equal(await completedRow.getByRole('button', { name: '停止', exact: true }).count(), 0);
      assert.equal(await stopRow(siblingProcess.note).locator('.processes-state').getAttribute('data-state'), 'running');
      assert.equal(fixture.deliveries, 1);
      const dataBytes = Buffer.byteLength(body.split('\n')[1].slice('data: '.length));
      finishedSizes.push(dataBytes);
      console.log(`Process directory (${historyCount} cold rows) settlement SSE data=${dataBytes} B, fixture release to visible row=${elapsed.toFixed(2)} ms`);
    } finally {
      gate.release();
    }
  }
  assert.equal(finishedSizes[0], finishedSizes[1]);

  // Mount the real detail independently: SideDock's normal width would never reach the 860px cap.
  // Reuse the same observation fixture and child snapshot.
  await chat.route(`${origin}/subagent-footer-fixture`, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body style="margin:0"><div id="root"></div></body></html>' }));
  await chat.goto(`${origin}/subagent-footer-fixture`);
  await chat.evaluate(async () => {
    await Promise.all([import('/src/styles/tokens.css'), import('/src/styles/common.css'), import('/src/styles/theme/light.css'), import('/src/styles/theme/dark.css'), import('/node_modules/element-plus/dist/index.css')]);
    const { createApp, h } = await import('/node_modules/.vite/deps/vue.js');
    const { createPinia } = await import('/node_modules/.vite/deps/pinia.js');
    const { default: SubagentDetailPanel } = await import('/src/components/chat/SubagentDetailPanel.vue');
    const app = createApp({ render: () => h('main', { style: 'width:100%;height:100dvh;display:flex' }, [
      h(SubagentDetailPanel, { style: 'width:100%;min-width:0', sessionId: 'local-history', childAgentId: 'child-b',
        subagent: { id: 'child-b', task: '验证子详情页脚对齐', status: 'running', agentKind: 'custom', agentLabel: '测试子代理' } }),
    ]) });
    app.use(createPinia()).use((await import('/src/i18n/index.ts')).i18n);
    app.config.globalProperties.$t = (await import('/src/composables/useLocale.ts')).t;
    app.mount('#root');
  });
  for (const width of [320, 1200]) {
    await chat.setViewportSize({ width, height: 900 });
    for (const theme of ['light', 'dark']) {
      await chat.evaluate(theme => document.documentElement.classList.toggle('dark', theme === 'dark'), theme);
      await childFooter(`standalone child ${width}px ${theme}`, { wide: width > 860 });
    }
  }
  await chat.evaluate(() => document.documentElement.classList.remove('dark'));
  await chat.screenshot({ path: '/tmp/subagent-footer-aligned.png', fullPage: true });
  assert.deepEqual(chatUnexpected, []); assert.deepEqual(chatErrors, []);
  await chat.close();
  console.log('PASS real ChatView process chip opens independent processes SideDock tab, lists all agents and selects exact child log');
} finally {
  await browser.close();
  if (fixtureServer && fixtureServer.exitCode === null) { fixtureServer.kill('SIGTERM'); await once(fixtureServer, 'exit'); }
}
