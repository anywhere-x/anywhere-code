import assert from "node:assert/strict";
import test from "node:test";
import { effectScope, ref } from "vue";
import { ElMessage } from "element-plus/es/components/index.mjs";
import { files, skillsApi, type SkillCandidateItem } from "../src/api";
import { useSkillReferencePreview } from "../src/composables/useSkillReferencePreview";
import { skillPreviewTarget } from "../src/components/common/resourcePreview";
import { ensureEngineDirectory, leaveEngineSession } from "../src/services/engineSelection";
import { adoptUserScope, clearUserScope } from "../src/utils/userScope";
import { createEngineConnectionFixture } from "./fixtures/engineContext.mjs";
import type { ReferenceContext } from "../src/composables/referenceContext";
import { setLocale } from "../src/composables/useLocale";

const candidate: SkillCandidateItem = {
  name: "friendly", description: "Description", scope: "project", source: "discovered",
  discovered_from: "Project", location: { deviceId: "remote", path: "/actual/unrelated-folder" }, editable: false,
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function fixture() {
  const original = skillsApi.listForProject;
  const originalWarning = ElMessage.warning, originalError = ElMessage.error;
  const messages: string[] = [];
  const notify = ((message: unknown) => { messages.push(String(message)); return { close() {} }; }) as typeof ElMessage.warning;
  ElMessage.warning = notify;
  ElMessage.error = notify;
  const requests: Array<{
    path: string; deviceId: string | undefined; signal: AbortSignal | undefined;
    task: ReturnType<typeof deferred<{ items: SkillCandidateItem[] }>>;
  }> = [];
  skillsApi.listForProject = (path, deviceId, signal) => {
    const task = deferred<{ items: SkillCandidateItem[] }>();
    requests.push({ path, deviceId, signal, task });
    return task.promise;
  };
  const context = ref<ReferenceContext | undefined>({ deviceId: "remote", workspace: "/workspace" });
  const scope = effectScope();
  const preview = scope.run(() => useSkillReferencePreview(() => context.value))!;
  return { context, requests, preview, messages, dispose() {
    scope.stop(); skillsApi.listForProject = original;
    ElMessage.warning = originalWarning; ElMessage.error = originalError;
  } };
}

test("所有技能预览只读，真实 location 决定目录", () => {
  assert.deepEqual(skillPreviewTarget(candidate), {
    name: "friendly", description: "Description", sourceLabel: "项目技能", location: candidate.location, readonly: true,
    initialFile: "SKILL.md", splitStorageKey: "anywhere.skill-preview.tree-split",
  });
  assert.equal(skillPreviewTarget({ ...candidate, editable: true }).readonly, true);
  assert.equal(skillPreviewTarget({ ...candidate, editable: undefined as unknown as boolean }).readonly, true);
  assert.throws(() => skillPreviewTarget({ ...candidate, location: undefined as unknown as SkillCandidateItem["location"] }));
});

test("无明确上下文时显示错误，不发本机或空目录请求", async () => {
  const f = fixture();
  try {
    f.context.value = undefined;
    await f.preview.open("friendly");
    assert.equal(f.requests.length, 0);
    assert.equal(f.preview.visible.value, false);
    assert.match(f.messages[0], /工作/);
    assert.match(f.preview.error.value, /工作/);
    assert.equal(f.preview.loading.value, false);
  } finally { f.dispose(); }
});

test("候选解析期间不弹窗，成功后以真实只读目录打开，关闭清理状态", async () => {
  const f = fixture();
  try {
    const pending = f.preview.open("friendly");
    assert.equal(f.preview.visible.value, false);
    assert.equal(f.preview.loading.value, true);
    assert.equal(f.preview.target.value, undefined);
    assert.equal(f.requests[0].deviceId, "remote");
    assert.equal(f.requests[0].path, "/workspace");
    f.requests[0].task.resolve({ items: [candidate] });
    await pending;
    assert.equal(f.preview.loading.value, false);
    assert.equal(f.preview.target.value?.location.path, "/actual/unrelated-folder");
    assert.equal(f.preview.target.value?.readonly, true);
    f.preview.close();
    assert.equal(f.preview.visible.value, false);
    assert.equal(f.preview.target.value, undefined);
  } finally { f.dispose(); }
});

test("读取失败、未知技能和缺失目录明确报错，retry 使用同一明确上下文", async (t) => {
  let fileReads = 0;
  t.mock.method(files, "list", async () => { fileReads++; throw new Error("unexpected file access"); });
  t.mock.method(files, "read", async () => { fileReads++; throw new Error("unexpected file access"); });
  const f = fixture();
  try {
    let pending = f.preview.open("friendly");
    f.requests[0].task.reject(new Error("offline"));
    await pending;
    assert.match(f.preview.error.value, /offline/);
    assert.equal(f.preview.visible.value, false);
    pending = f.preview.retry();
    assert.equal(f.preview.visible.value, false);
    f.requests[1].task.resolve({ items: [] });
    await pending;
    assert.match(f.preview.error.value, /未找到/);
    assert.equal(f.preview.visible.value, false);
    assert.match(f.messages.at(-1)!, /未找到/);
    pending = f.preview.retry();
    f.requests[2].task.resolve({ items: [{ ...candidate, location: { deviceId: "", path: "" } }] });
    await pending;
    assert.match(f.preview.error.value, /目录/);
    assert.equal(f.preview.visible.value, false);
    assert.equal(f.preview.target.value, undefined);
    assert.equal(fileReads, 0);
    pending = f.preview.retry();
    f.requests[3].task.resolve({ items: [candidate] });
    await pending;
    assert.equal(f.preview.error.value, "");
    assert.ok(f.preview.target.value);
  } finally { f.dispose(); }
});

test("工作目录和设备切换立即关闭并 abort，迟到成功和失败不能串资源", async () => {
  const f = fixture();
  try {
    const old = f.preview.open("friendly");
    f.context.value = { deviceId: "other", workspace: "/other" };
    assert.equal(f.requests[0].signal?.aborted, true);
    assert.equal(f.preview.visible.value, false);
    const current = f.preview.open("friendly");
    f.requests[1].task.resolve({ items: [{ ...candidate, location: { deviceId: "other", path: "/different" } }] });
    await current;
    f.requests[0].task.reject(new Error("late old error"));
    await old;
    assert.equal(f.preview.error.value, "");
    assert.equal(f.preview.target.value?.location.path, "/different");
    const late = f.preview.open("friendly");
    f.preview.close();
    f.requests[2].task.resolve({ items: [candidate] });
    await late;
    assert.equal(f.preview.target.value, undefined);
  } finally { f.dispose(); }
});

test("账号和引擎切换取消在途预览，卸载后同样不能回写", async () => {
  adoptUserScope("preview-owner");
  const f = fixture();
  try {
    let pending = f.preview.open("friendly");
    clearUserScope();
    assert.equal(f.requests[0].signal?.aborted, true);
    f.requests[0].task.resolve({ items: [candidate] });
    await pending;
    assert.equal(f.preview.visible.value, false);
    adoptUserScope("preview-next-owner");
    const directory = ensureEngineDirectory();
    const first = createEngineConnectionFixture("preview-next-owner");
    const second = { ...first, connection_id: "other", product_id: "other-product" };
    directory.acceptConnection(first);
    directory.acceptConnection(second);
    directory.select(first.connection_id);
    leaveEngineSession(true);
    pending = f.preview.open("friendly");
    directory.select(second.connection_id);
    assert.equal(f.requests[1].signal?.aborted, true);
    f.requests[1].task.resolve({ items: [candidate] });
    await pending;
    assert.equal(f.preview.target.value, undefined);
    pending = f.preview.open("friendly");
    f.dispose();
    assert.equal(f.requests[2].signal?.aborted, true);
    f.requests[2].task.resolve({ items: [candidate] });
    await pending;
    assert.equal(f.preview.visible.value, false);
  } finally { clearUserScope(); f.dispose(); }
});

test("上下文缺失及读取失败都有中英文提示", async () => {
  const f = fixture();
  try {
    for (const locale of ["zh-CN", "en"] as const) {
      setLocale(locale);
      f.context.value = undefined;
      await f.preview.open("friendly");
      assert.match(f.preview.error.value, locale === "en" ? /workspace/ : /工作/);
      f.context.value = { deviceId: "remote", workspace: "/workspace" };
      const pending = f.preview.open("friendly");
      f.requests.at(-1)!.task.reject(new Error("offline"));
      await pending;
      assert.match(f.preview.error.value, locale === "en" ? /Could not open the skill/ : /无法打开技能/);
    }
  } finally { setLocale("zh-CN"); f.dispose(); }
});
