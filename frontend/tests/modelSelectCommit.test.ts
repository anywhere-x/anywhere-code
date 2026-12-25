import * as testLocale from "../src/composables/useLocale";
import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import * as Vue from 'vue'
import { thinkingNameLabel } from '../src/utils/modelConfig'
import { formatTokenCount } from '../src/utils/contextSize'

const require = createRequire(import.meta.url)
const { parse, compileScript } = require('@vue/compiler-sfc') as typeof import('@vue/compiler-sfc')
const { transformSync } = require('esbuild') as typeof import('esbuild')

test('思考滑块只在松手换档时提交，取消、禁用和拒绝更新保留确认档位', async () => {
  const { descriptor } = parse(readFileSync(new URL('../src/components/chat/ModelSelect.vue', import.meta.url), 'utf8'))
  const script = compileScript(descriptor, { id: 'model-select-commit', inlineTemplate: true })
  const compiled = transformSync(script.content, { loader: 'ts', format: 'cjs' })
  const Empty = Vue.defineComponent(() => () => null)
  const module = { exports: {} as { default: Vue.Component } }
  new Function('require', 'module', 'exports', compiled.code)((name: string) => name === 'vue'
    ? Vue : name === '../../composables/useLocale' ? testLocale : name === '../../utils/contextSize' ? { formatTokenCount } : name === '../../utils/modelConfig' ? { thinkingNameLabel } : { Picture: Empty, Search: Empty }, module, module.exports)
  type Host = { children: Host[]; parent: Host | null; props: Record<string, any>; text: string; addEventListener: () => void; removeEventListener: () => void }
  const node = (): Host => ({ children: [], parent: null, props: {}, text: '', addEventListener() {}, removeEventListener() {} })
  const renderer = Vue.createRenderer<Host, Host>({
    createElement: node, createText: node, createComment: node,
    setText: (el, value) => { el.text = value }, setElementText: (el, value) => { el.text = value },
    patchProp: (el, key, _, value) => { el.props[key] = value },
    insert: (el, parent, anchor) => { if (el.parent) { const old = el.parent.children.indexOf(el); if (old >= 0) el.parent.children.splice(old, 1) }; const index = anchor ? parent.children.indexOf(anchor) : -1; parent.children.splice(index < 0 ? parent.children.length : index, 0, el); el.parent = parent },
    remove: el => { if (el.parent) { const index = el.parent.children.indexOf(el); if (index >= 0) el.parent.children.splice(index, 1) } },
    parentNode: el => el.parent, nextSibling: el => el.parent?.children[el.parent.children.indexOf(el) + 1] ?? null,
  })
  const thinking = Vue.ref('low')
  const disabled = Vue.ref(false)
  const events: string[] = []
  let acceptThinking = true
  const app = renderer.createApp({ render: () => Vue.h(module.exports.default, {
    disabled: disabled.value, modelValue: 'model', options: [{ id: 'model', model: 'Model' }], thinkingValue: thinking.value,
    thinkingOptions: [{ value: 'low', label: '轻' }, { value: 'high', label: '深' }],
    'onUpdate:thinkingValue': (value: string) => {
      events.push(value)
      if (acceptThinking) thinking.value = value
    },
  }) })
  app.component('el-popover', Vue.defineComponent({ setup: (_, { slots }) => () => Vue.h('section', [slots.reference?.(), slots.default?.()]) }))
  app.component('el-icon', Empty)
  const root = node()
  const listeners = new Map<string, (event: any) => void>()
  const element = { focus() {}, setPointerCapture() {}, getBoundingClientRect: () => ({ left: 0, width: 100 }),
    addEventListener: (name: string, listener: (event: any) => void) => listeners.set(name, listener),
    removeEventListener: (name: string) => listeners.delete(name),
  }
  function find(predicate: (item: Host) => boolean, current = root): Host | undefined {
    if (predicate(current)) return current
    for (const child of current.children) { const match = find(predicate, child); if (match) return match }
  }
  function start(x: number) {
    find((item) => item.props.role === 'slider')!.props.onPointerdown({ isPrimary: true, pointerId: 1, clientX: x, currentTarget: element })
  }
  try {
    app.config.globalProperties.$t = testLocale.t;
    app.mount(root)
    start(8)
    assert.deepEqual(events, [])
    listeners.get('pointerup')!({ type: 'pointerup' })
    assert.deepEqual(events, [])
    start(8)
    listeners.get('pointermove')!({ clientX: 92 })
    assert.deepEqual(events, [])
    listeners.get('pointerup')!({ type: 'pointerup' })
    await Vue.nextTick()
    assert.deepEqual(events, ['high'])
    find((item) => item.text === '高' && !!item.props.onClick)!.props.onClick()
    testLocale.setLocale('en')
    await Vue.nextTick()
    assert.ok(find((item)=>item.text==='High'&&!!item.props.onClick),'selector labels react to language changes')
    assert.equal(thinking.value,'high')
    testLocale.setLocale('zh-CN')
    await Vue.nextTick()
    assert.deepEqual(events, ['high'])
    start(92)
    listeners.get('pointermove')!({ clientX: 8 })
    listeners.get('pointercancel')!({ type: 'pointercancel' })
    await Vue.nextTick()
    assert.deepEqual(events, ['high'])
    disabled.value = true
    await Vue.nextTick()
    start(8)
    assert.equal(listeners.size, 0)
    assert.deepEqual(events, ['high'])

    disabled.value = false
    acceptThinking = false
    await Vue.nextTick()
    const sliderProps = () => find(item => item.props.role === 'slider')!.props
    start(92)
    listeners.get('pointermove')!({ clientX: 8 })
    await Vue.nextTick()
    assert.equal(sliderProps()['aria-valuenow'], 0, '拖动时滑条预览尚未提交的档位')
    assert.deepEqual(events, ['high'])
    listeners.get('pointerup')!({ type: 'pointerup' })
    await Vue.nextTick()
    assert.deepEqual(events, ['high', 'low'])
    assert.equal(sliderProps()['aria-valuenow'], 1, '父组件未确认更新时滑条恢复到已确认档位')
    assert.equal(sliderProps()['aria-valuetext'], '高')
  } finally { testLocale.setLocale('zh-CN'); app.unmount() }
})

test('共享模型面板支持分层返回、搜索键盘选择，保存期间焦点保留在模型行', async () => {
  const { descriptor } = parse(readFileSync(new URL('../src/components/chat/ModelSelect.vue', import.meta.url), 'utf8'))
  const script = compileScript(descriptor, { id: 'model-select-navigation', inlineTemplate: true })
  const compiled = transformSync(script.content, { loader: 'ts', format: 'cjs' })
  const Empty = Vue.defineComponent(() => () => null)
  const module = { exports: {} as { default: Vue.Component } }
  new Function('require', 'module', 'exports', compiled.code)((name: string) => name === 'vue'
    ? { ...Vue, vModelText: {} } : name === '../../composables/useLocale' ? testLocale : name === '../../utils/contextSize' ? { formatTokenCount }
    : name === '../../utils/modelConfig' ? { thinkingNameLabel } : { Picture: Empty, Search: Empty, ArrowLeft: Empty, ArrowRight: Empty, Check: Empty }, module, module.exports)
  let focused: Host | undefined
  const body = {}
  const ownerDocument = { body, get activeElement() { return focused ?? body } }
  type Host = { children: Host[]; parent: Host | null; props: Record<string, any>; text: string; focus: () => void; addEventListener: () => void; removeEventListener: () => void; getRootNode: () => object; ownerDocument: typeof ownerDocument }
  const node = (): Host => {
    const item: Host = { children: [], parent: null, props: {}, text: '', focus: () => { if (!item.props.disabled) focused = item }, addEventListener() {}, removeEventListener() {}, getRootNode: () => ({ activeElement: focused }), ownerDocument }
    return item
  }
  const renderer = Vue.createRenderer<Host, Host>({
    createElement: node, createText: node, createComment: node,
    setText: (el, text) => { el.text = text }, setElementText: (el, text) => { el.text = text },
    patchProp: (el, key, _, value) => { el.props[key] = value },
    insert: (el, parent, anchor) => { const old = parent.children.indexOf(el); if (old >= 0) parent.children.splice(old, 1); const index = anchor ? parent.children.indexOf(anchor) : -1; parent.children.splice(index < 0 ? parent.children.length : index, 0, el); el.parent = parent },
    remove: el => { if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1) },
    parentNode: el => el.parent, nextSibling: el => el.parent?.children[el.parent.children.indexOf(el) + 1] ?? null,
  })
  const disabled = Vue.ref(false)
  const model = Vue.ref('a')
  const selected: string[] = []
  const specialOptions = [
    { value: 'automatic', label: '自动选择', description: '根据任务复杂度自动选择合适的模型。' },
    { value: 'inheritFixed', label: '继承主代理', description: '在首次派发时固定为主代理当前模型。' },
  ]
  const directMenu = Vue.ref(false)
  const special = Vue.ref<string>()
  const specials: string[] = []
  const thinking = Vue.ref('low')
  const thinkingChanges: string[] = []
  let showPicker: () => void = () => {}
  const root = node()
  function find(predicate: (node: Host) => boolean, current = root, seen = new Set<Host>()): Host | undefined {
    if (seen.has(current)) return undefined
    seen.add(current)
    if (predicate(current)) return current
    for (const child of current.children) { const match = find(predicate, child, seen); if (match) return match }
  }
  const app = renderer.createApp({ render: () => Vue.h(module.exports.default, {
    modelValue: model.value, disabled: disabled.value, allowInherit: !directMenu.value,
    specialOptions: directMenu.value ? specialOptions : undefined, specialValue: special.value,
    thinkingValue: thinking.value,
    thinkingOptions: directMenu.value && model.value ? [{ value: 'low', label: '低' }, { value: 'high', label: '高' }] : [],
    options: [{ id: 'a', model: 'Alpha', provider_name: 'Provider A' }, { id: 'b', model: 'Beta', provider_name: 'Provider B' }, ...Array.from({ length: 9 }, (_, index) => ({ id: `extra-${index}`, model: `Extra ${index}`, provider_name: 'Other' }))],
    'onUpdate:modelValue': (id: string) => { selected.push(id); model.value = id; special.value = undefined; disabled.value = !directMenu.value },
    'onUpdate:specialValue': (value: string) => {
      specials.push(value)
      special.value = value
      model.value = ''
      disabled.value = true
    },
    'onUpdate:thinkingValue': (value: string) => { thinkingChanges.push(value); thinking.value = value },
  }) })
  app.component('el-popover', Vue.defineComponent({
    emits: ['show', 'update:visible'],
    setup(_, { emit, slots }) {
      showPicker = () => { emit('update:visible', true); emit('show') }
      return () => Vue.h('section', [slots.reference?.(), slots.default?.()])
    },
  }))
  app.component('el-icon', Empty)
  app.config.globalProperties.$t = testLocale.t
  try {
    app.mount(root)
    assert.equal(find(item => item.props.role === 'listbox'), undefined)
    const row = find(item => item.props['aria-haspopup'] === 'listbox')!
    row.props.onClick()
    await Vue.nextTick()
    assert.ok(find(item => item.props.role === 'listbox'))
    const search = find(item => item.props['aria-label'] === testLocale.t('chat.model.searchAria'))!
    search.props['onUpdate:modelValue']('Beta')
    await Vue.nextTick()
    assert.ok(!find(item => item.props.role === 'option' && item.children.some(child => child.text === 'Alpha')), 'search hides models from other providers')
    assert.ok(find(item => item.text === 'Beta'))
    const beta = find(item => item.props.role === 'option' && item.props['aria-selected'] === false && item.children.some(child => child.text === 'Beta'))!
    const panel = find(item => item.props.class === 'model-list')!
    let prevented = false
    let keyboardFocused = false
    panel.props.onKeydown({ key: 'ArrowDown', target: search, currentTarget: { querySelectorAll: () => [{ focus: () => { keyboardFocused = true }, scrollIntoView() {} }] }, preventDefault: () => { prevented = true } })
    assert.equal(keyboardFocused, true)
    beta.props.onClick()
    await Vue.nextTick()
    assert.equal(prevented, true)
    assert.deepEqual(selected, ['b'])
    const returnedRow = find(item => item.props['aria-haspopup'] === 'listbox')!
    assert.equal(returnedRow.props['aria-disabled'], true)
    assert.equal(returnedRow.props.disabled, undefined)
    assert.equal(focused?.props['aria-haspopup'], 'listbox', 'focus returns to the busy model row')
    assert.equal(find(item => item.props.role === 'listbox'), undefined)
    returnedRow.props.onClick()
    await Vue.nextTick()
    assert.equal(find(item => item.props.role === 'listbox'), undefined, 'busy row cannot reopen the list')
    disabled.value = false
    await Vue.nextTick()
    returnedRow.props.onClick()
    await Vue.nextTick()
    assert.ok(find(item => item.text === 'Alpha'), 'returning to list resets the search')
    const backLabel = testLocale.t('layouts.chatLayout.back')
    const back = find(item => item.props['aria-label'] === backLabel)
    assert.ok(back, '聊天的分层列表继续提供返回按钮')
    back.props.onClick()
    await Vue.nextTick()
    assert.equal(find(item => item.props.role === 'listbox'), undefined)

    directMenu.value = true
    special.value = 'automatic'
    model.value = ''
    await Vue.nextTick()
    showPicker()
    await Vue.nextTick()
    const directList = find(item => item.props.role === 'listbox')
    assert.ok(directList, '子代理打开选模器即显示列表')
    assert.equal(find(item => item.props['aria-label'] === backLabel), undefined)
    assert.equal(find(item => item.props.role === 'slider'), undefined)

    const textOf = (item: Host): string => item.text + item.children.map(textOf).join('')
    const collectOptions = (item: Host): Host[] => item.props.role === 'option' ? [item] : item.children.flatMap(collectOptions)
    const entries = collectOptions(directList)
    assert.deepEqual(entries.slice(0, 4).map(textOf), [
      '自动选择根据任务复杂度自动选择合适的模型。',
      '继承主代理在首次派发时固定为主代理当前模型。',
      'Alpha',
      'Beta',
    ])
    assert.ok(textOf(directList).indexOf('Provider A') < textOf(directList).indexOf('Alpha'))
    assert.ok(textOf(directList).indexOf('Provider B') < textOf(directList).indexOf('Beta'))
    assert.equal(entries[0].props['aria-selected'], true)
    const trigger = find(item => item.props['aria-haspopup'] === 'dialog')!
    entries[1].focus()
    entries[1].props.onClick()
    focused = undefined // The popover unmounts the focused option on hide.
    await Vue.nextTick()
    assert.deepEqual(specials, ['inheritFixed'])
    assert.deepEqual(selected, ['b'])
    assert.equal(trigger.props.disabled, true)
    assert.equal(focused, undefined, 'a disabled trigger cannot take focus while saving')
    disabled.value = false
    await Vue.nextTick()
    assert.equal(focused, trigger, 'focus returns to the trigger when saving finishes')
    showPicker()
    await Vue.nextTick()
    const alpha = find(item => item.props.role === 'option' && textOf(item) === 'Alpha')
    assert.ok(alpha)
    alpha.props.onClick()
    await Vue.nextTick()
    assert.deepEqual(selected, ['b', 'a'])
    assert.ok(find(item => item.props.role === 'listbox'), '列表在选定具体模型后仍可使用')
    assert.equal(find(item => item.props['aria-label'] === backLabel), undefined)
    assert.equal(alpha.props['aria-selected'], true)
    const slider = find(item => item.props.role === 'slider')
    assert.ok(slider, '同一个弹层可以直接调整思考强度')
    const highTick = find(item => item.props['aria-pressed'] === false && textOf(item) === '高')
    assert.ok(highTick)
    highTick.props.onClick()
    await Vue.nextTick()
    assert.deepEqual(thinkingChanges, ['high'])
  } finally { app.unmount() }
})
