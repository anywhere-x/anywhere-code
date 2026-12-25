import * as testLocale from "../src/composables/useLocale";
import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import * as Vue from 'vue';
import { renderToString } from '@vue/server-renderer';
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
  vue: Vue, '../../icons/element': { CircleCloseFilled: Vue.defineComponent(() => () => null) },
  './contextWindowRing': ring,
  './ContextDistribution.vue': Vue.defineComponent(() => () => null),
  './ContextDistributionStatus.vue': Vue.defineComponent(() => () => null),
  '../../composables/useContextDistribution': { useContextDistribution: () => ({ distribution: detailDistribution, loading: Vue.ref(false), error: Vue.ref('') }) },
};
new Function('require', 'module', 'exports', compiled.code)((name: string) => {
  assert.ok(name in modules, name); return modules[name];
}, module, module.exports);
async function render(agent: Record<string, unknown> | null, distribution: import('../src/api').ContextTokenDistribution | null = null) {
  detailDistribution.value = distribution;
  const app = Vue.createSSRApp(module.exports.default, {
    agent: agent ? projectAgent(agent as never) : null, loading: false, error: '',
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

test('详情响应不能覆盖总览快照用量，来源和完整性由引擎声明', async () => {
  const html = await render({ context_usage: { used: 12000, window: 100000, compact_at: 80000,
    basis: 'estimate', complete: false } }, {
    basis: 'usage', total_estimated: 99000, parts: [], unattributed_tokens: 0, complete: true,
  });
  assert.match(html, /12K/);
  assert.match(html, /12%/);
  assert.doesNotMatch(html, /99K|99%/);
  assert.match(html, /估算用量/);
  assert.match(html, /title="分项按可计量内容估算，部分内容无法单独计量或归类。"/);
  assert.doesNotMatch(html.replace(/<[^>]*>/g, ''), /未知|无法单独计量/);
  const calibrated = await render({ context_usage: { used: 12000, window: 100000,
    compact_at: 80000, basis: 'usage', complete: true } });
  assert.match(calibrated, /按模型用量校准，含新增内容估算/);
  assert.doesNotMatch(calibrated, /无法单独计量/);
});

test('超过窗口的占比保留实际数值，不伪装成正好满窗', async () => {
  const html = await render({ context_usage: { used: 120000, window: 100000, compact_at: 80000 } });
  assert.match(html, /120%/);
});

test('缺失输出 usage 保留未知，真实零输出仍显示零', async () => {
  const snapshot = { context_usage: { used: 12000, window: 100000, compact_at: 80000 },
    last_call: { completion_tokens: null, tokens_per_s: null } };
  const unknown = (await render(snapshot)).replace(/<[^>]*>/g, ' ');
  assert.match(unknown, /输出 token\s+未提供/);
  const zero = (await render({ ...snapshot, last_call: { completion_tokens: 0, tokens_per_s: 0 } })).replace(/<[^>]*>/g, ' ');
  assert.match(zero, /输出 token\s+0/);
});
