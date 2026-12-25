import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import * as Vue from 'vue';
import { renderToString } from '@vue/server-renderer';
import * as locale from '../src/composables/useLocale';
import * as detail from '../src/components/chat/contextDetailView';
import * as ring from '../src/components/chat/contextWindowRing';
import type { ContextTokenDistribution } from '../src/api';

const require = createRequire(import.meta.url);
const { parse, compileScript } = require('@vue/compiler-sfc') as typeof import('@vue/compiler-sfc');
const { transformSync } = require('esbuild') as typeof import('esbuild');
const modules: Record<string, unknown> = {
  vue: Vue, './contextDetailView': detail, './contextWindowRing': ring,
  '../../composables/useLocale': locale,
  '../../icons/element': { Loading: Vue.defineComponent(() => () => Vue.h('svg', { 'aria-hidden': true })) },
};
function component(name: string): Vue.Component {
  const { descriptor } = parse(readFileSync(new URL(`../src/components/chat/${name}.vue`, import.meta.url), 'utf8'));
  const compiled = transformSync(compileScript(descriptor, { id: name, inlineTemplate: true }).content, { loader: 'ts', format: 'cjs' });
  const module = { exports: {} as { default: Vue.Component } };
  new Function('require', 'module', 'exports', compiled.code)((name: string) => {
    assert.ok(name in modules, name); return modules[name];
  }, module, module.exports);
  return module.exports.default;
}
const Distribution = component('ContextDistribution');
const Status = component('ContextDistributionStatus');
const distribution: ContextTokenDistribution = { basis: 'usage', total_estimated: 100,
  parts: [{ kind: 'system_prompt', tokens_estimated: 40 }, { kind: 'context', tokens_estimated: 60 }],
  unattributed_tokens: 0, complete: true };
async function render(value: ContextTokenDistribution | null, loading = false, error = '') {
  const app = Vue.createSSRApp(Distribution, { distribution: value, loading, error });
  app.config.globalProperties.$t = locale.t;
  return renderToString(app);
}
const visibleText = (html: string) => html.replace(/<[^>]*>/g, '');

test('首次加载由标题图标表示，分布不插入加载文字或伪造分项', async () => {
  const html = await render(null, true);
  assert.match(html, /aria-busy="true"/);
  assert.doesNotMatch(html, /正在读取分布|系统提示词|分布暂不可用|显示上次读取结果/);
  const status = await renderToString(Vue.createSSRApp(Status, { loading: true, refreshing: false }));
  assert.match(status, /role="status"/);
  assert.match(status, /aria-label="正在读取分布…"/);
  assert.equal(visibleText(status), '', '状态说明仅供辅助技术和悬停读取');
});

test('后台刷新只切换标题图标，保留已发布分项和完全相同的可见正文', async () => {
  const html = await render(distribution, true);
  assert.match(html, /aria-busy="true"/);
  assert.match(html, /系统提示词/);
  assert.match(html, /40%/);
  assert.match(html, /60%/);
  assert.equal(visibleText(html), visibleText(await render(distribution)));
  const status = await renderToString(Vue.createSSRApp(Status, { loading: true, refreshing: true }));
  assert.match(status, /aria-label="正在刷新分布，显示上次读取结果…"/);
  assert.equal(visibleText(status), '');
  const idle = await renderToString(Vue.createSSRApp(Status, { loading: false, refreshing: true }));
  assert.doesNotMatch(idle, /role="status"|aria-label|<svg/);
});

test('未分类占用合入其他上下文行与分布条，合计覆盖同一响应总量', async () => {
  const html = await render({ ...distribution, parts: [
    { kind: 'system_prompt', tokens_estimated: 40 }, { kind: 'context', tokens_estimated: 30 },
  ], unattributed_tokens: 30, complete: false });
  assert.match(visibleText(html), /其他上下文.*≈ 60.*60%/);
  assert.match(html, /class="context" style="width:60%/);
  assert.doesNotMatch(visibleText(html), /未知|未分类|无法单独计量/);
  assert.match(html, /aria-description="分项按可计量内容估算，部分内容无法单独计量或归类。"/);
});

test('完整性标记不凭空新增占用，已有分项合计100%时不额外显示未知行', async () => {
  const html = await render({ ...distribution, complete: false });
  assert.equal(visibleText(html), visibleText(await render(distribution)));
  assert.match(visibleText(html), /其他上下文.*60%/);
  assert.doesNotMatch(visibleText(html), /未知|未分类/);
});

test('刷新失败保留上次分项并显式提示错误', async () => {
  const html = await render(distribution, false, '分布读取失败');
  assert.match(html, /分布读取失败/);
  assert.match(html, /系统提示词/);
  assert.match(html, /40%/);
});

test('身份切换清空分布后只显示新身份的错误，空响应明确显示不可用', async () => {
  const html = await render(null, false, '分布读取失败');
  assert.match(html, /分布读取失败/);
  assert.doesNotMatch(html, /系统提示词|40%/);
  assert.match(await render(null), /分布暂不可用/);
});

test('英文保留相同的其他上下文与标题加载语义', async () => {
  locale.setLocale('en');
  try {
    assert.match(visibleText(await render(distribution)), /Other context/);
    const status = await renderToString(Vue.createSSRApp(Status, { loading: true, refreshing: false }));
    assert.match(status, /aria-label="Reading the distribution…"/);
    assert.equal(visibleText(status), '');
  } finally { locale.setLocale('zh-CN'); }
});
