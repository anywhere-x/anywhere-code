import * as testLocale from "../src/composables/useLocale";
import * as permissionGroup from '../src/utils/permissionGroup'
import * as resourceDisplay from '../src/utils/resourceDisplay'
import * as subagentDisplay from '../src/utils/subagentDisplay'
import * as subagentEditor from '../src/components/settings/subagentEditor'
import * as agentAvatar from '../src/utils/agentAvatar'
import { AVATAR_ICONS } from '../src/assets/icons/avatar'
const { defaultAgentAvatar, AVATAR_COLORS } = agentAvatar
const { subagentDefinitionDisplay } = subagentDisplay
/** 升级前存下的手选头像：图标和颜色都保证与该名称的哈希结果不同，用例才能分清"按哈希"和"用残留值"。 */
const STALE_ICON = AVATAR_ICONS.find(icon => icon !== defaultAgentAvatar('reader').icon)!
const STALE_COLOR = AVATAR_COLORS.find(color => color !== defaultAgentAvatar('reader').color)!
const staleAvatar = (name: string) => {
  const hash = defaultAgentAvatar(name)
  return { icon: AVATAR_ICONS.find(icon => icon !== hash.icon)!, color: AVATAR_COLORS.find(color => color !== hash.color)! }
}
import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import * as Vue from 'vue'
import { useResourceDetail } from '../src/components/settings/settingsSelection'
import { createListCache } from '../src/utils/listCache'
import type { ToolItem, SubagentItem } from '../src/api'
import * as userScope from '../src/utils/userScope'
import * as contextSize from '../src/utils/contextSize'
import * as subagentModelScope from '../src/components/settings/subagentModelScope'
import type { SubagentModelScope } from '../../contracts/subagent-model-scope'

const require = createRequire(import.meta.url)
const { parse, compileScript } = require('@vue/compiler-sfc') as typeof import('@vue/compiler-sfc')
const { transformSync } = require('esbuild') as typeof import('esbuild')
function loadComponent(filename: string, modules: Record<string, unknown> = {}): Vue.Component {
  const source = readFileSync(
    new URL(`../src/components/settings/${filename}`, import.meta.url),
    'utf8',
  )
  const { descriptor } = parse(source)
  const script = compileScript(descriptor, { id: 'settings-component-test', inlineTemplate: true })
  const compiled = transformSync(script.content, { loader: 'ts', format: 'cjs' })
  const componentModule = { exports: {} as { default: Vue.Component } }
  new Function('require', 'module', 'exports', compiled.code)(
    (name: string) => {
      if (name === 'vue') return Vue
      if (name === '../../composables/useLocale') return testLocale
      if (name === '../../utils/resourceDisplay') return resourceDisplay
      if (name === '../../utils/subagentDisplay') return subagentDisplay
      if (name === '../../utils/agentAvatar') return agentAvatar
      if (name in modules) return modules[name]
      throw new Error(`Unexpected module: ${name}`)
    },
    componentModule,
    componentModule.exports,
  )
  return componentModule.exports.default
}
const ResourceRow = loadComponent('ResourceRow.vue')

type Host = { tag?: string; children: Host[]; parent: Host | null; props: Record<string, any>; text: string }
function hostRenderer() {
  const node = (): Host => ({ children: [], parent: null, props: {}, text: '' })
  const renderer = Vue.createRenderer<Host, Host>({
    createElement: (tag) => ({ ...node(), tag }),
    createText: (text) => ({ ...node(), text }),
    createComment: node,
    setText: (el, text) => {
      el.text = text
    },
    setElementText: (el, text) => {
      el.text = text
    },
    parentNode: (el) => el.parent,
    nextSibling: (el) => el.parent?.children[el.parent.children.indexOf(el) + 1] ?? null,
    patchProp: (el, key, _old, value) => {
      el.props[key] = value
    },
    insert: (el, parent, anchor) => {
      if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1)
      el.parent = parent
      const index = anchor ? parent.children.indexOf(anchor) : -1
      parent.children.splice(index < 0 ? parent.children.length : index, 0, el)
    },
    remove: (el) => {
      if (el.parent) el.parent.children.splice(el.parent.children.indexOf(el), 1)
      el.parent = null
    },
  })
  return { renderer, root: node() }
}

test('子代理模型按供应商分组，随模式显示并静默自动保存', async () => {
  const Empty = Vue.defineComponent(() => () => null)
  const available = Vue.ref([
    { id: 'fast', model: 'Fast', provider_name: 'Fixture', context_size: 32000, input_types: ['text/plain'] },
    { id: 'deep', model: 'Deep', provider_name: 'Other', context_size: 200000, input_types: ['text/plain', 'image/png'],
      definition: { usage_notes: 'Cross-file review' } },
    { id: 'chat', model: 'Same name', provider_name: 'Other', api_format: 'chat' },
    { id: 'responses', model: 'Same name', provider_name: 'Other', api_format: 'responses' },
    ...Array.from({ length: 24 }, (_, index) => ({ id: `model-${index}`, model: `Model ${index}`, provider_name: 'Fixture' })),
  ])
  const requests: SubagentModelScope[] = []
  let finishFirstSave!: (scope: SubagentModelScope) => void
  const calls = {
    getModelScope: async (): Promise<SubagentModelScope> => ({ mode: 'selected', model_ids: ['fast', 'removed'] }),
    saveModelScope: async (scope: SubagentModelScope): Promise<SubagentModelScope> => {
      requests.push(scope)
      if (requests.length === 1) return new Promise(resolve => { finishFirstSave = resolve })
      return scope
    },
  }
  const Settings = loadComponent('SubagentSettings.vue', {
    '../common/AgentAvatar.vue': Empty, './ResourceRow.vue': Empty,
    '../chat/ChatIcon.vue': Empty, './SubagentModelSelect.vue': Empty,
    './SubagentEditor.vue': Empty, './SubagentDetail.vue': Empty,
    './settingsSelection': { useResourceDetail },
    '../../utils/userScope': userScope,
    '../../utils/contextSize': contextSize,
    '../../icons/element': { ArrowRight: Empty, Edit: Empty, Delete: Empty, Lock: Empty, Search: Empty },
    './subagentModelScope': subagentModelScope,
    '../../api': { ApiError: Error, subagentsApi: calls },
    '../../caches/resources': {
      subagentsCache: { items: Vue.ref([]) },
      availableModelsCache: { items: available, get: async () => available.value },
    },
    'element-plus/es/components/index.mjs': {
      ElMessage: { success: () => {}, error: () => {} },
      ElMessageBox: {},
      ElRadio: Empty,
    },
  })
  const { renderer, root } = hostRenderer()
  const app = renderer.createApp(Settings)
  const slot = (tag: string) => Vue.defineComponent({
    setup: (_, { attrs, slots }) => () => Vue.h(tag, attrs, slots.default?.()),
  })
  for (const name of ['el-radio-group', 'el-input', 'el-button', 'el-dialog', 'el-icon']) {
    app.component(name, slot(name))
  }
  const descendants = (node: Host): Host[] => [node, ...node.children.flatMap(descendants)]
  const text = (node: Host): string => node.text + node.children.map(text).join(' ')
  const mode = () => descendants(root).find(node => node.tag === 'el-radio-group')!
  const search = () => descendants(root).find(node => node.props['aria-label'] === testLocale.t('chat.model.searchAria'))
  const scope = () => descendants(root).find(node => node.tag === 'section' && 'aria-busy' in node.props)!
  const button = (key: string) => descendants(root).find(node => node.tag === 'el-button' && text(node).trim() === testLocale.t(key))
  const save = () => button('common.save')
  const checkbox = (name: string) => descendants(root).find(node => node.props.type === 'checkbox' && node.props['aria-label'] === name)
  const check = (name: string, checked: boolean) => checkbox(name)!.props.onChange({ target: { checked } })
  const flush = async () => {
    await new Promise(resolve => setImmediate(resolve))
    await Vue.nextTick()
  }

  userScope.adoptUserScope('scope-a')
  try {
    app.mount(root)
    await flush()
    const disclosure = descendants(scope()).find(node => node.tag === 'button' && 'aria-expanded' in node.props)!
    const cardBody = () => descendants(scope()).find(node => node.props.id === disclosure.props['aria-controls'])!
    const labelledBy = disclosure.props['aria-labelledby']
    const describedBy = disclosure.props['aria-describedby']
    const headingParts = descendants(disclosure)
    assert.equal(headingParts.find(node => node.props.id === labelledBy)?.text, testLocale.t('settings.subagents.modelScopeTitle'))
    assert.equal(headingParts.find(node => node.props.id === describedBy)?.text, testLocale.t('settings.subagents.modelScopeDescription'))
    assert.equal(disclosure.props['aria-expanded'], false)
    assert.equal(cardBody().props.hidden, true)
    disclosure.props.onClick()
    await flush()
    assert.equal(disclosure.props['aria-expanded'], true)
    assert.equal(cardBody().props.hidden, false)
    assert.deepEqual(requests, [])
    assert.equal(mode().props['model-value'], 'selected')
    assert.equal(save(), undefined)
    assert.equal(checkbox('Fast · Fixture')?.props.checked, true)
    assert.equal(checkbox('Deep · Other')?.props.checked, false)
    assert.ok(checkbox('Same name · Chat Completions · Other'))
    assert.ok(checkbox('Same name · Responses API · Other'))
    assert.ok(descendants(root).some(node => node.props.title === testLocale.t('settings.subagents.modelScopeNoNotes')))
    assert.ok(text(root).includes(testLocale.t('settings.models.multimodal')))

    search()!.props['onUpdate:modelValue']('cross-file')
    await flush()
    assert.equal(checkbox('Fast · Fixture'), undefined)
    assert.ok(text(root).includes('Cross-file review'))
    check('Deep · Other', true)
    assert.deepEqual(requests, [{ mode: 'selected', model_ids: ['fast', 'deep'] }])
    await flush()
    assert.equal(checkbox('Deep · Other')?.props.checked, true)
    assert.equal(scope().props['aria-busy'], true)
    assert.doesNotMatch(text(root), /正在保存|已保存/)

    mode().props['onUpdate:modelValue']('all')
    await flush()
    assert.equal(search(), undefined)
    assert.equal(checkbox('Deep · Other'), undefined)
    assert.equal(requests.length, 1, 'serialize updates while the first save is pending')
    finishFirstSave(requests[0])
    await flush()
    assert.deepEqual(requests[1], { mode: 'all' })
    assert.equal(mode().props['model-value'], 'all')
    assert.equal(scope().props['aria-busy'], false)
    assert.doesNotMatch(text(root), /正在保存|已保存/)

    mode().props['onUpdate:modelValue']('selected')
    await flush()
    assert.ok(search())
    assert.equal(checkbox('Deep · Other')?.props.checked, true)
    assert.deepEqual(requests[2], { mode: 'selected', model_ids: ['fast', 'deep'] })
    assert.equal(save(), undefined)
    assert.equal(button('common.cancel'), undefined)

    const selectFixture = testLocale.t('settings.subagents.modelScopeSelectProvider', { name: 'Fixture' })
    search()!.props['onUpdate:modelValue']('fast')
    await flush()
    assert.equal(checkbox(selectFixture)?.props.indeterminate, true)
    assert.equal(checkbox('Model 0 · Fixture'), undefined)
    check(selectFixture, true)
    await flush()
    assert.equal(checkbox(selectFixture)?.props.checked, true)
    assert.equal(checkbox(selectFixture)?.props.indeterminate, false)
    assert.deepEqual(requests[3], {
      mode: 'selected', model_ids: ['fast', 'deep', ...Array.from({ length: 24 }, (_, index) => `model-${index}`)],
    })
    check(selectFixture, false)
    await flush()
    assert.equal(checkbox(selectFixture)?.props.checked, false)
    assert.equal(checkbox('Fast · Fixture')?.props.checked, false)
    assert.deepEqual(requests[4], { mode: 'selected', model_ids: ['deep'] })
  } finally {
    app.unmount()
    userScope.clearUserScope()
  }
})

test('内置子代理的设置行与已打开的详情标题随界面语言切换', async () => {
  const Empty = Vue.defineComponent(() => () => null)
  const subagent = (name: string, label: string, source: 'builtin' | 'local') => ({
    name, label, source, state_key: `${source === 'local' ? 'product' : 'builtin'}/${name}`,
    description: 'English description.', system_prompt: 'English system prompt.', discovered_from: null,
    enabled: true, editable: source === 'local', definition: { name, system_prompt: 'English system prompt.' },
  }) satisfies SubagentItem
  const items = Vue.ref([subagent('worker', 'Worker', 'builtin'), subagent('reviewer', 'My reviewer', 'local')])
  const Settings = loadComponent('SubagentSettings.vue', {
    '../common/AgentAvatar.vue': Empty, './ResourceRow.vue': ResourceRow,
    '../chat/ChatIcon.vue': Empty, './SubagentModelSelect.vue': Empty,
    './SubagentEditor.vue': Empty, './SubagentDetail.vue': Empty,
    './settingsSelection': { useResourceDetail },
    '../../utils/userScope': { userScopeOwner: () => null, userScopeVersion: () => 0, onUserScopeChange: () => () => {} },
    '../../utils/contextSize': contextSize,
    '../../icons/element': { ArrowRight: Empty, Edit: Empty, Delete: Empty, Lock: Empty, Search: Empty },
    './subagentModelScope': subagentModelScope,
    '../../api': { ApiError: Error, subagentsApi: {} },
    '../../caches/resources': { subagentsCache: { items }, availableModelsCache: { items: Vue.ref([]) } },
    'element-plus/es/components/index.mjs': { ElMessage: {}, ElMessageBox: {}, ElRadio: Empty },
  })
  const { renderer, root } = hostRenderer()
  const app = renderer.createApp(Settings)
  for (const name of ['el-button', 'el-switch', 'el-icon']) app.component(name, Empty)
  app.component('el-dialog', Vue.defineComponent({
    props: ['modelValue', 'title'],
    setup: (props) => () => props.modelValue ? Vue.h('section', { role: 'dialog', 'aria-label': props.title }) : null,
  }))
  const descendants = (node: Host): Host[] => [node, ...node.children.flatMap(descendants)]
  const row = (name: string) => descendants(root).find(node =>
    node.tag === 'button' && node.props['aria-label'] === testLocale.t('settings.resourceOpenAria', { name }))
  const title = () => descendants(root).find(node => node.props.role === 'dialog')?.props['aria-label']
  try {
    testLocale.setLocale('zh-CN')
    app.mount(root)
    assert.ok(row('My reviewer'))
    row('执行者')!.props.onClick()
    await Vue.nextTick()
    assert.equal(title(), '执行者')

    testLocale.setLocale('en')
    await Vue.nextTick()
    assert.ok(row('Worker'))
    assert.equal(row('Reviewer'), undefined)
    assert.ok(row('My reviewer'))
    assert.equal(title(), 'Worker')
  } finally {
    app.unmount()
    testLocale.setLocale('zh-CN')
  }
})

test('模型范围自动保存可重试、修复目录过期，并拒绝旧账号回执', async () => {
  const calls: SubagentModelScope[] = []
  const available = new Set(['one', 'two'])
  const missingModel = new Error('missing model')
  let version = 1
  let refreshed = 0
  let directoryOffline = true
  let finishOldSave!: (scope: SubagentModelScope) => void
  const state = subagentModelScope.createSubagentModelScope({
    ownerVersion: () => version,
    hasOwner: () => true,
    getScope: async () => ({ mode: 'all' }),
    saveScope: async scope => {
      calls.push(scope)
      if (calls.length === 1 || calls.length === 4) throw new Error('offline')
      if (calls.length === 3) throw missingModel
      if (calls.length === 6) return new Promise(resolve => { finishOldSave = resolve })
      return scope
    },
    getModels: async force => {
      if (directoryOffline) throw new Error('catalogue offline')
      if (force) {
        refreshed++
        available.delete('two')
      }
    },
    availableIds: () => available,
    isMissingModelError: error => error === missingModel,
  })
  const settle = () => new Promise(resolve => setImmediate(resolve))

  await state.load()
  await settle()
  assert.equal(state.loadError.value, false)
  assert.equal(state.modelsError.value, true)
  assert.deepEqual(state.scope.value, { mode: 'all' }, 'all-model mode is independent of the catalogue')
  directoryOffline = false
  await state.loadModels()
  assert.equal(state.modelsError.value, false)
  state.setMode('selected')
  await settle()
  assert.equal(state.saveStatus.value, 'error')
  assert.deepEqual(state.scope.value, { mode: 'selected', model_ids: [] })
  await state.load()
  assert.equal(state.saveStatus.value, 'error', 'returning to the settings page keeps the unsaved choice')
  await state.save()
  assert.equal(state.saveStatus.value, 'saved')
  assert.deepEqual(calls.slice(0, 2), [
    { mode: 'selected', model_ids: [] },
    { mode: 'selected', model_ids: [] },
  ])

  state.selectModels(['two'], true)
  await settle()
  assert.deepEqual(calls.slice(2), [
    { mode: 'selected', model_ids: ['two'] },
    { mode: 'selected', model_ids: [] },
  ])
  assert.equal(refreshed, 1)
  assert.equal(state.saveStatus.value, 'error')
  assert.deepEqual([...state.selectedIds.value], [])
  directoryOffline = true
  await state.save()
  assert.deepEqual(calls[4], { mode: 'selected', model_ids: [] }, 'retry uses the repaired selection without reloading the directory')
  assert.equal(state.saveStatus.value, 'saved')

  state.selectModels(['one'], true)
  state.setMode('all')
  version++
  await state.load()
  finishOldSave({ mode: 'selected', model_ids: ['one'] })
  await settle()
  assert.deepEqual(state.scope.value, { mode: 'all' })
  assert.equal(state.saveStatus.value, 'idle')
  assert.equal(calls.length, 6, 'the queued old-account update cannot write under the new account')
})

test('列表名称独立打开详情，编辑与启停操作不会打开详情', () => {
  const { renderer, root } = hostRenderer()
  const actions: string[] = []
  const app = renderer.createApp({
    render: () =>
      Vue.h(
        ResourceRow,
        {
          name: 'Filesystem',
          description: '管理文件',
          sourcePath: '/fixture/.agents/mcp.json',
          onOpen: () => actions.push('detail'),
        },
        {
          leading: () => Vue.h('button', { 'aria-label': '更换头像', onClick: () => actions.push('avatar') }, '头像'),
          controls: () =>
            Vue.h(
              'button',
              { 'aria-label': '启停', onClick: () => actions.push('toggle') },
              '启停',
            ),
          actions: () =>
            Vue.h('button', { 'aria-label': '编辑', onClick: () => actions.push('edit') }, '编辑'),
        },
      ),
  })
  app.mount(root)
  function find(label: string, current: Host = root): Host | undefined {
    if (current.props['aria-label'] === label) return current
    for (const child of current.children) {
      const match = find(label, child)
      if (match) return match
    }
  }
  try {
    find('启停')!.props.onClick()
    find('编辑')!.props.onClick()
    assert.deepEqual(actions, ['toggle', 'edit'])
    const open = find('查看Filesystem')!
    assert.equal(open.props.type, 'button', '名称采用原生按钮，支持 Enter 与 Space')
    assert.equal(open.props.title, '/fixture/.agents/mcp.json', '真实来源路径保留为悬停提示')
    const avatar = find('更换头像')!
    avatar.props.onClick()
    for (let ancestor = avatar.parent; ancestor; ancestor = ancestor.parent) {
      assert.notEqual(ancestor, open, '可交互头像不嵌套在详情按钮中')
    }
    assert.deepEqual(actions, ['toggle', 'edit', 'avatar'])
    open.props.onClick()
    assert.deepEqual(actions, ['toggle', 'edit', 'avatar', 'detail'])
  } finally {
    app.unmount()
  }
})

test('子代理设置页没有头像：不渲染头像组件，没有配置入口，行首是类别图标', async () => {
  // 子代理的头像只在对话界面按名称哈希生成；设置页根本不展示它。升级前用户可以在这里手选头像并经
  // /subagents/avatar 保存：选择组件、前后端保存接口与列表项上的 avatar 字段都已移除，旧库里存过的值不再被读取。
  const { existsSync, readFileSync } = await import('node:fs')
  assert.equal(existsSync(new URL('../src/components/settings/SubagentAvatarSelect.vue', import.meta.url)), false, '头像选择组件已删除')
  const apiSource = readFileSync(new URL('../src/api/index.ts', import.meta.url), 'utf8')
  assert.equal(apiSource.includes("/subagents/avatar"), false, '前端不再调用已退役的后端头像路由')
  const { subagentsApi } = await import('../src/api/index.ts')
  assert.equal('setAvatar' in subagentsApi, false, '前端不再提供头像保存接口')

  // 列表项残留的 avatar（旧后端或旧缓存）不参与解析：同一名称永远得到同一哈希头像。
  const stale = {
    name: 'reader', state_key: 'product/reader', label: '阅读者', source: 'local', editable: true, enabled: true, discovered_from: null,
    description: '阅读文档', system_prompt: '阅读并汇报', definition: { name: 'reader', system_prompt: '阅读并汇报' },
    model_mode: 'automatic', model_selection: null, model_source: 'inherit',
    // 升级前后端下发过的手选头像；新后端不再有这个字段。
    avatar: staleAvatar('reader'),
  } as SubagentItem
  for (const item of [stale, { ...stale, avatar: null }, { ...stale, avatar: { icon: STALE_ICON, color: STALE_COLOR } }]) {
    assert.deepEqual(subagentDefinitionDisplay('product/reader', [item]).avatar, defaultAgentAvatar('reader'), '列表项的 avatar 字段不影响展示头像')
  }

  // 真实 SubagentSettings + 真实 ResourceRow：整页不渲染头像，行首是与其他资源一致的类别图标，也不触发任何头像接口。
  const Empty = Vue.defineComponent(() => () => null)
  const Avatar = Vue.defineComponent({ props: ['avatar'], setup: (props) => () => Vue.h('i', { 'data-avatar': 'rendered', 'data-icon': props.avatar.icon }) })
  const Icon = Vue.defineComponent({ props: ['name'], setup: (props) => () => Vue.h('i', { 'data-kind-icon': props.name }) })
  const calls: string[] = []
  const Settings = loadComponent('SubagentSettings.vue', {
    '../common/AgentAvatar.vue': Avatar, './ResourceRow.vue': ResourceRow,
    '../chat/ChatIcon.vue': Icon, './SubagentModelSelect.vue': Empty,
    './SubagentEditor.vue': Empty, './SubagentDetail.vue': Empty,
    './settingsSelection': { useResourceDetail },
    '../../utils/userScope': { userScopeOwner: () => null, userScopeVersion: () => 0, onUserScopeChange: () => () => {} },
    '../../utils/contextSize': contextSize,
    '../../icons/element': { ArrowRight: Empty, Edit: Empty, Delete: Empty, Lock: Empty, Search: Empty },
    './subagentModelScope': subagentModelScope,
    '../../api': { ApiError: Error, subagentsApi: new Proxy({}, { get: (_target, key) => { calls.push(String(key)); return () => assert.fail(`retired call: ${String(key)}`) } }) },
    '../../caches/resources': { subagentsCache: { items: Vue.ref([stale]) }, availableModelsCache: { items: Vue.ref([]) } },
    'element-plus/es/components/index.mjs': { ElMessage: {}, ElMessageBox: {}, ElRadio: Empty },
  })
  const { renderer, root } = hostRenderer()
  const app = renderer.createApp(Settings)
  for (const name of ['el-dialog', 'el-switch']) app.component(name, Empty)
  app.component('el-button', Vue.defineComponent({ setup: (_, { slots }) => () => Vue.h('button', slots.default?.()) }))
  const collect = (current: Host, out: Host[] = []): Host[] => { out.push(current); current.children.forEach(child => collect(child, out)); return out }
  try {
    app.config.globalProperties.$t = testLocale.t
    app.mount(root)
    for (let i = 0; i < 3; i++) { await Promise.resolve(); await Vue.nextTick() }
    const all = collect(root)
    assert.equal(all.some(current => current.props['data-avatar'] !== undefined), false, '设置页不渲染任何头像')
    const icons = all.filter(current => current.props['data-kind-icon'] !== undefined)
    assert.deepEqual(icons.map(current => current.props['data-kind-icon']), ['agent'], '行首是子代理类别图标，和技能/规则/工具一致的槽位')
    assert.equal(all.some(current => current.props['aria-label'] === '配置头像'), false, '没有配置头像的入口')
    assert.equal(all.some(current => current.tag === 'el-popover'), false, '没有头像弹层')
    assert.deepEqual(calls.filter(name => /avatar/i.test(name)), [], '渲染列表不触发任何头像接口')
  } finally { app.unmount() }
})

test('子代理详情统一展示来源、当前工具与技能语义，只有自建定义提供编辑入口', () => {
  const Empty = Vue.defineComponent(() => () => null)
  const Avatar = Vue.defineComponent({ props: ['avatar'], setup: (props) => () => Vue.h('i', { 'data-avatar': 'rendered', 'data-icon': props.avatar.icon }) })
  const Detail = loadComponent('SubagentDetail.vue', {
    '../../utils/permissionGroup': permissionGroup,
    // The detail view reads the tool-selection shape (inherit / select / exclude) from the editor's pure helpers.
    './subagentEditor': subagentEditor,
    '../chat/MarkdownRenderer.vue': Vue.defineComponent({ props: ['content'], setup: (props) => () => Vue.h('article', props.content) }),
    './SubagentModelSelect.vue': Empty,
    '../common/AgentAvatar.vue': Avatar,
  })
  for (const source of ['local', 'builtin', 'discovered'] as const) {
    const item = {
      name: 'reader', state_key: `${source}/reader`, source, discovered_from: source === 'discovered' ? 'Claude' : null,
      description: '第一行\n第二行', system_prompt: '## 阅读者', editable: source === 'local', enabled: true,
      avatar: { icon: STALE_ICON, color: STALE_COLOR },
      diagnostics: [{ code: 'unmapped_field', field: 'is_background', message: '内部字段映射说明' }, { code: 'missing_resource', message: '技能未找到' }],
      definition: { name: 'reader', system_prompt: '## 阅读者', permission: { description: '只读路径', paths: { write: { allow: ['{tmp}'] } } }, tools: source === 'builtin' ? undefined : ['Read'], skills: source === 'builtin' ? undefined : [] },
    } satisfies SubagentItem
    const { renderer, root } = hostRenderer()
    const edits: SubagentItem[] = []
    const app = renderer.createApp(Detail, { item, onEdit: (value: SubagentItem) => edits.push(value) })
    app.component('el-button', Vue.defineComponent({ setup: (_, { attrs, slots }) => () => Vue.h('button', attrs, slots.default?.()) }))
    const text = (current: Host): string => current.text + current.children.map(text).join(' ')
    const countControls = (current: Host): number => Number(current.props['aria-label'] === '配置头像') + current.children.reduce((sum, child) => sum + countControls(child), 0)
    const shapes = (current: Host, out: string[] = []): string[] => { if (current.props['data-avatar'] !== undefined) out.push(String(current.props['data-icon'])); current.children.forEach(child => shapes(child, out)); return out }
    const findEdit = (current: Host): Host | undefined => current.props.onClick && text(current) === '编辑定义'
      ? current : current.children.map(findEdit).find(Boolean)
    try {
      app.config.globalProperties.$t = testLocale.t;
    app.mount(root)
      const rendered = text(root)
      assert.ok(rendered.includes(source === 'local' ? '我的子智能体' : source === 'builtin' ? '产品内置' : 'Claude'))
      // An undeclared selection is INHERITANCE of the main agent's choice (engine TL-37/SW-06), not "all available".
      for (const value of ['第一行\n第二行', '## 阅读者', '只读', source === 'builtin' ? '继承' : '无技能', ...(source === 'builtin' ? ['继承'] : ['自定义 · 1 项', 'Read'])]) assert.ok(rendered.includes(value), value)
      assert.ok(!rendered.includes('内部字段映射说明'))
      assert.ok(rendered.includes('技能未找到'))
      // 详情头部没有头像：残留的 avatar 字段不会把它带回来，也没有配置入口。
      assert.equal(shapes(root).length, 0, '详情头部没有头像')
      assert.equal(countControls(root), 0, '没有配置头像的入口')
      const button = findEdit(root)
      if (source === 'local') { assert.ok(button); button.props.onClick(); assert.equal(edits[0], item) }
      else { assert.equal(button, undefined); assert.ok(rendered.includes('定义只读')) }
    } finally { app.unmount() }
  }
})

test('打开的工具详情随连接配置更新，普通启停刷新保留探活状态', async () => {
  const items = Vue.ref<ToolItem[]>([
    {
      name: 'filesystem',
      state_key: 'product/filesystem',
      resource_key: 'resource/filesystem',
      source: 'local',
      discovered_from: null,
      source_path: '/workspace/mcp.json',
      config: { transport: 'stdio', command: 'first-command' },
      editable: true,
      enabled: true,
    },
  ])
  let mounts = 0
  const messages: string[] = []
  const Empty = Vue.defineComponent(() => () => null)
  const Detail = Vue.defineComponent({
    props: ['mcp'],
    setup(props) {
      mounts++
      const command = items.value.find((item) => item.resource_key === props.mcp.resource_key)
        ?.config.command
      return () => Vue.h('output', command)
    },
  })
  const Tools = loadComponent('ToolsSettings.vue', {
    './ResourceRow.vue': ResourceRow,
    './settingsSelection': { useResourceDetail },
    'element-plus/es/components/index.mjs': {
      ElMessage: { info: (message: string) => messages.push(message) },
      ElMessageBox: {},
    },
    '../../icons/element': { Edit: Empty, Delete: Empty },
    '../../api': { tools: {} },
    '../../caches/resources': { toolsCache: { items } },
    '../../stores/app': { useAppStore: () => ({ resolvedTheme: 'light' }) },
    '../chat/ChatIcon.vue': Empty,
    '../chat/McpDetailPanel.vue': Detail,
    '../common/CodeEditor.vue': Empty,
    '../../views/resourceSettings': { applyResourceToggle: async () => {} },
  })
  const { renderer, root } = hostRenderer()
  const app = renderer.createApp(Tools)
  const Slot = Vue.defineComponent({
    setup:
      (_props, { slots }) =>
      () =>
        Vue.h('div', slots.default?.()),
  })
  const Dialog = Vue.defineComponent({
    props: ['modelValue'],
    setup:
      (props, { slots }) =>
      () =>
        props.modelValue ? Vue.h('section', slots.default?.()) : null,
  })
  app.component('el-dialog', Dialog)
  app.component('router-link', Slot)
  for (const name of [
    'el-icon',
    'el-tooltip',
    'el-alert',
    'el-checkbox',
    'el-switch',
    'el-button',
    'el-form',
    'el-form-item',
  ])
    app.component(name, Slot)
  function findOpen(current: Host): Host | undefined {
    if (current.props['aria-label'] === '查看filesystem') return current
    for (const child of current.children) {
      const found = findOpen(child)
      if (found) return found
    }
  }
  const text = (current: Host): string => current.text + current.children.map(text).join(' ')
  try {
    app.config.globalProperties.$t = testLocale.t;
    app.mount(root)
    findOpen(root)!.props.onClick()
    await Vue.nextTick()
    assert.equal(mounts, 1)
    assert.ok(text(root).includes('first-command'))
    items.value = items.value.map((item) => ({ ...item, enabled: false }))
    await Vue.nextTick()
    assert.equal(mounts, 1, '普通启停不清空已经取得的探活结果')
    items.value = items.value.map((item) => ({
      ...item,
      config: { ...item.config, command: 'updated-command' },
    }))
    await Vue.nextTick()
    assert.equal(mounts, 2)
    assert.ok(text(root).includes('updated-command'))
    assert.ok(!text(root).includes('first-command'))
    items.value = []
    await Vue.nextTick()
    assert.equal(messages.length, 1)
    assert.ok(!text(root).includes('updated-command'))
  } finally {
    app.unmount()
  }
})
