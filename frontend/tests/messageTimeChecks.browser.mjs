import assert from 'node:assert/strict';

// Call with an already loaded Vite page. A separate context keeps its clock, module
// singletons (vueRender/i18n/pinia), DOM, routes and focus away from the caller.
// Playwright has no public clock.uninstall(); closing this context disposes it.
export async function messageTimeChecks(page) {
  const origin = new URL(page.url()).origin;
  const browser = page.context().browser();
  assert.ok(browser, 'message time checks require a browser-backed Vite page');
  const timezoneId = await page.evaluate(() => Intl.DateTimeFormat().resolvedOptions().timeZone);
  const context = await browser.newContext({ timezoneId, locale: 'zh-CN', viewport: { width: 1000, height: 1000 } });
  const completed = [], apiCalls = [], errors = [];
  let fixture;
  try {
    fixture = await context.newPage();
    fixture.setDefaultTimeout(10000);
    fixture.on('pageerror', error => errors.push(error.message));
    await context.route('**/api/**', route => {
      if (!new URL(route.request().url()).pathname.startsWith('/api/')) return route.continue();
      apiCalls.push(route.request().url());
      return route.fulfill({ status: 503, contentType: 'application/json', body: '{}' });
    });
    const fixtureUrl = `${origin}/__message-time-fixture__`;
    await context.route(fixtureUrl, route => route.fulfill({
      contentType: 'text/html',
      body: '<!doctype html><html><head><title>Message time fixture</title></head><body><div id="fixture-app"></div><main id="time-fixture" style="width:720px;margin:48px"></main></body></html>',
    }));
    await fixture.goto(fixtureUrl);
    // Construct local calendar dates inside the browser, independent of Node's TZ.
    const fixedNow = await fixture.evaluate(() => new Date(2026, 10, 14, 12, 0).getTime());
    await fixture.clock.setFixedTime(new Date(fixedNow));
    await fixture.evaluate(async () => {
      await import('/src/styles/common.css');
      await import('/src/styles/theme/light.css');
      await import('/src/components/chat/MessageTimeline.css');
      await import('/node_modules/element-plus/dist/index.css');
      const { createApp, h, nextTick } = await import('/node_modules/.vite/deps/vue.js');
      const { installElementPlus: ElementPlus } = await import('/src/elementPlus.ts');
      const storeSource = await (await fetch('/src/stores/app.ts')).text();
      const piniaUrl = storeSource.match(/from ["']([^"']*pinia\.js[^"']*)["']/)?.[1];
      if (!piniaUrl) throw new Error('message time: cannot resolve Vite pinia module URL');
      const { createPinia } = await import(piniaUrl);
      const { renderContentItem, renderRunBoundary } = await import('/src/view/renderers.ts');
      // Vite may rewrite this to an /@fs/... URL; importing a second spelling
      // would initialize a different vueRender singleton from the real renderer.
      const rendererSource = await (await fetch('/src/view/renderers.ts')).text();
      const vueRenderUrl = rendererSource.match(/from ["']([^"']*\/view\/vueRender\.ts[^"']*)["']/)?.[1];
      if (!vueRenderUrl) throw new Error('message time: cannot resolve renderer vueRender module URL');
      const { setRenderPinia, setAppContext } = await import(vueRenderUrl);
      const { i18n, setI18nLocale } = await import('/src/i18n/index.ts');
      const { clockLabel } = await import('/src/view/panelViews.ts');
      const app = createApp({ render: () => h('span', 'Isolated message time fixture') });
      const pinia = createPinia();
      app.use(pinia);
      app.use(ElementPlus);
      app.use(i18n);
      setRenderPinia(pinia);
      setAppContext(app._context);
      app.mount('#fixture-app');
      const root = document.getElementById('time-fixture');
      const disposes = [];
      const clear = () => {
        for (const dispose of disposes.splice(0).reverse()) dispose?.();
        root.replaceChildren();
      };
      const mount = async (locale, dates) => {
        clear();
        setI18nLocale(locale);
        const cases = dates.map(([id, year, month, day, hour = 9, minute = 5]) => ({
          id, at: new Date(year, month - 1, day, hour, minute).getTime() / 1000,
        }));
        cases.push({ id: 'missing', at: undefined });
        for (const { id, at } of cases) {
          const section = document.createElement('section');
          section.dataset.timeCase = id;
          section.style.cssText = 'margin-bottom:16px';
          const user = document.createElement('div'), footer = document.createElement('div');
          user.dataset.timeUser = '';
          footer.dataset.timeFooter = '';
          section.append(user, footer);
          root.append(section);
          disposes.push(renderContentItem({
            kind: 'userMessage', key: `time-${id}`, rev: 1,
            text: `Time fixture ${id}`, ...(at === undefined ? {} : { sentAt: at }),
          }, user));
          disposes.push(renderRunBoundary({
            kind: 'run', key: `run-${id}`, rev: 1, runId: `run-${id}`,
            outcome: 'completed', ...(at === undefined ? {} : { startedAt: at - 5, endedAt: at }),
          }, footer, {}, 'end'));
        }
        await nextTick();
        return cases.map(({ id, at }) => ({
          id, at, label: clockLabel(at), iso: at === undefined ? null : new Date(at * 1000).toISOString(),
        }));
      };
      window.__messageTimeFixture = {
        mount,
        label: at => clockLabel(at),
        async dispose() {
          clear();
          app.unmount();
          setAppContext(null);
          setRenderPinia(null);
          await nextTick();
          delete window.__messageTimeFixture;
        },
      };
    });

    const section = id => fixture.locator(`[data-time-case="${id}"]`);
    const userTime = id => section(id).locator('[data-time-user] time.user-msg-sent-at');
    const footerTime = id => section(id).locator('[data-time-footer] time.run-completed-at');
    const assertPair = async (row, expected) => {
      assert.equal(row.label, expected, `${row.id}: shared formatter has the expected calendar level`);
      for (const time of [userTime(row.id), footerTime(row.id)]) {
        assert.equal(await time.textContent(), expected, `${row.id}: message and footer share formatted text`);
        assert.equal(await time.getAttribute('datetime'), row.iso, `${row.id}: machine-readable instant stays ISO`);
      }
    };
    const opacity = locator => locator.evaluate(element => {
      let value = 1;
      for (let current = element; current; current = current.parentElement) {
        const style = getComputedStyle(current);
        if (style.display === 'none' || style.visibility === 'hidden') return 0;
        value *= Number(style.opacity);
      }
      return value;
    });
    const waitActions = async (id, expected) => {
      await fixture.waitForFunction(({ id, expected }) => {
        const row = document.querySelector(`[data-time-case="${id}"] .user-msg-actions`);
        return row && Number(getComputedStyle(row).opacity) === expected;
      }, { id, expected });
    };
    const dates = [
      ['today', 2026, 11, 14], ['day', 2026, 11, 3],
      ['month', 2026, 10, 3], ['year', 2025, 10, 3],
    ];
    for (const [locale, labels] of [
      ['zh-CN', ['09:05', '3日 09:05', '10月3日 09:05', '2025年10月3日 09:05']],
      ['en', ['09:05', 'Day 3 09:05', '10/3 09:05', '2025/10/3 09:05']],
    ]) {
      await fixture.mouse.move(1, 1);
      const rows = await fixture.evaluate(({ locale, dates }) => window.__messageTimeFixture.mount(locale, dates), { locale, dates });
      for (const [index, row] of rows.slice(0, 4).entries()) {
        await assertPair(row, labels[index]);
        const user = section(row.id).locator('.user-msg-edit-root');
        const copy = user.locator('.user-msg-actions button');
        assert.equal(await copy.count(), 1, `${locale}/${row.id}: real copy control exists`);
        await waitActions(row.id, 0);
        assert.equal(await opacity(userTime(row.id)), 0, 'send time is hidden without hover/focus');
        assert.equal(await opacity(copy), 0, 'copy is hidden with the send time');
        await user.hover();
        await waitActions(row.id, 1);
        assert.equal(await opacity(userTime(row.id)), 1, 'hover reveals send time');
        assert.equal(await opacity(copy), 1, 'hover reveals copy alongside send time');
        await fixture.mouse.move(1, 1);
        await waitActions(row.id, 0);
        await copy.focus();
        await waitActions(row.id, 1);
        assert.equal(await opacity(userTime(row.id)), 1, 'keyboard focus reveals send time');
        assert.equal(await opacity(copy), 1, 'keyboard focus reveals copy alongside send time');
        await copy.evaluate(button => button.blur());
        await waitActions(row.id, 0);
      }
      assert.equal(await userTime('missing').count(), 0, 'missing sentAt does not invent a message time');
      assert.equal(await footerTime('missing').count(), 0, 'missing endedAt does not invent a footer time');
      completed.push(`${locale}: four date levels, ISO datetime, hover/focus reveal and missing timestamps`);
    }

    // Keep the original DOM/component alive across midnight: remounting here
    // would conceal a stale local Date reference in either implementation.
    await fixture.mouse.move(1, 1);
    const midnightDates = [['midnight', 2026, 11, 14, 23, 58]];
    const beforeMidnight = await fixture.evaluate(() => new Date(2026, 10, 14, 23, 59).getTime());
    await fixture.clock.setFixedTime(new Date(beforeMidnight));
    const [midnight] = await fixture.evaluate(dates => window.__messageTimeFixture.mount('zh-CN', dates), midnightDates);
    await assertPair(midnight, '23:58');
    await section('midnight').locator('.user-msg-edit-root').hover();
    await section('midnight').locator('[data-time-footer]').hover();
    await fixture.mouse.move(1, 1);
    await waitActions('midnight', 0);
    const nextDay = await fixture.evaluate(() => new Date(2026, 10, 15, 0, 1).getTime());
    await fixture.clock.setFixedTime(new Date(nextDay));
    const nextLabel = await fixture.evaluate(at => window.__messageTimeFixture.label(at), midnight.at);
    assert.equal(nextLabel, '14日 23:58', 'formatter crosses the local calendar day');
    assert.equal(await userTime('midnight').textContent(), '23:58', 'mounted message has not been refreshed yet');
    assert.equal(await footerTime('midnight').textContent(), '23:58', 'mounted footer has not been refreshed yet');
    await section('midnight').locator('.user-msg-edit-root').hover();
    await section('midnight').locator('[data-time-footer]').hover();
    await assertPair({ ...midnight, label: nextLabel }, nextLabel);
    completed.push('midnight: re-hover refreshes existing message and footer without remounting');

    // An avatar is a sibling of the editor. Entering it reveals the action row
    // through .user-msg:hover without firing mouseenter on the inner editor.
    // Start with a fresh pre-midnight fixture so prior editor/focus checks cannot
    // supply an already refreshed reference and conceal that boundary bug.
    await fixture.mouse.move(1, 1);
    await fixture.clock.setFixedTime(new Date(beforeMidnight));
    const [avatarMidnight] = await fixture.evaluate(dates => window.__messageTimeFixture.mount('zh-CN', dates), midnightDates);
    await assertPair(avatarMidnight, '23:58');
    const avatar = section('midnight').locator('[data-time-user] .user-avatar');
    await avatar.hover();
    await fixture.mouse.move(1, 1);
    await waitActions('midnight', 0);
    await fixture.clock.setFixedTime(new Date(nextDay));
    assert.equal(await userTime('midnight').textContent(), '23:58', 'avatar case starts with the old mounted date label');
    await avatar.hover();
    await waitActions('midnight', 1);
    assert.equal(await section('midnight').locator('.user-msg-edit-root').evaluate(editor => (
      editor.matches(':hover') || editor.contains(document.activeElement)
    )), false, 'avatar hover refreshes without editor hover or focus');
    assert.equal(await userTime('midnight').textContent(), nextLabel, 'direct avatar re-hover upgrades the send time after midnight');
    assert.equal(await userTime('midnight').getAttribute('datetime'), avatarMidnight.iso, 'avatar reveal preserves the send instant');
    assert.equal(await opacity(userTime('midnight')), 1, 'avatar hover reveals the refreshed send time');
    assert.equal(await opacity(section('midnight').locator('.user-msg-actions button')), 1, 'avatar hover reveals copy beside the refreshed time');
    assert.equal(await footerTime('midnight').textContent(), '23:58', 'avatar case has not hovered the separate footer');
    completed.push('midnight: direct avatar re-hover refreshes and reveals time/copy without editor hover or focus');

    // Keep the pointer inside the outer row across midnight. Only entering the
    // editor afterward can refresh the shared timeNow; the row must not re-enter.
    await fixture.mouse.move(1, 1);
    await fixture.clock.setFixedTime(new Date(beforeMidnight));
    const [insideRowMidnight] = await fixture.evaluate(dates => window.__messageTimeFixture.mount('zh-CN', dates), midnightDates);
    await section('midnight').locator('.user-avatar').hover();
    await waitActions('midnight', 1);
    await assertPair(insideRowMidnight, '23:58');
    const messageRow = section('midnight').locator('.user-msg');
    await messageRow.evaluate(row => {
      row.dataset.timeRowEntered = 'false';
      row.dataset.timeRowLeft = 'false';
      // One-shot probes belong only to this disposable fixture row.
      row.addEventListener('mouseenter', () => { row.dataset.timeRowEntered = 'true'; }, { once: true });
      row.addEventListener('mouseleave', () => { row.dataset.timeRowLeft = 'true'; }, { once: true });
    });
    await fixture.clock.setFixedTime(new Date(nextDay));
    assert.equal(await section('midnight').locator('.user-avatar').evaluate(element => element.matches(':hover')), true, 'pointer stays on avatar across midnight');
    assert.equal(await userTime('midnight').textContent(), '23:58', 'already-hovered row retains its pre-midnight label until another reveal event');
    await section('midnight').locator('.user-msg-edit-root').hover();
    await fixture.waitForFunction(expected => (
      document.querySelector('[data-time-case="midnight"] time.user-msg-sent-at')?.textContent === expected
    ), nextLabel);
    assert.deepEqual(await messageRow.evaluate(row => ({
      entered: row.dataset.timeRowEntered, left: row.dataset.timeRowLeft,
    })), { entered: 'false', left: 'false' }, 'avatar-to-editor movement never leaves or re-enters the message row');
    assert.equal(await userTime('midnight').textContent(), nextLabel, 'inner editor mouseenter refreshes the shared time reference after midnight');
    assert.equal(await userTime('midnight').getAttribute('datetime'), insideRowMidnight.iso, 'inner editor refresh preserves the send instant');
    assert.equal(await opacity(userTime('midnight')), 1, 'send time stays visible during the in-row transition');
    assert.equal(await opacity(section('midnight').locator('.user-msg-actions button')), 1, 'copy stays visible during the in-row transition');
    assert.equal(await footerTime('midnight').textContent(), '23:58', 'in-row transition does not refresh the separate footer');
    completed.push('midnight: avatar-to-editor hover refreshes shared timeNow without leaving or re-entering the row');

    // Exercise the focusin refresh separately, with hover outside both hosts.
    await fixture.mouse.move(1, 1);
    await fixture.clock.setFixedTime(new Date(beforeMidnight));
    const [focusMidnight] = await fixture.evaluate(dates => window.__messageTimeFixture.mount('zh-CN', dates), midnightDates);
    await fixture.clock.setFixedTime(new Date(nextDay));
    await section('midnight').locator('.user-msg-actions button').focus();
    await section('midnight').locator('[data-time-footer] button').focus();
    await assertPair({ ...focusMidnight, label: nextLabel }, nextLabel);
    completed.push('midnight: focusin refreshes existing message and footer without hover');
    assert.deepEqual(apiCalls, [], 'isolated fixtures never call the real API');
    assert.deepEqual(errors, [], 'real renderers produce no uncaught browser errors');
  } finally {
    try {
      if (fixture && !fixture.isClosed()) {
        await fixture.evaluate(async () => { await window.__messageTimeFixture?.dispose(); });
      }
    } finally {
      // Disposes the fixed clock too; the incoming page is never navigated,
      // mounted into, assigned renderer globals, or given an altered clock.
      await context.close();
    }
  }
  console.log(`PASS message time: ${completed.join('; ')}`);
  return completed;
}
