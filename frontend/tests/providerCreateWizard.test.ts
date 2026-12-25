import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import * as Vue from 'vue'
import * as localeModule from '../src/composables/useLocale'
import * as helper from '../src/components/settings/providerCreateWizard'
import { providerCreateCopy } from '../src/components/settings/providerCreateWizardCopy'
import type { ProviderModelsImportRequest } from '../../contracts/model-definition'

const blank = (): helper.ProviderCreateForm => ({ name: '', provider_type: 'openai', base_url: '', api_key: '' })
const options = [{ value: 'openai', label: 'OpenAI' }, { value: 'anthropic', label: 'Anthropic' }]
const selection = (...models: string[]): ProviderModelsImportRequest => ({
  api_format: 'chat',
  items: models.map(model => ({
    model, context_size: 32000,
    definition: {
      input_types: ['text'], capabilities: { tool_calling: false, structured_output: false, reasoning: false },
      parameters: {}, extra_body: {}, extra_headers: {}, response_header_forwarding: {},
      thinking: { supports_off: false, off: {}, levels: [] },
    },
  })),
})

test('provider creation validates supported fields without requiring a key or online connection', () => {
  assert.deepEqual(helper.providerCreateIssues(blank(), options), { name: 'nameRequired' })
  for (const provider_type of ['openai', 'anthropic']) {
    assert.deepEqual(helper.providerCreateIssues({ ...blank(), name: 'Local', provider_type }, options), {})
  }
  for (const base_url of ['http://localhost:11434/v1', 'https://example.com/custom/api', '  https://example.com/v1  ']) {
    assert.deepEqual(helper.providerCreateIssues({ ...blank(), name: 'Proxy', base_url }, options), {})
  }
  for (const base_url of ['example.com', '/api', 'file:///tmp/model', 'javascript:alert(1)']) {
    assert.equal(helper.providerCreateIssues({ ...blank(), name: 'Proxy', base_url }, options).base_url, 'invalidUrl')
  }
  assert.equal(helper.providerCreateIssues({ ...blank(), name: 'Proxy', provider_type: 'invented' }, options).provider_type, 'typeRequired')
  const original = blank()
  for (const field of ['name', 'provider_type', 'base_url', 'api_key'] as const) {
    assert.notEqual(helper.providerCreateSnapshot(original), helper.providerCreateSnapshot({ ...original, [field]: 'changed' }))
  }
})

test('wizard copy covers both languages and chooses models before final confirmation', () => {
  assert.deepEqual(Object.keys(providerCreateCopy.en).sort(), Object.keys(providerCreateCopy['zh-CN']).sort())
  assert.deepEqual(providerCreateCopy['zh-CN'].steps, ['选择接口', '填写连接', '选择模型', '确认添加'])
  assert.deepEqual(providerCreateCopy.en.steps, ['Choose API', 'Connection', 'Choose models', 'Review'])
  for (const copy of Object.values(providerCreateCopy)) {
    assert.equal(copy.steps.length, 4)
    for (const value of Object.values(copy)) assert.ok(Array.isArray(value) ? value.every(Boolean) : value.trim())
  }
  assert.match(providerCreateCopy.en.keyProvided, /hidden/i)
  assert.match(providerCreateCopy['zh-CN'].keyProvided, /隐藏/)
})

const require = createRequire(import.meta.url)
const { parse, compileScript } = require('@vue/compiler-sfc') as typeof import('@vue/compiler-sfc')
const { transformSync } = require('esbuild') as typeof import('esbuild')
type Host = { tag: string; children: Host[]; parent: Host | null; props: Record<string, any>; style: Record<string, string>; text: string; focus: () => void; querySelector: (selector: string) => Host | null }
function find(node: Host, predicate: (node: Host) => boolean): Host | undefined {
  return predicate(node) ? node : node.children.map(child => find(child, predicate)).find(Boolean)
}
function text(node: Host): string { return node.style.display === 'none' ? '' : node.text + node.children.map(text).join('') }
function host(tag = ''): Host {
  const node: Host = { tag, children: [], parent: null, props: {}, style: {}, text: '', focus() { node.props.focused = true }, querySelector() { return find(node, child => child.props['aria-invalid'] === true) ?? null } }
  return node
}
const renderer = Vue.createRenderer<Host, Host>({
  createElement: tag => host(tag), createText: value => ({ ...host(), text: value }), createComment: () => host(),
  setText: (node, value) => { node.text = value }, setElementText: (node, value) => { node.text = value },
  patchProp: (node, key, _, value) => { node.props[key] = value },
  insert: (node, parent, anchor) => {
    if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1)
    node.parent = parent
    const index = anchor ? parent.children.indexOf(anchor) : -1
    parent.children.splice(index < 0 ? parent.children.length : index, 0, node)
  },
  remove: node => { if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1) },
  parentNode: node => node.parent, nextSibling: node => node.parent?.children[node.parent.children.indexOf(node) + 1] ?? null,
})
async function flush() { await Promise.resolve(); await Vue.nextTick(); await Promise.resolve(); await Vue.nextTick() }

function registerWizardStubs(app: Vue.App) {
  app.component('el-dialog', Vue.defineComponent({ props: ['modelValue'], setup: (props, { slots }) => () => props.modelValue ? Vue.h('section', [slots.default?.(), slots.footer?.()]) : null }))
  app.component('el-button', Vue.defineComponent({ setup: (_, { attrs, slots }) => () => Vue.h('button', attrs, slots.default?.()) }))
  app.component('el-steps', Vue.defineComponent({
    props: ['active', 'processStatus', 'finishStatus', 'alignCenter'],
    setup: (props, { slots }) => () => Vue.h('nav', { 'data-active': props.active }, slots.default?.()),
  }))
  app.component('el-step', Vue.defineComponent({
    props: ['title'], setup: (props) => () => Vue.h('span', props.title),
  }))
}

function deferredWizard(confirm: () => Promise<unknown>): Vue.Component {
  const modules: Record<string, unknown> = {
    vue: Vue,
    'element-plus/es/components/index.mjs': { ElMessageBox: { confirm } },
    '../../composables/useLocale': localeModule,
    './providerCreateWizard': helper,
    './providerCreateWizardCopy': { providerCreateCopy },
  }
  const { descriptor } = parse(readFileSync(new URL('../src/components/settings/ProviderCreateWizard.vue', import.meta.url), 'utf8'))
  const compiled = transformSync(compileScript(descriptor, { id: 'provider-create-deferred', inlineTemplate: true }).content, { loader: 'ts', format: 'cjs' })
  const module = { exports: {} as { default: Vue.Component } }
  new Function('require', 'module', 'exports', compiled.code)((name: string) => {
    if (!(name in modules)) throw new Error(`Unexpected module: ${name}`)
    return modules[name]
  }, module, module.exports)
  return module.exports.default
}

type WizardHandle = { canLeave: () => Promise<boolean>; requestClose: () => Promise<void>; dirty: boolean }
function mountWizard(confirm: () => Promise<unknown> = async () => {}) {
  const state = Vue.reactive({
    open: true, form: blank(), saving: false, error: '', saved: false,
    selection: undefined as ProviderModelsImportRequest | undefined, selectionValid: true,
  })
  let submitted = 0
  let panelMounts = 0
  const panelActive = Vue.ref(false)
  const panel = Vue.defineComponent({
    props: { active: Boolean },
    setup(props) {
      panelMounts++
      const draft = Vue.ref('')
      Vue.watchEffect(() => { panelActive.value = props.active })
      return () => Vue.h('aside', [
        Vue.h('input', { 'aria-label': 'Model draft', value: draft.value, onInput: (event: { target: { value: string } }) => { draft.value = event.target.value } }),
        Vue.h('p', draft.value),
      ])
    },
  })
  const wizard = Vue.ref<WizardHandle>()
  const component = deferredWizard(confirm)
  const app = renderer.createApp({ setup: () => () => Vue.h(component, {
    ref: wizard, modelValue: state.open, form: state.form, providerTypeOptions: options,
    saving: state.saving, error: state.error, selection: state.selection,
    selectionValid: state.selectionValid, saved: state.saved,
    'onUpdate:form': (form: helper.ProviderCreateForm) => { state.form = form },
    'onUpdate:modelValue': (open: boolean) => { state.open = open },
    onSubmit: () => { submitted++; state.saving = true },
  }, { models: ({ active }: { active: boolean }) => Vue.h(panel, { active }) }) })
  registerWizardStubs(app)
  const root = host()
  const get = (predicate: (node: Host) => boolean) => { const result = find(root, predicate); assert.ok(result); return result }
  const input = async (suffix: string, value: string) => {
    get(node => node.tag === 'input' && String(node.props.id).endsWith(suffix)).props.onInput({ target: { value } })
    await flush()
  }
  const submit = async () => { get(node => node.tag === 'form').props.onSubmit({ preventDefault() {} }); await flush() }
  const click = async (label: string) => { get(node => node.tag === 'button' && text(node) === label).props.onClick(); await flush() }
  app.mount(root)
  return {
    app, root, state, wizard, get, input, submit, click, panelActive,
    submitted: () => submitted, panelMounts: () => panelMounts,
    currentStep: () => text(get(node => node.props['aria-current'] === 'step')),
    primary: () => get(node => node.tag === 'button' && node.props.type === 'primary'),
  }
}

test('wizard selects models without submitting, preserves drafts on back, and submits only final confirmation', async () => {
  let confirmations = 0
  let allowDiscard = false
  const h = mountWizard(async () => { confirmations++; if (!allowDiscard) throw new Error('cancel') })
  const { state, get, submit, input, click } = h
  try {
    localeModule.setLocale('zh-CN')
    await flush()
    assert.equal(h.currentStep(), '选择接口')
    assert.equal(h.panelMounts(), 1, 'model panel is mounted from the first step')
    assert.equal(h.panelActive.value, false)
    await submit()
    assert.match(text(h.root), /请输入供应商名称/)
    assert.equal(h.submitted(), 0)
    await input('-name', 'Team proxy')
    await submit()
    assert.equal(h.currentStep(), '填写连接')
    await input('-url', 'bad-url')
    await submit()
    assert.match(text(h.root), /完整的 http/)
    assert.equal(state.form.base_url, 'bad-url')
    await input('-url', 'https://example.com/v1')
    await input('-key', 'secret-never-in-review')
    assert.equal(get(node => node.tag === 'input' && String(node.props.id).endsWith('-key')).props.type, 'password')
    await click('显示密钥')
    assert.equal(get(node => node.tag === 'input' && String(node.props.id).endsWith('-key')).props.type, 'text')
    await submit()
    assert.equal(h.currentStep(), '选择模型')
    assert.equal(h.panelActive.value, true)
    assert.equal(h.submitted(), 0, 'entering model selection does not persist anything')
    const modelInput = get(node => node.props['aria-label'] === 'Model draft')
    modelInput.props.onInput({ target: { value: 'local-model-draft' } })
    state.selection = selection('model-a', 'model-b')
    state.selectionValid = false
    await flush()
    assert.equal(h.primary().props.disabled, true)
    await submit()
    assert.equal(h.currentStep(), '选择模型', 'keyboard submit cannot bypass invalid/loading selection')
    assert.equal(h.submitted(), 0)
    state.selectionValid = true
    await flush()
    await submit()
    assert.equal(h.currentStep(), '确认添加')
    assert.equal(h.submitted(), 0, 'entering review does not persist anything')
    assert.equal(h.panelActive.value, false)
    assert.equal(get(node => node.tag === 'h3').props.focused, true)
    assert.match(text(h.root), /所选模型 \(2\)/)
    assert.match(text(h.root), /model-a/)
    assert.match(text(h.root), /model-b/)
    assert.match(text(h.root), /已填写（隐藏）/)
    assert.ok(!text(h.root).includes('secret-never-in-review'))
    assert.ok(!text(h.root).includes('local-model-draft'), 'model panel is hidden during review')
    await click('上一步')
    assert.equal(h.currentStep(), '选择模型')
    assert.equal(h.panelActive.value, true)
    assert.equal(h.panelMounts(), 1)
    assert.equal(get(node => node.props['aria-label'] === 'Model draft'), modelInput)
    assert.equal(modelInput.props.value, 'local-model-draft')
    assert.deepEqual(state.selection.items.map(item => item.model), ['model-a', 'model-b'])
    await click('上一步')
    assert.equal(h.panelActive.value, false)
    assert.equal(get(node => node.tag === 'input' && String(node.props.id).endsWith('-key')).props.type, 'password')
    await submit()
    await submit()
    assert.equal(h.currentStep(), '确认添加')
    assert.equal(await h.wizard.value!.canLeave(), false)
    assert.equal(confirmations, 1)
    const submitHandler = get(node => node.tag === 'form').props.onSubmit
    submitHandler({ preventDefault() {} })
    submitHandler({ preventDefault() {} })
    assert.equal(await h.wizard.value!.canLeave(), false, 'local submit lock applies before saving prop renders')
    await flush()
    assert.equal(h.submitted(), 1)
    assert.equal(h.primary().props.disabled, true)
    await h.wizard.value!.requestClose()
    assert.equal(state.open, true)
    assert.equal(confirmations, 1)
    state.error = 'Save failed. Try again.'
    state.saving = false
    await flush()
    assert.match(text(h.root), /Save failed/)
    assert.equal(state.form.api_key, 'secret-never-in-review')
    assert.deepEqual(state.selection.items.map(item => item.model), ['model-a', 'model-b'])
    await click('上一步')
    assert.equal(modelInput.props.value, 'local-model-draft')
    await submit()
    await submit()
    assert.equal(h.submitted(), 2, 'failed creation can be retried from final review')
    state.saving = false
    await flush()
    allowDiscard = true
    await h.wizard.value!.requestClose()
    await flush()
    assert.equal(state.open, false)
    assert.equal(h.panelActive.value, false)
    state.form = blank()
    state.selection = undefined
    state.open = true
    await flush()
    await h.wizard.value!.requestClose()
    await flush()
    assert.equal(state.open, false, 'unchanged fresh draft closes without confirmation')
    assert.equal(confirmations, 2)
  } finally {
    h.app.unmount()
    localeModule.setLocale('zh-CN')
  }
})

test('repeated synchronous Next submissions stop at review until an independent confirmation', async () => {
  const h = mountWizard()
  try {
    h.state.form.name = 'Provider'
    h.state.selection = selection('model-a')
    await flush()
    const firstNext = h.get(node => node.tag === 'form').props.onSubmit
    firstNext({ preventDefault() {} })
    firstNext({ preventDefault() {} })
    await flush()
    assert.equal(h.currentStep(), '填写连接', 'repeated events advance only one step')
    await h.submit()
    assert.equal(h.currentStep(), '选择模型')
    const oldNext = h.get(node => node.tag === 'form').props.onSubmit
    oldNext({ preventDefault() {} })
    oldNext({ preventDefault() {} })
    assert.equal(h.submitted(), 0)
    await flush()
    assert.equal(h.currentStep(), '确认添加')
    assert.equal(h.get(node => node.tag === 'h3').props.focused, true)
    assert.equal(h.submitted(), 0, 'a repeated model-step event cannot become final confirmation')
    await h.submit()
    assert.equal(h.submitted(), 1, 'an independent confirmation after rendering submits normally')
  } finally {
    h.app.unmount()
  }
})

test('a double pointer click on Next cannot confirm the newly rendered review', async () => {
  const h = mountWizard()
  const activatePrimary = async (detail: number) => {
    const event = { detail, defaultPrevented: false, preventDefault() { this.defaultPrevented = true } }
    h.primary().props.onClick(event)
    // Native submit buttons submit their associated form unless the click was cancelled.
    if (!event.defaultPrevented) await h.submit()
    else await flush()
  }
  try {
    h.state.form.name = 'Provider'
    await flush()
    await h.submit()
    await h.submit()
    assert.equal(h.currentStep(), '选择模型')
    await activatePrimary(1)
    assert.equal(h.currentStep(), '确认添加')
    assert.equal(h.submitted(), 0)
    await activatePrimary(2)
    assert.equal(h.currentStep(), '确认添加')
    assert.equal(h.submitted(), 0, 'second click of the same double click must not submit review')
    await activatePrimary(1)
    assert.equal(h.submitted(), 1, 'a separate single click can confirm review')
  } finally {
    h.app.unmount()
  }
})

test('zero-model review explicitly adds only a provider and model selection alone counts as an unsaved draft', async () => {
  let confirmations = 0
  const h = mountWizard(async () => { confirmations++; throw new Error('keep editing') })
  try {
    h.state.selection = selection('draft-only')
    await flush()
    assert.equal(await h.wizard.value!.canLeave(), false)
    assert.equal(confirmations, 1, 'selection changes are protected even before connection fields change')
    h.state.form.name = 'Local'
    h.state.selection = selection()
    await flush()
    await h.submit()
    await h.submit()
    await h.submit()
    assert.equal(h.currentStep(), '确认添加')
    assert.match(text(h.root), /所选模型 \(0\)/)
    assert.match(text(h.root), /仅添加供应商/)
    assert.equal(h.submitted(), 0)
    await h.submit()
    assert.equal(h.submitted(), 1)
  } finally {
    h.app.unmount()
  }
})

test('ACK fixes review, permits closing without discard, and exposes only refresh retry with saving protection', async () => {
  let confirmations = 0
  const h = mountWizard(async () => { confirmations++ })
  try {
    h.state.form.name = 'Provider'
    h.state.selection = selection('model-a')
    await flush()
    await h.submit()
    await h.submit()
    await h.submit()
    const staleBack = h.get(node => node.tag === 'button' && text(node) === '上一步').props.onClick
    await h.submit()
    assert.equal(h.submitted(), 1)
    h.state.saved = true
    await flush()
    assert.equal(h.currentStep(), '确认添加')
    assert.equal(h.wizard.value!.dirty, false)
    assert.match(text(h.root), /已保存/)
    assert.equal(h.panelActive.value, false)
    assert.ok(!find(h.root, node => node.tag === 'button' && text(node) === '上一步'))
    assert.equal(await h.wizard.value!.canLeave(), false, 'saving protects the ACK stage too')
    await h.wizard.value!.requestClose()
    assert.equal(h.state.open, true)
    h.state.saving = false
    h.state.error = 'Refresh failed'
    h.state.selectionValid = false
    await flush()
    staleBack()
    await flush()
    assert.equal(h.currentStep(), '确认添加', 'a stale back handler cannot reopen saved editing')
    assert.equal(text(h.primary()), '重试刷新')
    assert.equal(h.primary().props.disabled, false, 'refresh retry does not depend on draft selection validity')
    assert.match(text(h.root), /Refresh failed/)
    assert.equal(await h.wizard.value!.canLeave(), true)
    assert.equal(confirmations, 0)
    const submitHandler = h.get(node => node.tag === 'form').props.onSubmit
    submitHandler({ preventDefault() {} })
    submitHandler({ preventDefault() {} })
    assert.equal(await h.wizard.value!.canLeave(), false)
    await flush()
    assert.equal(h.submitted(), 2, 'one retry event is delegated to the owner; it must refresh rather than create')
    assert.equal(text(h.primary()), '正在刷新…')
    await h.wizard.value!.requestClose()
    assert.equal(h.state.open, true)
    h.state.saving = false
    await flush()
    await h.click('关闭')
    assert.equal(h.state.open, false)
    assert.equal(confirmations, 0)
  } finally {
    h.app.unmount()
  }
})

test('English wizard keeps the same step, selection review, provider-only and saved retry semantics', async () => {
  localeModule.setLocale('en')
  const h = mountWizard()
  try {
    assert.equal(h.currentStep(), 'Choose API')
    assert.match(text(h.root), /Provider name/)
    h.state.form.name = 'Local'
    await flush()
    await h.submit()
    assert.equal(h.currentStep(), 'Connection')
    await h.submit()
    assert.equal(h.currentStep(), 'Choose models')
    await h.submit()
    assert.equal(h.currentStep(), 'Review')
    assert.match(text(h.root), /Only the provider will be added/)
    assert.equal(text(h.primary()), 'Confirm addition')
    h.state.saved = true
    await flush()
    assert.match(text(h.root), /have been saved/)
    assert.equal(text(h.primary()), 'Retry refresh')
  } finally {
    h.app.unmount()
    localeModule.setLocale('zh-CN')
  }
})

test('a delayed discard from an earlier opening cannot close a reopened draft or clear its confirmation', async () => {
  const confirmations: Array<{ resolve: () => void; reject: () => void }> = []
  const component = deferredWizard(() => new Promise<void>((resolve, reject) => {
    confirmations.push({ resolve, reject: () => reject(new Error('keep editing')) })
  }))
  const state = Vue.reactive({ open: true, form: blank() })
  const wizard = Vue.ref<WizardHandle>()
  const app = renderer.createApp({ setup: () => () => Vue.h(component, {
    ref: wizard, modelValue: state.open, form: state.form, providerTypeOptions: options,
    'onUpdate:form': (form: helper.ProviderCreateForm) => { state.form = form },
    'onUpdate:modelValue': (open: boolean) => { state.open = open },
  }) })
  registerWizardStubs(app)
  try {
    app.mount(host())
    state.form.name = 'Draft A'
    await flush()
    const oldLeave = wizard.value!.canLeave()
    const oldClose = wizard.value!.requestClose()
    assert.equal(confirmations.length, 1, 'same opening deduplicates confirmation')

    // The host closes A without waiting, then opens a fresh B draft.
    state.open = false
    await flush()
    state.form = blank()
    state.open = true
    await flush()
    state.form.name = 'Draft B'
    await flush()
    let newCloseSettled = false
    const newClose = wizard.value!.requestClose().then(() => { newCloseSettled = true })
    const newLeave = wizard.value!.canLeave()
    assert.equal(confirmations.length, 2, 'new opening needs its own confirmation')

    confirmations[0]!.resolve()
    assert.equal(await oldLeave, false, 'the old permission expires when the opening changes')
    await oldClose
    await flush()
    assert.equal(state.open, true)
    assert.equal(state.form.name, 'Draft B')
    assert.equal(newCloseSettled, false, 'old approval must not settle the new close request')

    const repeatedNewLeave = wizard.value!.canLeave()
    assert.equal(confirmations.length, 2, 'old completion must not clear the new pending confirmation')
    confirmations[1]!.reject()
    assert.equal(await newLeave, false)
    assert.equal(await repeatedNewLeave, false)
    await newClose
    assert.equal(state.open, true)
    assert.equal(state.form.name, 'Draft B')

    const confirmedNewClose = wizard.value!.requestClose()
    assert.equal(confirmations.length, 3)
    confirmations[2]!.resolve()
    await confirmedNewClose
    await flush()
    assert.equal(state.open, false, 'only the current opening approval may close B')
  } finally {
    for (const confirmation of confirmations) confirmation.resolve()
    app.unmount()
  }
})
