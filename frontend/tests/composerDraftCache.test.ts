import assert from "node:assert/strict";
import test from "node:test";
import { appendWithdrawnDraft, loadComposerDraftState, onWithdrawnDraftStored, saveComposerDraftState, clearComposerDraftState } from "../src/utils/composerDraftCache";
import { captureDraftScope } from "../src/utils/useDraftCache";
import { adoptUserScope, clearUserScope } from "../src/utils/userScope";
import { draftImages } from "../src/utils/draftImages";
import { appStorage } from "../src/utils/appStorage";
import type { ComposerDraftState } from "../src/composables/useComposerDrafts";

async function storage(run: (values: Map<string, string>) => Promise<void>) {
  const before = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
  const beforeWindow = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", { configurable: true, value: undefined });
  const values = new Map<string, string>();
  Object.defineProperty(globalThis, "localStorage", { configurable: true, value: {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  } });
  try { adoptUserScope("owner-A"); await run(values); }
  finally {
    clearUserScope();
    if (beforeWindow) Object.defineProperty(globalThis, "window", beforeWindow);
    else delete (globalThis as Record<string, unknown>).window;
    if (before) Object.defineProperty(globalThis, "localStorage", before);
    else delete (globalThis as Record<string, unknown>).localStorage;
  }
}
const state = (text: string): ComposerDraftState => ({ drafts: [{ id: "one", text, images: [] }], activeId: "one" });

test("annotation私有草稿保持UUID与截图字节、评论更新不复用旧元信息，跨账号不泄漏", () => storage(async values => {
  const save = draftImages.save, load = draftImages.load;
  const bytes = 'PRIVATE-ANNOTATION-BYTES';
  draftImages.save = async image => ({ ...image, draftRef: { owner: 'owner-A', id: 'annotation-ref', mediaType: 'image/png', bytes: bytes.length } });
  draftImages.load = async image => ({ ...image, data: bytes });
  try {
    const scope = captureDraftScope(), input = state('annotation draft');
    const annotation = { id: '00000000-0000-4000-8000-000000000001', imageId: '00000000-0000-4000-8000-000000000002', source: { tabId: 'tab-A', url: 'https://example.test', generation: 2 }, descriptor: 'button', comment: 'first comment' };
    input.drafts[0].text = `@annotation[${annotation.id}]`;
    input.drafts[0].images = [{ id: annotation.imageId, name: 'capture.png', media_type: 'image/png', data: bytes, annotation }];
    assert.equal(await saveComposerDraftState('annotation-session', input, scope), true);
    annotation.comment = 'updated comment';
    assert.equal(await saveComposerDraftState('annotation-session', input, scope), true);
    assert.equal([...values.values()].join('').includes(bytes), false);
    const restored = await loadComposerDraftState('annotation-session', scope);
    assert.equal(restored?.drafts[0].images[0].annotation?.comment, 'updated comment');
    assert.equal(restored?.drafts[0].images[0].id, annotation.imageId);
    assert.equal(restored?.drafts[0].images[0].data, bytes);
    adoptUserScope('other-owner');
    assert.equal(await loadComposerDraftState('annotation-session', captureDraftScope()), null);
  } finally { draftImages.save = save; draftImages.load = load; }
}));

test("多标签按账号和会话保存、恢复当前标签，并不落盘提供方配置", () => storage(async values => {
  const scope = captureDraftScope();
  const input = state("原来的草稿");
  input.drafts.push({ id: "two", text: "取回的消息", images: [], origin: "withdrawn", sourceRequestId: "rq", metadata: { nested: [null, false, 3] },
    intent: { model_id: "model", permission: "full_auto", thinking: "high", model_config: { base_url: "PRIVATE-URL" } } });
  input.activeId = "two";
  assert.equal(await saveComposerDraftState("s", input, scope), true);
  const restored = await loadComposerDraftState("s", scope);
  assert.equal(restored?.drafts.length, 2);
  assert.equal(restored?.activeId, "two");
  assert.deepEqual(restored?.drafts[1].metadata, { nested: [null, false, 3] });
  assert.equal([...values.values()].join("").includes("PRIVATE-URL"), false);
  adoptUserScope("owner-B");
  assert.equal(await loadComposerDraftState("s", captureDraftScope()), null);
}));

test("迟到撤回只追加到原账号原会话，保留原稿并去重", () => storage(async () => {
  const scopeA = captureDraftScope();
  await saveComposerDraftState("s", state("A原稿"), scopeA);
  adoptUserScope("owner-B");
  const scopeB = captureDraftScope();
  await saveComposerDraftState("s", state("B原稿"), scopeB);
  const recovered = { id: "recovered", text: "取回", images: [], origin: "withdrawn" as const, sourceRequestId: "rq-late" };
  assert.equal(await appendWithdrawnDraft("s", recovered, scopeA), true);
  assert.equal(await appendWithdrawnDraft("s", recovered, scopeA), true);
  assert.equal((await loadComposerDraftState("s", scopeB))?.drafts[0].text, "B原稿");
  assert.equal(await saveComposerDraftState("s", state("旧timer"), scopeA), false);
  adoptUserScope("owner-A");
  const result = await loadComposerDraftState("s", captureDraftScope());
  assert.deepEqual(result?.drafts.map(draft => draft.text), ["A原稿", "取回"]);
  assert.equal(result?.activeId, "recovered");
}));

test("迟到撤回持久化后按原账号和草稿键通知挂载视图，取消订阅后不再投递", () => storage(async () => {
  const captured = captureDraftScope()!;
  const events: Array<{ key: string; owner: string; request: string | undefined; persisted: string | null }> = [];
  const stop = onWithdrawnDraftStored(recovery => events.push({ key: recovery.key, owner: recovery.scope.owner,
    request: recovery.draft.sourceRequestId,
    persisted: appStorage.getItem("anywhere.composer.private." + JSON.stringify([recovery.scope.owner, recovery.key])),
  }));
  try {
    const draft = { id: "late-recovered", text: "late message", images: [], origin: "withdrawn" as const, sourceRequestId: "late-rq" };
    assert.equal(await appendWithdrawnDraft("side-chat:original", draft, captured), true);
    assert.equal(events.length, 1);
    assert.equal(events[0].key, "side-chat:original");
    assert.equal(events[0].owner, "owner-A");
    assert.equal(events[0].request, "late-rq");
    assert.ok(events[0].persisted?.includes("late message"));
    stop();
    assert.equal(await appendWithdrawnDraft("side-chat:another", { ...draft, sourceRequestId: "other-rq" }, captured), true);
    assert.equal(events.length, 1);
  } finally { stop(); }
}));

test("旧图片保存完成不能覆盖更新草稿；图片字节不进入元信息", () => storage(async values => {
  const save = draftImages.save;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  draftImages.save = async image => {
    await gate;
    return { ...image, draftRef: { owner: "owner-A", id: "private-ref", mediaType: "image/png", bytes: 3 } };
  };
  try {
    const scope = captureDraftScope();
    const old = state("旧稿"); old.drafts[0].images = [{ id: "img", data: "SECRET-IMAGE-BYTES", media_type: "image/png" }];
    const saving = saveComposerDraftState("s", old, scope);
    const latest = saveComposerDraftState("s", state("新稿"), scope);
    release();
    assert.equal(await saving, true);
    assert.equal(await latest, true);
    assert.equal((await loadComposerDraftState("s", scope))?.drafts[0].text, "新稿");
    assert.equal([...values.values()].join("").includes("SECRET-IMAGE-BYTES"), false);
    clearComposerDraftState("s", scope);
    assert.equal(await loadComposerDraftState("s", scope), null);
  } finally { release(); draftImages.save = save; }
}));

test("首页草稿与对话页共用同一缓存：文本、标注 token 与截图一起往返，切页重挂后图片不丢", () => storage(async values => {
  const save = draftImages.save, load = draftImages.load;
  const bytes = 'HOME-ANNOTATION-BYTES';
  // Faithful to the real media store: save() hands back the metadata plus a reference, never the bytes.
  draftImages.save = async image => { const { data: _data, ...rest } = image; return { ...rest, draftRef: { owner: 'owner-A', id: 'home-ref', mediaType: 'image/png', bytes: bytes.length } }; };
  draftImages.load = async image => ({ ...image, data: bytes });
  try {
    const scope = captureDraftScope();
    const annotation = { id: '00000000-0000-4000-8000-000000000011', imageId: '00000000-0000-4000-8000-000000000012', source: { tabId: 'tab-H', url: 'https://example.test/home', generation: 3 }, descriptor: 'a.home', comment: 'home comment' };
    const home: ComposerDraftState = { drafts: [{ id: 'home', text: `@annotation[${annotation.id}] 看这里`, images: [{ id: annotation.imageId, name: 'capture.png', media_type: 'image/png', data: bytes, annotation }] }], activeId: 'home' };
    assert.equal(await saveComposerDraftState('home', home, scope), true);
    // Image bytes never enter the string store: the draft keeps only the private media reference.
    const persisted = [...values.values()];
    assert.ok(!persisted.some(value => value.includes(bytes)), `screenshot bytes stayed out of localStorage (keys=${JSON.stringify([...values.keys()])})`);
    assert.ok([...values.values()].some(value => value.includes('"home-ref"')), "the media reference is what got persisted");
    const restored = await loadComposerDraftState('home', scope);
    assert.equal(restored?.activeId, 'home');
    const draft = restored?.drafts[0];
    assert.equal(draft?.text, home.drafts[0].text);
    assert.equal(draft?.images.length, 1);
    assert.equal(draft?.images[0].id, annotation.imageId);
    assert.equal(draft?.images[0].data, bytes);
    assert.equal(draft?.images[0].annotation?.id, annotation.id);
    assert.equal(draft?.images[0].annotation?.comment, 'home comment');
    // A send clears the Home draft as a whole, images included.
    clearComposerDraftState('home', scope);
    assert.equal(await loadComposerDraftState('home', scope), null);
  } finally { draftImages.save = save; draftImages.load = load; }
}));
