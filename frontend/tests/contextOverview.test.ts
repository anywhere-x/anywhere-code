import * as testLocale from "../src/composables/useLocale";
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import * as Vue from 'vue';
import { renderToString } from '@vue/server-renderer';
import * as contextSize from '../src/utils/contextSize';
import * as permissions from '../src/utils/permissionGroup';
import * as models from '../src/utils/modelConfig';
import * as ring from '../src/components/chat/contextWindowRing';
import { projectAgent } from '../src/services/timeline/projection';
const require = createRequire(import.meta.url);
const { parse, compileScript } = require('@vue/compiler-sfc') as typeof import('@vue/compiler-sfc');
const { transformSync } = require('esbuild') as typeof import('esbuild');
const { descriptor } = parse(readFileSync(new URL('../src/components/chat/ContextOverview.vue', import.meta.url), 'utf8'));
const compiled = transformSync(compileScript(descriptor, { id: 'overview', inlineTemplate: true }).content, { loader: 'ts', format: 'cjs' });
const module = { exports: {} as { default: Vue.Component } };
const detailDistribution = Vue.shallowRef<import('../src/api').ContextTokenDistribution | null>(null);
const modules: Record<string, unknown> = {
    "../../composables/useLocale": testLocale, "../composables/useLocale": testLocale,
  vue: Vue, '../../api': { sessions: {} }, '../../utils/permissionGroup': permissions, '../../utils/modelConfig': models,
  '../../composables/useCopyFeedback': { useCopyFeedback: () => ({ isCopied: () => false }) },
  './ChatIcon.vue': Vue.defineComponent(() => () => null),
  './MountInventory.vue': Vue.defineComponent(() => () => null),
  './PermissionTable.vue': Vue.defineComponent(() => () => null),
  './contextWindowRing': ring, '../../utils/contextSize': contextSize,
  './ContextDistribution.vue': Vue.defineComponent(() => () => null),
  './ContextDistributionStatus.vue': Vue.defineComponent(() => () => null),
  '../../composables/useContextDistribution': { useContextRead: () => ({ result: Vue.computed(() => ({ token_distribution: detailDistribution.value, main_agent_id: 'main' })), loading: Vue.ref(false), error: Vue.ref('') }) },
};
new Function('require', 'module', 'exports', compiled.code)((name: string) => {
  assert.ok(name in modules, name); return modules[name];
}, module, module.exports);
async function render(agent: Record<string, unknown> | null, distribution: import('../src/api').ContextTokenDistribution | null = null) {
  detailDistribution.value = distribution;
  const app = Vue.createSSRApp(module.exports.default, {
    agent: agent ? projectAgent(agent as never) : null, loading: false, error: '', sessionId: 'example', agentId: 'main', active: true, zIndex: 2000,
  });
  app.config.globalProperties.$t = testLocale.t;
  return renderToString(app);
}

test('当前快照总览：已知窗口独立于未知用量，不捏造累计、能力和装配清单', async () => {
  const html = await render({ model: { name: 'current-model', provider: 'current-provider' }, context_usage: { used: null, window: 128000, compact_at: 100000 }, last_call: null });
  assert.match(html, /128K/i);
  assert.match(html, /用量未知/);
  assert.match(html, /current-model/);
  assert.doesNotMatch(html, /会话累计|纯文本|装配面|工具 0|技能 0|规则 0|0%/);
  const absent = await render(null);
  assert.match(absent, /窗口未知/);
  assert.doesNotMatch(absent, /0%|纯文本|会话累计/);
});

test('零用量与最近一次调用都照实展示，当前步号不充当调用次数', async () => {
  const html = await render({ step: 42, context_usage: { used: 0, window: 128000, compact_at: 100000 }, last_call: { first_token_ms: null, text_first_ms: 0, duration_ms: 0, completion_tokens: 123, tokens_per_s: null } });
  assert.match(html, /128K/i);
  assert.match(html, /0%/);
  assert.match(html, /最近一次调用/);
  assert.match(html, /123/);
  assert.match(html, /0 ms/);
  assert.match(html, /未提供/);
  assert.doesNotMatch(html, /用量未知|会话累计|模型调用.*42|纯文本|装配面/);
});

test('总览保留快照用量和占比，去掉进度条上方的估算或校准说明', async () => {
  const html = await render({ context_usage: { used: 12000, window: 100000, compact_at: 80000,
    basis: 'estimate', complete: false } }, {
    basis: 'usage', total_estimated: 99000, parts: [], unattributed_tokens: 0, complete: true,
  });
  assert.match(html, /12K/);
  assert.match(html, /12%/);
  assert.doesNotMatch(html, /99K|99%/);
  assert.doesNotMatch(html, /估算用量|按模型用量校准/);
  assert.doesNotMatch(html.replace(/<[^>]*>/g, ''), /未知|无法单独计量/);
  const calibrated = await render({ context_usage: { used: 12000, window: 100000,
    compact_at: 80000, basis: 'usage', complete: true } });
  assert.match(calibrated, /12K/);
  assert.match(calibrated, /12%/);
  assert.doesNotMatch(calibrated, /估算用量|按模型用量校准/);
  assert.doesNotMatch(calibrated, /无法单独计量/);
});

test('超过窗口的占比保留实际数值，不伪装成正好满窗', async () => {
  const html = await render({ context_usage: { used: 120000, window: 100000, compact_at: 80000 } });
  assert.match(html, /120%/);
});

test('总览只读取已生效的配置，排队中的模型、工作区和权限不能混入当前挂载', async () => {
  const html = await render({
    model: { name: 'active-model' },
    permission: { preset: 'readonly', presence: 'attended', attitude: 'cautious' },
    workspace: { id: 'first', cwd: '/project/src', list: [{ id: 'first', root_uri: 'file://local/project', cwd_uri: 'file://local/project/src' }] },
    pending_config: { request_id: 'future', model: { name: 'queued-model' },
      workspace: { id: 'pending', cwd: '/future' }, permission: { preset: 'full_access', presence: 'attended', attitude: 'proceed' } },
  });
  assert.match(html, /active-model/);
  assert.match(html, /\/project<\/code>/);
  assert.match(html, /只读/);
  assert.doesNotMatch(html, /queued-model|future|完全访问/);
});

test('缺失输出 usage 保留未知，真实零输出仍显示零', async () => {
  const snapshot = { context_usage: { used: 12000, window: 100000, compact_at: 80000 },
    last_call: { completion_tokens: null, tokens_per_s: null } };
  const unknown = (await render(snapshot)).replace(/<[^>]*>/g, ' ');
  assert.match(unknown, /输出 token\s+未提供/);
  const zero = (await render({ ...snapshot, last_call: { completion_tokens: 0, tokens_per_s: 0 } })).replace(/<[^>]*>/g, ' ');
  assert.match(zero, /输出 token\s+0/);
});
