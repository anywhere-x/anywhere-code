// Called by chatPermission.browser.mjs; mounts the real shared picker with Element Plus/Popper.
import assert from 'node:assert/strict';

export async function exerciseModelPickerViewport(browser, origin) {
  const page = await browser.newPage({ viewport: { width: 1000, height: 700 }, locale: 'zh-CN' });
  page.setDefaultTimeout(10000);
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/model-picker-viewport-fixture', route => route.fulfill({ contentType: 'text/html', body: '<html><body style="margin:0"><div id="fixture"></div></body></html>' }));
  try {
    await page.goto(`${origin}/model-picker-viewport-fixture`);
    await page.evaluate(async () => {
      const { createApp, h, reactive } = await import('/node_modules/.vite/deps/vue.js');
      const { default: ElementPlus } = await import('/node_modules/.vite/deps/element-plus.js');
      const { default: ModelSelect } = await import('/src/components/chat/ModelSelect.vue');
      const { i18n } = await import('/src/i18n/index.ts');
      await import('/src/styles/common.css');
      await import('/src/styles/theme/light.css');
      await import('/src/styles/theme/dark.css');
      await import('/node_modules/element-plus/dist/index.css');
      await import('/node_modules/element-plus/theme-chalk/dark/css-vars.css');
      const models = Array.from({ length: 28 }, (_, index) => ({ id: `model-${index}`, model: `Fixture model ${index}`, provider_name: index < 14 ? 'Company TOKEN' : 'Other provider' }));
      const specialOptions = [
        { value: 'automatic', label: '自动选择', description: '根据任务复杂度自动选择合适的模型。' },
        { value: 'inheritFixed', label: '继承主代理', description: '在首次派发时固定为主代理当前模型。' },
      ];
      const thinkingOptions = [{ value: 'off', label: 'Off' }, { value: 'low', label: 'Low' }, { value: 'high', label: 'High' }];
      const state = reactive({
        top: 12, right: 12, count: 28, model: 'model-0', thinking: 'low', disabled: false, inherit: true, ghost: '',
        directMenu: false, special: undefined, selections: [],
      });
      const app = createApp({ setup: () => () => h('div', { style: { position: 'fixed', top: `${state.top}px`, right: `${state.right}px` } }, [h(ModelSelect, {
        modelValue: state.model, options: models.slice(0, state.count), allowInherit: state.inherit, disabled: state.disabled,
        specialOptions: state.directMenu ? specialOptions : undefined, specialValue: state.special,
        thinkingGhost: state.ghost, thinkingValue: state.thinking, thinkingOptions: state.directMenu && !state.model ? [] : thinkingOptions,
        'onUpdate:modelValue': value => { state.model = value; state.special = undefined; state.selections.push(['model', value]); },
        'onUpdate:specialValue': value => { state.special = value; state.model = ''; state.selections.push(['special', value]); },
        'onUpdate:thinkingValue': value => { state.thinking = value; state.selections.push(['thinking', value]); },
      })]) });
      app.use(ElementPlus); app.use(i18n); app.mount('#fixture'); window.__pickerState = state;
    });
    const trigger = page.locator('.model-trigger');
    const popup = page.locator('.model-picker-popper:visible');
    const row = popup.locator('.model-row');
    const assertBounds = async label => {
      await page.waitForFunction(() => {
        const pop = document.querySelector('.model-picker-popper');
        if (!pop || getComputedStyle(pop).display === 'none') return false;
        const r = pop.getBoundingClientRect();
        return r.width > 0 && r.left >= 11 && r.top >= 11 && r.right <= innerWidth - 11 && r.bottom <= innerHeight - 11;
      });
      const box = await popup.boundingBox();
      const viewport = page.viewportSize();
      assert.ok(box.x >= 11 && box.y >= 11 && box.x + box.width <= viewport.width - 11 && box.y + box.height <= viewport.height - 11, label);
    };
    for (const width of [1000, 420]) {
      await page.setViewportSize({ width, height: 700 });
      for (const top of [12, 330, 650]) {
        await page.evaluate(top => { window.__pickerState.top = top; }, top);
        await trigger.click();
        await row.waitFor();
        await assertBounds(`${width}/${top}: main`);
        const mainWidth = (await popup.boundingBox()).width;
        const expected = top === 12 ? 'bottom' : 'top';
        assert.ok((await popup.getAttribute('data-popper-placement')).startsWith(expected), `${width}/${top}: correct vertical side`);
        await row.click();
        await popup.getByRole('listbox').waitFor();
        await assertBounds(`${width}/${top}: expanded list`);
        assert.ok(Math.abs((await popup.boundingBox()).width - mainWidth) < 0.5, 'model list keeps the parent panel width');
        assert.equal(await popup.locator('.provider-mark').count(), 0);
        assert.ok(await popup.locator('.model-groups').evaluate(el => el.scrollHeight > el.clientHeight), 'long catalogue scrolls internally');
        await popup.getByRole('textbox').fill('Fixture model 27');
        await popup.getByRole('option', { name: 'Fixture model 27', exact: true }).click();
        await row.waitFor();
        await assertBounds(`${width}/${top}: collapsed list`);
        assert.ok(Math.abs((await popup.boundingBox()).width - mainWidth) < 0.5, 'returning to the parent panel preserves its width');
        assert.equal(await row.evaluate(el => el === document.activeElement), true, 'model selection restores focus');
        await page.keyboard.press('Escape');
        assert.equal(await trigger.evaluate(el => el === document.activeElement), true, 'Escape restores trigger focus');
      }
    }
    await page.evaluate(() => { window.__pickerState.top = 12; window.__pickerState.count = 10; window.__pickerState.model = 'model-3'; });
    await trigger.click(); await row.click();
    assert.equal(await popup.getByRole('textbox').count(), 0, 'ten models have no search (inheritance does not count)');
    assert.equal(await popup.getByRole('option', { name: 'Fixture model 3', exact: true }).evaluate(el => el === document.activeElement), true, 'small catalogue focuses selected model');
    const selectionStyle = await popup.getByRole('option', { selected: true }).evaluate(element => {
      const other = element.closest('[role="listbox"]').querySelector('.model-option:not(.selected)');
      return {
        background: getComputedStyle(element).backgroundColor,
        otherBackground: getComputedStyle(other).backgroundColor,
        label: getComputedStyle(element.querySelector('.model-option-name')).color,
        otherLabel: getComputedStyle(other.querySelector('.model-option-name')).color,
        checks: element.querySelectorAll('svg[data-icon="check"]').length,
      };
    });
    assert.notEqual(selectionStyle.background, selectionStyle.otherBackground, 'selected model has a distinct highlighted background');
    assert.notEqual(selectionStyle.label, selectionStyle.otherLabel, 'selected model label uses the highlight color');
    assert.equal(selectionStyle.checks, 0, 'selected model does not show a right-side checkmark');
    await page.keyboard.press('Escape');
    await row.click();
    await page.evaluate(() => { window.__pickerState.count = 28; });
    await popup.getByRole('textbox').fill('no-match');
    await page.evaluate(() => { window.__pickerState.count = 2; window.__pickerState.model = ''; });
    await popup.getByRole('option', { name: /Fixture model 0/ }).waitFor();
    assert.equal(await popup.getByRole('textbox').count(), 0, 'shrinking catalogue removes and resets search');
    assert.equal(await popup.getByRole('option', { selected: true }).count(), 1, 'inheritance remains an explicit selected option');
    await page.keyboard.press('Escape');
    const slider = popup.getByRole('slider');
    await slider.focus(); await slider.press('Home'); await slider.press('ArrowRight');
    const lowDuration = await popup.locator('.thinking-slider-fill').evaluate(el => parseFloat(getComputedStyle(el, '::after').animationDuration));
    await slider.press('End');
    const highDuration = await popup.locator('.thinking-slider-fill').evaluate(el => parseFloat(getComputedStyle(el, '::after').animationDuration));
    assert.ok(highDuration < lowDuration, `high intensity speeds particle flow: ${lowDuration}s -> ${highDuration}s`);
    await page.screenshot({ path: '/tmp/anywhere-model-picker-final-high.png' });
    await slider.press('ArrowLeft');
    const particlePosition = await popup.locator('.thinking-slider-fill').evaluate(el => getComputedStyle(el, '::after').backgroundPosition);
    await page.waitForFunction(previous => getComputedStyle(document.querySelector('.thinking-slider-fill'), '::after').backgroundPosition !== previous, particlePosition);
    const neutralTrack = await popup.locator('.thinking-slider-track').evaluate(el => ({ color: getComputedStyle(el).backgroundColor, image: getComputedStyle(el).backgroundImage }));
    assert.notEqual(neutralTrack.color, 'rgba(0, 0, 0, 0)', 'unselected track has a neutral solid background');
    assert.equal(neutralTrack.image, 'none', 'gradient belongs only to the selected fill');
    await page.emulateMedia({ reducedMotion: 'reduce' });
    assert.equal(await popup.locator('.thinking-slider-fill').evaluate(el => getComputedStyle(el, '::after').animationName), 'none', 'reduced motion disables particle flow');
    await page.emulateMedia({ reducedMotion: 'no-preference' });
    for (const dark of [false, true]) {
      for (const locale of ['zh-CN', 'en']) {
        await page.evaluate(async ({ dark, locale }) => {
          document.documentElement.classList.toggle('dark', dark);
          const { setLocale } = await import('/src/composables/useLocale.ts'); setLocale(locale);
        }, { dark, locale });
        await popup.locator('.model-row-label').filter({ hasText: locale === 'en' ? 'Choose model' : '选择模型' }).waitFor();
        const background = await popup.evaluate(el => getComputedStyle(el).backgroundColor);
        assert.equal(Number(background.match(/\d+/)?.[0]) < 100, dark, 'screenshots use the actual light/dark theme');
        await page.screenshot({ path: `/tmp/anywhere-model-picker-${dark ? 'dark' : 'light'}-${locale}-thinking.png` });
        await row.click(); await assertBounds('localized small catalogue');
        await page.screenshot({ path: `/tmp/anywhere-model-picker-${dark ? 'dark' : 'light'}-${locale}-inherit.png` });
        await page.keyboard.press('Escape');
      }
    }
    await page.keyboard.press('Escape');
    await page.evaluate(() => { window.__pickerState.count = 0; window.__pickerState.inherit = false; window.__pickerState.model = 'deleted-model'; window.__pickerState.ghost = 'deleted-tier'; });
    await trigger.click();
    await row.waitFor();
    assert.ok((await trigger.innerText()).includes('deleted-model'), 'ghost model remains explicit');
    assert.ok((await popup.locator('.model-thinking-header').innerText()).includes('deleted-tier'), 'ghost tier remains explicit');
    assert.equal(await popup.locator('.thinking-slider-track').evaluate(el => getComputedStyle(el, '::before').visibility), 'hidden', 'unknown tier has no misleading filled intensity');
    await row.click();
    assert.equal(await popup.getByRole('option').count(), 0);
    assert.equal(await popup.locator('.model-back').evaluate(el => el === document.activeElement), true, 'empty catalogue focuses Back instead of body');
    await page.keyboard.press('Escape');
    assert.equal(await row.evaluate(el => el === document.activeElement), true);
    await page.keyboard.press('Escape');
    assert.equal(await trigger.evaluate(el => el === document.activeElement), true);

    await page.evaluate(async () => {
      const { setLocale } = await import('/src/composables/useLocale.ts');
      setLocale('zh-CN');
      Object.assign(window.__pickerState, {
        directMenu: true, inherit: false, count: 15, special: 'automatic', model: '', ghost: '', thinking: 'low', selections: [],
      });
    });
    const list = popup.getByRole('listbox');
    const options = list.getByRole('option');
    const automatic = list.getByRole('option', { name: /^自动选择/ });
    const inheritParent = list.getByRole('option', { name: /^继承主代理/ });
    const back = popup.getByRole('button', { name: '后退', exact: true });
    await trigger.filter({ hasText: '自动选择' }).click();
    await list.waitFor();
    assert.equal(await back.count(), 0, 'the direct menu opens without a Back button');
    assert.equal(await options.count(), 17, 'two special choices precede the whole catalogue');
    assert.equal(await options.nth(0).and(automatic).count(), 1);
    assert.equal(await options.nth(1).and(inheritParent).count(), 1);
    await automatic.getByText('根据任务复杂度自动选择合适的模型。', { exact: true }).waitFor();
    await inheritParent.getByText('在首次派发时固定为主代理当前模型。', { exact: true }).waitFor();
    const menuText = await list.textContent();
    const groupOrder = ['继承主代理', 'Company TOKEN', 'Fixture model 0', 'Other provider', 'Fixture model 14']
      .map(text => menuText.indexOf(text));
    assert.ok(groupOrder.every((index, i) => index >= 0 && (i === 0 || index > groupOrder[i - 1])),
      'provider names precede their models and follow the special choices');
    assert.equal(await automatic.getAttribute('aria-selected'), 'true');
    await inheritParent.click();
    await popup.waitFor({ state: 'hidden' });
    await trigger.filter({ hasText: '继承主代理' }).click();
    await inheritParent.waitFor();
    assert.equal(await inheritParent.getAttribute('aria-selected'), 'true');
    await automatic.click();
    await popup.waitFor({ state: 'hidden' });
    await trigger.filter({ hasText: '自动选择' }).click();
    const selectedModel = list.getByRole('option', { name: 'Fixture model 14', exact: true });
    await selectedModel.click();
    await slider.waitFor();
    assert.equal(await list.isVisible(), true, 'the model list and the thinking slider share the same panel');
    assert.equal(await back.count(), 0, 'choosing a model does not add a Back button');
    assert.equal(await selectedModel.getAttribute('aria-selected'), 'true');
    await slider.press('End');
    assert.deepEqual(await page.evaluate(() => window.__pickerState.selections), [
      ['special', 'inheritFixed'], ['special', 'automatic'], ['model', 'model-14'], ['thinking', 'high'],
    ]);
    await page.keyboard.press('Escape');
    await trigger.filter({ hasText: 'Fixture model 14' }).click();
    await list.getByRole('option', { name: 'Fixture model 14', selected: true }).waitFor();
    assert.deepEqual(errors, []);
    console.log('PASS shared ModelSelect: viewport, focus, search, inheritance, themes, and the direct special/model menu with thinking adjustment');
  } finally { await page.close(); }
}
