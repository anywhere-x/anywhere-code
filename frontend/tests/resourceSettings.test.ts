import assert from "node:assert/strict";
import test from "node:test";

import {
  applyResourceToggle,
} from "../src/views/resourceSettings";

test("MCP、Skill、Rule 开关原样提交 canonical state_key 并重新加载", async () => {
  const calls: Array<[string, boolean]> = [];
  let reloads = 0;
  const submit = async (key: string, enabled: boolean) => {
    calls.push([key, enabled]);
  };
  const reload = async () => {
    reloads += 1;
  };

  await applyResourceToggle("discovered:cursor/mcp", false, submit, reload);
  await applyResourceToggle("discovered:agents/skill", true, submit, reload);
  await applyResourceToggle("product/rule", false, submit, reload);

  assert.deepEqual(calls, [
    ["discovered:cursor/mcp", false],
    ["discovered:agents/skill", true],
    ["product/rule", false],
  ]);
  assert.equal(reloads, 3);
});
