import assert from 'node:assert/strict'
import { closeFixturePage } from './fixtures/browserPage.mjs'

/** Real SFC + product styles: browser dimensions and clipping, not CSS source/grid implementation. */
export async function checkChatStatusbarLayout(browser, origin) {
  const page = await browser.newPage({
    locale: 'zh-CN', reducedMotion: 'reduce', viewport: { width: 1440, height: 900 },
  })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  const url = `${origin}/chat-statusbar-layout-contract`
  await page.route(url, route => route.fulfill({
    contentType: 'text/html',
    body: '<!doctype html><html><body><div id="statusbar-layout-app"></div></body></html>',
  }))
  // The hover card reports the directory's Git state; one directory is not a repository.
  const gitStatuses = []
  await page.route('**/api/**', route => {
    const requestUrl = new URL(route.request().url())
    // The glob also matches the source module `/src/api/index.ts`; only real product API calls are guarded.
    if (!requestUrl.pathname.startsWith('/api/')) return route.continue()
    if (requestUrl.pathname === '/api/git/status') {
      gitStatuses.push(Object.fromEntries(requestUrl.searchParams))
      return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ device_id: 'remote', path: '/work/allocated', state: 'not_repo', repo_root: '', reason: '' }) })
    }
    errors.push(`Unexpected statusbar API: ${route.request().method()} ${route.request().url()}`)
    return route.abort('blockedbyclient')
  })
  try {
    await page.goto(url)
    await page.evaluate(async () => {
      const { createApp, h, reactive, nextTick } = await import('/node_modules/.vite/deps/vue.js')
      const { ElIcon } = await import('/node_modules/.vite/deps/element-plus.js')
      await Promise.all([
        import('/src/styles/common.css'), import('/src/styles/theme/light.css'),
        import('/src/styles/theme/dark.css'), import('/node_modules/element-plus/dist/index.css'),
      ])
      const { i18n } = await import('/src/i18n/index.ts')
      const { setLocale } = await import('/src/composables/useLocale.ts')
      const { default: ChatStatusbar } = await import('/src/components/chat/ChatStatusbar.vue')
      const { vDragRegion } = await import('/src/directives/dragRegion.ts')
      const state = reactive({ width: 1280, title: '', projectLabel: '', controlsCollapsed: false, scenario: 'none' })
      const allocatedPath = '/data/workspaces/ws-fixture00001'
      // Built inside the page so the switch is a plain reactive read, like a real session binding.
      const directoriesFor = scenario => scenario === 'standalone'
        ? { key: 'standalone', kind: 'standalone', loading: false, error: '', busy: false,
          items: [{ id: 'ws-fixture00001', device_id: 'remote-b', path: allocatedPath, name: '' }] }
        : scenario === 'unassigned'
          ? { key: 'unassigned', kind: 'standalone', loading: false, error: '', busy: false, items: [] }
          : undefined
      let renames = 0
      const app = createApp({ render: () => h('section', {
        id: 'statusbar-layout-host',
        // Only constrain the host. Never override component tracks, shrinking or text clipping.
        style: { width: `${state.width}px`, margin: '24px' },
      }, [h(ChatStatusbar, {
        title: state.title, projectLabel: state.projectLabel, controlsCollapsed: state.controlsCollapsed,
        projectDirectories: directoriesFor(state.scenario),
        onRename: () => { renames++ },
      })]) })
      app.use(i18n).component('ElIcon', ElIcon).directive('drag-region', vDragRegion).mount('#statusbar-layout-app')
      window.__chatStatusbarLayout = {
        async set(values) {
          const { locale, theme, windowEnv, scenario, ...props } = values
          if (locale) setLocale(locale)
          if (theme) document.documentElement.classList.toggle('dark', theme === 'dark')
          if (scenario) state.scenario = scenario
          if (windowEnv) {
            document.documentElement.dataset.windowEnv = windowEnv
            // Simulate Windows caption controls; macOS offset comes from real common.css.
            if (windowEnv === 'win32') document.documentElement.style.setProperty('--tb-right', '140px')
            else document.documentElement.style.removeProperty('--tb-right')
          }
          Object.assign(state, props)
          await nextTick()
          await document.fonts.ready
          await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
        },
        renames: () => renames,
        dispose: () => app.unmount(),
      }
    })

    const host = page.locator('#statusbar-layout-host')
    const button = host.getByRole('button')
    const set = values => page.evaluate(values => window.__chatStatusbarLayout.set(values), values)
    const measure = () => host.evaluate(host => {
      const bar = host.querySelector('.chat-statusbar')
      const project = bar.querySelector('.statusbar-project')
      const projectText = project?.querySelector('span')
      const title = bar.querySelector('.statusbar-title')
      const edit = bar.querySelector('button')
      const wrap = bar.querySelector('.statusbar-title-wrap')
      const divider = bar.querySelector('.statusbar-divider')
      const rect = element => {
        if (!element) return null
        const r = element.getBoundingClientRect()
        return { left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height }
      }
      const text = element => {
        if (!element) return null
        const range = document.createRange()
        range.selectNodeContents(element)
        return {
          ...rect(element), clientWidth: element.clientWidth, scrollWidth: element.scrollWidth,
          intrinsicWidth: range.getBoundingClientRect().width,
          text: element.textContent, title: element.getAttribute('title'),
          overflow: getComputedStyle(element).overflowX, ellipsis: getComputedStyle(element).textOverflow,
        }
      }
      const b = edit.getBoundingClientRect()
      const hit = document.elementFromPoint(b.left + b.width / 2, b.top + b.height / 2)
      const css = getComputedStyle(bar)
      return {
        host: rect(host), bar: rect(bar), wrap: rect(wrap), project: rect(project),
        projectText: text(projectText), projectTitle: project?.title, title: text(title), edit: rect(edit),
        divider: rect(divider), hitEdit: !!hit && edit.contains(hit),
        contentLeft: bar.getBoundingClientRect().left + parseFloat(css.paddingLeft),
        contentRight: bar.getBoundingClientRect().right - parseFloat(css.paddingRight),
        overflow: [host, bar, wrap, document.documentElement].map(element => ({
          clientWidth: element.clientWidth, scrollWidth: element.scrollWidth,
        })),
      }
    })
    const fits = (text, detail) => assert.ok(text.scrollWidth <= text.clientWidth + 1, `text stays complete: ${detail}`)
    const clipped = (text, detail) => {
      assert.ok(text.scrollWidth > text.clientWidth + 1, `text really exceeds its visible box: ${detail}`)
      assert.ok(['hidden', 'clip'].includes(text.overflow), `text clips instead of painting over controls: ${detail}`)
    }
    const checkSession = (text, detail) => {
      if (text.intrinsicWidth <= text.clientWidth + 1) fits(text, detail)
      else {
        clipped(text, detail)
        assert.equal(text.ellipsis, 'ellipsis', `session elides: ${detail}`)
      }
    }

    for (const locale of ['zh-CN', 'en']) for (const theme of ['light', 'dark']) {
      const copy = locale === 'en'
        ? { project: 'Workspace', short: 'Plan', long: 'A very long conversation about browser geometry and project priorities '.repeat(16), longProject: 'Extremely-long-project-workspace-identity-'.repeat(24), edit: 'Edit the session name', untitled: 'New chat' }
        : { project: '工作台', short: '计划', long: '用于验证有限空间内会话名称优先省略且项目自然宽度保持不变的长会话标题'.repeat(16), longProject: '本身就会耗尽可用空间的超长项目工作台名称'.repeat(24), edit: '编辑会话名称', untitled: '新对话' }
      for (const environment of [
        { windowEnv: 'web', controlsCollapsed: false, widths: [1280, 680, 420, 320, 260, 200] },
        // At 200px collapsed, padding leaves ~44px: less than icon + gaps + divider + edit.
        // That physically impossible project case is outside scope; no-project still covers 200px.
        { windowEnv: 'web', controlsCollapsed: true, widths: [1280, 680, 420, 320, 260], noProjectWidths: [200] },
        { windowEnv: 'darwin', controlsCollapsed: true, widths: [320] },
        { windowEnv: 'win32', controlsCollapsed: false, widths: [320] },
      ]) {
        const { windowEnv, controlsCollapsed } = environment
        await set({ locale, theme, windowEnv, controlsCollapsed, width: 1280, title: copy.short, projectLabel: copy.project })
        const natural = await measure()
        fits(natural.projectText, `${locale}/${theme}: natural project reference`)
        fits(natural.title, `${locale}/${theme}: short title reference`)
        assert.ok(natural.project.width > 0 && natural.edit.width > 0 && natural.edit.height > 0)
        // Measured fixed decoration cost, independent of CSS track/flex implementation.
        const decoration = natural.wrap.width - natural.project.width - natural.title.width
        await set({ title: copy.long })
        const wideLong = await measure()

        for (const width of [...environment.widths, ...(environment.noProjectWidths || [])]) for (const scenario of [
          ...(environment.widths.includes(width) ? [
            { name: 'short', projectLabel: copy.project, title: copy.short },
            { name: 'long-session', projectLabel: copy.project, title: copy.long },
            { name: 'long-project', projectLabel: copy.longProject, title: copy.short },
            { name: 'both-long', projectLabel: copy.longProject, title: copy.long },
          ] : []),
          { name: 'no-project-short', projectLabel: '', title: copy.short },
          { name: 'no-project-long', projectLabel: '', title: copy.long },
          { name: 'no-project-untitled', projectLabel: '', title: '' },
        ]) {
          await set({ width, title: scenario.title, projectLabel: scenario.projectLabel })
          const m = await measure()
          const detail = JSON.stringify({ locale, theme, windowEnv, controlsCollapsed, width, scenario: scenario.name, metrics: m })
          const contentWidth = m.contentRight - m.contentLeft
          assert.ok(Math.abs(m.bar.width - width) <= 1, `bar uses constrained host width: ${detail}`)
          assert.ok(Math.abs(m.bar.height - natural.bar.height) <= 1, `single fixed-height row: ${detail}`)
          for (const overflow of m.overflow) assert.ok(overflow.scrollWidth <= overflow.clientWidth + 1, `no horizontal overflow: ${detail}`)
          assert.ok(Math.abs(m.edit.width - natural.edit.width) <= 1 && Math.abs(m.edit.height - natural.edit.height) <= 1, `editing never shrinks: ${detail}`)
          assert.ok(m.hitEdit, `edit remains hit-testable, not covered or clipped: ${detail}`)
          assert.equal(await button.getAttribute('title'), copy.edit, `localized edit action: ${detail}`)
          assert.equal(m.title.text, scenario.title || copy.untitled, `full session text retained: ${detail}`)
          assert.equal(m.title.title, scenario.title, `full session tooltip retained: ${detail}`)
          const parts = [m.project, m.divider, m.title, m.edit].filter(Boolean)
          for (const part of parts) {
            assert.ok(part.left >= m.contentLeft - 1 && part.right <= m.contentRight + 1, `parts inside padded bar: ${detail}`)
            assert.ok(part.top >= m.bar.top - 1 && part.bottom <= m.bar.bottom + 1, `no vertical escape: ${detail}`)
            assert.ok(Math.abs(part.top + part.height / 2 - (m.edit.top + m.edit.height / 2)) <= 1, `same row center: ${detail}`)
          }
          for (let index = 1; index < parts.length; index++) assert.ok(parts[index - 1].right <= parts[index].left + 1, `project/divider/session/edit do not overlap: ${detail}`)
          checkSession(m.title, detail)

          if (scenario.projectLabel === copy.project && natural.project.width + decoration <= contentWidth + 1) {
            fits(m.projectText, detail)
            assert.ok(Math.abs(m.project.width - natural.project.width) <= 1, `project retains natural width before session: ${detail}`)
            assert.ok(Math.abs(m.projectText.width - natural.projectText.width) <= 1, `project text is not squeezed: ${detail}`)
            if (scenario.name === 'short' && natural.wrap.width <= contentWidth + 1) fits(m.title, detail)
            if (scenario.name === 'long-session') {
              clipped(m.title, detail)
              if (width <= 420) assert.ok(m.title.width < wideLong.title.width - 1, `narrowing consumes session, not project: ${detail}`)
            }
          } else if (scenario.projectLabel) {
            clipped(m.projectText, detail)
            assert.ok(m.projectText.width > 0, `long project retains visible label space: ${detail}`)
            assert.ok(m.title.width <= 1, `project clips only after session space is exhausted: ${detail}`)
            assert.ok(Math.abs(m.project.width - (contentWidth - decoration)) <= 1, `project uses available width without displacing edit: ${detail}`)
          } else {
            assert.equal(m.project, null, `no phantom project space: ${detail}`)
            assert.equal(m.divider, null, `no orphan divider: ${detail}`)
            assert.ok(Math.abs(m.title.left - m.contentLeft) <= 1, `projectless session starts at content edge: ${detail}`)
            if (scenario.name === 'no-project-long') clipped(m.title, detail)
          }
          if (scenario.projectLabel) assert.equal(m.projectTitle, scenario.projectLabel, `full project tooltip retained: ${detail}`)

          if (width <= 260 && ['both-long', 'no-project-long'].includes(scenario.name)) {
            const before = await page.evaluate(() => window.__chatStatusbarLayout.renames())
            await button.click()
            await button.focus()
            await page.keyboard.press('Enter')
            assert.equal(await page.evaluate(() => window.__chatStatusbarLayout.renames()), before + 2, `pointer and keyboard rename work: ${detail}`)
          }
        }
      }
    }
    // A projectless session still exposes its one allocated device directory through the same hover card.
    const allocatedPath = '/data/workspaces/ws-fixture00001'
    for (const width of [1280, 320]) {
      await page.setViewportSize({ width, height: 900 })
      await set({ locale: 'zh-CN', theme: 'dark', windowEnv: 'web', scenario: 'standalone', controlsCollapsed: false, width,
        title: '独立会话', projectLabel: '开发机 B · 无项目' })
      const trigger = host.locator('.statusbar-project.project-trigger')
      await trigger.hover()
      // The card is teleported to the body, outside the statusbar host.
      const list = page.getByRole('list', { name: '工作目录', exact: true })
      await list.waitFor()
      const card = await list.evaluate(list => {
        const popper = list.closest('.el-popper')
        const box = popper.getBoundingClientRect()
        const item = list.querySelector('.project-directory')
        const path = item.querySelector('.directory-path')
        return { left: box.left, right: box.right, viewport: innerWidth, overflow: popper.scrollWidth - popper.clientWidth,
          items: list.querySelectorAll('.project-directory').length, device: item.querySelector('.directory-device-name').textContent,
          name: item.querySelector('.directory-name').textContent, path: path.getAttribute('title'),
          pathEnd: path.getBoundingClientRect().right <= item.getBoundingClientRect().right + 1,
          git: item.querySelector('.directory-status')?.textContent.trim() }
      })
      assert.equal(card.items, 1, `standalone hover card lists exactly one directory: ${JSON.stringify(card)}`)
      assert.equal(card.device, 'remote-b')
      assert.equal(card.name, 'ws-fixture00001', 'an unnamed allocated directory is titled by its last path segment')
      assert.equal(card.path, allocatedPath)
      assert.equal(card.pathEnd, true, 'the directory tail stays visible')
      assert.equal(card.git, '非 Git 仓库')
      assert.ok(card.left >= 0 && card.right <= card.viewport + 1 && card.overflow <= 1, `standalone hover card fits the viewport: ${JSON.stringify(card)}`)
      await page.mouse.move(0, 0)
      await list.waitFor({ state: 'hidden' })
    }
    assert.deepEqual(gitStatuses.map(params => [params.device_id, params.path]), Array(2).fill(['remote-b', allocatedPath]))
    // Without an allocated directory the card says so instead of pretending to load or to be a project.
    await set({ scenario: 'unassigned' })
    await host.locator('.statusbar-project.project-trigger').hover()
    await page.getByRole('status').filter({ hasText: '开始对话后为此会话分配工作目录' }).waitFor()
    assert.equal(await page.getByRole('list').count(), 0)
    await page.mouse.move(0, 0)
    assert.deepEqual(errors, [])
    console.log('PASS ChatStatusbar geometry: zh/en, light/dark, 200–1280px, collapsed/expanded, darwin/Windows offsets, natural project priority, long-project clipping, no-project/untitled, pointer/keyboard rename, standalone directory hover card')
  } finally {
    if (!page.isClosed()) await page.evaluate(() => {
      window.__chatStatusbarLayout?.dispose()
      delete window.__chatStatusbarLayout
    })
    await closeFixturePage(page)
  }
}
