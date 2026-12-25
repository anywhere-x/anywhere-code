import assert from "node:assert/strict";
import test from "node:test";
import { loadPersistedSelection, savePersistedSelection } from "../src/utils/persistedSelection";

test("当前选择项按canonical键读写，读取不转换或回写值", () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const values = new Map<string, string>();
  let writes = 0;
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => { writes++; values.set(key, value); },
    removeItem: (key: string) => values.delete(key),
  } });
  try {
    // Projects are remembered separately by projectMemory, scoped to the engine.
    const current = { modelId: "chosen-model", thinking: "high", permission: "workspace_default", deviceId: "device-current" };
    savePersistedSelection(current);
    assert.deepEqual(loadPersistedSelection(), current);
    assert.equal(writes, 4);
    assert.deepEqual(values, new Map([
      ["anywhere.selection.modelId", current.modelId],
      ["anywhere.selection.thinking", current.thinking],
      ["anywhere.selection.permission", current.permission],
      ["anywhere.selection.deviceId", current.deviceId],
    ]));
    values.set("anywhere.selection.permission", "unrecognized-value");
    assert.deepEqual(loadPersistedSelection(), { ...current, permission: "unrecognized-value" });
    assert.equal(writes, 4);
  } finally {
    if (original) Object.defineProperty(globalThis, "localStorage", original);
    else delete (globalThis as Record<string, unknown>).localStorage;
  }
});
