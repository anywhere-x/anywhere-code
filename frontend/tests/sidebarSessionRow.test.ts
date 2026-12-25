import assert from 'node:assert/strict'
import test from 'node:test'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import * as Vue from 'vue'
import * as locale from '../src/composables/useLocale'
import * as sessionStatus from '../src/utils/sessionStatus'
import * as engineDisplay from '../src/utils/engineDisplay'
import * as sessionMetadata from '../src/caches/sessionMetadata'
import * as engineAppearance from '../src/stores/engineAppearance'
import * as titleScroll from '../src/components/sidebar/sessionTitleScroll'
import type { SessionItem } from '../src/api'

const require = createRequire(import.meta.url)
const { parse, compileScript } = require('@vue/compiler-sfc') as typeof import('@vue/compiler-sfc')
const { transformSync } = require('esbuild') as typeof import('esbuild')
const { descriptor } = parse(readFileSync(new URL('../src/components/sidebar/SidebarSessionRow.vue', import.meta.url), 'utf8'))
const compiled = transformSync(compileScript(descriptor, { id: 'sidebar-session-row', inlineTemplate: true }).content, { loader: 'ts', format: 'cjs' })
const Icon = Vue.defineComponent(() => () => null)
const modules: Record<string, unknown> = {
  vue: Vue,
  'element-plus/es/components/index.mjs': { ElTooltip: Icon },
  './sessionTitleScroll': titleScroll,
  '../../icons/element': { Edit: Icon, FolderRemove: Icon, Top: Icon },
  '../../caches/sessionMetadata': sessionMetadata,
  '../../composables/useLocale': locale,
  '../../stores/engineAppearance': engineAppearance,
  '../../utils/engineDisplay': engineDisplay,
  '../../utils/sessionStatus': sessionStatus,
  '../common/EngineRunIcon.vue': Vue.defineComponent({
    props: ['kind', 'color', 'status', 'unread'],
    setup(props) { return () => Vue.h('svg', { 'data-engine-kind': props.kind ?? 'unknown', 'data-run-state': props.status }); },
  }),
  '../common/LegacySessionNotice.vue': Vue.defineComponent(() => () => Vue.h('span', { role: 'status' }, 'legacy history')),
}
const component = { exports: {} as { default: Vue.Component } }
new Function('require', 'module', 'exports', compiled.code)((name: string) => {
  if (!(name in modules)) throw new Error(`Unexpected module ${name}`)
  return modules[name]
}, component, component.exports)

type Host = { tag: string; props: Record<string, any>; children: Host[]; parent: Host | null; text: string }
let domEnvironment: { doc: any; animations: any[] } | undefined
const node = (tag = ''): Host => {
  const host: Host = { tag, props: {}, children: [], parent: null, text: '' }
  if (domEnvironment) {
    const env = domEnvironment
    Object.assign(host, {
      ownerDocument: env.doc, style: { clipPath: '', textOverflow: '' },
      getBoundingClientRect: () => ({ left: host.props.class === 'session-actions' ? 160 : 0, right: 200, width: host.props.class === 'session-title-track' ? 300 : 200 }),
      animate: () => { const animation = { cancelled: false, playState: 'running', cancel() { this.cancelled = true }, pause() {}, play() {} }; env.animations.push(animation); return animation },
    })
  }
  return host
}
const renderer = Vue.createRenderer<Host, Host>({
  createElement: node, createText: text => ({ ...node(), text }), createComment: () => node(),
  setText: (host, text) => { host.text = text }, setElementText: (host, text) => { host.text = text },
  patchProp: (host, key, _, value) => { host.props[key] = value },
  insert: (host, parent, anchor) => { if (host.parent) host.parent.children.splice(host.parent.children.indexOf(host), 1); host.parent = parent; const at = anchor ? parent.children.indexOf(anchor) : -1; parent.children.splice(at < 0 ? parent.children.length : at, 0, host) },
  remove: host => { if (host.parent) host.parent.children.splice(host.parent.children.indexOf(host), 1) },
  parentNode: host => host.parent, nextSibling: host => host.parent?.children[host.parent.children.indexOf(host) + 1] ?? null,
})
const text = (host: Host): string => host.text + host.children.map(text).join('')
const all = (host: Host, predicate: (host: Host) => boolean): Host[] => [...(predicate(host) ? [host] : []), ...host.children.flatMap(child => all(child, predicate))]
const session: SessionItem = { id: 'one', agent_id: 'main', title: 'A long session', binding_state: 'bound', connection_id: 'fixture', product_id: 'p', engine_session_id: 'one', group_name: null, project_path: null, pinned: 0, archived: 0, created_at: '', updated_at: '' }
function fixture(dom?: { doc: any; animations: any[] }) {
  const props = Vue.reactive({ session: { ...session }, active: false, streaming: false, pinPending: false, statusTitle: '等待输入', attention: '', time: 'now', projectLabel: '' })
  const events: string[] = []
  const app = renderer.createApp({ render: () => Vue.h(component.exports.default, { ...props, onSelect: () => events.push('select'), onPin: () => events.push('pin'), onRename: () => events.push('rename'), onArchive: () => events.push('archive') }) })
  app.component('el-icon', Vue.defineComponent({ setup: (_, { slots }) => () => Vue.h('span', { 'aria-hidden': true }, slots.default?.()) }))
  domEnvironment = dom
  const root = node(); app.mount(root)
  domEnvironment = undefined
  const buttons = () => all(root, host => host.tag === 'button')
  const action = (label: string) => buttons().find(host => host.props['aria-label'] === label)!
  return { app, root, props, events, buttons, action }
}

test('session actions expose exactly pin, rename and archive directly; clicks never select the session', () => {
  locale.setLocale('zh-CN')
  const f = fixture()
  try {
    assert.equal(f.buttons().length, 4, 'one select button and three supported actions, with no extra menu or delete action')
    for (const [label, title, event] of [['置顶会话 · A long session', '置顶会话', 'pin'], ['重命名 · A long session', '重命名', 'rename'], ['归档 · A long session', '归档', 'archive']]) {
      const button = f.action(label!)
      assert.ok(button)
      assert.equal(button.props.type, 'button')
      assert.equal(button.props.title, title)
      let stopped = false
      button.props.onClick({ stopPropagation: () => { stopped = true } })
      assert.equal(stopped, true)
      assert.equal(f.events.at(-1), event)
    }
    assert.deepEqual(f.events, ['pin', 'rename', 'archive'])
    f.buttons().find(button => !button.props['aria-label'])!.props.onClick()
    assert.deepEqual(f.events, ['pin', 'rename', 'archive', 'select'])
  } finally { f.app.unmount() }
})

test('pending pin is inert, pin state comes from its parent, and action labels switch language live', async () => {
  locale.setLocale('zh-CN')
  const f = fixture()
  try {
    const pin = f.action('置顶会话 · A long session')
    assert.equal(pin.props['aria-pressed'], false)
    pin.props.onClick({ stopPropagation() {} })
    assert.equal(f.props.session.pinned, 0, 'emitting an intent does not claim persistence succeeded')
    f.props.pinPending = true; await Vue.nextTick()
    assert.equal(pin.props.disabled, true)
    pin.props.onClick({ stopPropagation() {} })
    assert.deepEqual(f.events, ['pin'], 'pending state also guards programmatic duplicate activation')
    f.props.session.pinned = 1; f.props.pinPending = false; await Vue.nextTick()
    assert.equal(f.action('取消置顶 · A long session').props['aria-pressed'], true)
    locale.setLocale('en'); await Vue.nextTick()
    assert.equal(f.action('Unpin session · A long session').props.title, 'Unpin session')
    assert.equal(f.action('Rename · A long session').props.title, 'Rename')
    assert.equal(f.action('Archive · A long session').props.title, 'Archive')
    f.props.session.title = null; await Vue.nextTick()
    assert.ok(f.action('Archive · Untitled session'))
  } finally { f.app.unmount(); locale.setLocale('zh-CN') }
})

test('real component selection/rename watchers own the animation, not session polling; unmount cancels', async () => {
  const animations: any[] = [], listeners = new Map<string, unknown>()
  const doc = { defaultView: null, addEventListener: (key: string, value: unknown) => listeners.set(key, value), removeEventListener: (key: string) => listeners.delete(key) }
  const f = fixture({ doc, animations })
  try {
    assert.equal(animations.length, 0)
    f.props.active = true; await Vue.nextTick()
    assert.equal(animations.length, 1)
    f.props.session = { ...f.props.session, updated_at: 'new status snapshot' }
    f.props.statusTitle = 'polled'; f.props.time = 'now'; await Vue.nextTick()
    assert.equal(animations.length, 1)
    f.props.session.title = 'Renamed'; await Vue.nextTick()
    assert.equal(animations[0].cancelled, true)
    assert.equal(animations.length, 2)
    f.props.active = false; await Vue.nextTick()
    assert.equal(animations[1].cancelled, true)
    f.props.active = true; await Vue.nextTick()
    assert.equal(animations.length, 3)
  } finally { f.app.unmount() }
  assert.equal(animations[2].cancelled, true)
  assert.equal(listeners.size, 0)
})

test('the session button renders the full title without a native mouse tooltip', async () => {
  const f = fixture()
  try {
    const select = f.buttons()[0]!
    assert.equal(select.props.title, undefined)
    assert.ok(text(select).includes('A long session'))
    f.props.session.title = 'Renamed full title'; await Vue.nextTick()
    assert.equal(select.props.title, undefined)
    assert.ok(text(select).includes('Renamed full title'))
  } finally { f.app.unmount() }
})

test('project labels, waiting attention and unresolved history remain independent of session actions', async () => {
  const f = fixture()
  try {
    f.props.projectLabel = 'Pinned project'; f.props.attention = '等待输入'; f.props.active = true
    await Vue.nextTick()
    assert.ok(text(f.root).includes('Pinned project'))
    assert.ok(text(f.root).includes('等待输入'))
    assert.equal(f.buttons().find(button => button.props['aria-current'] === 'page')?.tag, 'button')
    f.props.session.binding_state = 'legacy_unresolved'; await Vue.nextTick()
    assert.ok(all(f.root, host => host.props.role === 'status').some(host => text(host) === 'legacy history'))
    assert.equal(f.buttons().length, 4, 'history notice does not add unsupported actions')
  } finally { f.app.unmount() }
})
