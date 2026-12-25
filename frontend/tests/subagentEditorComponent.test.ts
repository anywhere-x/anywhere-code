import * as userScope from '../src/utils/userScope'
import * as testLocale from "../src/composables/useLocale";
import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import * as Vue from 'vue'
import { availableModelsCache, subagentsCache } from '../src/caches/resources'
import * as editor from '../src/components/settings/subagentEditor'
import * as permissionGroup from '../src/utils/permissionGroup'
import type { AvailableModelItem } from '../src/api'

const require = createRequire(import.meta.url)
const { parse, compileScript } = require('@vue/compiler-sfc') as typeof import('@vue/compiler-sfc')
const { transformSync } = require('esbuild') as typeof import('esbuild')

test('新建表单选择只改草稿，点击保存才统一提交模型、权限和资源', async () => {
  const previousModels = availableModelsCache.items.value
  const previousAgents = subagentsCache.items.value
  const getModels = availableModelsCache.get
  const getAgents = subagentsCache.get
  availableModelsCache.set([{ id: 'chosen', model: 'independent', thinking_options: [{ value: '深', label: '深' }, { value: '浅', label: '浅' }] }] as AvailableModelItem[])
  availableModelsCache.get = async () => availableModelsCache.items.value
  subagentsCache.get = async () => []
  const inputs = new Map<string, (value: string) => void>()
  const resources = new Map<string, (value: editor.ResourceChoice) => void>()
  const calls: Record<string, unknown>[] = []
  let chooseModel: (id: string) => void = () => {}
  let chooseSpecial: (value: string) => void = () => {}
  let chooseThinking: (value: string) => void = () => {}
  let picker: Record<string, unknown> | undefined
  let choosePermission: (value: string) => void = () => {}
  let preview = ''
  let saved = false
  const Input = Vue.defineComponent({ props: ['modelValue', 'placeholder'], emits: ['update:modelValue'],
    setup(props, { emit }) { inputs.set(props.placeholder, (value) => emit('update:modelValue', value)); return () => null } })
  const Select = Vue.defineComponent({ props: ['modelValue'], emits: ['update:modelValue'],
    setup(_, { attrs, emit }) {
      if (attrs['aria-label'] === '子代理权限') choosePermission = (value) => emit('update:modelValue', value)
      return () => Vue.h('div', attrs)
    } })
  const ModelSelect = Vue.defineComponent({
    props: ['modelValue', 'specialValue', 'specialOptions', 'unlistedLabel', 'thinkingValue'],
    emits: ['update:modelValue', 'update:specialValue', 'update:thinkingValue'],
    setup(props, { emit }) {
      chooseModel = (id) => emit('update:modelValue', id)
      chooseSpecial = (value) => emit('update:specialValue', value)
      chooseThinking = (value) => emit('update:thinkingValue', value)
      Vue.onUnmounted(() => { picker = undefined })
      return () => { picker = props; return null }
    } })
  const ResourceSelect = Vue.defineComponent({ props: ['modelValue', 'label'], emits: ['update:modelValue'],
    setup(props, { emit }) { resources.set(props.label, (value) => emit('update:modelValue', value)); return () => null } })
  const modules: Record<string, unknown> = {
    "../../composables/useLocale": testLocale, "../composables/useLocale": testLocale,
    vue: Vue, 'element-plus/es/components/index.mjs': { ElMessage: { success() {} } },
    '../../api': { subagentsApi: {
      options: async () => ({ tools: [{ name: 'Read', label: 'Read' }], permissions: [{ name: 'readonly_paths', label: '只读路径（审批跟随主代理）', permission: { paths: { write: { allow: ['{tmp}'] } }, description: '只读路径限制；审批行为继承主代理' } }], skills: [], mcps: [{ name: 'docs', label: 'docs' }, { name: 'anywhere-browser', label: 'anywhere-browser' }] }),
      upsert: async (body: Record<string, unknown>) => { calls.push(body); return { ...body, state_key: `product/${body.name}`, source: 'local', enabled: true, editable: true, discovered_from: null, definition: { ...body } } },
    } },
    '../../utils/userScope': userScope,
    '../common/AgentAvatar.vue': Vue.defineComponent(() => () => null),
    '../common/AvatarPicker.vue': Vue.defineComponent(() => () => null),
    '../../utils/permissionGroup': permissionGroup,
    '../../caches/resources': { availableModelsCache, subagentsCache },
    '../chat/ModelSelect.vue': ModelSelect, './SubagentResourceSelect.vue': ResourceSelect, './subagentEditor': editor,
    '../common/CodeEditor.vue': Input,
    '../chat/MarkdownRenderer.vue': Vue.defineComponent({ props: ['content'], setup(props) { return () => { preview = props.content; return null } } }),
    '../../stores/app': { useAppStore: () => ({ resolvedTheme: 'dark' }) },
  }
  const { descriptor } = parse(readFileSync(new URL('../src/components/settings/SubagentEditor.vue', import.meta.url), 'utf8'))
  const compiled = transformSync(compileScript(descriptor, { id: 'subagent-editor', inlineTemplate: true }).content, { loader: 'ts', format: 'cjs' })
  const module = { exports: {} as { default: Vue.Component } }
  new Function('require', 'module', 'exports', compiled.code)((name: string) => {
    if (!(name in modules)) throw new Error(`Unexpected module: ${name}`)
    return modules[name]
  }, module, module.exports)
  type Host = { children: Host[]; parent: Host | null; props: Record<string, any>; text: string; style: Record<string, any> }
  const node = (): Host => ({ children: [], parent: null, props: {}, text: '', style: {} })
  const renderer = Vue.createRenderer<Host, Host>({
    createElement: node, createText: (text) => ({ ...node(), text }), createComment: node,
    setText: (el, value) => { el.text = value }, setElementText: (el, value) => { el.text = value },
    patchProp: (el, key, _, value) => { el.props[key] = value },
    insert: (el, parent, anchor) => {
      if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1)
      el.parent = parent
      const index = anchor ? parent.children.indexOf(anchor) : -1
      parent.children.splice(index < 0 ? parent.children.length : index, 0, el)
    },
    remove: (el) => { if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1) },
    parentNode: (el) => el.parent, nextSibling: (el) => el.parent?.children[el.parent.children.indexOf(el) + 1] ?? null,
  })
  const app = renderer.createApp(module.exports.default, { open: true, item: null, onSaved: () => { saved = true } })
  const Slot = Vue.defineComponent({ setup: (_, { slots }) => () => Vue.h('section', slots.default?.()) })
  app.component('el-dialog', Vue.defineComponent({ setup: (_, { slots }) => () => Vue.h('section', [slots.default?.(), slots.footer?.()]) }))
  for (const name of ['el-form', 'el-form-item', 'el-alert', 'el-popover']) app.component(name, Slot)
  app.component('el-input', Input)
  app.component('el-select', Select)
  app.component('el-option', Slot)
  app.component('el-button', Vue.defineComponent({ setup: (_, { attrs, slots }) => () => Vue.h('button', attrs, slots.default?.()) }))
  const root = node()
  const text = (item: Host): string => item.text + item.children.map(text).join('')
  const find = (item: Host): Host | undefined => item.props.onClick && text(item).trim() === '保存' ? item : item.children.map(find).find(Boolean)
  const labelled = (item: Host, label: string): Host | undefined => item.props['aria-label'] === label ? item : item.children.map((child) => labelled(child, label)).find(Boolean)
  async function flush() { for (let i = 0; i < 3; i++) { await Promise.resolve(); await Vue.nextTick() } }
  try {
    app.config.globalProperties.$t = testLocale.t;
    app.mount(root)
    await flush()
    assert.ok(picker, '新建表单在自动选择状态下也有模型选择器')
    assert.equal(picker.specialValue, 'automatic')
    assert.deepEqual(picker.specialOptions, [
      { value: 'automatic', label: '自动选择', description: '根据任务复杂度自动选择合适的模型。' },
      { value: 'inheritFixed', label: '继承主代理', description: '在首次派发时固定为主代理当前模型。' },
    ])
    assert.equal(labelled(root, '模型模式'), undefined, '表单只有一个选模入口')
    chooseSpecial('inheritFixed')
    await flush()
    assert.equal(picker.specialValue, 'inheritFixed')
    assert.equal(picker.modelValue, '')
    assert.equal(calls.length, 0)
    inputs.get('如 researcher、coder')!('reader')
    inputs.get('说明负责哪些任务，供父代理选择')!('阅读')
    inputs.get('输入 Markdown 提示词…')!('## 角色\n\n读取资料')
    labelled(root, '预览提示词')!.props.onClick()
    await flush()
    assert.equal(preview, '## 角色\n\n读取资料')
    labelled(root, '编辑提示词')!.props.onClick()
    chooseModel('chosen')
    await flush()
    assert.equal(picker.specialValue, undefined)
    assert.equal(picker.modelValue, 'chosen')
    assert.equal(picker.thinkingValue, '深')
    chooseThinking('浅')
    await flush()
    assert.equal(picker.thinkingValue, '浅')
    choosePermission('readonly_paths')
    resources.get('内置工具')!({ mode: 'select', names: ['Read'] })
    resources.get('技能')!({ mode: 'inherit', names: [] })
    // The MCP service row exists (engine TL-38) and defaults to inheritance.
    assert.ok(resources.has('MCP 服务'), 'MCP 服务选择控件已接入')
    resources.get('MCP 服务')!({ mode: 'select', names: ['docs'] })
    assert.equal(calls.length, 0)
    await flush()
    const saveButton = find(root)
    assert.ok(saveButton, '保存按钮应可操作')
    saveButton.props.onClick()
    await flush()
    assert.equal(calls.length, 1)
    assert.equal(calls[0].model_mode, 'fixed')
    assert.deepEqual(calls[0].model_selection, { model_id: 'chosen', thinking: '浅' })
    assert.deepEqual(calls[0].permission, { paths: { write: { allow: ['{tmp}'] } }, description: '只读路径限制；审批行为继承主代理' })
    assert.equal('preset' in (calls[0].permission as Record<string, unknown>), false)
    assert.deepEqual(calls[0].tools, ['Read'])
    // An explicit service selection is sent as service names; the removed per-tool key is never sent (TL-37/TL-38).
    assert.deepEqual(calls[0].mcps, ['docs'])
    assert.equal(calls[0].system_prompt, '## 角色\n\n读取资料')
    assert.equal('skills' in calls[0], false)
    for (const field of ['disabled_tools', 'context_config', 'hooks']) assert.equal(field in calls[0], false)
    assert.equal(saved, true)
    app.unmount()
    const sourcePermission = { preset: 'readonly', name: '产品阅读模式' }
    const existingItem = Vue.ref({
      name: 'existing-reader', description: '已有阅读角色', system_prompt: '读取资料', state_key: 'product/existing-reader',
      source: 'local', editable: true, enabled: true, discovered_from: null,
      model_mode: 'inheritFixed', model_selection: null, model_source: 'inherit',
      definition: { name: 'existing-reader', system_prompt: '读取资料', permission: sourcePermission, model: 'markdown-model', thinking_level: 'deep-review' },
    })
    const editOpen = Vue.ref(true)
    const editApp = renderer.createApp({ render: () => Vue.h(module.exports.default, { open: editOpen.value, item: existingItem.value }) })
    for (const name of ['el-dialog', 'el-form', 'el-form-item', 'el-alert', 'el-option', 'el-popover']) editApp.component(name, name === 'el-dialog'
      ? Vue.defineComponent({ setup: (_, { slots }) => () => Vue.h('section', [slots.default?.(), slots.footer?.()]) }) : Slot)
    editApp.component('el-input', Input)
    editApp.component('el-select', Select)
    editApp.component('el-button', Vue.defineComponent({ setup: (_, { attrs, slots }) => () => Vue.h('button', attrs, slots.default?.()) }))
    const editRoot = node()
    try {
      editApp.mount(editRoot)
      await flush()
      find(editRoot)!.props.onClick()
      await flush()
      assert.equal(picker?.specialValue, 'inheritFixed')
      assert.equal(picker.modelValue, '')
      assert.equal(calls.length, 2)
      assert.equal(calls[1].model_mode, 'inheritFixed')
      assert.equal(calls[1].model_selection, null)
      assert.deepEqual(calls[1].permission, sourcePermission, '未编辑权限时只提交原声明，不追加预览的路径或规则')
      editOpen.value = false
      await flush()
      existingItem.value = { ...existingItem.value, model_mode: 'fixed', model_source: 'definition' }
      editOpen.value = true
      await flush()
      assert.ok(picker, '定义提供固定模型时也展示同一选择器')
      assert.equal(picker.specialValue, undefined)
      assert.equal(picker.unlistedLabel, '定义：markdown-model · 思考强度：deep-review')
      find(editRoot)!.props.onClick()
      await flush()
      assert.equal(calls.length, 3)
      assert.equal(calls[2].model_mode, 'fixed')
      for (const key of ['model_selection', 'model_config', 'model', 'thinking_level']) assert.equal(key in calls[2], false)
    } finally { editApp.unmount() }
  } finally {
    if (root.children.length) app.unmount()
    availableModelsCache.get = getModels
    subagentsCache.get = getAgents
    subagentsCache.set(previousAgents)
    availableModelsCache.set(previousModels)
  }
})
