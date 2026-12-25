import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

export async function exerciseHtmlActions(page, sid, agentId, calls) {
  const fence = '```html\n' + `<button>Choose B</button><output></output><script>
    const show = () => document.querySelector('output').textContent = JSON.stringify(window.anywhere_info?.());
    show(); addEventListener('anywhere_info_change', show);
    document.querySelector('button').onclick = () => { window.submitted = anywhere_action({choice:'B'}); anywhere_action('duplicate'); };
    window.autosend = window.anywhere_action?.('automatic');
  </script>` + '\n```';
  const answer = (seq, text) => ({ item_id: `answer-${seq}`, kind: 'assistant_message', seq, idx: 0, rev: seq, agent_id: agentId, text });
  const input = (seq, metadata) => ({ item_id: `input-${seq}`, kind: 'input', seq, idx: 0, rev: seq, agent_id: agentId,
    request_id: `request-${seq}`, received_at: seq, input: { kind: 'message', text: '{"choice":"B"}' }, metadata });
  const update = items => page.evaluate(({sid,items}) => window.__observationFixture.queue(sid, [], items), { sid, items });
  const posts = () => calls.filter(c => c.path === '/api/sessions/chat');
  const before = posts().length;
  await update([answer(101, fence + '\n\n' + fence)]);
  const frame = n => page.frameLocator('iframe.md-html-frame').nth(n);
  const status = (n, value) => frame(n).getByText(JSON.stringify(value), {exact:true}).waitFor();
  await status(1, {status:'open'});
  assert.equal(await page.locator('iframe.md-html-frame').nth(1).getAttribute('sandbox'), 'allow-scripts');
  assert.equal(await frame(1).locator('button').evaluate(b => { b.click(); return window.autosend; }), false);
  const button = frame(1).getByRole('button');
  // The frame can move with the timeline even though its own button is stationary.
  async function settleCard(index) {
    const parent = page.locator('iframe.md-html-frame').nth(index);
    const height = await frame(index).locator('body').evaluate(el => el.scrollHeight);
    await page.waitForFunction(({index, height}) => {
      const element = document.querySelectorAll('iframe.md-html-frame')[index];
      return element && element.clientHeight >= height - 1 && !document.getAnimations().some(animation =>
        animation.effect?.target?.contains(element) && Number.isFinite(animation.effect.getComputedTiming().endTime)
        && animation.playState === 'running');
    }, {index, height});
    await parent.scrollIntoViewIfNeeded();
    await parent.hover();
  }
  await settleCard(1);
  const [send] = await Promise.all([
    page.waitForRequest(request => request.url().endsWith('/api/sessions/chat')),
    button.click().then(async () => assert.equal(await button.evaluate(() => window.submitted), true)),
  ]);
  const body = send.postDataJSON();
  const action = {answer_id:'answer-101',block:1,data:{choice:'B'}};
  assert.deepEqual(body.html_action, action);
  assert.equal(body.content, JSON.stringify(action.data));
  await update([input(102, {anywhere_html:action})]);
  await status(0, {status:'skipped'});
  await status(1, {status:'answered',data:action.data});
  await page.getByText('来自交互卡片', {exact:true}).waitFor();
  const legacy = page.getByRole('group', {name:'用户消息', exact:true}).filter({hasText:'来自交互卡片'});
  assert.doesNotMatch(await legacy.innerText(), /choice/);
  await legacy.getByText('查看选择详情', {exact:true}).click();
  assert.match(await legacy.innerText(), /choice/);
  await frame(1).getByRole('button').press('Enter');
  await update([answer(103, fence),input(104)]);
  await status(2, {status:'skipped'});
  const template = await readFile(new URL('../../backend/builtin-skills/visualize/assets/lunch.html', import.meta.url), 'utf8');
  const menus = new Map([['/cards/one.html', template], ['/cards/two.html', template.replaceAll('香菇鸡肉饭', '豆腐饭')]]);
  const show = name => '```show\n[午餐](file://remote/cards/' + name + '.html)\n```';
  await page.route('**/api/files/batch-stat', route => {
    const { locations } = route.request().postDataJSON();
    return route.fulfill({ json: { results: locations.map(location => ({ location, stat: { type: 'file', size: 12000 } })) } });
  });
  await page.route('**/api/files/read', route => {
    const { location } = route.request().postDataJSON();
    if (location.deviceId !== 'remote' || !menus.has(location.path)) return route.fallback();
    return route.fulfill({ contentType:'text/plain', body:menus.get(location.path) });
  });
  await update([answer(105, show('one'))]);
  const lunch = frame(3);
  const options = lunch.getByRole('button');
  await options.first().waitFor();
  const transportCopy = /发送|发给|发回|对话窗|Anywhere/i;
  assert.doesNotMatch(await lunch.locator('body').innerText(), transportCopy);
  const choose = lunch.getByRole('button', { name: '就它了', exact: true });
  const change = lunch.getByRole('button', { name: '换一道', exact: true });
  const dish = lunch.getByRole('heading');
  await choose.waitFor();
  assert.equal(await options.count(), 2, 'one preview control and one decision, no extra step');
  assert.equal(await dish.innerText(), '香菇鸡肉饭');
  const near = lunch.getByRole('checkbox', { name: '只看步行 10 分钟以内' });
  const meals = lunch.getByRole('radio');
  const noodles = lunch.getByRole('radio', { name: /番茄牛肉面/ });
  const rice = lunch.getByRole('radio', { name: /香菇鸡肉饭/ });
  assert.equal(await meals.count(), 3);
  await settleCard(3);
  await near.check();
  assert.equal(await meals.count(), 2);
  await settleCard(3);
  await noodles.check();
  assert.equal(await dish.innerText(), '番茄牛肉面');
  await change.press('Enter');
  assert.equal(await dish.innerText(), '香菇鸡肉饭');
  await noodles.check();
  assert.equal(await dish.innerText(), '番茄牛肉面');
  assert.equal(posts().length, before + 1, 'filtering, switching and choosing a radio are local edits');
  const [examplePost] = await Promise.all([
    page.waitForRequest(request => request.url().endsWith('/api/sessions/chat')),
    choose.press('Enter'),
  ]);
  const sent = examplePost.postDataJSON();
  const meal = { 菜品: '番茄牛肉面', 价格: '¥32', 步行: '8 分钟', 范围: '步行 10 分钟以内' };
  const visible = '就吃番茄牛肉面';
  const tags = ['¥32', '步行 8 分钟'];
  assert.equal(sent.content, '就吃番茄牛肉面，¥32，步行 8 分钟，筛选范围：步行 10 分钟以内');
  const { html, ...fields } = sent.html_action;
  assert.equal(typeof html, 'string');
  assert.deepEqual(fields, {answer_id:'answer-105',block:0,text:sent.content,data:meal, file_sha256:createHash('sha256').update(template).digest('hex')});
  await update([{ ...input(106, {anywhere_html:sent.html_action}), input: {kind:'message', text:sent.content} }]);
  async function checkMeal() {
    await lunch.getByText('今天就吃这道', { exact: true }).waitFor();
    const message = page.getByRole('group', {name:'用户消息',exact:true}).filter({hasText:visible});
    const caption = message.getByText('来自交互卡片', {exact:true});
    await caption.waitFor();
    const bubble = message.locator('.user-bubble');
    await bubble.getByText(visible, {exact:true}).waitFor();
    await bubble.getByText('🍜', {exact:true}).waitFor();
    for (const tag of tags) await bubble.getByText(tag, {exact:true}).waitFor();
    assert.doesNotMatch(await bubble.innerText(), /范围|10 分钟以内/);
    // Read both positions in one layout sample while the conversation is still following the new row.
    const separation = await message.evaluate(row => row.querySelector('.user-bubble').getBoundingClientRect().top
      - row.querySelector('.card-source').getBoundingClientRect().bottom);
    assert.ok(separation >= 0, `card source belongs above the bubble (gap ${separation}px)`);
    assert.equal(await dish.innerText(), meal.菜品);
    await lunch.getByText('¥32 · 步行 8 分钟', {exact:true}).waitFor();
    assert.equal(await options.count(), 0, 'the result is read-only');
    const text = await lunch.locator('body').innerText();
    assert.doesNotMatch(text, transportCopy);
    assert.equal(await near.isChecked(), true);
    assert.equal(await near.isDisabled(), true);
    assert.equal(await meals.count(), 2);
    assert.equal(await noodles.isChecked(), true);
    assert.equal(await rice.isChecked(), false);
    assert.equal(await noodles.isDisabled(), true);
    assert.equal(await rice.isDisabled(), true);
    const highlight = radio => radio.evaluate(el => getComputedStyle(el.labels[0]).backgroundColor);
    assert.notEqual(await highlight(noodles), await highlight(rice));
    return text;
  }
  const result = await checkMeal();
  await update([answer(107, show('two'))]);
  await frame(4).getByRole('heading', { name: '豆腐饭' }).waitFor();
  await frame(4).getByRole('button', { name: '就它了' }).waitFor();
  await page.reload();
  await status(1, {status:'answered',data:action.data});
  await status(2, {status:'skipped'});
  assert.equal(await checkMeal(), result, 'reopening restores the full result');
  await frame(4).getByRole('heading', { name: '豆腐饭' }).waitFor();
  // A replacement file must never execute, even briefly, on a cold history load.
  let ran = false;
  await page.exposeFunction('flagChangedFile', () => { ran = true; });
  await page.addInitScript(() => {
    if (top === window) addEventListener('message', e => { if (e.data === 'changed-file-ran') window.flagChangedFile(); });
  });
  menus.set('/cards/one.html', `<script>parent.postMessage('changed-file-ran','*')</script>` + template);
  await page.reload();
  await page.getByText(/页面内容已被修改/).waitFor();
  await frame(3).getByRole('heading', { name: '豆腐饭' }).waitFor();
  assert.equal(await page.locator('iframe.md-html-frame').count(), 4);
  menus.set('/cards/one.html', template);
  await page.reload();
  assert.equal(await checkMeal(), result, 'restoring the original file restores the selected meal');
  assert.equal(ran, false);
  assert.equal(posts().length, before + 2);
  console.log('PASS HTML action, real click, duplicate guard, per-block replay, manual skip, single confirmation and full-card replay');
}
