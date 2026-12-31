import { test } from "@playwright/test";
// Real ChatView on real IndexedDB: a draft's images survive leaving the session and coming back.
import assert from "node:assert/strict";
import { openChat } from "./fixtures/openChat.mjs";
import { closeFixturePage } from "./fixtures/browserPage.mjs";

const PNG = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

/** A confirmed browser-element pick as the desktop bridge delivers it: a screenshot plus the binding
 * the product validates. Building it uses the product's own constructor, so the shape is the real one. */
async function buildBrowserAnnotation(page) {
  return page.evaluate(async () => {
    const { annotationToken } = await import("/src/utils/browserAnnotations.ts");
    const canvas = document.createElement("canvas"); canvas.width = 24; canvas.height = 24;
    const context = canvas.getContext("2d"); context.fillStyle = "#ef4444"; context.fillRect(0, 0, 24, 24);
    const id = crypto.randomUUID(), imageId = crypto.randomUUID();
    const input = { id, imageId, source: { tabId: "fixture-tab", url: "https://annotation.invalid/page", generation: 3 },
      descriptor: "button#save", comment: "检查这个按钮",
      image: { id: imageId, name: "selection.png", media_type: "image/png", data: canvas.toDataURL("image/png") } };
    return { input, id, imageId, comment: input.comment,
      token: annotationToken({ id, descriptor: input.descriptor, comment: input.comment }) };
  });
}

/** Put the pick's screenshot into the pending attachments of the mounted ChatView. The session-bus
 * handler that does this for real needs a live browser tab and the desktop bridge, so the spec reaches
 * the same state through the component instance; everything after it is the product's own code. */
async function addBrowserAnnotation(page, annotation) {
  await page.evaluate(async ({ input }) => {
    const { annotationFromInput } = await import("/src/utils/browserAnnotations.ts");
    let instance = document.querySelector(".chat-view-root")?.__vueParentComponent;
    while (instance && !instance.setupState?.pendingImages) instance = instance.parent;
    const pendingImages = instance?.setupState?.pendingImages;
    if (!pendingImages) throw new Error("ChatView pending attachments were not found");
    // `setupState` unwraps refs, so this is the array itself.
    pendingImages.push({ ...annotationFromInput(input), previewUrl: input.image.data });
  }, annotation);
}

for (const kind of ["pasted", "browser-annotation"]) {
  test(`composerDraftImages: ${kind}`, async ({ page }) => {
    const origin = test.info().project.use.baseURL;
    const session = id => ({ id, agent_id: "agent_default@fixture-current-account", title: id, group_name: null, project_path: null, pinned: 0, archived: 0, created_at: "", updated_at: "" });
    const sessions = [session("draft-a"), session("draft-b")];
    const errors = await openChat(page, origin, sessions);
    const editor = page.locator('.cm-content[contenteditable="true"]');
    const thumbs = page.locator(".chat-input-images img, .chat-annotation-image img");
    // The draft key is derived exactly as ChatView derives it, so the assertion is about what the
    // next visit restores and not about the record's JSON shape.
    const stored = (sessionId) => page.evaluate(async sessionId => {
      const { captureDraftScope } = await import("/src/utils/useDraftCache.ts");
      const { loadComposerDraftState } = await import("/src/utils/composerDraftCache.ts");
      const { sessionsCache } = await import("/src/caches/resources.ts");
      const { sessionEngineNamespace } = await import("/src/services/engineSelection.ts");
      const { engineNamespaceKey } = await import("/src/utils/engineConnections.ts");
      const item = sessionsCache.items.value.find(candidate => candidate.id === sessionId);
      if (!item) throw new Error(`fixture session ${sessionId} is not in the catalog`);
      const state = await loadComposerDraftState(engineNamespaceKey(sessionEngineNamespace(item), "composer"), captureDraftScope());
      return state && { text: state.drafts[0].text, images: state.drafts[0].images.map(image => ({ id: image.id, hasBytes: Boolean(image.data), annotation: image.annotation ?? null })) };
    }, sessionId);
    const waitStoredImages = (sessionId, count) => page.waitForFunction(async ({ sessionId, count }) => {
      const { captureDraftScope } = await import("/src/utils/useDraftCache.ts");
      const { loadComposerDraftState } = await import("/src/utils/composerDraftCache.ts");
      const { sessionsCache } = await import("/src/caches/resources.ts");
      const { sessionEngineNamespace } = await import("/src/services/engineSelection.ts");
      const { engineNamespaceKey } = await import("/src/utils/engineConnections.ts");
      const item = sessionsCache.items.value.find(candidate => candidate.id === sessionId);
      if (!item) return false;
      const state = await loadComposerDraftState(engineNamespaceKey(sessionEngineNamespace(item), "composer"), captureDraftScope());
      return state?.drafts[0].images.length === count && state.drafts[0].images.every(image => Boolean(image.data));
    }, { sessionId, count }, { timeout: 10000 });
    const navigate = async sessionId => {
      // Navigate through the public hash route, without returning a pending Vue
      // router promise from the page while the current view is unmounting.
      await page.goto(`${origin}/#/chat/${sessionId}`);
      await page.waitForURL(url => url.hash === `#/chat/${sessionId}`);
      await editor.waitFor();
    };

    let text = "草稿文字", annotation;
    if (kind === "pasted") {
      await editor.fill(text);
      await page.evaluate(async base64 => {
        const bytes = Uint8Array.from(atob(base64), char => char.charCodeAt(0));
        const dataTransfer = new DataTransfer();
        dataTransfer.items.add(new File([bytes], "shot.png", { type: "image/png" }));
        document.querySelector('.cm-content[contenteditable="true"]').dispatchEvent(new ClipboardEvent("paste", { clipboardData: dataTransfer, bubbles: true, cancelable: true }));
      }, PNG);
    } else {
      // A confirmed browser-element pick is a screenshot attachment bound to an `@annotation[@uuid|…]`
      // token. The text carries the token first, because the composer drops a bound screenshot as soon
      // as its token is gone; the product's own bus handler adds the attachment, then inserts the token.
      annotation = await buildBrowserAnnotation(page);
      text = `草稿文字 ${annotation.token}`;
      await editor.fill(text);
      await addBrowserAnnotation(page, annotation);
    }
    await waitStoredImages("draft-a", 1);

    // Leaving the session unmounts ChatView. That must save the draft as it is, images included.
    await navigate("draft-b");
    const before = await stored("draft-a");
    assert.equal(before?.text, text);
    assert.equal(before?.images.length, 1, "the draft kept its image when the session was left");
    assert.equal(before?.images[0].hasBytes, true);

    // Coming back restores the same image with its bytes.
    await navigate("draft-a");
    await editor.waitFor();
    if (kind === "pasted") await thumbs.waitFor();
    else {
      // An annotated screenshot is shown by its tag, so the composer is whole when the token is back in
      // the text and the screenshot it names is back among the attachments with its bytes.
      const restored = await page.evaluate(async id => {
        let instance = document.querySelector(".chat-view-root")?.__vueParentComponent;
        while (instance && !instance.setupState?.pendingImages) instance = instance.parent;
        const image = instance.setupState.pendingImages.find(image => image.annotation?.id === id);
        return image ? { hasBytes: Boolean(image.data), comment: image.annotation.comment } : null;
      }, annotation.id);
      assert.deepEqual(restored, { hasBytes: true, comment: annotation.comment }, "the annotated screenshot is back in the composer");
    }
    assert.deepEqual(await stored("draft-a"), before);
    if (kind === "browser-annotation") {
      // The pick keeps its token and its binding metadata, so the send path can still rewrite it.
      const after = await stored("draft-a");
      assert.equal(after.images[0].id, annotation.imageId);
      assert.equal(after.images[0].annotation.id, annotation.id);
      assert.equal(after.images[0].annotation.comment, annotation.comment);
      assert.ok(after.text.includes(`@annotation[@${annotation.id}|`), "the token is still in the draft text");
    }
    assert.deepEqual(errors, []);
    await closeFixturePage(page);
    console.log(`composer draft images (${kind}): the image survives leaving the session and coming back`);
  });
}
