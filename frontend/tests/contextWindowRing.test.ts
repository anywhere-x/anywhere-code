import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRingStyle, hasContextData } from '../src/components/chat/contextWindowRing';

type Snapshot = { used: number | null; total: number; basis?: 'estimate' | 'usage'; complete?: boolean; identity?: unknown };

test('圆环样式只暴露整数量化占比，亚百分点抖动产生完全相同的样式', () => {
  const base: Snapshot = { used: 14001, total: 100000, basis: 'estimate', complete: true };
  assert.deepEqual(buildRingStyle(base), { '--ring-pct': '14' });
  // 同一整数百分点内的 token 抖动：样式逐字节相同，圆环不重绘、不抖动。
  const jittered = buildRingStyle({ ...base, used: 14048, basis: 'usage', complete: false });
  assert.deepEqual(jittered, buildRingStyle(base), '亚百分点抖动（含 basis/complete 翻转）不得改变圆环样式');
  // 9.96% 与 10.05% 都落在 10% 桶内；10.5% 才四舍五入到 11%——整数边界才允许变化。
  assert.deepEqual(buildRingStyle({ used: 9960, total: 100000 }), { '--ring-pct': '10' });
  assert.deepEqual(buildRingStyle({ used: 10049, total: 100000 }), { '--ring-pct': '10' });
  assert.deepEqual(buildRingStyle({ used: 10499, total: 100000 }), { '--ring-pct': '10' });
  assert.deepEqual(buildRingStyle({ used: 10500, total: 100000 }), { '--ring-pct': '11' });
});

test('低于 5% 的用量提升到 5% 下限，超窗占比按实际数值截断到 100', () => {
  assert.deepEqual(buildRingStyle({ used: 1, total: 100000 }), { '--ring-pct': '5' });
  assert.deepEqual(buildRingStyle({ used: 5000, total: 100000 }), { '--ring-pct': '5' });
  assert.deepEqual(buildRingStyle({ used: 9999, total: 100000 }), { '--ring-pct': '10' });
  assert.deepEqual(buildRingStyle({ used: 5499, total: 100000 }), { '--ring-pct': '5' });
  assert.deepEqual(buildRingStyle({ used: 5501, total: 100000 }), { '--ring-pct': '6' });
  assert.deepEqual(buildRingStyle({ used: 120000, total: 100000 }), { '--ring-pct': '100' });
});

test('未知用量、零用量与无效窗口都返回空样式，交由 is-empty 类画灰环', () => {
  assert.deepEqual(buildRingStyle(null), {});
  assert.deepEqual(buildRingStyle(undefined), {});
  assert.deepEqual(buildRingStyle({ used: null, total: 100000 }), {});
  assert.deepEqual(buildRingStyle({ used: 0, total: 100000 }), {});
  assert.deepEqual(buildRingStyle({ used: 5000, total: 0 }), {});
  assert.deepEqual(buildRingStyle({ used: 5000, total: -1 }), {});
});

test('hasContextData 与圆环样式的空判定一致', () => {
  assert.equal(hasContextData({ used: 5000, total: 100000 }), true);
  assert.equal(hasContextData({ used: 0, total: 100000 }), true, '真实零占用是有效数据');
  assert.equal(hasContextData({ used: null, total: 100000 }), false);
  assert.equal(hasContextData({ used: 5000, total: 0 }), false);
  assert.equal(hasContextData(null), false);
});
