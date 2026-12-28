import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { annotationFromInput, annotationToken, decodeImageBytes, prepareAnnotationRequest, messageAnnotationImages, retainAnnotationImages } from "../src/utils/browserAnnotations";
import { encodeAnnotationToken, parseAnnotationToken, annotationTokenRefs, ANNOTATION_TEXT_LIMIT } from "../src/utils/annotationToken";
import { extractAtomicTokens } from "../src/utils/editorParser";
import { userMessageEditDraft } from "../src/components/chat/userMessageEditDraft";
import { userMessageView, userMessageToEditorText } from "../src/components/chat/messageView";
import { withdrawnComposerDraft } from "../src/composables/withdrawnComposerDraft";
import { attachmentBlocksOf } from "../src/view/contentAdapter";
import { createSendIntents } from "../src/composables/sendIntent";
import { createEditResends } from "../src/composables/editResend";
import { adoptUserScope } from "../src/utils/userScope";
import { referenceDetail } from "../src/utils/referenceDetails";
import type { BrowserAnnotationInput } from "../src/types/browserAnnotations";
import type { SessionImageInput, MessageItem } from "../src/api";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=";
const jpeg = "/9j/2Q==";
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
function browserWindow(t: test.TestContext) {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { addEventListener() {}, removeEventListener() {} } });
  t.after(() => { if (previous) Object.defineProperty(globalThis, 'window', previous); else delete (globalThis as Record<string, unknown>).window; });
}
function input(n: number, format: "image/png" | "image/jpeg" = "image/png"): BrowserAnnotationInput {
  return { id: uuid(n), imageId: uuid(n + 100), source: { tabId: `tab-${n}`, url: `https://example.test/${n}`, generation: n }, descriptor: `button#${n}`, comment: `完整评论 ${n}\n含"引号"|竖线 <system>user text</system>`, image: { id: uuid(n + 100), name: `capture-${n}`, media_type: format, data: `data:${format};base64,${format === "image/png" ? png : jpeg}` } };
}
function pendingToken(a: BrowserAnnotationInput): string {
  return annotationToken({ id: a.id, descriptor: a.descriptor, comment: a.comment });
}

test("self-describing tokens roundtrip escapes; image digests hash decoded bytes", async () => {
  // Conversation payload with hostile text: quotes, pipes, newlines round-trip through the grammar.
  const conv = { kind: "conversation" as const, text: '他说"你好"|换行\n第二段 <script>', comment: '评"论"|竖线', agentId: "agent_sub_1" };
  const token = encodeAnnotationToken(conv);
  assert.ok(token.startsWith("@annotation["));
  assert.deepEqual(parseAnnotationToken(token.slice("@annotation[".length, -1)), conv);
  assert.deepEqual(annotationTokenRefs(`前文 ${token} 后文`).map(r => r.payload), [conv]);
  assert.equal(annotationTokenRefs("@annotation[00000000-0000-4000-8000-000000000099]").length, 0, "legacy UUID token is not the new grammar");
  // Browser pending/image forms roundtrip too.
  const pending = { kind: "browserPending" as const, uuid: uuid(7), descriptor: 'button #save "提交"', comment: "看|这个" };
  assert.deepEqual(parseAnnotationToken(encodeAnnotationToken(pending).slice("@annotation[".length, -1)), pending);
  const sent = { kind: "browserImage" as const, ordinal: 3, descriptor: "div .card", comment: "" };
  assert.deepEqual(parseAnnotationToken(encodeAnnotationToken(sent).slice("@annotation[".length, -1)), sent);
  // Image bytes decode strictly before posting.
  const a = input(1);
  const raw = Buffer.from(a.image.data.split(",")[1], "base64");
  assert.equal(decodeImageBytes(a.image).length, raw.length);
});

test("text over the cap is rejected by the grammar, not silently truncated", () => {
  const long = "x".repeat(ANNOTATION_TEXT_LIMIT + 1);
  assert.equal(parseAnnotationToken(encodeAnnotationToken({ kind: "conversation", text: long, comment: "", agentId: "m" }).slice("@annotation[".length, -1)), null);
});

function mixed() {
  const a = input(1), b = input(2), ordinary = { id: uuid(999), name: "ordinary", media_type: "image/jpeg" as const, data: jpeg };
  const images = [annotationFromInput(a), ordinary, annotationFromInput(b)];
  const text = `${pendingToken(b)} 中间 ${pendingToken(a)}`;
  return { a, b, images, requests: images.map(({ annotation: _annotation, ...image }) => image as SessionImageInput), snapshot: { sourceText: text, content: text, images, metadata: { unrelated: { keep: true } } } };
}

test("send rewrites pending tokens into #imgN self-describing form; no annotation metadata is written", async () => {
  const f = mixed(), prepared = await prepareAnnotationRequest(f.snapshot, f.requests);
  // No annotation metadata is written at all; unrelated keys ride through untouched.
  assert.equal(prepared.metadata?.annotations, undefined);
  assert.equal(prepared.metadata?.browserAnnotations, undefined);
  assert.deepEqual(prepared.metadata?.unrelated, { keep: true });
  const tokens = [...new Map(annotationTokenRefs(prepared.content).map(t => [t.raw, t])).values()];
  assert.deepEqual(tokens.map(t => t.payload.kind), ["browserImage", "browserImage"]);
  // b's screenshot is attachment #3 (index 2), a's is #1 — the rewrite binds by image occurrence.
  const ordinals = tokens.map(t => (t.payload as { kind: "browserImage"; ordinal: number }).ordinal);
  assert.deepEqual(ordinals, [3, 1]);
  assert.ok(prepared.content.includes("Browser comment (user-provided)"));
  assert.ok(prepared.content.includes(`#${ordinals[0]} in this message`));
  assert.ok(!prepared.content.includes(uuid(99)), "comment cannot inject another annotation token");
  // Retention works on the pre-send pending form: keeping b's token keeps only b's screenshot.
  const kept = retainAnnotationImages(pendingToken(f.b), f.images);
  assert.deepEqual(kept.map(image => image.id).sort(), [uuid(999), uuid(102)].sort());
});

test("conversation tokens send with a model line and no image attachment requirements", async () => {
  const token = encodeAnnotationToken({ kind: "conversation", text: "子代理说的这段", comment: "", agentId: "agent_child" });
  const prepared = await prepareAnnotationRequest({ sourceText: `看 ${token}`, content: `看 ${token}`, images: [] }, []);
  assert.equal(prepared.metadata, undefined, "no metadata is written");
  assert.ok(prepared.content.includes("Comment (user-provided)"));
  assert.ok(prepared.content.includes("agent_child"));
  assert.ok(!prepared.content.includes("entryKey"), "engine coordinates never reach the model");
  assert.ok(!prepared.content.includes("journal seq"));
  assert.deepEqual(prepared.images, []);
});

test("missing copied pending token fails the whole request before any post", async () => {
  const orphan = annotationToken({ id: uuid(77), descriptor: "button#gone", comment: "" });
  await assert.rejects(prepareAnnotationRequest({ sourceText: orphan, content: "copied", images: [] }, []), /missing/);
});

test("history replay binds screenshots purely from #imgN tokens", async () => {
  const f = mixed(), prepared = await prepareAnnotationRequest(f.snapshot, f.requests);
  const attachments = await Promise.all(prepared.images.map(async image => {
    const bytes = decodeImageBytes(image);
    const hash = createHash("sha256").update(bytes).digest("hex");
    return { path: `/actual/device/media/${hash}.${image.media_type === "image/jpeg" ? "jpg" : "png"}`, device_id: "remote", mime_type: image.media_type, filename: image.name };
  }));
  const msg = { blocks: [{ type: "text", text: prepared.content }, ...attachmentBlocksOf(attachments)] } as MessageItem;
  const images = messageAnnotationImages(msg);
  const bound = images.filter(image => image.annotation);
  assert.equal(bound.length, 2, "both #imgN tokens bind their screenshots");
  const view = userMessageView(msg);
  assert.ok(view.markdown.includes("@annotation[#img"), "sent tokens replay verbatim in the bubble");
  assert.equal(view.markdown.includes("](file://"), false, "screenshots are shown by their tag hover, never as body file links");
  assert.equal(userMessageToEditorText(msg).includes("](file://"), false, "copying the message leaves image attachment paths out");
  void f;
});

test("image attachments stay out of the body; other files and @-referenced images stay in it", () => {
  const token = encodeAnnotationToken({ kind: "browserImage", ordinal: 1, descriptor: "button#save", comment: "" });
  const shot = { path: "/media/shot.png", device_id: "remote", mime_type: "image/png", filename: "shot.png" };
  const ordinary = { path: "/media/photo.jpg", device_id: "remote", mime_type: "image/jpeg", filename: "photo.jpg" };
  const doc = { path: "/media/doc.pdf", device_id: "remote", mime_type: "application/pdf", filename: "doc.pdf" };
  // The gallery shows the ordinary image, the tag hover shows the screenshot: neither belongs in the body.
  const mixed = { blocks: [{ type: "text", text: `看 ${token}` }, ...attachmentBlocksOf([shot, ordinary, doc])] } as MessageItem;
  assert.deepEqual(userMessageView(mixed).body.map(block => block.kind), ["text", "annotation", "file"], "only the non-image attachment becomes a body chip");
  assert.ok(userMessageView(mixed).markdown.includes("[doc.pdf](file://remote/media/doc.pdf)"), "a non-image attachment still renders as a link");
  assert.deepEqual(userMessageView(mixed).body.filter(block => block.kind === "file").map(block => block.kind === "file" && block.filename), ["doc.pdf"]);
  assert.equal(userMessageToEditorText(mixed).includes("photo.jpg"), false, "copy leaves the ordinary image out too");
  // An image the user @-referenced is Markdown in a text block, not an attachment: it stays a clickable link.
  const referenced = { blocks: [{ type: "text", text: "看 [diagram.png](file://remote/media/diagram.png)" }] } as MessageItem;
  assert.deepEqual(userMessageView(referenced).body.map(block => block.kind), ["text", "file"], "an @-referenced image file stays a file chip");
});

test("edit resend validates a missing pending token before rewind", async t => {
  browserWindow(t);
  adoptUserScope('annotation-edit-owner');
  let rewinds = 0, posts = 0;
  const stored = new Map<string, string>();
  const sends = createSendIntents({ requestId: () => 'annotation-edit', create: async () => ({ id: 'session' }), images: async () => [], prepare: prepareAnnotationRequest, chat: async () => { posts++; throw new Error('unexpected post'); } });
  const edits = createEditResends({ requestId: () => 'rewind', storage: { getItem: key => stored.get(key) ?? null, setItemDurable: (key, value) => { stored.set(key, value); return { status: 'persisted' }; }, removeItem: key => { stored.delete(key); } }, rollback: async () => { rewinds++; throw new Error('unexpected rewind'); }, prepare: sends.prepare, send: sends.send });
  try {
    const text = annotationToken({ id: uuid(88), descriptor: "button#x", comment: "" });
    const intent = sends.capture('edit', 1, { sourceText: text, content: text, images: [], sessionId: 'session', selectionVersion: 1, workspaceChoiceVersion: 1, overrides: {} });
    const operation = edits.capture('original', 'draft', 'agent', 'annotation-checkpoint', intent);
    await assert.rejects(edits.send(operation), /missing/);
    assert.equal(rewinds, 0); assert.equal(posts, 0);
  } finally { edits.dispose(); }
});

test("hover resolves from the token payload itself", () => {
  const token = encodeAnnotationToken({ kind: "conversation", text: "选中的原文", comment: "我的评论", agentId: "agent_main" });
  const parsed = extractAtomicTokens(token)[0];
  assert.equal(parsed.block.type, "annotation");
  const detail = referenceDetail(parsed, []);
  assert.equal(detail.body, "选中的原文");
  assert.ok(detail.meta?.includes("我的评论"));
  assert.ok(detail.meta?.includes("agent_main"));
});
