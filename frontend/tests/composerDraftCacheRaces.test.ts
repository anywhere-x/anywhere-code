import assert from "node:assert/strict";
import test from "node:test";
import { acknowledgeComposerDraftState, appendWithdrawnDraft, clearComposerDraftState, loadComposerDraftState, mergeDetachedComposerDraftState, saveComposerDraftState } from "../src/utils/composerDraftCache";
import { captureDraftScope } from "../src/utils/useDraftCache";
import { adoptUserScope, clearUserScope } from "../src/utils/userScope";
import { draftImages } from "../src/utils/draftImages";
import type { ComposerDraftState } from "../src/composables/useComposerDrafts";

async function storage(run: () => Promise<void>) {
  const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const beforeWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: undefined });
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  } });
  try { adoptUserScope("race-owner"); await run(); }
  finally { clearUserScope();
    if (beforeWindow) Object.defineProperty(globalThis, "window", beforeWindow);
    else delete (globalThis as Record<string, unknown>).window;
    if (before) Object.defineProperty(globalThis, "localStorage", before);
    else delete (globalThis as Record<string, unknown>).localStorage; }
}
const recovered = { id: "recovered", text: "取回", images: [], origin: "withdrawn" as const, sourceRequestId: "recovered-request" };
const base = (): ComposerDraftState => ({ activeId: "original", drafts: [{ id: "original", text: "新编辑稿", images: [] }] });

function canonicalDesktop() {
  const values = new Map<string, string>();
  const control = { readFails: false, removeFails: false, writes: 0 };
  Object.defineProperty(globalThis, "window", { configurable: true, value: { anywhereDesktop: {
    storageGet: (key: string) => values.get(key) ?? null,
    storageRead: (key: string) => control.readFails
      ? { status: "failed", code: "READ_FAILED" }
      : { status: "read", value: values.get(key) ?? null },
    storageSet: (key: string, value: string) => {
      control.writes++;
      values.set(key, value);
      return { status: "persisted" };
    },
    storageRemove: (key: string) => {
      if (control.removeFails) return { status: "failed", code: "WRITE_FAILED" };
      values.delete(key);
      return { status: "persisted" };
    },
  } } });
  return control;
}

test("canonical读取失败不能将旧稿当空值并执行合并写入", () => storage(async () => {
  const canonical = canonicalDesktop();
  const scope = captureDraftScope();
  assert.equal(await saveComposerDraftState("read-failure", base(), scope), true);
  canonical.readFails = true;
  canonical.writes = 0;
  assert.equal(await mergeDetachedComposerDraftState("read-failure", base(), scope), false);
  assert.equal(await appendWithdrawnDraft("read-failure", recovered, scope), false);
  assert.equal(canonical.writes, 0);
  canonical.readFails = false;
  assert.deepEqual((await loadComposerDraftState("read-failure", scope))?.drafts.map(draft => draft.text), ["新编辑稿"]);
}));

test("canonical清除失败保留未观察的取回回执，后续快照不能抹掉取回稿", () => storage(async () => {
  const canonical = canonicalDesktop();
  const scope = captureDraftScope();
  assert.equal(await saveComposerDraftState("clear-failure", base(), scope), true);
  assert.equal(await appendWithdrawnDraft("clear-failure", recovered, scope), true);
  canonical.removeFails = true;
  assert.throws(() => clearComposerDraftState("clear-failure", scope));
  assert.equal(await saveComposerDraftState("clear-failure", base(), scope), true);
  assert.deepEqual((await loadComposerDraftState("clear-failure", scope))?.drafts.map(draft => draft.text), ["新编辑稿", "取回"]);
}));

test("加载中切离后合并原账号草稿，保留历史标签与新编辑", () => storage(async () => {
  const scope = captureDraftScope();
  const previous = base(); previous.drafts[0].text = "磁盘旧稿";
  await saveComposerDraftState("detached", previous, scope);
  const captured = { activeId: "new-edit", drafts: [{ id: "new-edit", text: "加载时的新编辑", images: [] }] };
  adoptUserScope("another-owner");
  await saveComposerDraftState("detached", base(), captureDraftScope());
  assert.equal(await mergeDetachedComposerDraftState("detached", captured, scope), true);
  assert.equal((await loadComposerDraftState("detached", captureDraftScope()))?.drafts.length, 1);
  adoptUserScope("race-owner");
  const restored = await loadComposerDraftState("detached", captureDraftScope());
  assert.deepEqual(restored?.drafts.map(draft => draft.text), ["磁盘旧稿", "加载时的新编辑"]);
  assert.equal(restored?.activeId, "new-edit");
}));

test("取回追加等待在途图片保存，保留最新正文、图片和取回标签", () => storage(async () => {
  const save = draftImages.save, load = draftImages.load;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  draftImages.save = async image => { await gate; return { ...image, draftRef: { owner: "race-owner", id: "media", mediaType: "image/png", bytes: 3 } }; };
  draftImages.load = async image => image;
  try {
    const state = base(); state.drafts[0].images = [{ id: "img-race", media_type: "image/png", data: "YWJj" }];
    const scope = captureDraftScope();
    const saving = saveComposerDraftState("s", state, scope);
    const appending = appendWithdrawnDraft("s", recovered, scope);
    release();
    assert.equal(await saving, true); assert.equal(await appending, true);
    const result = await loadComposerDraftState("s", scope);
    assert.deepEqual(result?.drafts.map(draft => draft.text), ["新编辑稿", "取回"]);
    assert.equal(result?.drafts[0].images[0].draftRef?.id, "media");
  } finally { release(); draftImages.save = save; draftImages.load = load; }
}));

test("永久清理作废已排队和正在准备图片的迟到撤回，不重建草稿", () => storage(async () => {
  const save = draftImages.save;
  let release!: () => void;
  let began!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const started = new Promise<void>(resolve => { began = resolve; });
  draftImages.save = async image => {
    began(); await gate;
    return { ...image, draftRef: { owner: "race-owner", id: "retired-media", mediaType: "image/png", bytes: 3 } };
  };
  try {
    const scope = captureDraftScope();
    const state = base(); state.drafts[0].images = [{ id: "retiring-image", media_type: "image/png", data: "YWJj" }];
    const saving = saveComposerDraftState("retired-queue", state, scope);
    await started;
    const appending = appendWithdrawnDraft("retired-queue", recovered, scope);
    clearComposerDraftState("retired-queue", scope);
    release();
    assert.equal(await saving, false);
    assert.equal(await appending, false);
    assert.equal(await loadComposerDraftState("retired-queue", scope), null);

    let releasePreparing!: () => void;
    let beganPreparing!: () => void;
    const preparingGate = new Promise<void>(resolve => { releasePreparing = resolve; });
    const preparingStarted = new Promise<void>(resolve => { beganPreparing = resolve; });
    draftImages.save = async image => {
      beganPreparing(); await preparingGate;
      return { ...image, draftRef: { owner: "race-owner", id: "retired-recovered-media", mediaType: "image/png", bytes: 3 } };
    };
    const preparing = appendWithdrawnDraft("retired-preparing", { ...recovered,
      images: [{ id: "pending-recovery-image", media_type: "image/png", data: "YWJj" }] }, scope);
    await preparingStarted;
    clearComposerDraftState("retired-preparing", scope);
    releasePreparing();
    assert.equal(await preparing, false);
    assert.equal(await loadComposerDraftState("retired-preparing", scope), null);
  } finally { release(); draftImages.save = save; }
}));

test("尚未观察取回标签的完整快照不能覆盖它；明确观察后关闭不复活", () => storage(async () => {
  const scope = captureDraftScope();
  await saveComposerDraftState("s", base(), scope);
  const appending = appendWithdrawnDraft("s", recovered, scope);
  const staleSaving = saveComposerDraftState("s", base(), scope);
  await Promise.all([appending, staleSaving]);
  const loaded = (await loadComposerDraftState("s", scope))!;
  assert.equal(loaded.drafts.length, 2);
  acknowledgeComposerDraftState("s", loaded, scope);
  await saveComposerDraftState("s", base(), scope);
  assert.equal((await loadComposerDraftState("s", scope))?.drafts.length, 1);
}));

test("单张私有图片失效保留全部草稿与可移除附件事实", () => storage(async () => {
  const load = draftImages.load;
  draftImages.load = async () => { throw new Error("图片内容已不可用"); };
  try {
    const scope = captureDraftScope(), state = base();
    state.drafts[0].images = [{ id: "missing", name: "clipboard.png", draftRef: { owner: "race-owner", id: "gone", mediaType: "image/png", bytes: 3 } }];
    state.drafts.push(recovered);
    await saveComposerDraftState("s", state, scope);
    const loaded = await loadComposerDraftState("s", scope);
    assert.equal(loaded?.drafts.length, 2);
    assert.equal(loaded?.drafts[0].text, "新编辑稿");
    assert.equal(loaded?.drafts[0].images[0].restoreError, "图片内容已不可用");
    assert.equal(loaded?.drafts[0].images[0].draftRef?.id, "gone");
  } finally { draftImages.load = load; }
}));
