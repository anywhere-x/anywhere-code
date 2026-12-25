import { checkChatStatusbarLayout } from './chatStatusbarLayoutChecks.browser.mjs'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { mkdir } from 'node:fs/promises'

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright')
const origin = process.env.CHAT_TEST_URL || 'http://127.0.0.1:9002'
const browser = await chromium.launch({ headless: true })
const screenshots = process.env.APPEARANCE_SCREENSHOTS
if (screenshots) await mkdir(screenshots, { recursive: true })

async function fixture(page, desktop = false) {
  page.setDefaultTimeout(10000)
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  if (desktop)
    await page.addInitScript(() => {
      window.anywhereDesktop = {
        platform: 'darwin',
        getFullscreen: async () => false,
        onFullscreenChanged() {},
        onNotifyClicked() {},
        setNativeTheme(mode) { document.documentElement.dataset.fixtureNativeTheme = mode },
        storageGet: (key) => localStorage.getItem(key),
        storageSet: (key, value) => {
          localStorage.setItem(key, value)
          return { status: 'persisted' }
        },
        storageRemove: (key) => {
          localStorage.removeItem(key)
          return { status: 'persisted' }
        },
        browser: {
          guestSnapshot: async () => ({ states: [], intents: [], surfaceRequests: [] }),
          onBrowserEvent() {},
          credentialList: async () => [],
        },
      }
    })
  await page.route('**/api/**', (route) => {
    const path = new URL(route.request().url()).pathname
    if (!path.startsWith('/api/')) return route.continue()
    const json = (value) =>
      route.fulfill({ contentType: 'application/json', body: JSON.stringify(value) })
    if (path === '/api/auth/me')
      return json({
        authEnabled: false,
        user: { userId: 'appearance-fixture', username: 'appearance-fixture' },
      })
    if (path === '/api/sessions/status')
      return json({ items: [], server_time: new Date().toISOString() })
    if (path === '/api/permission/presets') return json({ presets: [] })
    if (path === '/api/devices/status') return json({ devices: [], engine_reachable: true })
    if (path === '/api/settings') return json({})
    if (path === '/api/models/model-policy') return json([])
    return json({ items: [], total: 0 })
  })
  return errors
}

async function checkDarkContrast(page) {
  const samples = await page.evaluate(() => {
    const probe = document.createElement('span')
    document.body.append(probe)
    const read = (property, token) => {
      probe.style[property] = `var(${token})`
      return getComputedStyle(probe)[property].match(/[\d.]+/g).map(Number)
    }
    const surfaces = ['--color-bg-primary', '--color-sidebar-bg', '--color-bg-secondary', '--color-bg-tertiary', '--color-bg-active', '--color-bg-selected', '--color-composer-bg', '--color-selector-bg', '--el-bg-color-overlay', '--el-fill-color', '--md-color-bg-heavy']
    const texts = ['--color-text-primary', '--color-text-secondary', '--color-text-tertiary', '--color-text-placeholder', '--el-text-color-regular', '--md-color-text-light']
    const result = { backgrounds: surfaces.map(token => ({ token, rgb: read('backgroundColor', token) })), texts: texts.map(token => ({ token, rgb: read('color', token) })) }
    probe.remove()
    return result
  })
  const luminance = rgb => rgb.slice(0, 3).map(v => { const c = v / 255; return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4 }).reduce((sum, c, i) => sum + c * [.2126, .7152, .0722][i], 0)
  const lightest = samples.backgrounds.reduce((a, b) => luminance(a.rgb) > luminance(b.rgb) ? a : b)
  const ratios = samples.texts.map(text => ({ token: text.token, ratio: (luminance(text.rgb) + .05) / (luminance(lightest.rgb) + .05) }))
  for (const text of ratios) assert.ok(text.ratio >= (text.token.includes('placeholder') ? 3 : 4.5), `${text.token} contrast ${text.ratio.toFixed(2)} on ${lightest.token}`)
  assert.ok(luminance(samples.backgrounds[0].rgb) < .01, 'dark main background stays near black')
  assert.ok(luminance(samples.backgrounds[2].rgb) > luminance(samples.backgrounds[0].rgb), 'raised surfaces remain distinct from the main background')
  console.log('Dark contrast on lightest common surface', lightest.token, ratios.map(text => `${text.token}=${text.ratio.toFixed(2)}`).join(', '))
}

async function checkDisabledPrimaryButtons(page) {
  const original = await page.evaluate(async () => {
    const { createApp, h } = await import('/node_modules/.vite/deps/vue.js')
    const { ElButton } = await import('/node_modules/.vite/deps/element-plus.js')
    const { useAppStore } = await import('/src/stores/app.ts')
    const { useAppearance } = await import('/src/composables/useAppearance.ts')
    const store = useAppStore(), appearance = useAppearance()
    const host = document.createElement('section')
    host.dataset.disabledPrimaryFixture = ''
    host.style.cssText = 'position:fixed;bottom:24px;right:24px;padding:20px;z-index:9999;background:var(--color-bg-secondary);border:1px solid var(--color-border);border-radius:12px'
    document.body.append(host)
    const app = createApp({ render: () => h('div', { style: 'display:flex;gap:12px' }, [h(ElButton, { type: 'primary', disabled: true, style: 'transition:none' }, () => '添加所选 (0)'), h(ElButton, { type: 'primary', style: 'transition:none' }, () => '添加所选 (1)')]) })
    app.mount(host)
    window.__disabledPrimaryFixture = { app, host, store, appearance }
    return { theme: store.theme, accent: appearance.accent.value }
  })
  try {
    for (const mode of ['light', 'dark']) for (const accent of ['blue', 'purple', 'green', 'orange', 'pink']) {
      await page.evaluate(({ mode, accent }) => {
        const { store, appearance } = window.__disabledPrimaryFixture
        store.setTheme(mode)
        appearance.setAccent(accent)
      }, { mode, accent })
      const styles = await page.evaluate(() => {
        const host = window.__disabledPrimaryFixture.host
        const [disabled, enabled] = host.querySelectorAll('button')
        const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1
        const context = canvas.getContext('2d')
        const rgb = color => { context.clearRect(0, 0, 1, 1); context.fillStyle = color; context.fillRect(0, 0, 1, 1); return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3) }
        const sample = element => { const s = getComputedStyle(element); return { bg: rgb(s.backgroundColor), border: rgb(s.borderTopColor), text: rgb(s.color) } }
        const probe = document.createElement('span'); host.append(probe)
        const token = variable => { probe.style.color = `var(${variable})`; return rgb(getComputedStyle(probe).color) }
        const result = { disabled: sample(disabled), enabled: sample(enabled), primary: token('--el-color-primary'), lightDisabled: token('--el-color-primary-light-5'), disabledAttribute: disabled.disabled }
        probe.remove()
        return result
      })
      const luminance = rgb => rgb.map(v => { const c = v / 255; return c <= .04045 ? c / 12.92 : ((c + .055) / 1.055) ** 2.4 }).reduce((sum, c, i) => sum + c * [.2126, .7152, .0722][i], 0)
      assert.equal(styles.disabledAttribute, true)
      assert.deepEqual(styles.enabled.bg, styles.primary, `${mode}/${accent}: enabled primary action retains the selected accent`)
      if (mode === 'dark') {
        assert.ok(luminance(styles.disabled.bg) < .06, `${accent}: disabled primary background remains dark`)
        assert.ok(luminance(styles.disabled.border) < .08, `${accent}: disabled border does not glow`)
        assert.ok(luminance(styles.disabled.bg) < luminance(styles.enabled.bg) / 3, `${accent}: inactive action is visually distinct from enabled action`)
        assert.ok(luminance(styles.disabled.text) > luminance(styles.disabled.bg), `${accent}: disabled label remains visible`)
      } else assert.deepEqual(styles.disabled.bg, styles.lightDisabled, `${accent}: light theme keeps Element's existing disabled primary styling`)
      if (screenshots && ['blue', 'purple'].includes(accent)) await page.screenshot({ path: `${screenshots}/disabled-primary-${mode}-${accent}.png`, fullPage: true })
    }
  } finally {
    await page.evaluate(original => {
      const { app, host, store, appearance } = window.__disabledPrimaryFixture
      store.setTheme(original.theme)
      appearance.setAccent(original.accent)
      app.unmount(); host.remove(); delete window.__disabledPrimaryFixture
    }, original)
  }
}

async function screenshotThemePages(page, mode) {
  if (!screenshots) return
  const location = page.url()
  for (const [route, name] of [['models', 'models'], ['', 'home']]) {
    await page.goto(route ? `${origin}/#/settings/${route}` : `${origin}/#/`)
    if (route) await page.getByTestId('btn-settings-models').waitFor()
    else await page.locator('.cm-content[contenteditable="true"]').waitFor()
    await page.screenshot({ path: `${screenshots}/${name}-${mode}.png`, fullPage: true })
  }
  await page.goto(location)
  await page.getByTestId('pref-theme').waitFor()
}

async function checkNarrowSettingsNavigation(page) {
  const geometry = await page.locator('.settings-sidenav').evaluate(sidebar => {
    const main = document.querySelector('main'), content = main.querySelector('.settings-content');
    const nav = sidebar.querySelector('nav'), back = sidebar.querySelector('.nav-back');
    const rect = element => element.getBoundingClientRect().toJSON();
    return { sidebar: rect(sidebar), main: rect(main), content: rect(content), back: rect(back), viewport: innerWidth, scrolls: nav.scrollWidth > nav.clientWidth, overflow: getComputedStyle(nav).overflowX };
  })
  assert.ok(geometry.sidebar.height <= 200, 'narrow navigation leaves most vertical space for settings')
  assert.ok(geometry.main.top >= geometry.sidebar.bottom - 1, 'navigation does not cover settings content')
  assert.ok(Math.abs(geometry.main.width - geometry.viewport) < 1 && Math.abs(geometry.main.x) < 1, 'settings content occupies the full narrow window')
  assert.ok(geometry.content.width >= geometry.viewport - 48, 'content is not squeezed beside the navigation')
  assert.ok(geometry.back.top >= geometry.sidebar.top + 40, 'desktop title strip stays clear above the back control')
  assert.equal(geometry.scrolls, true, 'all navigation entries remain in a horizontal scrolling strip')
  assert.equal(geometry.overflow, 'auto')
  await page.locator('.nav-back').focus()
  const entries = page.locator('.nav-menu').getByRole('button')
  async function assertVisibleEntry(index) {
    const entry = await entries.nth(index).evaluate(button => {
      const nav = button.closest('nav').getBoundingClientRect(), rect = button.getBoundingClientRect();
      const left = Math.max(nav.left, rect.left), right = Math.min(nav.right, rect.right);
      const hit = document.elementFromPoint((left + right) / 2, rect.top + rect.height / 2);
      return { focused: button === document.activeElement, visible: right - left, required: Math.min(nav.width, rect.width), hit: !!hit && button.contains(hit) };
    })
    assert.equal(entry.focused, true, 'Tab reaches every settings destination in order')
    assert.ok(entry.visible >= entry.required - 2, 'keyboard focus scrolls each destination into view')
    assert.equal(entry.hit, true, 'the focused destination receives pointer hits within its visible area')
  }
  for (let index = 0; index < await entries.count(); index++) {
    await page.keyboard.press('Tab')
    await assertVisibleEntry(index)
  }
  assert.ok(await page.locator('.nav-menu').evaluate(nav => nav.scrollLeft > 0), 'keyboard navigation reaches entries beyond the initial viewport')
  for (let index = await entries.count() - 2; index >= 0; index--) {
    await page.keyboard.press('Shift+Tab')
    await assertVisibleEntry(index)
  }
}

async function checked(page, name) {
  assert.equal(await page.getByRole('radio', { name, exact: true }).isChecked(), true)
}

async function checkSystemDefaults(desktop) {
  for (const { languages, colorScheme, lang, invalid } of [
    { languages: ['fr-FR', 'zh-Hant-TW', 'en-GB'], colorScheme: 'dark', lang: 'zh-CN' },
    { languages: ['en-GB', 'zh-CN'], colorScheme: 'light', lang: 'en', invalid: true },
    { languages: ['fr-FR', 'ja-JP'], colorScheme: 'dark', lang: 'en' },
  ]) {
    const page = await browser.newPage({ locale: languages[0], colorScheme })
    try {
      await page.addInitScript(({ languages, invalid }) => {
        Object.defineProperty(navigator, 'languages', { configurable: true, get: () => languages })
        if (invalid) {
          localStorage.setItem('anywhere.theme', 'unsupported')
          localStorage.setItem('app.locale', 'unsupported')
        }
      }, { languages, invalid })
      const errors = await fixture(page, desktop)
      await page.goto(`${origin}/#/settings/appearance`)
      const chinese = lang === 'zh-CN'
      const follow = chinese ? '跟随系统' : 'Follow system'
      const theme = page.getByTestId('pref-theme')
      const language = page.getByTestId('pref-language')
      await page.getByRole('heading', { name: chinese ? '外观' : 'Appearance', exact: true }).waitFor()
      assert.equal(await page.locator('html').getAttribute('lang'), lang)
      await checked(theme, follow)
      await checked(language, follow)
      if (desktop) assert.equal(await page.locator('html').getAttribute('data-fixture-native-theme'), 'system')
      assert.equal(await page.locator('html').evaluate(el => el.classList.contains('dark')), colorScheme === 'dark')
      await page.emulateMedia({ colorScheme: colorScheme === 'dark' ? 'light' : 'dark' })
      await page.waitForFunction(dark => document.documentElement.classList.contains('dark') === dark, colorScheme !== 'dark')
      assert.deepEqual(await page.evaluate(() => [localStorage.getItem('anywhere.theme'), localStorage.getItem('app.locale')]), Array(2).fill(invalid ? 'unsupported' : null))
      assert.deepEqual(errors, [])
    } finally {
      await page.close()
    }
  }
}

try {
  for (const desktop of [false, true]) await checkSystemDefaults(desktop)
  await checkChatStatusbarLayout(browser, origin)
  for (const desktop of [false, true]) {
    const page = await browser.newPage({
      locale: 'zh-CN',
      colorScheme: 'light',
      reducedMotion: 'reduce',
      viewport: { width: 1280, height: 1050 },
      deviceScaleFactor: desktop ? 2 : 1,
    })
    await page.addInitScript(() => localStorage.setItem('anywhere.appearance.avatar-effects', 'false'))
    const errors = await fixture(page, desktop)
    await page.goto(`${origin}/#/settings/appearance`)
    await page.getByRole('group', { name: '强调色', exact: true }).waitFor()
    await checkDisabledPrimaryButtons(page)
    const avatarGroup = page.getByRole('group', { name: '小人头像', exact: true })
    await avatarGroup.getByRole('radio', { name: '花朵', exact: true }).check()
    await avatarGroup.getByRole('radio', { name: '小人头像 · 青色', exact: true }).check()
    assert.equal(await avatarGroup.getByRole('switch').count(), 0, 'avatar animation has no user toggle')
    assert.equal(await avatarGroup.getByRole('radio').count(), 37, 'all 25 shapes and 11 Anywhere colors plus saved purple are available')
    assert.equal(await page.locator('.appearance-group').last().getAttribute('data-testid'), 'pref-avatar', 'character options follow theme, accent, text size and language')
    await page.reload()
    await checked(avatarGroup, '花朵')
    await checked(avatarGroup, '小人头像 · 青色')
    const preview = avatarGroup.locator('.avatar-preview .idle-character')
    await preview.scrollIntoViewIfNeeded()
    const stacked = await avatarGroup.locator('.avatar-picker').evaluate(element => ({ preview: element.querySelector('.avatar-preview').getBoundingClientRect().bottom, options: element.querySelector('.avatar-picker-options').getBoundingClientRect().top }))
    assert.ok(stacked.preview < stacked.options, 'appearance preview occupies its own row above both option grids')
    const optionGeometry = await avatarGroup.locator('.avatar-picker').evaluate(element => {
      const shapes = [...element.querySelectorAll('.avatar-choice')].map(choice => choice.getBoundingClientRect())
      const glyph = element.querySelector('.avatar-choice .idle-character').getBoundingClientRect()
      const swatches = [...element.querySelectorAll('.avatar-color-choice')].map(choice => choice.getBoundingClientRect())
      return { tile: shapes[0].width, glyph: glyph.width, rows: new Set(shapes.map(rect => Math.round(rect.top))).size, colorRows: new Set(swatches.map(rect => Math.round(rect.top))).size, coloredAvatars: element.querySelectorAll('.avatar-colors svg').length }
    })
    assert.ok(optionGeometry.tile >= 64 && optionGeometry.tile <= 70, 'appearance shape tiles use the larger reference size')
    assert.ok(optionGeometry.glyph >= 40 && optionGeometry.glyph <= 48, 'character glyph scales with its tile')
    assert.equal(optionGeometry.rows, 3, 'wide appearance grid shows 25 shapes in three rows')
    assert.equal(optionGeometry.colorRows, 1, 'wide appearance palette occupies one row')
    assert.equal(optionGeometry.coloredAvatars, 0, 'colors are plain circular swatches, not character thumbnails')
    await avatarGroup.getByRole('radio', { name: '小人头像 · 红色', exact: true }).check()
    await checked(avatarGroup, '小人头像 · 红色')
    await avatarGroup.getByRole('radio', { name: '小人头像 · 青色', exact: true }).check()
    const still = await preview.innerHTML()
    await page.waitForTimeout(180)
    assert.equal(await preview.innerHTML(), still, 'system reduced motion keeps the character still')
    await page.emulateMedia({ reducedMotion: 'no-preference' })
    await page.waitForFunction(() => {
      const avatar = document.querySelector('[data-testid="pref-avatar"] .avatar-preview .idle-character')
      if (!avatar) return false
      const previous = window.__avatarPrevious
      window.__avatarPrevious = avatar.innerHTML
      return previous !== undefined && previous !== avatar.innerHTML
    })
    const thumbnail = avatarGroup.locator('.avatar-choice .idle-character').first()
    const thumbnailFrame = await thumbnail.innerHTML()
    await page.waitForTimeout(150)
    assert.equal(await thumbnail.innerHTML(), thumbnailFrame, 'option thumbnails remain static while the preview animates')
    assert.equal(await avatarGroup.locator('fieldset').first().locator('svg').count(), 25, 'every supported shape renders actual character geometry')
    await page.emulateMedia({ reducedMotion: 'reduce' })
    if (screenshots && !desktop) await page.screenshot({ path: `${screenshots}/avatar-full-catalog.png`, fullPage: true })
    await checked(page, '蓝色')
    await checked(page, '标准')
    assert.equal(await page.locator('html').getAttribute('lang'), 'zh-CN')
    const base = await page
      .getByRole('heading', { name: '外观', exact: true })
      .evaluate((el) => parseFloat(getComputedStyle(el).fontSize))
    assert.equal(base, 23.375, 'CSS text size is independent of device pixel ratio')

    for (const name of ['紫色', '绿色', '橙色', '粉色', '蓝色']) {
      const before = await page
        .locator('html')
        .evaluate((el) => getComputedStyle(el).getPropertyValue('--el-color-primary').trim())
      await page.getByRole('radio', { name, exact: true }).check()
      await checked(page, name)
      const after = await page
        .locator('html')
        .evaluate((el) => getComputedStyle(el).getPropertyValue('--el-color-primary').trim())
      assert.notEqual(after, before, 'global accent changes')
    }
    await page.getByRole('radio', { name: '紫色', exact: true }).check()
    for (const [name, rootSize] of [
      ['小', 15],
      ['大', 19],
      ['特大', 21],
      ['标准', 17],
    ]) {
      await page.getByRole('radio', { name, exact: true }).check()
      const actualRootSize = await page
        .locator('html')
        .evaluate((el) => parseFloat(getComputedStyle(el).fontSize))
      assert.equal(actualRootSize, rootSize, `${name} uses the enlarged text baseline`)
      const size = await page
        .getByRole('heading', { name: '外观', exact: true })
        .evaluate((el) => parseFloat(getComputedStyle(el).fontSize))
      assert.ok(Math.abs(size / base - rootSize / 17) < 0.01, `${name} scales text`)
    }
    await page.getByRole('radio', { name: '特大', exact: true }).check()
    await page.getByRole('button', { name: '恢复标准字号', exact: true }).click()
    await checked(page, '标准')
    await page.getByRole('radio', { name: '深色', exact: true }).check()
    await page.getByRole('radio', { name: '大', exact: true }).check()
    await page.reload()
    await checked(page, '紫色')
    await checked(page, '大')
    await checked(page, '深色')
    assert.equal(await page.locator('html').evaluate((el) => el.classList.contains('dark')), true)
    await checkDarkContrast(page)
    if (screenshots && !desktop) {
      await page.screenshot({ path: `${screenshots}/appearance-dark.png`, fullPage: true })
      await screenshotThemePages(page, 'dark')
    }

    // Explicit language, system preference, live language changes, and refresh recovery.
    await page.getByRole('radio', { name: 'English', exact: true }).check()
    await page.getByRole('heading', { name: 'Appearance', exact: true }).waitFor()
    const request = page.waitForRequest((req) => new URL(req.url()).pathname === '/api/settings')
    await page.evaluate(async () => (await import('/src/api/index.ts')).settings.get())
    assert.equal((await request).headers()['accept-language'], 'en')
    await page.reload()
    await checked(page, 'English')
    assert.equal(await page.locator('html').getAttribute('lang'), 'en')
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'languages', { configurable: true, get: () => ['zh-CN'] })
      window.dispatchEvent(new Event('languagechange'))
    })
    assert.equal(await page.locator('html').getAttribute('lang'), 'en')
    await page
      .getByRole('group', { name: 'Language', exact: true })
      .getByRole('radio', { name: 'Follow system', exact: true })
      .check()
    await page.getByRole('heading', { name: '外观', exact: true }).waitFor()
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'languages', { configurable: true, get: () => ['en-GB'] })
      window.dispatchEvent(new Event('languagechange'))
    })
    await page.getByRole('heading', { name: 'Appearance', exact: true }).waitFor()
    await checked(page.getByRole('group', { name: 'Language', exact: true }), 'Follow system')
    await page.reload()
    await checked(page.getByRole('group', { name: '语言', exact: true }), '跟随系统')
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'languages', { configurable: true, get: () => ['fr-FR'] })
      window.dispatchEvent(new Event('languagechange'))
    })
    await page.getByRole('heading', { name: 'Appearance', exact: true }).waitFor()
    assert.equal(await page.locator('html').getAttribute('lang'), 'en')
    await page.getByRole('radio', { name: '简体中文', exact: true }).check()
    await page.getByRole('heading', { name: '外观', exact: true }).waitFor()

    // Theme system changes are independent of explicit language selection.
    await page
      .getByRole('group', { name: '模式', exact: true })
      .getByRole('radio', { name: '跟随系统', exact: true })
      .check()
    if (desktop) assert.equal(await page.locator('html').getAttribute('data-fixture-native-theme'), 'system')
    await page.emulateMedia({ colorScheme: 'dark' })
    await page.waitForFunction(() => document.documentElement.classList.contains('dark'))
    await page.emulateMedia({ colorScheme: 'light' })
    await page.waitForFunction(() => !document.documentElement.classList.contains('dark'))
    await page.getByRole('radio', { name: '浅色', exact: true }).check()
    if (desktop) assert.equal(await page.locator('html').getAttribute('data-fixture-native-theme'), 'light')
    await page.emulateMedia({ colorScheme: 'dark' })
    assert.equal(await page.locator('html').evaluate((el) => el.classList.contains('dark')), false)
    if (screenshots && !desktop) {
      await page.screenshot({ path: `${screenshots}/appearance-light.png`, fullPage: true })
      await screenshotThemePages(page, 'light')
    }

    // Native radios keep keyboard behavior and visible focus.
    await page.getByRole('radio', { name: '蓝色', exact: true }).focus()
    await page.keyboard.press('ArrowRight')
    await checked(page, '紫色')
    await page.getByRole('radio', { name: 'English', exact: true }).check()
    await page.getByRole('radio', { name: 'Extra large', exact: true }).check()
    await page.setViewportSize({ width: 680, height: 1100 })
    await checkNarrowSettingsNavigation(page)
    const overflow = await page
      .getByRole('main')
      .evaluate((el) => el.scrollWidth > el.clientWidth + 1)
    assert.equal(overflow, false, 'narrow layout does not overflow with English and largest text')
    if (screenshots && !desktop)
      await page.screenshot({ path: `${screenshots}/appearance-narrow.png`, fullPage: true })
    await page.setViewportSize({ width: 360, height: 900 })
    await checkNarrowSettingsNavigation(page)
    assert.equal(
      await page.getByRole('main').evaluate((el) => el.scrollWidth > el.clientWidth + 1),
      false,
      'very narrow layout keeps all choices within the content column',
    )

    await page.goto(`${origin}/#/`)
    await page.locator('.cm-content[contenteditable="true"]').waitFor()
    assert.equal(await page.locator('.home-view .idle-character').count(), 0, 'home has no character even when an appearance avatar is saved')
    assert.equal(await page.getByRole('img', { name: 'Your AI companion', exact: true }).count(), 0, 'home does not expose a companion avatar')
    assert.equal(
      await page
        .locator('.cm-content[contenteditable="true"]')
        .evaluate((el) => parseFloat(getComputedStyle(el).fontSize)),
      18.375,
      'composer uses the same rem scale',
    )

    // Corrupt preferences fall back safely; an unavailable store still permits live changes.
    await page.evaluate(() => {
      localStorage.setItem('app.locale', 'unsupported')
      localStorage.setItem('anywhere.appearance.accent', 'invalid')
      localStorage.setItem('anywhere.appearance.text-size', 'invalid')
    })
    await page.goto(`${origin}/#/settings/appearance`)
    await page.reload()
    await checked(page, '蓝色')
    await checked(page, '标准')
    await checked(page.getByRole('group', { name: '语言', exact: true }), '跟随系统')
    await page.evaluate(() => {
      Storage.prototype.setItem = () => {
        throw new Error('Storage unavailable')
      }
    })
    await page.getByRole('radio', { name: '绿色', exact: true }).check()
    await checked(page, '绿色')
    assert.deepEqual(errors, [])
    await page.close()
  }
  console.log(
    'PASS appearance: five accents, four rem text sizes, reset, theme/system and language/system, keyboard, persistence on Web and desktop, DPR 1/2, narrow English layout',
  )
} finally {
  await browser.close()
}
