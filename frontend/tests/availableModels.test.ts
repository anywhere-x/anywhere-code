import assert from 'node:assert/strict'
import test from 'node:test'
import { availableModelsCache, providersCache } from '../src/caches/resources'
import type { AvailableModelItem } from '../src/api'

test('模型选择独立拉取后端可选目录与档位，不依赖供应商设置缓存', async () => {
  const previousFetch = globalThis.fetch
  const previousWindow = globalThis.window
  const previousModels = availableModelsCache.items.value
  const previousProviders = providersCache.items.value
  try {
    providersCache.set([])
    const expected = [{ id: 'on', model: 'active', context_size: 64000, multimodal: true,
      thinking_options: [{ value: '深', label: '深' }] }] as AvailableModelItem[]
    globalThis.window = { location: { origin: 'http://test.local' } } as Window & typeof globalThis
    globalThis.fetch = async (url) => {
      assert.equal(String(url), 'http://test.local/api/models/available')
      return new Response(JSON.stringify({ items: expected }))
    }
    assert.deepEqual(await availableModelsCache.get(true), expected)
    assert.deepEqual(availableModelsCache.items.value, expected)
  } finally {
    globalThis.fetch = previousFetch
    globalThis.window = previousWindow
    availableModelsCache.set(previousModels)
    providersCache.set(previousProviders)
  }
})
