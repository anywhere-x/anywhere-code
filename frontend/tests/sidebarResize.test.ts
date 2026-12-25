import assert from 'node:assert/strict';
import test from 'node:test';
import { sidebarIsOpen, sidebarResizeResult } from '../src/utils/sidebarResize';

test('dragging below the collapse threshold preserves a usable expanded width', () => {
  assert.deepEqual(sidebarResizeResult(179), { collapsed: true, width: 220 });
  assert.deepEqual(sidebarResizeResult(180), { collapsed: false, width: 220 });
  assert.deepEqual(sidebarResizeResult(219), { collapsed: false, width: 220 });
  assert.deepEqual(sidebarResizeResult(330.6), { collapsed: false, width: 331 });
  assert.deepEqual(sidebarResizeResult(800), { collapsed: false, width: 420 });
  assert.deepEqual(sidebarResizeResult(Number.NaN), { collapsed: false, width: 280 });
});

test('narrow window collapse never changes the manual expanded or collapsed preference', () => {
  for (const manuallyCollapsed of [false, true]) {
    assert.equal(sidebarIsOpen(manuallyCollapsed, 759), false);
    assert.equal(sidebarIsOpen(manuallyCollapsed, 760), !manuallyCollapsed);
    assert.equal(sidebarIsOpen(manuallyCollapsed, 1200), !manuallyCollapsed);
    assert.equal(sidebarIsOpen(manuallyCollapsed, 500), false);
    assert.equal(sidebarIsOpen(manuallyCollapsed, 1200), !manuallyCollapsed);
  }
});
