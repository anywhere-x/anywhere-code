// Real settings routes; every product API is an isolated in-memory fixture.
import { fulfillSessionCatalog, isSessionCatalogRequest } from './fixtures/sessionCatalog.mjs';
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT_MODULE || 'playwright')
const origin = process.env.CHAT_TEST_URL || 'http://127.0.0.1:9002'
const browser = await chromium.launch({ headless: true, ...(process.env.PLAYWRIGHT_EXECUTABLE_PATH ? { executablePath: process.env.PLAYWRIGHT_EXECUTABLE_PATH } : {}) })
try {
  const page = await browser.newPage({ locale: 'zh-CN', viewport: { width: 1280, height: 960 } })
  page.setDefaultTimeout(10000)
  const errors = [], unexpected = [], writes = []
  let fail = false
  let agent = { agent_id: 'agent_default', name: 'Fixture', description: '', system_prompt: '', tool_ids: null,
    // Current server read of a legacy 10% row: effective 5% plus explicit adjustment notice.
    context_config: { trigger_ratio: 0.8, reserve_ratio: 0.1, tool_result_limit: '5%', other: true }, tool_result_limit_adjusted: true,
    limit_config: { max_iters: null, max_running_subagents: null, max_wall_s: 86400, other: true }, is_default: 1, created_at: '', updated_at: '' }
  const provider = { id: 'p', name: 'Fixture', provider_type: 'openai', enabled: 1, api_key_configured: true, created_at: '', updated_at: '' }
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/api/**', async route => {
    const req = route.request(), path = new URL(req.url()).pathname
    if (!path.startsWith('/api/')) return route.continue()
    const json = value => route.fulfill({ contentType: 'application/json', body: JSON.stringify(value) })
    if (path === '/api/auth/me') return json({ authEnabled: false, user: { userId: 'fixture', username: 'fixture', displayName: 'Fixture' } })
    if (path === '/api/agents/list') return json({ items: [agent] })
    if (path === '/api/agents/update') {
      const body = req.postDataJSON()
      writes.push(body)
      if (fail) return route.fulfill({ status: 503, contentType: 'application/json', body: '{"error":"fixture offline"}' })
      agent = { ...agent, ...body, tool_result_limit_adjusted: false }
      return json(agent)
    }
    if (path === '/api/engine-connections') return json({ connections: [] })
    if (path === '/api/providers') return json({ items: [provider] })
    if (path === '/api/models/catalog') return json({ source: 'unavailable', items: [], recommendation: null })
    if (path === '/api/settings') return json({})
    if (path === '/api/permission/presets') return json({ presets: [] })
    if (path === '/api/devices') return json({ items: [], default_device_id: null })
    if (path === '/api/devices/status') return json({ devices: [], engine_reachable: true })
    if (path === '/api/sessions/status') return json({ items: [], server_time: new Date().toISOString() })
    if (isSessionCatalogRequest(path)) return fulfillSessionCatalog(route, [])
    if (['/api/projects', '/api/tools', '/api/skills', '/api/models', '/api/models/available'].includes(path)) return json({ items: [], total: 0 })
    unexpected.push(path)
    return route.fulfill({ status: 501, body: '{}' })
  })
  // @scenario RUNTIME-RETRY-03: only the runtime page exposes the product retry control.
  await page.goto(`${origin}/#/settings/agent`)
  const retries = () => page.getByRole('spinbutton', { name: '模型重试次数', exact: true })
  await retries().waitFor().catch(async error => { console.error({ url: page.url(), errors, unexpected, text: (await page.locator('body').innerText()).slice(-2500) }); throw error })
  assert.equal(await retries().count(), 1)
  assert.equal(await retries().inputValue(), '10')
  assert.equal(await page.getByRole('spinbutton', { name: '模型网络超时（秒）', exact: true }).inputValue(), '120')
  assert.equal(await page.getByRole('spinbutton', { name: '模型输出停滞超时（秒）', exact: true }).inputValue(), '180')
  assert.equal(writes.length, 0, 'viewing settings reads effective product values without writing')
  assert.equal((await page.locator('.runtime-percent-control output').innerText()).trim(), '5%')
  await page.getByRole('alert').filter({ hasText: '工具结果上限当前按 5% 生效（最高 5%）' }).waitFor()
  async function save(value) {
    const response = page.waitForResponse(r => r.url().endsWith('/api/agents/update'))
    await retries().fill(value)
    await retries().press('Tab')
    await response
    await page.getByRole('status').filter({ hasText: '已自动保存' }).waitFor()
  }
  const concurrencyInput = page.locator('input#runtime-max-running-subagents')
  const concurrencySwitch = page.getByRole('switch', { name: '最大运行子代理并发数 · 启用限制', exact: true })
  assert.equal(await concurrencySwitch.getAttribute('aria-checked'), 'false')
  assert.equal(await concurrencyInput.isVisible(), false)
  assert.equal(await concurrencyInput.inputValue(), '10', 'disabled display draft starts at 10')
  await toggleLimit(concurrencySwitch)
  assert.equal(writes.at(-1).limit_config.max_running_subagents, 10)
  for (const [value, expected] of [['2', 2], ['', 10], ['3', 3]]) {
    const response = page.waitForResponse(r => r.url().endsWith('/api/agents/update'))
    await concurrencyInput.fill(value)
    await concurrencyInput.press('Tab')
    await response
    await page.getByRole('status').filter({ hasText: '已自动保存' }).waitFor()
    assert.equal(writes.at(-1).limit_config.max_running_subagents, expected)
  }
  fail = true
  await concurrencyInput.fill('4')
  await concurrencyInput.press('Tab')
  await page.getByRole('alert').filter({ hasText: '保存失败' }).waitFor()
  assert.equal(await concurrencyInput.inputValue(), '3', 'failed edit restores the confirmed concurrency')
  fail = false
  await page.reload()
  assert.equal(await concurrencyInput.inputValue(), '3')
  await toggleLimit(concurrencySwitch)
  assert.equal(writes.at(-1).limit_config.max_running_subagents, null)
  await page.reload()
  assert.equal(await concurrencySwitch.getAttribute('aria-checked'), 'false')
  assert.equal(await concurrencyInput.isDisabled(), true)
  await save('4')
  assert.equal(writes.at(-1).limit_config.max_retries, 4)
  assert.equal(writes.at(-1).limit_config.other, true)
  await page.reload()
  assert.equal(await retries().inputValue(), '4')
  await save('0')
  assert.equal(writes.at(-1).limit_config.max_retries, 0)
  await save('')
  assert.equal(writes.at(-1).limit_config.max_retries, 10)
  await save('3')
  const iterationSwitch = page.getByRole('switch', { name: '最大轮数 · 启用限制', exact: true })
  const wallSwitch = page.getByRole('switch', { name: '最长运行时间（小时） · 启用限制', exact: true })
  async function toggleLimit(control) {
    const response = page.waitForResponse(r => r.url().endsWith('/api/agents/update'))
    try { await Promise.all([response, control.click()]) } catch (error) {
      console.error({ switch: await control.evaluate(el => el.outerHTML), errors, unexpected, writes: writes.slice(-2), runtime: await page.locator('.runtime-settings').innerText() })
      throw error
    }
    await page.getByRole('status').filter({ hasText: /已自动保存|Saved automatically/ }).waitFor()
  }
  // Disabled inputs stay mounted but leave the accessibility tree while “Unlimited” is shown.
  const iterationInput = page.locator('input#runtime-max-iters')
  const wallInput = page.locator('input#runtime-wall-hours')
  assert.equal(await iterationSwitch.getAttribute('aria-checked'), 'false')
  assert.equal(await iterationInput.inputValue(), '2000', 'disabled display draft starts at 2000')
  await toggleLimit(iterationSwitch)
  assert.equal(writes.at(-1).limit_config.max_iters, 2000, 'first enabling uses 2000')
  {
    const response = page.waitForResponse(r => r.url().endsWith('/api/agents/update'))
    await iterationInput.fill('')
    await iterationInput.press('Tab')
    await response
    await page.getByRole('status').filter({ hasText: '已自动保存' }).waitFor()
    assert.equal(writes.at(-1).limit_config.max_iters, 2000, 'clearing an enabled iteration limit restores 2000')
  }
  const waitForTooltipsHidden = () => page.waitForFunction(() =>
    [...document.querySelectorAll('[role="tooltip"]')].every(tooltip => {
      const rect = tooltip.getBoundingClientRect()
      return !rect.width || !rect.height || getComputedStyle(tooltip).visibility === 'hidden'
    }),
  )
  async function stableToggle(control, input) {
    // Previous Tab saves can focus a help trigger; locale/viewport changes can
    // also put one under the pointer. Leave that help interaction before measuring.
    await page.mouse.move(0, 0)
    await control.focus()
    await waitForTooltipsHidden()
    await control.locator('..').scrollIntoViewIfNeeded()
    const mountedInput = await input.elementHandle()
    const before = await control.locator('..').boundingBox()
    assert.ok(before)
    await toggleLimit(control)
    const after = await control.locator('..').boundingBox()
    assert.ok(after)
    assert.ok(Math.abs(before.x - after.x) < 0.5, `switch moved horizontally: ${before.x} → ${after.x}`)
    assert.equal(await input.count(), 1, 'the budget input remains mounted')
    assert.equal(await input.evaluate((el, original) => el === original, mountedInput), true, 'toggling preserves the same input instance')
    const disabled = (await control.getAttribute('aria-checked')) === 'false'
    assert.equal(await input.evaluate(el => el.disabled), disabled, 'native editing follows the budget switch')
    assert.equal(await input.getAttribute('aria-disabled'), String(disabled), 'assistive semantics follow native editing')
    assert.equal(await input.isDisabled(), disabled)
    assert.equal(await input.isVisible(), !disabled, 'only enabled budgets display a numeric input')
    const unlimited = control.locator('..').getByText(/^(不限制|Unlimited)$/)
    assert.equal(await unlimited.count(), disabled ? 1 : 0, 'disabled budgets display the unlimited label')
    await mountedInput.dispose()
  }
  await stableToggle(iterationSwitch, iterationInput)
  assert.equal(writes.at(-1).limit_config.max_iters, null)
  await stableToggle(wallSwitch, wallInput)
  assert.equal(writes.at(-1).limit_config.max_wall_s, null)
  await page.reload()
  await page.getByRole('switch', { name: '最大轮数 · 启用限制', exact: true }).locator('..').waitFor()
  assert.equal(await iterationSwitch.getAttribute('aria-checked'), 'false')
  assert.equal(await wallSwitch.getAttribute('aria-checked'), 'false')
  assert.equal(await iterationInput.isDisabled(), true)
  assert.equal(await wallInput.isDisabled(), true)
  await page.setViewportSize({ width: 480, height: 960 })
  for (const [control, input, field, value, persisted] of [
    [concurrencySwitch, concurrencyInput, 'max_running_subagents', '3', 3],
    [iterationSwitch, iterationInput, 'max_iters', '750', 750],
    [wallSwitch, wallInput, 'max_wall_s', '12', 43200],
  ]) {
    await stableToggle(control, input)
    const response = page.waitForResponse(r => r.url().endsWith('/api/agents/update'))
    await input.fill(value)
    await input.press('Tab')
    await response
    await page.getByRole('status').filter({ hasText: '已自动保存' }).waitFor()
    assert.equal(writes.at(-1).limit_config[field], persisted, 'a re-enabled budget is editable and saves the new value')
    await stableToggle(control, input)
    assert.equal(writes.at(-1).limit_config[field], null)
    await stableToggle(control, input)
    assert.equal(writes.at(-1).limit_config[field], persisted, 'toggling keeps the most recently edited value')
    await stableToggle(control, input)
  }
  assert.equal(writes.at(-1).limit_config.max_iters, null)
  assert.equal(writes.at(-1).limit_config.max_wall_s, null)
  await page.evaluate(async () => { const { setLocale } = await import('/src/composables/useLocale.ts'); setLocale('en') })
  const englishBudgets = [
    [page.getByRole('switch', { name: 'Max running subagents · Limit enabled', exact: true }), concurrencyInput],
    [page.getByRole('switch', { name: 'Max iterations · Limit enabled', exact: true }), iterationInput],
    [page.getByRole('switch', { name: 'Total run duration · Limit enabled', exact: true }), wallInput],
  ]
  for (const width of [480, 1280]) {
    await page.setViewportSize({ width, height: 960 })
    for (const [control, input] of englishBudgets) {
      await stableToggle(control, input)
      await stableToggle(control, input)
    }
  }
  assert.equal(writes.at(-1).limit_config.max_iters, null)
  assert.equal(writes.at(-1).limit_config.max_wall_s, null)

  // Real geometry: both tool-result modes and both budget states, including the
  // narrow settings content left by the desktop sidebar at 768px.
  const rect = locator => locator.evaluate(el => {
    const { x, y, width, height } = el.getBoundingClientRect()
    return { x, y, width, height }
  })
  const within = (inner, outer, context) => {
    assert.ok(inner.width > 0 && inner.height > 0, `${context}: visible positive-size box`)
    assert.ok(inner.x >= outer.x - 1 && inner.x + inner.width <= outer.x + outer.width + 1, `${context}: horizontal overflow ${JSON.stringify({ inner, outer })}`)
    assert.ok(inner.y >= outer.y - 1 && inner.y + inner.height <= outer.y + outer.height + 1, `${context}: vertical overflow ${JSON.stringify({ inner, outer })}`)
  }
  const separated = (a, b, gap, context) => {
    const distances = [b.x - a.x - a.width, a.x - b.x - b.width, b.y - a.y - a.height, a.y - b.y - b.height]
    assert.ok(distances.some(distance => distance >= gap - 1), `${context}: expected ${gap}px separation ${JSON.stringify({ a, b })}`)
  }
  const geometryCases = []
  for (const locale of ['zh-CN', 'en']) {
    await page.evaluate(async locale => { const { setLocale } = await import('/src/composables/useLocale.ts'); setLocale(locale) }, locale)
    const budgets = locale === 'zh-CN'
      ? [[concurrencySwitch, concurrencyInput], [iterationSwitch, iterationInput], [wallSwitch, wallInput]]
      : englishBudgets
    for (const width of [360, 480, 768, 1280]) {
      await page.setViewportSize({ width, height: 960 })
      await page.mouse.move(0, 0)
      await page.evaluate(() => { if (document.activeElement instanceof HTMLElement) document.activeElement.blur() })
      await waitForTooltipsHidden()
      const context = `${locale}/${width}px`
      const modes = page.locator('.runtime-settings').getByRole('radiogroup')
      const toolField = modes.locator('xpath=ancestor::div[contains(concat(" ", normalize-space(@class), " "), " runtime-field ")][1]')
      for (const [index, mode] of ['tokens', 'percent'].entries()) {
        const radio = modes.getByRole('radio').nth(index)
        if (!await radio.isChecked()) {
          const response = page.waitForResponse(r => r.url().endsWith('/api/agents/update'))
          await Promise.all([response, radio.locator('..').click()])
          await page.getByRole('status').filter({ hasText: /已自动保存|Saved automatically/ }).waitFor()
        }
        assert.equal(await radio.isChecked(), true)
        assert.equal(await radio.locator('..').innerText(), locale === 'zh-CN' ? ['固定值', '百分比'][index] : ['Fixed value', 'Percentage'][index])
        await modes.scrollIntoViewIfNeeded()
        const fieldBox = await rect(toolField)
        const modeBox = await rect(modes)
        const labelBox = await rect(toolField.locator('.runtime-label'))
        const editor = mode === 'tokens' ? toolField.locator('.el-input-number') : toolField.locator('.el-slider')
        const editorBox = await rect(editor)
        within(modeBox, fieldBox, `${context}/${mode}: mode selector`)
        within(editorBox, fieldBox, `${context}/${mode}: numeric editor`)
        separated(labelBox, modeBox, 8, `${context}/${mode}: heading and mode selector`)
        separated(modeBox, editorBox, 16, `${context}/${mode}: mode selector and numeric editor`)
        assert.ok(modeBox.y >= labelBox.y + labelBox.height + 8 - 1, `${context}/${mode}: mode selector has its own row below the heading`)
        assert.ok(editorBox.y >= modeBox.y + modeBox.height + 16 - 1, `${context}/${mode}: editor has its own row below the mode selector`)
        assert.ok(fieldBox.x >= 0 && fieldBox.x + fieldBox.width <= width + 1, `${context}/${mode}: tool field fits viewport`)
        if (mode === 'tokens') {
          const unitBox = await rect(toolField.locator('.runtime-unit'))
          within(unitBox, fieldBox, `${context}: token unit`)
          separated(editorBox, unitBox, 4, `${context}: token input and unit`)
        } else {
          const slider = toolField.getByRole('slider')
          for (const percent of [1, 2, 5]) {
            let current = Number(await slider.getAttribute('aria-valuenow'))
            assert.ok(Number.isInteger(current) && current >= 1 && current <= 5, `${context}: slider exposes its actual percent`)
            while (current !== percent) {
              const response = page.waitForResponse(r => r.url().endsWith('/api/agents/update'))
              await slider.focus()
              await Promise.all([response, slider.press(current < percent ? 'ArrowRight' : 'ArrowLeft')])
              await page.getByRole('status').filter({ hasText: /已自动保存|Saved automatically/ }).waitFor()
              current += current < percent ? 1 : -1
              assert.equal(Number(await slider.getAttribute('aria-valuenow')), current)
            }
            assert.equal((await toolField.locator('output').innerText()).trim(), `${percent}%`)
            assert.equal(writes.at(-1).context_config.tool_result_limit, `${percent}%`, `${context}: visible percent and saved value agree`)
            const valueBox = await rect(toolField.locator('output'))
            const sliderBox = await rect(editor)
            within(valueBox, await rect(toolField), `${context}/${percent}%: percentage value`)
            separated(modeBox, valueBox, 16, `${context}/${percent}%: mode selector and percentage value`)
            assert.ok(valueBox.y >= modeBox.y + modeBox.height + 16 - 1, `${context}/${percent}%: value stays on the editor row`)
            separated(sliderBox, valueBox, 16, `${context}/${percent}%: slider and percentage value`)
            // Element Plus extends the thumb hit area beyond the rail; it must
            // still fit inside the section and viewport at both endpoints.
            const thumbBox = await rect(slider)
            within(thumbBox, await rect(toolField.locator('..')), `${context}/${percent}%: slider thumb fits section`)
            assert.ok(thumbBox.x >= 0 && thumbBox.x + thumbBox.width <= width + 1, `${context}/${percent}%: slider thumb fits viewport`)
          }
        }
      }
      for (const [control, input] of budgets) {
        const group = control.locator('..')
        await group.scrollIntoViewIfNeeded()
        const disabledBox = await rect(group)
        assert.equal(await control.getAttribute('aria-checked'), 'false')
        assert.equal(await input.isVisible(), false)
        const unlimited = group.getByText(locale === 'zh-CN' ? '不限制' : 'Unlimited', { exact: true })
        assert.equal(await unlimited.isVisible(), true)
        assert.equal(await group.getByRole('spinbutton').count(), 0, `${context}: disabled number is absent from accessibility tree`)
        within(await rect(unlimited), disabledBox, `${context}: unlimited label`)
        await stableToggle(control, input)
        const enabledBox = await rect(group)
        assert.ok(Math.abs(enabledBox.width - disabledBox.width) < 0.5 && Math.abs(enabledBox.height - disabledBox.height) < 0.5, `${context}: shared control size stays stable`)
        assert.equal(await group.getByRole('spinbutton').count(), 1, `${context}: enabled number is accessible`)
        const switchBox = await rect(control)
        const numberBox = await rect(group.locator('.el-input-number'))
        within(switchBox, enabledBox, `${context}: short switch`)
        within(numberBox, enabledBox, `${context}: number and steppers`)
        within(await rect(input), numberBox, `${context}: native numeric input`)
        separated(switchBox, numberBox, 0, `${context}: switch and input`)
        assert.ok(Math.abs(switchBox.x + switchBox.width - numberBox.x) < 1, `${context}: switch joins numeric editor without a gap`)
        assert.ok(switchBox.width <= 40 && switchBox.width < enabledBox.width / 3, `${context}: compact left switch`)
        const appearance = await group.evaluate(el => {
          const style = getComputedStyle(el)
          const control = el.querySelector('[role="switch"]')
          const switchStyle = getComputedStyle(control)
          return {
            borders: ['Top', 'Right', 'Bottom', 'Left'].map(side => ({ width: parseFloat(style[`border${side}Width`]), style: style[`border${side}Style`], color: style[`border${side}Color`] })),
            switchRadius: parseFloat(switchStyle.borderTopLeftRadius),
            inputShadow: getComputedStyle(el.querySelector('.el-input__wrapper')).boxShadow,
            overflow: el.scrollWidth - el.clientWidth,
          }
        })
        assert.ok(appearance.borders.every(border => border.width > 0 && border.style === 'solid' && border.color !== 'rgba(0, 0, 0, 0)'), `${context}: one visible outer border on all four sides`)
        assert.equal(appearance.inputShadow, 'none', `${context}: editor has no independent border shadow`)
        assert.ok(appearance.switchRadius < switchBox.height / 2, `${context}: switch is not a separate pill`)
        assert.ok(appearance.overflow <= 1, `${context}: shared control has no horizontal overflow`)
        const fieldBox = await rect(group.locator('..'))
        within(enabledBox, fieldBox, `${context}: shared control fits field`)
        assert.ok(enabledBox.x >= 0 && enabledBox.x + enabledBox.width <= width + 1, `${context}: shared control fits viewport`)
        await stableToggle(control, input)
        assert.equal(await unlimited.isVisible(), true)
      }
      geometryCases.push(context)
    }
  }
  console.log(`PASS runtime geometry: ${geometryCases.join(', ')}; tokens/percent spacing, shared borders, no overlap/overflow, unlimited/numeric states`)
  await page.evaluate(async () => { const { setLocale } = await import('/src/composables/useLocale.ts'); setLocale('zh-CN') })
  await page.setViewportSize({ width: 1280, height: 960 })
  const help = page.getByRole('button', { name: '模型重试次数 · 说明', exact: true })
  await help.focus()
  await page.getByRole('tooltip').filter({ hasText: '模型请求失败后自动重试的次数' }).waitFor()
  assert.equal(await page.locator('.runtime-settings').innerText().then(text => /引擎|SDK|engine/i.test(text)), false)
  await page.getByRole('button', { name: '恢复初始设置', exact: true }).click()
  await page.getByRole('status').filter({ hasText: '已自动保存' }).waitFor()
  assert.equal(await retries().inputValue(), '10')
  assert.equal(writes.at(-1).limit_config.max_retries, 10)
  assert.equal(writes.at(-1).limit_config.model_timeout_s, 120)
  assert.equal(writes.at(-1).limit_config.max_iters, null)
  assert.equal(writes.at(-1).limit_config.max_running_subagents, null)
  assert.equal(writes.at(-1).limit_config.max_wall_s, 86400)
  assert.equal(writes.at(-1).context_config.tool_result_limit, '2%')
  assert.equal((await page.locator('.runtime-percent-control output').innerText()).trim(), '2%')
  for (const [control, input, field, initial] of [
    [concurrencySwitch, concurrencyInput, 'max_running_subagents', 10],
    [iterationSwitch, iterationInput, 'max_iters', 2000],
  ]) {
    assert.equal(await control.getAttribute('aria-checked'), 'false')
    assert.equal(await input.isVisible(), false)
    assert.equal(await input.inputValue(), String(initial), 'reset clears the previous numeric draft')
    await stableToggle(control, input)
    assert.equal(writes.at(-1).limit_config[field], initial)
    await stableToggle(control, input)
  }
  fail = true
  await retries().fill('6')
  await retries().press('Tab')
  await page.getByRole('alert').filter({ hasText: '保存失败' }).waitFor()
  assert.equal(await retries().inputValue(), '10', 'failed autosave restores the confirmed product value')
  fail = false
  await page.goto(`${origin}/#/settings/models`)
  await page.getByRole('button', { name: '添加模型', exact: true }).click()
  const editor = page.getByRole('region', { name: '模型编辑', exact: true })
  for (const tab of ['请求配置', '思考配置']) {
    await editor.getByRole('tab', { name: tab, exact: true }).click()
    assert.equal(await editor.getByRole('spinbutton', { name: /重试次数/ }).count(), 0, 'model and thinking editors have no retry setting')
  }
  assert.deepEqual(errors, [])
  assert.deepEqual(unexpected, [])
  console.log('PASS runtime settings: explicit product values, retry zero/clear/reset/rollback, null budget switches and reload, keyboard tooltip; no model/tier retry controls; all APIs mocked')
} finally { await browser.close() }
