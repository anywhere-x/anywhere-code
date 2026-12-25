import assert from "node:assert/strict";
import test from "node:test";
import {
  shouldMountDockPanel,
  shouldMountSplitPane,
} from "../src/composables/stableMountPolicy.ts";

test("SideDock 只常驻显式 browser 面板", () => {
  const stable = ["browser"];
  assert.equal(shouldMountDockPanel("browser", "files", stable, false), true);
  assert.equal(shouldMountDockPanel("files", "browser", stable, false), false);
  assert.equal(shouldMountDockPanel("files", "files", stable, true), false);
});

test("SplitPane 只停驻显式 workspace，普通折叠 pane 仍卸载", () => {
  assert.equal(shouldMountSplitPane("workspace", true, ["workspace"]), true);
  assert.equal(shouldMountSplitPane("terminal", true, ["workspace"]), false);
  assert.equal(shouldMountSplitPane("terminal", false, ["workspace"]), true);
});
