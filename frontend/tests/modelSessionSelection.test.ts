import assert from "node:assert/strict";
import test from "node:test";
import { effectScope } from "vue";
import { useModelSelection } from "../src/composables/useModelSelection";
import { modelsCache } from "../src/caches/resources";

test("入队确认可分别释放模型和思考标记，保留另一字段的新手选", () => {
  const scope = effectScope();
  try {
    scope.run(() => {
      const selection = useModelSelection({ store: {} as never });
      selection.handleModelSwitch("queued-model");
      selection.handleThinkingChange("high");
      selection.confirmRuntimeBinding({ model: true, thinking: false });
      assert.equal(selection.isModelTouched(), false);
      assert.equal(selection.isThinkingTouched(), true);
      selection.handleModelSwitch("new-unsent-model");
      selection.confirmRuntimeBinding({ model: false, thinking: true });
      assert.equal(selection.isModelTouched(), true);
      assert.equal(selection.isThinkingTouched(), false);
      selection.restoreRuntimeModel({ id: "old-model", name: "old", provider: "fixture" });
      assert.equal(selection.selectedModelId.value, "new-unsent-model");
    });
  } finally { scope.stop(); }
});

test("会话切换清空模型意图，新会话仅从自己的引擎声明恢复", () => {
  const previous = modelsCache.items.value;
  const scope = effectScope();
  modelsCache.set([
    { id: "A", model: "first", provider_type: "openai", api_format: "chat", created_at: "" },
    { id: "B", model: "second", provider_type: "anthropic", api_format: "chat", created_at: "" },
  ]);
  try {
    scope.run(() => {
      const selection = useModelSelection({ store: { appliedModelId: "A" } as never });
      selection.restoreRuntimeModel({ id: "A", name: "first", provider: "openai-chat" });
      assert.equal(selection.selectedModelId.value, "A");
      selection.handleModelSwitch("B");
      selection.restoreRuntimeModel({ id: "A", name: "first", provider: "openai-chat" });
      assert.equal(selection.selectedModelId.value, "B", "未确认手选不被旧快照覆盖");
      selection.resetForSessionSwitch();
      assert.equal(selection.selectedModelId.value, "");
      assert.equal(selection.currentModelName.value, "");
      selection.restoreRuntimeModel({ id: "B", name: "second", provider: "anthropic-messages" });
      assert.equal(selection.selectedModelId.value, "B", "旧会话回执不能取代新会话声明");
      selection.restoreRuntimeModel(null);
      assert.equal(selection.selectedModelId.value, "", "缺失身份不能沿用旧模型");
    });
  } finally { scope.stop(); modelsCache.set(previous); }
});

test("同名同协议记录按产品身份回显，缺失身份不反查，删除项保留原身份", () => {
  const previous = modelsCache.items.value;
  const scope = effectScope();
  modelsCache.set([
    { id: "A", model: "same", provider_type: "openai", api_format: "responses", created_at: "" },
    { id: "B", model: "same", provider_type: "openai", api_format: "responses", created_at: "" },
  ]);
  try {
    scope.run(() => {
      const selection = useModelSelection({ store: { appliedModelId: "A" } as never });
      selection.restoreRuntimeModel({ id: "B", name: "same", provider: "openai-responses" });
      assert.equal(selection.selectedModelId.value, "B");
      selection.restoreRuntimeModel({ id: null, name: "same", provider: "openai-responses" });
      assert.equal(selection.selectedModelId.value, "", "无身份不反查、不借用内存回执");
      selection.restoreRuntimeModel({ id: "deleted", name: "same", provider: "openai-responses" });
      assert.equal(selection.selectedModelId.value, "deleted");
      selection.restoreRuntimeModel({ id: "", name: "same", provider: "openai-responses" });
      assert.equal(selection.selectedModelId.value, "");
    });
  } finally { scope.stop(); modelsCache.set(previous); }
});


test("权限无声明时保持未选择，首页显式偏好与会话恢复分别处理", () => {
  const scope = effectScope();
  try {
    scope.run(() => {
      const selection = useModelSelection({ store: {} as never });
      assert.equal(selection.permissionMode.value, "");
      selection.permissionMode.value = "readonly";
      selection.resetForSessionSwitch();
      assert.equal(selection.permissionMode.value, "", "切换会话不能补默认预设或继承上一会话选择");
      const home = useModelSelection({ store: {} as never, defaults: { permission: "workspace_default" } });
      assert.equal(home.permissionMode.value, "workspace_default", "首页明确偏好保留");
    });
  } finally { scope.stop(); }
});


test("三种协议统一按产品身份回显，刷新后不依赖内存回执", () => {
  const previous = modelsCache.items.value;
  const scope = effectScope();
  modelsCache.set([
    { id: "chat", model: "same", provider_type: "openai", api_format: "chat", created_at: "" },
    { id: "responses", model: "same", provider_type: "openai", api_format: "responses", created_at: "" },
    { id: "anthropic", model: "same", provider_type: "anthropic", api_format: "chat", created_at: "" },
  ]);
  try {
    scope.run(() => {
      const selection = useModelSelection({ store: { appliedModelId: "" } as never });
      for (const [provider, id] of [["openai-chat", "chat"], ["openai-responses", "responses"], ["anthropic-messages", "anthropic"]]) {
        selection.resetForSessionSwitch();
        selection.restoreRuntimeModel({ id, name: "same", provider });
        assert.equal(selection.selectedModelId.value, id);
        assert.equal(selection.currentModelName.value, "same");
      }
      selection.restoreRuntimeModel({ id: null, name: "same", provider: "unknown" });
      assert.equal(selection.selectedModelId.value, "", "未知协议不冒充合法目录项");
    });
  } finally { scope.stop(); modelsCache.set(previous); }
});
