import assert from 'node:assert/strict';

// Real layout/WAAPI checks, called by the existing sessionStatus entry.
export async function checkSidebarTitleScroll(browser, origin) {
  const page = await browser.newPage({ viewport: { width: 900, height: 700 }, reducedMotion: 'no-preference' });
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  try {
    await page.route(`${origin}/sidebar-title-fixture`, route => route.fulfill({ contentType: 'text/html', body: '<!doctype html><div id="scrollport"><div id="spacer"></div><div id="root" style="width:280px"></div></div>' }));
    await page.route(url => url.origin === origin && url.pathname.startsWith('/api/'), route => {
      errors.push(`Unexpected API: ${route.request().url()}`);
      return route.abort();
    });
    await page.goto(`${origin}/sidebar-title-fixture`);
    await page.evaluate(async () => {
      await Promise.all([import('/src/styles/common.css'), import('/src/styles/theme/light.css'), import('/src/styles/theme/dark.css')]);
      const { createApp, h, reactive } = await import('/node_modules/.vite/deps/vue.js');
      const { default: Row } = await import('/src/components/sidebar/SidebarSessionRow.vue');
      const title = '完整标题需要一次滚动并且末字不能被操作按钮遮挡 · Long title ending 最后字符';
      const props = reactive({ session: { id: 'scroll', title, pinned: 0, binding_state: 'bound' }, active: true, streaming: false, pinPending: false, statusTitle: 'idle', attention: '', time: 'now' });
      const app = createApp({ render: () => h(Row, props) });
      app.component('el-icon', { render: () => null });
      app.mount('#root');
      window.__titleFixture = { app, props, title };
    });
    const state = () => page.evaluate(() => {
      const row = document.querySelector('.session-item'), viewport = row.querySelector('.session-title'), track = viewport.firstElementChild;
      const animation = track.getAnimations()[0];
      const range = document.createRange(); range.selectNodeContents(track); range.setStart(track.firstChild, track.textContent.length - 1);
      const box = viewport.getBoundingClientRect();
      const actions = row.querySelector('.session-actions');
      const actionStyle = getComputedStyle(actions);
      const fadeWidth = parseFloat(getComputedStyle(actions, '::before').width);
      const clip = getComputedStyle(viewport).clipPath;
      const inset = /^inset\(((?:[\d.]+px ?){1,4})\)$/.exec(clip);
      if (clip !== 'none' && !inset) throw new Error(`Unexpected title clip: ${clip}`);
      const offsets = inset?.[1].trim().split(/\s+/).map(value => parseFloat(value)) ?? [0];
      const clipRight = box.right - (offsets[1] ?? offsets[0]);
      const clipLeft = box.left + (offsets[3] ?? offsets[1] ?? offsets[0]);
      const overlayLeft = actionStyle.opacity === '0' ? box.right : actions.getBoundingClientRect().left - fadeWidth;
      const tail = range.getBoundingClientRect();
      return {
        actionOpacity: actionStyle.opacity, actionPointer: actionStyle.pointerEvents,
        animation: animation ? { state: animation.playState, time: animation.currentTime, timing: animation.effect.getTiming(), frames: animation.effect.getKeyframes() } : null,
        tail: { left: tail.left, right: tail.right },
        visible: { left: clipLeft, right: Math.min(clipRight, overlayLeft) },
        row: row.getBoundingClientRect().toJSON(), viewport: box.toJSON(),
        transform: getComputedStyle(track).transform, title: row.querySelector('.session-select').title,
      };
    });
    await page.waitForFunction(() => document.querySelector('.session-title')?.firstElementChild.getAnimations().length === 1);
    await page.evaluate(() => document.fonts.ready);
    await page.evaluate(() => {
      document.querySelector('#scrollport').style.cssText = 'width: 300px; height: 80px; overflow: auto';
      document.querySelector('#spacer').style.height = '300px';
    });
    await page.keyboard.press('Tab');
    await page.waitForFunction(() => document.querySelector('#scrollport').scrollTop > 0);
    const titleTooltip = page.getByRole('tooltip');
    await titleTooltip.getByText(await page.evaluate(() => window.__titleFixture.title), { exact: true }).waitFor();
    await page.locator('.session-select').blur();
    await titleTooltip.waitFor({ state: 'hidden' });
    await page.evaluate(() => {
      document.querySelector('#scrollport').removeAttribute('style');
      document.querySelector('#spacer').removeAttribute('style');
    });
    // A title between the safe endpoint width and the FULL viewport width fits:
    // hidden overlay space must not manufacture overflow.
    await page.evaluate(async () => {
      const { nextTick } = await import('/node_modules/.vite/deps/vue.js');
      const { props } = window.__titleFixture;
      let candidate = '';
      for (let i = 0; i < 100; i++) {
        candidate += '中'; props.session.title = candidate; await nextTick();
        const viewport = document.querySelector('.session-title'), track = viewport.firstElementChild;
        const width = track.getBoundingClientRect().width, box = viewport.getBoundingClientRect();
        const safe = document.querySelector('.session-actions').getBoundingClientRect().left - 18 - box.left;
        if (width > safe + 5 && width <= box.width - 5) { window.__boundaryTitle = candidate; return; }
      }
      throw new Error('Could not construct boundary title from real font metrics');
    });
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    assert.equal((await state()).animation, null, 'boundary title fits full viewport and stays still');
    await page.locator('.session-select').blur();
    await page.evaluate(() => { window.__titleFixture.props.active = false; });
    const boundaryTitle = page.locator('.session-title');
    await boundaryTitle.hover({ position: { x: 8, y: 8 } });
    await page.waitForFunction(() => document.querySelector('.session-title').firstElementChild.getAnimations().length === 1, null, { timeout: 3000 });
    assert.equal(await page.locator('.session-select').getAttribute('aria-current'), null);
    await boundaryTitle.evaluate(el => el.firstElementChild.getAnimations()[0].finish());
    const boundaryEnd = await state();
    assert.ok(boundaryEnd.tail.left >= boundaryEnd.visible.left - 0.75 && boundaryEnd.tail.right <= boundaryEnd.visible.right + 0.75, 'hover reveals the tail of a title that only the actions obscure');
    await page.mouse.move(800, 600);
    const boundaryReset = await state();
    assert.equal(boundaryReset.animation, null);
    assert.equal(boundaryReset.transform, 'none');
    assert.ok(boundaryReset.tail.right <= boundaryReset.visible.right + 0.75, 'leaving restores the full static title');
    await boundaryTitle.hover({ position: { x: 8, y: 8 } });
    await page.waitForFunction(() => document.querySelector('.session-title').firstElementChild.getAnimations().length === 1);
    await boundaryTitle.evaluate(el => el.firstElementChild.getAnimations()[0].finish());
    await page.locator('.session-select').focus();
    await page.evaluate(() => { window.__titleFixture.props.active = true; });
    await page.mouse.move(800, 600);
    const focusedBoundary = await state();
    assert.equal(focusedBoundary.actionOpacity, '1');
    assert.equal(focusedBoundary.animation?.state, 'finished', 'the title stays at the endpoint while focused actions remain visible');
    assert.ok(focusedBoundary.tail.right <= focusedBoundary.visible.right + 0.75, 'focused actions leave the last character readable');
    await page.locator('.session-select').blur();
    const blurredBoundary = await state();
    assert.equal(blurredBoundary.actionOpacity, '0');
    assert.equal(blurredBoundary.animation, null, 'the fitting title resets once the overlay is gone');
    assert.equal(blurredBoundary.transform, 'none');
    assert.ok(blurredBoundary.tail.right <= blurredBoundary.visible.right + 0.75, 'leaving focus restores the full static title');
    await page.evaluate(() => { window.__titleFixture.props.session.title = window.__titleFixture.title; });
    await page.waitForFunction(() => document.querySelector('.session-title').firstElementChild.getAnimations().length === 1);
    const first = await state();
    assert.equal(first.animation.timing.delay, 800);
    assert.equal(first.animation.timing.easing, 'linear');
    assert.equal(first.animation.timing.iterations, 1);
    // Seek within the initial pause and then into active time, using real WAAPI.
    await page.evaluate(() => { const a = document.querySelector('.session-title').firstElementChild.getAnimations()[0]; a.pause(); a.currentTime = 799; });
    assert.match((await state()).transform, /matrix\(1, 0, 0, 1, 0, 0\)/);
    await page.evaluate(() => { document.querySelector('.session-title').firstElementChild.getAnimations()[0].currentTime = 1800; });
    assert.match((await state()).transform, /matrix\(1, 0, 0, 1, -40, 0\)/);
    // Actual status readouts change flex geometry; they must not restart delay
    // or move an in-flight title back to its beginning.
    for (const time of [350, 1800]) {
      await page.evaluate(time => {
        const a = document.querySelector('.session-title').firstElementChild.getAnimations()[0];
        a.pause(); a.currentTime = time; window.__geometryAnimation = a;
        window.__titleFixture.props.time = time === 350 ? '23:59 yesterday' : 'now';
        window.__titleFixture.props.attention = time === 350 ? '' : '等待输入';
        window.__titleFixture.props.projectLabel = time === 350 ? 'Long project label' : '';
      }, time);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await page.evaluate(() => document.querySelector('.session-title').firstElementChild.getAnimations()[0] === window.__geometryAnimation), true);
      assert.equal((await state()).animation.time, time, 'geometry updates retain elapsed delay / travelled distance');
    }
    for (const theme of ['light', 'dark']) for (const width of [200, 280, 420]) {
      await page.evaluate(({ theme, width }) => { document.documentElement.setAttribute('data-theme', theme); document.querySelector('#root').style.width = `${width}px`; }, { theme, width });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      await page.evaluate(() => document.querySelector('.session-title').firstElementChild.getAnimations()[0].finish());
      const end = await state();
      const distance = -Number(end.animation.frames.at(-1).transform.match(/translateX\(-([\d.]+)px\)/)[1]);
      assert.ok(Math.abs(end.animation.timing.duration - -distance / 40 * 1000) < 0.01);
      assert.ok(end.tail.right <= end.visible.right + 0.75, `${theme}/${width}: full last character is before buttons AND fade`);
      assert.ok(end.tail.left >= end.visible.left - 0.75);
      await page.locator('.session-select').evaluate(el => el.blur());
      await page.mouse.move(800, 600);
      assert.equal((await state()).actionOpacity, '0', 'actions genuinely hidden before hover');
      await page.locator('.session-item').hover();
      const hovered = await state();
      assert.equal(hovered.actionOpacity, '1'); assert.equal(hovered.actionPointer, 'auto');
      assert.ok(hovered.tail.right <= hovered.visible.right + 0.75, 'hover: final glyph is clear of actual visible backing and fade');
      assert.deepEqual(hovered.row, end.row); assert.deepEqual(hovered.viewport, end.viewport);
      await page.mouse.move(800, 600);
      await page.locator('.session-select').focus();
      const focused = await state();
      assert.equal(focused.actionOpacity, '1'); assert.equal(focused.actionPointer, 'auto');
      assert.ok(focused.tail.right <= focused.visible.right + 0.75, 'focus-within: final glyph remains visible');
      assert.deepEqual(focused.row, end.row); assert.deepEqual(focused.viewport, end.viewport);
      assert.equal(focused.animation.state, 'finished');
      assert.equal(hovered.title, '', 'mouse hover does not show a native session title tooltip');
      await page.evaluate(() => { window.__titleAnimation = document.querySelector('.session-title').firstElementChild.getAnimations()[0]; window.__titleFixture.props.session = { ...window.__titleFixture.props.session, updated_at: 'polled' }; window.__titleFixture.props.statusTitle = 'polled'; });
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      assert.equal(await page.evaluate(() => document.querySelector('.session-title').firstElementChild.getAnimations()[0] === window.__titleAnimation), true, 'same-sized status/time polling cannot replay');
      const beforeStatus = await state();
      await page.evaluate(width => { const p = window.__titleFixture.props; p.attention = p.attention ? '' : '等待输入'; p.time = p.time === 'now' ? '昨天 23:59' : 'now'; p.projectLabel = width >= 280 && !p.projectLabel ? 'Project label' : ''; }, width);
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const afterStatus = await state();
      assert.notEqual(afterStatus.viewport.width, beforeStatus.viewport.width, 'status update really changed title geometry');
      assert.equal(afterStatus.animation.state, 'finished', 'finished title retargets without a new pass');
      assert.ok(afterStatus.tail.right <= afterStatus.visible.right + 0.75);
      assert.ok(Math.abs(afterStatus.animation.time - (800 + afterStatus.animation.timing.duration)) < 0.01);
    }
    await page.evaluate(() => { window.__titleFixture.props.active = false; });
    await page.waitForFunction(() => document.querySelector('.session-title').firstElementChild.getAnimations().length === 0);
    assert.equal(await page.locator('.session-title').evaluate(el => getComputedStyle(el.firstElementChild).textOverflow), 'ellipsis');
    assert.equal(await page.locator('.session-title').evaluate(el => el.firstElementChild.getBoundingClientRect().width <= el.getBoundingClientRect().width + 0.5), true, 'inactive track is itself constrained so ellipsis is not just hard clipping');
    const select = page.locator('.session-select');
    await select.blur();
    await page.locator('.session-title').hover({ position: { x: 8, y: 8 } });
    await page.waitForFunction(() => document.querySelector('.session-title').firstElementChild.getAnimations().length === 1, null, { timeout: 3000 });
    assert.equal(await select.getAttribute('aria-current'), null, 'hover does not select the session');
    await page.evaluate(() => document.querySelector('.session-title').firstElementChild.getAnimations()[0].finish());
    const hoverEnd = await state();
    assert.ok(hoverEnd.tail.left >= hoverEnd.visible.left - 0.75 && hoverEnd.tail.right <= hoverEnd.visible.right + 0.75, 'hover alone reveals the last character');
    await page.mouse.move(800, 600);
    await page.waitForFunction(() => document.querySelector('.session-title').firstElementChild.getAnimations().length === 0);
    assert.equal((await state()).transform, 'none');
    await page.locator('.session-title').hover({ position: { x: 8, y: 8 } });
    await page.waitForFunction(() => document.querySelector('.session-title').firstElementChild.getAnimations().length === 1);
    await page.evaluate(() => document.querySelector('.session-title').firstElementChild.getAnimations()[0].finish());
    await page.evaluate(() => { window.__titleFixture.props.active = true; });
    await page.mouse.move(800, 600);
    assert.equal((await state()).animation?.state, 'finished', 'selecting a hovered title preserves its completed pass');
    await page.evaluate(() => { window.__oldTitleAnimation = document.querySelector('.session-title').firstElementChild.getAnimations()[0]; window.__titleFixture.props.session.title = '短'; });
    await page.waitForFunction(() => document.querySelector('.session-title').firstElementChild.getAnimations().length === 0);
    assert.equal(await page.evaluate(() => window.__oldTitleAnimation.playState), 'idle');
    await page.evaluate(() => { window.__titleFixture.props.session.title = window.__titleFixture.title + ' 重命名'; });
    await page.waitForFunction(() => document.querySelector('.session-title').firstElementChild.getAnimations().length === 1);
    await page.emulateMedia({ reducedMotion: 'reduce' });
    await page.waitForFunction(() => document.querySelector('.session-title').firstElementChild.getAnimations().length === 0);
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    await page.waitForFunction(() => document.querySelector('.session-title').firstElementChild.getAnimations().length === 1);
    await page.evaluate(async () => {
      const { setLocale } = await import('/src/composables/useLocale.ts');
      setLocale('en');
      document.querySelector('#root').style.width = '200px';
      const { props } = window.__titleFixture;
      props.projectLabel = 'A long pinned project name with a lot of detail';
      props.attention = '';
      props.time = '55 minutes ago';
    });
    const narrowTitle = () => page.locator('.session-select').evaluate(select => {
      const title = select.querySelector('.session-title').getBoundingClientRect();
      const bounds = select.getBoundingClientRect();
      const tail = select.lastElementChild.getBoundingClientRect();
      return { width: title.width, overflow: Math.max(0, tail.right - bounds.right) };
    });
    assert.ok((await narrowTitle()).width >= 40, 'time and long project name leave the title readable');
    await page.evaluate(() => { window.__titleFixture.props.session.binding_state = 'legacy_unresolved'; });
    await page.getByText('Unresolved history · execution unavailable', { exact: true }).waitFor();
    const legacy = await narrowTitle();
    assert.ok(legacy.width >= 40 && legacy.overflow < 1, 'the long unresolved-history label yields to the title inside the row');
    await page.waitForFunction(() => document.querySelector('.session-title').firstElementChild.getAnimations().length === 1);
    const latest = await page.evaluate(() => {
      const [animation] = document.querySelector('.session-title').firstElementChild.getAnimations();
      window.__titleFixture.app.unmount();
      return animation.playState;
    });
    assert.equal(latest, 'idle');
    assert.deepEqual(errors, []);
    console.log('PASS sidebar title: 800ms, 40px/s, single pass, real tail/action/fade geometry at 200/280/420 light/dark, narrow labels, polling, selection/rename/reduced-motion/unmount');
  } finally { await page.close(); }
}
