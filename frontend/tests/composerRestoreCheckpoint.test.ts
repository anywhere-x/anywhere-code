import assert from "node:assert/strict";
import test from "node:test";
import { createRenderer, defineComponent, watch } from "vue";
import { usePendingUserImages } from "../src/composables/usePendingUserImages";
import { adoptUserScope, clearUserScope, onUserScopeReset, userScopeVersion } from "../src/utils/userScope";
import { createComposerRestoreCheckpoint } from "../src/composables/composerRestoreCheckpoint";
import type { ComposerDraftState } from "../src/composables/useComposerDrafts";

test("真实reset注册顺序先清图片时，scope代次保护不会覆盖原账号带图checkpoint", async () => {
  adoptUserScope("checkpoint-original");
  const originalGeneration = userScopeVersion();
  let result: ComposerDraftState | undefined;
  const checkpoint = createComposerRestoreCheckpoint(async state => { result = state; return true; });
  const renderer = createRenderer<any, any>({
    createElement: () => ({}), createText: () => ({}), createComment: () => ({}),
    setText() {}, setElementText() {}, patchProp() {}, insert() {}, remove() {},
    parentNode: () => null, nextSibling: () => null,
  });
  let stopReset = () => {};
  let resetSawClearedImages = false;
  const app = renderer.createApp(defineComponent({ setup() {
    // Real composable registers its clearing callback before ChatView's own reset callback.
    const pending = usePendingUserImages(() => "original-session/draft");
    watch(pending.images, () => {
      if (originalGeneration !== userScopeVersion()) return;
      checkpoint.capture({ activeId: "draft", drafts: [{ id: "draft", text: "原账号完整输入", images: pending.snapshot() }] });
    }, { deep: true, flush: "sync" });
    stopReset = onUserScopeReset(() => {
      resetSawClearedImages = pending.images.value.length === 0;
      // Page reset intentionally does not recapture the already-cleared media list.
    });
    pending.replace([{ id: "image", location: { deviceId: "local", path: "/original.png" } }]);
    return () => null;
  } }));
  app.mount({});
  try {
    clearUserScope();
    assert.equal(resetSawClearedImages, true);
    await checkpoint.finish(null);
    assert.equal(result?.drafts[0].images.length, 1);
    assert.equal(result?.drafts[0].images[0].location?.path, "/original.png");
    assert.equal(result?.drafts[0].text, "原账号完整输入");
  } finally { stopReset(); app.unmount(); }
});

test("原会话慢加载→输入→切走→加载完成仍保存原会话捕获稿，刷新可恢复旧tabs和新输入", async () => {
  const disk = new Map<string, ComposerDraftState>();
  const key = "owner-A/session-A";
  const stored: ComposerDraftState = { activeId: "old", drafts: [{ id: "old", text: "原图片草稿", images: [{ location: { deviceId: "local", path: "/old.png" } }] }] };
  disk.set(key, stored);
  let release!: (state: ComposerDraftState) => void;
  const read = new Promise<ComposerDraftState>(resolve => { release = resolve; });
  const checkpoint = createComposerRestoreCheckpoint(async state => { disk.set(key, state); return true; });
  const typed: ComposerDraftState = { activeId: "typing", drafts: [{ id: "typing", text: "读取过程中新增内容", images: [] }] };
  checkpoint.capture(typed);
  // The page has moved to B; mutating B or the former reactive object cannot change A's checkpoint.
  const current = { session: "B", text: "B的草稿" };
  typed.drafts[0].text = "已卸载对象不应再被读取";
  const completed = read.then(state => checkpoint.finish(state));
  release(stored); assert.equal(await completed, true);
  const refreshed = disk.get(key)!;
  assert.equal(refreshed.drafts.length, 2);
  assert.equal(refreshed.activeId, "typing");
  assert.equal(refreshed.drafts[1].text, "读取过程中新增内容");
  assert.equal(refreshed.drafts[0].images[0].location?.path, "/old.png");
  assert.equal(current.text, "B的草稿");
});

test("加载期间即保存inline图片引用，切账号后只持有原账号ref且使用最后一次输入", async () => {
  let saves = 0;
  let persisted: ComposerDraftState | undefined;
  const checkpoint = createComposerRestoreCheckpoint(async state => { persisted = state; return true; }, async state => {
    saves++;
    state.drafts[0].images = [{ draftRef: { owner: "original", id: "media", mediaType: "image/png" } as never }];
    return state;
  });
  checkpoint.capture({ activeId: "typed", drafts: [{ id: "typed", text: "第一次", images: [{ data: "inline" }] }] });
  checkpoint.capture({ activeId: "typed", drafts: [{ id: "typed", text: "最终输入", images: [{ data: "inline" }] }] });
  await checkpoint.finish(null);
  assert.equal(saves, 2);
  assert.equal(persisted?.drafts[0].text, "最终输入");
  assert.equal(persisted?.drafts[0].images[0].data, undefined);
  assert.equal(persisted?.drafts[0].images[0].draftRef?.owner, "original");
});
