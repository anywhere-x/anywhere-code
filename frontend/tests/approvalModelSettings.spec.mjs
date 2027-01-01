import { expect, test } from '@playwright/test'
import { fulfillSessionCatalog, isSessionCatalogRequest } from './fixtures/sessionCatalog.mjs'

test.use({ locale: 'zh-CN', viewport: { width: 1496, height: 900 }, colorScheme: 'dark' })

test('approval model belongs to all conversations and stays independent of provider selection', async ({ page }) => {
  const providers = ['Deepseek官网', '公司token平台'].map((name, id) => ({
    id: String(id), name, enabled: 1, provider_type: 'openai', api_key_configured: true,
    base_url: id ? 'https://example.com/v1' : 'https://api.deepseek.com',
  }))
  const models = ['deepseek-flash', 'deepseek-v4-pro', 'glm-5.4', 'kimi-k3', 'qwen4-max'].map((model, i) => ({
    model, id: 'm' + i, provider_id: i < 2 ? '0' : '1', context_size: i < 2 ? 1048576 : 131072, multimodal: !i,
  }))
  const errors = [], writes = []
  let selected = null, titleModel = null, failRead = false
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/api/**', async route => {
    const req = route.request(), url = new URL(req.url()), path = url.pathname
    if (!path.startsWith('/api/')) return route.continue()
    const send = json => route.fulfill({ json })
    if (path === '/api/auth/me') return send({ authEnabled: false, user: { userId: 'fixture', username: 'fixture', displayName: 'Fixture' } })
    if (path === '/api/engine-connections') return send({ connections: [] })
    if (path === '/api/providers') return send({ items: providers })
    if (path === '/api/models' || path === '/api/models/available') return send({ items: models })
    if (path === '/api/settings') return send({})
    if (path === '/api/models/session-title-model') {
      if (req.method() === 'PUT') titleModel = req.postDataJSON().model_id
      return send({ model_id: titleModel, available: models.map(({ id, model }) => ({ id, model })) })
    }
    if (path === '/api/permission/ai-review-model') {
      expect(url.searchParams.has('session_id')).toBe(false)
      if (failRead) return route.fulfill({ status: 503, json: { error: 'offline' } })
      if (req.method() === 'PUT') {
        writes.push(req.postDataJSON())
        selected = writes.at(-1).model_id
      }
      return send({ model_id: selected, available: models.map(({ id, model }) => ({ id, model })) })
    }
    if (path === '/api/permission/presets') return send({ presets: [] })
    if (path === '/api/devices') return send({ items: [], default_device_id: null })
    if (path === '/api/devices/status') return send({ devices: [], engine_reachable: true })
    if (path === '/api/sessions/status') return send({ items: [], server_time: new Date().toISOString() })
    if (isSessionCatalogRequest(path)) return fulfillSessionCatalog(route, [])
    if (['/api/projects', '/api/tools', '/api/skills', '/api/agents/list'].includes(path)) return send({ items: [], total: 0 })
    errors.push(path)
    return route.fulfill({ status: 501, body: '{}' })
  })
  await page.goto(test.info().project.use.baseURL + '/#/settings/models')
  const trigger = page.locator('.model-trigger').filter({ hasText: 'AI 审批模型' })
  const titleTrigger = page.locator('.model-trigger').filter({ hasText: '会话标题模型' })
  const panel = page.locator('.review-model-popper:visible')
  await expect(trigger).toContainText('跟随会话模型')
  await expect(titleTrigger).toContainText('跟随会话模型')
  await titleTrigger.click()
  await panel.getByRole('option', { name: /glm-5.4/ }).click()
  await expect(titleTrigger).toContainText('glm-5.4')
  await expect(trigger).toContainText('跟随会话模型')
  await expect(page.locator('.model-row .model-badge').first()).toHaveText('1.05M')
  await trigger.click()
  await expect(panel).toContainText('所有会话通用')
  await expect(panel.locator('.provider-name')).toHaveText(providers.map(provider => provider.name))
  await expect(panel.locator('.model-window-tag').first()).toHaveText('1.05M')
  await expect(panel.locator('.model-thinking')).toHaveCount(0)
  await expect.poll(async () => (await panel.boundingBox()).x).toBeGreaterThan((await trigger.boundingBox()).x + (await trigger.boundingBox()).width)
  await panel.getByRole('option', { name: /kimi-k3/ }).click()
  await expect(panel).toHaveCount(0)
  await expect(trigger).toContainText('kimi-k3')
  await page.locator('.provider-entry').last().click()
  await expect(page.locator('.model-row .model-badge').first()).toHaveText('131.07K')
  await expect(trigger).toContainText('kimi-k3')
  await page.reload()
  await expect(trigger).toContainText('kimi-k3')
  await expect(titleTrigger).toContainText('glm-5.4')
  expect(writes).toEqual([{ model_id: 'm3' }])
  selected = 'deleted'
  await page.reload()
  await expect(trigger).toContainText('所选模型已不可用')
  await trigger.click()
  await panel.getByRole('option', { name: /跟随会话模型/ }).click()
  await expect(trigger).toContainText('跟随会话模型')
  expect(writes.at(-1)).toEqual({ model_id: null })
  failRead = true
  await page.reload()
  const retry = page.locator('.review-status button')
  await expect(retry).toBeVisible()
  failRead = false
  await retry.click()
  await expect(trigger).toContainText('跟随会话模型')
  await page.setViewportSize({ width: 410, height: 800 })
  await trigger.click()
  await expect(panel).toBeVisible()
  await expect.poll(async () => {
    const box = await panel.boundingBox()
    return box.x >= 0 && box.x + box.width <= 410 && box.y >= 0 && box.y + box.height <= 800
  }).toBe(true)
  await page.keyboard.press('Escape')
  await expect(panel).toHaveCount(0)
  expect(errors).toEqual([])
})
