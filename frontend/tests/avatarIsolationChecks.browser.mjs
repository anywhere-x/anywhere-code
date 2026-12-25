import assert from 'node:assert/strict';

/** Actual independently mounted avatars must own their SVG references and motion. */
export async function exerciseAvatarIsolation(browser, origin) {
  const context = await browser.newContext({ reducedMotion: 'no-preference' });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    const url = `${origin}/avatar-isolation-fixture`;
    await page.route(url, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><html><body></body></html>' }));
    await page.goto(url);
    await page.evaluate(async () => {
      const { createApp, h, reactive, nextTick } = await import('/node_modules/.vite/deps/vue.js');
      const { default: AgentAvatar } = await import('/src/components/common/AgentAvatar.vue');
      const roots = [];
      for (const [name, state, animated] of [
        ['running-a', 'working', true], ['running-b', 'working', true],
        ['idle', 'idle', true], ['waiting', 'waiting', true], ['recipient', 'working', false],
        ['success', 'finished', true], ['failure', 'failed', true], ['stopped', 'stopped', true],
      ]) {
        const host = document.createElement('div');
        host.id = name;
        document.body.append(host);
        const props = reactive({ avatar: { shape: 'star', color: 'blue' }, size: 40, state, animated, fit: 'avatar' });
        const app = createApp({ render: () => h(AgentAvatar, props) });
        app.mount(host);
        roots.push({ app, host, props });
      }
      window.__avatarIsolation = {
        async finishFirst() { roots[0].props.state = 'finished'; await nextTick(); },
        async setSecondState(state) { roots[1].props.state = state; await nextTick(); },
        cleanup() { for (const { app, host } of roots) { app.unmount(); host.remove(); } },
      };
    });
    const uniqueIds = await page.evaluate(() => {
      const ids = [...document.querySelectorAll('[id]')].map(element => element.id);
      return ids.length === new Set(ids).size;
    });
    assert.equal(uniqueIds, true, 'SVG IDs stay unique across independently mounted roots');
    const references = await page.evaluate(() => [...document.querySelectorAll('.idle-character')].map(avatar => {
      const svg = avatar.querySelector('svg');
      const ids = [...svg.querySelectorAll('[id]')].map(element => element.id);
      const references = [...svg.querySelectorAll('*')].flatMap(element => [...element.attributes].flatMap(attribute => {
        const matches = [...attribute.value.matchAll(/url\(#([^)]*)\)/g)];
        const href = ['href', 'xlink:href'].includes(attribute.name) && attribute.value.startsWith('#') ? [attribute.value.slice(1)] : [];
        return [...matches.map(match => match[1]), ...href];
      }));
      return { ids, references };
    }));
    for (const avatar of references) {
      assert.ok(avatar.ids.length > 0, 'fixture exercises real SVG masks');
      for (const reference of avatar.references) assert.ok(avatar.ids.includes(reference), 'every SVG reference belongs to its own avatar');
    }
    const svg = id => page.locator(`#${id} svg`).evaluate(element => element.outerHTML);
    const first = Object.fromEntries(await Promise.all(['running-a', 'running-b', 'idle', 'waiting', 'recipient', 'success', 'failure', 'stopped'].map(async id => [id, await svg(id)])));
    await page.waitForFunction(initial => document.querySelector('#running-a svg').outerHTML !== initial, first['running-a']);
    for (const id of ['idle', 'waiting', 'recipient', 'success', 'failure', 'stopped']) assert.equal(await svg(id), first[id], `${id} stays still`);
    await page.evaluate(() => window.__avatarIsolation.setSecondState('waiting'));
    const waiting = await svg('running-b');
    const running = await svg('running-a');
    await page.waitForFunction(initial => document.querySelector('#running-a svg').outerHTML !== initial, running);
    assert.equal(await svg('running-b'), waiting, 'waiting pauses the running avatar');
    await page.evaluate(() => window.__avatarIsolation.setSecondState('working'));
    const resumed = await svg('running-b');
    await page.waitForFunction(initial => document.querySelector('#running-b svg').outerHTML !== initial, resumed);
    await page.evaluate(() => window.__avatarIsolation.finishFirst());
    const finished = await svg('running-a');
    const other = await svg('running-b');
    await page.waitForFunction(initial => document.querySelector('#running-b svg').outerHTML !== initial, other);
    assert.equal(await svg('running-a'), finished, 'finishing one avatar stops only that avatar');
    const normalized = value => value.replace(/character-\d+/g, 'character-instance');
    assert.notEqual(normalized(await svg('success')), normalized(await svg('failure')), 'success and failure retain different expressions');
    assert.deepEqual(errors, []);
    await page.evaluate(() => window.__avatarIsolation.cleanup());
    console.log('PASS avatar isolation: unique SVG references across roots, running motion, static recipients and independent settlement');
  } finally { await context.close(); }
}
