import * as testLocale from "../src/composables/useLocale";
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import * as Vue from 'vue'
import { availableModelsCache, subagentsCache } from '../src/caches/resources'
import { subagentsApi, type AvailableModelItem, type SubagentItem, type SubagentModelUpdate } from '../src/api'
import * as editor from '../src/components/settings/subagentEditor'
import * as userScope from '../src/utils/userScope'

const require = createRequire(import.meta.url)
const { parse, compileScript } = require('@vue/compiler-sfc') as typeof import('@vue/compiler-sfc')
const { transformSync } = require('esbuild') as typeof import('esbuild')

test('子代理行内用同一选模器即时保存三种选择，失败保留确认值', async () => {
  const previousModels = availableModelsCache.items.value
  const previousAgents = subagentsCache.items.value
  const getAgents = subagentsCache.get
  const refreshes: { force: boolean | undefined; item: SubagentItem }[] = []
  subagentsCache.get = async (force) => {
    refreshes.push({ force, item: subagentsCache.items.value[0] })
    const rows = subagentsCache.items.value.map((item): SubagentItem => ({ ...item, model_source: item.model_mode === 'fixed' ? 'selection' : 'inherit' }))
    subagentsCache.set(rows)
    return rows
  }
  const errors: string[] = []
  const calls: SubagentModelUpdate[] = []
  let resolveSave: (result: unknown) => void = () => {}
  let rejectSave: (error: Error) => void = () => {}
  let selectModel: (id: string) => void = () => {}
  let selectThinking: (tier: string) => void = () => {}
  let selector: Record<string, any> | undefined
  let chooseSpecial: (value: string) => void = () => {}
  availableModelsCache.set([{ id: 'other-provider-model', model: 'independent',
    thinking_options: [{ value: 'low', label: '轻' }, { value: 'high', label: '深' }],
  }] as AvailableModelItem[])
  subagentsCache.set([{ state_key: 'builtin/explore', model_mode: 'automatic', model_selection: null, model_source: 'inherit', definition: {} }] as SubagentItem[])
  const SeparateSelect = Vue.defineComponent({
    setup(_, { attrs }) { return () => Vue.h('div', attrs) },
  })
  const ModelSelect = Vue.defineComponent({
    props: ['modelValue', 'specialOptions', 'specialValue', 'options', 'unlistedLabel', 'thinkingValue', 'thinkingOptions', 'disabled', 'variant'],
    emits: ['update:modelValue', 'update:specialValue', 'update:thinkingValue'],
    setup(props, { emit }) {
      selectModel = (id) => emit('update:modelValue', id)
      chooseSpecial = (value) => emit('update:specialValue', value)
      selectThinking = (tier) => emit('update:thinkingValue', tier)
      Vue.onUnmounted(() => { selector = undefined })
      return () => { selector = props; return null }
    },
  })
  const source = readFileSync(new URL('../src/components/settings/SubagentModelSelect.vue', import.meta.url), 'utf8')
  const { descriptor } = parse(source)
  const script = compileScript(descriptor, { id: 'subagent-model-select', inlineTemplate: true })
  const compiled = transformSync(script.content, { loader: 'ts', format: 'cjs' })
  const modules: Record<string, unknown> = {
    "../../composables/useLocale": testLocale, "../composables/useLocale": testLocale,
    vue: Vue,
    'element-plus/es/components/index.mjs': { ElMessage: { error: (message: string) => errors.push(message) } },
    '../../api': { subagentsApi: { setModel: (update: SubagentModelUpdate) => {
      calls.push(update)
      return new Promise((resolve, reject) => { resolveSave = resolve; rejectSave = reject })
    } } },
    '../../caches/resources': { availableModelsCache, subagentsCache },
    '../../utils/userScope': userScope,
    './subagentEditor': editor,
    '../chat/ModelSelect.vue': ModelSelect,
  }
  const module = { exports: {} as { default: Vue.Component } }
  new Function('require', 'module', 'exports', compiled.code)((name: string) => modules[name], module, module.exports)
  const modeControls: string[] = []
  const renderer = Vue.createRenderer<any, any>({
    createElement: () => ({}), createText: () => ({}), createComment: () => ({}),
    setText() {}, setElementText() {}, patchProp(_, key, _previous, value) {
      if (key === 'aria-label') modeControls.push(value)
    }, insert() {}, remove() {},
    parentNode: () => null, nextSibling: () => null,
  })
  const app = renderer.createApp({ render: () => Vue.h(module.exports.default, { subagent: subagentsCache.items.value[0] }) })
  app.component('el-select', SeparateSelect)
  app.component('el-option', Vue.defineComponent(() => () => null))
  async function flush() { await Promise.resolve(); await Vue.nextTick() }
  try {
    app.config.globalProperties.$t = testLocale.t
    app.mount({})
    assert.ok(selector, '自动选择状态下也有模型选择器')
    assert.equal(selector.specialValue, 'automatic')
    assert.deepEqual(selector.specialOptions, [
      { value: 'automatic', label: '自动选择', description: '根据任务复杂度自动选择合适的模型。' },
      { value: 'inheritFixed', label: '继承主代理', description: '在首次派发时固定为主代理当前模型。' },
    ])
    assert.equal(modeControls.includes('模型模式'), false, '行内只有一个选模入口')
    assert.equal(calls.length, 0)
    assert.equal(selector.modelValue, '')
    assert.equal(selector.variant, 'outlined')
    selectModel('other-provider-model')
    await flush()
    assert.equal(selector.disabled, true)
    assert.equal(selector.specialValue, 'automatic', '保存回执之前继续显示已确认的选择')
    assert.equal(refreshes.length, 0)
    assert.deepEqual(calls[0], { key: 'builtin/explore', mode: 'fixed', selection: { model_id: 'other-provider-model', thinking: 'low' } })
    resolveSave({ key: 'builtin/explore', mode: 'fixed', selection: { model_id: 'other-provider-model', thinking: 'low' } })
    await flush()
    assert.deepEqual(refreshes.map(({ force, item }) => ({ force, mode: item.model_mode, selection: item.model_selection, source: item.model_source })), [
      { force: true, mode: 'fixed', selection: { model_id: 'other-provider-model', thinking: 'low' }, source: 'inherit' },
    ], '回执先更新选择，来源留给列表重读确认')
    assert.equal(subagentsCache.items.value[0].model_source, 'selection')
    assert.equal(selector.specialValue, undefined)
    assert.equal(selector.modelValue, 'other-provider-model')
    assert.equal(selector.thinkingValue, 'low')
    assert.deepEqual(selector.thinkingOptions, [{ value: 'low', label: '轻' }, { value: 'high', label: '深' }])
    selectThinking('high')
    assert.deepEqual(calls[1], { key: 'builtin/explore', mode: 'fixed', selection: { model_id: 'other-provider-model', thinking: 'high' } })
    rejectSave(new Error('保存失败'))
    await flush()
    assert.equal(selector.modelValue, 'other-provider-model')
    assert.equal(selector.thinkingValue, 'low')
    assert.equal(selector.disabled, false)
    assert.deepEqual(errors, ['保存失败'])
    chooseSpecial('inheritFixed')
    assert.deepEqual(calls[2], { key: 'builtin/explore', mode: 'inheritFixed', selection: null })
    resolveSave({ key: 'builtin/explore', mode: 'inheritFixed', selection: null })
    await flush()
    assert.equal(selector.specialValue, 'inheritFixed')
    assert.equal(selector.modelValue, '')
    assert.equal(subagentsCache.items.value[0].model_mode, 'inheritFixed')
    assert.equal(subagentsCache.items.value[0].model_source, 'inherit')
    chooseSpecial('automatic')
    assert.deepEqual(calls[3], { key: 'builtin/explore', mode: 'automatic', selection: null })
    resolveSave({ key: 'builtin/explore', mode: 'automatic', selection: null })
    await flush()
    assert.equal(selector.specialValue, 'automatic')
    assert.equal(selector.modelValue, '')
    assert.deepEqual(refreshes.map(({ force, item }) => [force, item.model_mode]), [
      [true, 'fixed'], [true, 'inheritFixed'], [true, 'automatic'],
    ], '每个确认回执触发强制重读，保存失败不触发')

    const previousRow = subagentsCache.items.value[0]
    subagentsCache.set([{
      ...previousRow, model_mode: 'fixed', model_selection: null, model_source: 'definition',
      definition: { ...previousRow.definition, model: 'markdown-model', thinking_level: 'deep-review' },
    }])
    await flush()
    // Not in the catalogue: shown exactly as the Markdown names it, in the file's own spelling.
    assert.equal(selector!.unlistedLabel, '定义：markdown-model:deep-review')
    assert.equal(selector!.modelValue, 'definition:builtin/explore')
    assert.equal(calls.length, 4)

    // A definition whose 型号:档位 names a catalogue entry shows that entry selected, with its tier — never an id.
    availableModelsCache.set([{ id: 'model_glm', model: 'GLM-5.4', thinking_options: [{ value: 'low', label: '低' }, { value: 'high', label: '高' }] }] as AvailableModelItem[])
    subagentsCache.set([{ ...previousRow, model_mode: 'fixed', model_selection: null, model_source: 'definition', definition: { ...previousRow.definition, model: 'GLM-5.4:high' } }])
    await flush()
    assert.equal(selector!.unlistedLabel, '')
    assert.equal(selector!.modelValue, 'model_glm')
    assert.equal(selector!.thinkingValue, 'high')
    assert.equal(calls.length, 4, '读回匹配不算一次保存')
  } finally {
    app.unmount()
    subagentsCache.get = getAgents
    availableModelsCache.set(previousModels)
    subagentsCache.set(previousAgents)
  }
})

test('产品模型 API 提交顶层 mode 并保留固定选择，读回服务端声明', async () => {
  const originalFetch = globalThis.fetch
  const originalWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { location: { origin: 'http://fixture.invalid' } } })
  const key = 'product/reader'
  const fixed = { model_id: 'catalog-model', thinking: 'deep' }
  const requests: unknown[] = []
  const listed = { state_key: key, model_mode: 'fixed', model_selection: null, model_source: 'definition' }
  globalThis.fetch = async (url, init) => {
    if (String(url) === '/api/subagents/model') {
      assert.equal(init?.method, 'POST')
      const request = JSON.parse(String(init?.body))
      requests.push(request)
      return Response.json({ key, mode: request.mode, selection: request.mode === 'fixed' ? { ...fixed, thinking: 'high' } : null })
    }
    assert.equal(new URL(String(url), 'http://localhost').pathname, '/api/subagents')
    return Response.json({ items: [listed] })
  }
  try {
    assert.deepEqual(await subagentsApi.setModel({ key, mode: 'fixed', selection: fixed }), { key, mode: 'fixed', selection: { ...fixed, thinking: 'high' } })
    assert.deepEqual(await subagentsApi.setModel({ key, mode: 'inheritFixed', selection: null }), { key, mode: 'inheritFixed', selection: null })
    assert.deepEqual(await subagentsApi.setModel({ key, mode: 'automatic', selection: null }), { key, mode: 'automatic', selection: null })
    assert.deepEqual(requests, [
      { key, mode: 'fixed', selection: fixed },
      { key, mode: 'inheritFixed', selection: null },
      { key, mode: 'automatic', selection: null },
    ])
    assert.deepEqual((await subagentsApi.list()).items, [listed])
  } finally {
    globalThis.fetch = originalFetch
    if (originalWindow) Object.defineProperty(globalThis, 'window', originalWindow)
    else Reflect.deleteProperty(globalThis, 'window')
  }
})
