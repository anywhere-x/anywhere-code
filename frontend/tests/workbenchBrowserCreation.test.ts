import assert from "node:assert/strict";
import test from "node:test";
import { openWorkbenchPanel, type WorkbenchState } from "../src/composables/workbenchPanels.ts";

test("新浏览器的 Main 投影先到时，来源 New tab 的自定义名仍被继承", () => {
  const initial: WorkbenchState = { panels: [{ id: "new", kind: "new", customTitle: "调研" }], activeId: "new" };
  const browser = { kind: "browser" as const, tabId: "tab", guestId: "guest" };
  const projected = openWorkbenchPanel(initial, browser, "projected", { activate: false });
  const converted = openWorkbenchPanel(projected, browser, "unused", { replaceId: "new" });
  assert.equal(converted.activeId, "projected");
  assert.deepEqual(converted.panels.map(panel => [panel.id, panel.kind, panel.customTitle]), [["projected", "browser", "调研"]]);
  const direct = openWorkbenchPanel(initial, browser, "unused", { replaceId: "new" });
  assert.equal(direct.panels[0]?.customTitle, "调研");
});

test("复用已有浏览器的自定义名和单例名称不会被来源 New tab 覆盖", () => {
  const initial: WorkbenchState = { panels: [
    { id: "browser", kind: "browser", tabId: "tab", guestId: "guest", customTitle: "既有网页" },
    { id: "agents", kind: "subagents" },
    { id: "new", kind: "new", customTitle: "调研" },
  ], activeId: "new" };
  const browser = openWorkbenchPanel(initial, { kind: "browser", tabId: "tab", guestId: "guest" }, "unused", { replaceId: "new" });
  assert.equal(browser.panels.find(panel => panel.id === "browser")?.customTitle, "既有网页");
  const agents = openWorkbenchPanel(initial, { kind: "subagents" }, "unused", { replaceId: "new" });
  assert.equal(agents.activeId, "agents");
  assert.equal(agents.panels.find(panel => panel.id === "agents")?.customTitle, undefined);
});
