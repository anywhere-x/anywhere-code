import * as testLocale from "../src/composables/useLocale";
import assert from 'node:assert/strict'
import test from 'node:test'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import * as Vue from 'vue'
import { renderToString } from '@vue/server-renderer'
import type { AgentPermission } from '@anywhere-x/engine-sdk'
import { projectAgent } from '../src/services/timeline/projection'
import * as permissionGroup from '../src/utils/permissionGroup'

const require = createRequire(import.meta.url)
const { parse, compileScript } = require('@vue/compiler-sfc') as typeof import('@vue/compiler-sfc')
const { transformSync } = require('esbuild') as typeof import('esbuild')
const icon = (name: string) => Vue.defineComponent({ setup: () => () => Vue.h('span', { 'data-icon': name }) })
const modules: Record<string, unknown> = {
  "../../composables/useLocale": testLocale,
  vue: Vue,
  './composerFooter.css': {},
  '../../icons/element': { Lock: icon('lock'), Warning: icon('warning') },
  './ChatIcon.vue': Vue.defineComponent({ props: ['name'], setup: (props) => () => Vue.h('span', { 'data-icon': props.name }) }),
  '../../assets/icons/ui/product-model.svg?raw': '',
  '../../utils/permissionGroup': permissionGroup,
  './ContextWindowRing.vue': Vue.defineComponent({ setup: () => () => null }),
}
function compileComponent(path: string): Vue.Component {
  const { descriptor } = parse(readFileSync(new URL(path, import.meta.url), 'utf8'))
  const compiled = transformSync(compileScript(descriptor, { id: path, inlineTemplate: true }).content, { loader: 'ts', format: 'cjs' })
  const module = { exports: {} as { default: Vue.Component } }
  new Function('require', 'module', 'exports', compiled.code)((name: string) => {
    if (!(name in modules)) throw new Error(`Unexpected module: ${name}`)
    return modules[name]
  }, module, module.exports)
  return module.exports.default
}
const statusBar = compileComponent('../src/components/chat/SubagentStatusBar.vue')

async function render(permission: AgentPermission, extraProps: Record<string, unknown> = {}) {
  const projected = projectAgent({ permission } as never)!.permission
  const app = Vue.createSSRApp(statusBar, { contextWindow: null, permission: projected, ...extraProps })
  app.component('el-icon', Vue.defineComponent({ setup: (_, { slots }) => () => Vue.h('i', slots.default?.()) }))
  app.config.globalProperties.$t = testLocale.t;
  return renderToString(app)
}

test('系统权限状态栏随语言切换，显式自定义名称保持原文', async () => {
  try {
    permissionGroup.injectPresetCatalog([{ name: 'readonly', label: '后端只读', description: '后端说明', tags: [] }]);
    testLocale.setLocale('en');
    assert.ok((await render({ preset: 'readonly', presence: 'attended', attitude: 'cautious' })).includes('Read-only'));
    assert.ok((await render({ preset: 'workspace_default', name: 'ai_review', presence: 'attended', attitude: 'ai_review' })).includes('AI approval'));
    assert.ok((await render({ preset: 'readonly', name: '自定义中文名称', presence: 'attended', attitude: 'cautious' })).includes('自定义中文名称'));
    testLocale.setLocale('zh-CN');
    assert.ok((await render({ preset: 'workspace_default', name: 'ai_review', presence: 'attended', attitude: 'ai_review' })).includes('AI审批'));
  } finally {
    permissionGroup.injectPresetCatalog([]);
    testLocale.setLocale('zh-CN');
  }
});

test('PM-28 真实状态栏显示产品name，名称和引用不推导权限图标', async () => {
  for (const name of ['产品阅读模式', 'full_access', 'readonly']) {
    const html = await render({ preset: 'readonly', name, presence: 'attended', attitude: 'cautious' })
    assert.ok(html.includes(name))
    assert.ok(html.includes('data-icon="lock"'))
    assert.ok(!html.includes('is-full-disk'))
    assert.ok(html.includes('处置：cautious'))
  }
  const unnamed = await render({ preset: 'readonly', name: null, presence: 'attended', attitude: 'cautious' })
  assert.ok(unnamed.includes('只读'))
  const custom = await render({ preset: null, name: '产品自组权限', presence: 'unattended', attitude: 'proceed' })
  assert.ok(custom.includes('产品自组权限'))
  assert.ok(custom.includes('data-icon="warning"'))
})

test('子代理状态栏保留权限、模型与停止，移除调用读数、旧目录和 Git 入口', async () => {
  const html = await render({ preset: 'workspace_default', name: '实际子权限', presence: 'attended', attitude: 'cautious' }, {
    modelName: 'child-model', thinkingLabel: 'high', stoppable: true,
  })
  assert.ok(html.includes('role="note"'))
  assert.ok(html.includes('aria-label="实际子权限"'))
  assert.ok(html.includes('data-icon="lock"'))
  assert.ok(html.includes('aria-label="child-model"'))
  assert.ok(html.includes('>high</span>'))
  assert.ok(html.includes(`aria-label="${testLocale.t('chat.subagent.stopAgent')}"`))
  assert.doesNotMatch(html, /tok\/s|缓存命中|data-icon="(?:product_speed|chart_pie)"/)
  assert.ok(!html.includes(testLocale.t('chat.workspaceUnknown')))
  assert.doesNotMatch(html, /device-workspace-bar|git-chip/)
  assert.ok(!html.includes('aria-haspopup'))
  assert.ok(!html.includes('<input') && !html.includes('<select'))
})

test('子代理继承来源只取派遣政策，有效AI审核不依赖继承的显示名', async () => {
  const permission: AgentPermission = { preset: 'workspace_default', name: null, presence: 'attended', attitude: 'ai_review' }
  const inherited = await render(permission, { permissionPolicy: 'inherit' })
  assert.ok(inherited.includes('aria-label="继承权限"'))
  assert.ok(inherited.includes('data-icon="agent"'))
  assert.ok(inherited.includes('当前有效权限：AI审批'))
  assert.ok(inherited.includes('处置：ai_review'))
  for (const permissionPolicy of [null, 'custom']) {
    const html = await render(permission, { permissionPolicy })
    assert.ok(!html.includes('aria-label="继承权限"'), 'legacy/custom provenance cannot be guessed from the effective preset')
    assert.ok(html.includes('data-icon="agent"'), 'effective attitude remains the authority for the AI identity colour/icon')
    assert.ok(html.includes('aria-label="AI审批"'), 'effective AI approval must not fall back to the default preset label')
    assert.ok(html.includes('权限预设：workspace_default'), 'the actual preset remains visible in the tooltip')
  }
  testLocale.setLocale('en')
  try {
    assert.ok((await render(permission, { permissionPolicy: 'inherit' })).includes('aria-label="Inherited permissions"'))
  } finally { testLocale.setLocale('zh-CN') }
})

test('同一子代理续发后的权限快照依次回显当前有效模式，不沿用首次AI身份', async () => {
  // These public snapshot shapes follow the real Dispatch→Send SDK docs regression.
  // Source remains inherited while the effective parent permission changes with each send.
  const snapshots = [
    { preset: null, name: null, presence: 'unattended', attitude: 'ai_review' },
    { preset: 'full_access', name: null, presence: 'attended', attitude: 'proceed' },
    { preset: null, name: null, presence: 'unattended', attitude: 'ai_review' },
    { preset: 'readonly', name: null, presence: 'attended', attitude: 'cautious' },
  ] as AgentPermission[]
  for (const permission of snapshots) {
    const html = await render(permission, { permissionPolicy: 'inherit' })
    assert.ok(html.includes('aria-label="继承权限"'))
    assert.ok(html.includes(`处置：${permission.attitude}`))
    assert.equal(html.includes('data-icon="agent"'), permission.attitude === 'ai_review')
    assert.equal(html.includes('data-icon="warning"'), permission.attitude === 'proceed')
    assert.equal(html.includes('data-icon="lock"'), permission.attitude === 'cautious')
    assert.equal(html.includes('当前有效权限：AI审批'), permission.attitude === 'ai_review')
  }
})

test('子代理AI审批使用与主权限相同的代理身份展示，未知名称不冒充AI审批', async () => {
  const ai = await render({ preset: 'workspace_default', name: 'ai_review', presence: 'attended', attitude: 'ai_review' })
  assert.ok(ai.includes('data-icon="agent"'))
  const custom = await render({ preset: null, name: 'ai_review', presence: 'attended', attitude: 'cautious' })
  assert.ok(custom.includes('data-icon="lock"'))
  assert.ok(!custom.includes('data-icon="agent"'))
})
