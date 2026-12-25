import assert from "node:assert/strict";
import test from "node:test";

import {
  DIVIDER_WIDTH,
  applyDrag,
  clampAllSizes,
  desiredSizes,
  resolveSize,
  resetDividerDefaults,
  type PaneConfig,
} from "../src/components/common/splitPaneSize.ts";

test("resolveSize: number / percent / pct+px", () => {
  assert.equal(resolveSize(360, 1000), 360);
  assert.equal(resolveSize("50%", 1000), 500);
  assert.equal(resolveSize({ pct: 50, px: -40 }, 1000), 460);
  assert.equal(resolveSize({ px: 120 }, 1000), 120);
  assert.equal(resolveSize(undefined, 1000, 10), 10);
});

test("desiredSizes: defaults and stored map", () => {
  const panes: PaneConfig[] = [
    { id: "chat", flex: true, min: 350 },
    { id: "workspace", default: 360, min: 240 },
  ];
  const sizes = desiredSizes(panes, 1200, null);
  assert.equal(sizes.workspace, 360);
  assert.equal(sizes.chat, undefined);

  const fromStore = desiredSizes(panes, 1200, { workspace: 500 });
  assert.equal(fromStore.workspace, 500);
});

test("chat layout: workspace can grow until chat hits min 350", () => {
  const panes: PaneConfig[] = [
    { id: "chat", flex: true, min: 350 },
    { id: "workspace", default: 360, min: 240 },
  ];
  const containerW = 1000;
  const dividers = DIVIDER_WIDTH;
  // grow workspace (drag divider left→right shrinks left/flex): delta negative for left
  // divider between chat(0) and workspace(1): delta>0 grows chat, delta<0 grows workspace
  let sizes = clampAllSizes(panes, desiredSizes(panes, containerW, { workspace: 360 }), containerW);
  sizes = applyDrag(panes, sizes, containerW, [], 0, -(containerW - 350 - dividers - 360));
  // workspace should be ~ container - 350 - divider
  assert.equal(sizes.workspace, containerW - 350 - dividers);
  // further grow blocked
  const blocked = applyDrag(panes, sizes, containerW, [], 0, -100);
  assert.equal(blocked.workspace, containerW - 350 - dividers);
});

test("file browser: tree clamped to max 480", () => {
  const panes: PaneConfig[] = [
    { id: "tree", default: 200, min: 140, max: 480 },
    { id: "editor", flex: true },
  ];
  const sizes = clampAllSizes(panes, desiredSizes(panes, 2000, { tree: 900 }), 2000);
  assert.equal(sizes.tree, 480);

  const afterDrag = applyDrag(panes, { tree: 400 }, 2000, [], 0, 200);
  assert.equal(afterDrag.tree, 480);
});

test("clampAllSizes shrinks sized panes when container too narrow", () => {
  const panes: PaneConfig[] = [
    { id: "chat", flex: true, min: 350 },
    { id: "workspace", default: 360, min: 240 },
  ];
  // 500 总宽：350 + 360 + 5 = 715 → deficit 215，workspace 只能收到 min 240
  const sizes = clampAllSizes(panes, { workspace: 360 }, 500, []);
  assert.equal(sizes.workspace, 240);
});

test("resetDividerDefaults restores adjacent non-flex default", () => {
  const panes: PaneConfig[] = [
    { id: "tree", default: 200, min: 140, max: 480 },
    { id: "editor", flex: true },
  ];
  const sizes = resetDividerDefaults(panes, { tree: 400 }, 1200, [], 0);
  assert.equal(sizes.tree, 200);
});

test("percent max: workspace max 50% of container", () => {
  const panes: PaneConfig[] = [
    { id: "chat", flex: true, min: 100 },
    { id: "workspace", default: 200, min: 100, max: "50%" },
  ];
  const sizes = applyDrag(panes, { workspace: 200 }, 800, [], 0, -500);
  assert.equal(sizes.workspace, 400);
});

test("停泊窄容器不摧毁持久宽度", () => {
  const panes: PaneConfig[] = [
    { id: "tree", default: 200, min: 140, max: 350 },
    { id: "editor", flex: true },
  ];
  // 契约：期望宽度（desiredSizes）只做 per-pane min/max，不随容器收缩；
  // 渲染宽度按当前容器派生——停泊时 140（不可见），展开后自动回到 234。
  const desired = desiredSizes(panes, 1440, { tree: 234 });
  assert.equal(desired.tree, 234);
  assert.equal(clampAllSizes(panes, desired, 1, []).tree, 140);
  assert.equal(clampAllSizes(panes, desired, 1103, []).tree, 234);
});
