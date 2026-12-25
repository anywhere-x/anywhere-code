import type { DraftImageRef, DraftMediaBridge } from "../../../contracts/draft-media";
import type { StoredUserImage } from "../types/userImages";
import { t } from "../composables/useLocale";
import { assertUserScope, onUserScopeChange, userScopeKnown, userScopeOwner, userScopeVersion } from "./userScope";

let database: Promise<IDBDatabase> | undefined;
function db(): Promise<IDBDatabase> {
  if (!database) database = new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") { reject(new Error(t("utils.draftImages.storageUnavailable"))); return; }
    const request = indexedDB.open("anywhere-private-draft-images", 1);
    request.onupgradeneeded = () => { request.result.createObjectStore("images"); };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(new Error(t("utils.draftImages.storageUnavailable")));
  });
  return database;
}
async function transaction<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const opened = await db();
  return new Promise((resolve, reject) => {
    const tx = opened.transaction("images", mode), request = run(tx.objectStore("images"));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = tx.onerror = () => reject(new Error(t("utils.draftImages.readWriteFailed")));
  });
}
const key = (ref: DraftImageRef) => JSON.stringify([ref.owner, ref.id]);
function bridge(): DraftMediaBridge | undefined { return typeof window !== "undefined" ? window.anywhereDesktop?.draftMedia : undefined; }
let scopeHandshake = Promise.resolve<{ scopeId: string }>({ scopeId: "" });
let mediaOwner: string | null = null;
function changeScope(): void {
  const next = userScopeKnown() ? userScopeOwner() : null, previous = mediaOwner;
  mediaOwner = next;
  const desktop = bridge();
  if (desktop) scopeHandshake = scopeHandshake.catch(() => ({ scopeId: "" })).then(() => desktop.scope(next));
  if (previous && previous !== next && !desktop && typeof indexedDB !== "undefined") {
    void db().then(opened => new Promise<void>((resolve, reject) => {
      const tx = opened.transaction("images", "readwrite"), cursor = tx.objectStore("images").openCursor();
      cursor.onsuccess = () => { const row = cursor.result; if (!row) return; if (JSON.parse(String(row.key))[0] === previous) row.delete(); row.continue(); };
      tx.oncomplete = () => resolve(); tx.onabort = tx.onerror = () => reject(new Error(t("utils.draftImages.cleanupFailed")));
    })).catch(() => {});
  }
}
onUserScopeChange(changeScope);
if (userScopeKnown()) changeScope();

async function context() {
  const version = userScopeVersion(), owner = userScopeKnown() ? userScopeOwner() : null;
  if (!owner) throw new Error(t("utils.draftImages.accountNotReady"));
  const desktop = bridge();
  if (mediaOwner !== owner) changeScope();
  const scope = desktop ? await scopeHandshake : null;
  assertUserScope(version);
  return { version, owner, desktop, scopeId: scope?.scopeId ?? "" };
}
function dataBytes(image: StoredUserImage): Uint8Array {
  if (!image.data) throw new Error("Draft image is missing its inline data");
  const raw = image.data.replace(/^data:[^,]*,/, "");
  return Uint8Array.from(atob(raw), char => char.charCodeAt(0));
}
function dataUrl(bytes: Uint8Array, mediaType: string): string {
  let raw = "";
  for (let at = 0; at < bytes.length; at += 32768) raw += String.fromCharCode(...bytes.subarray(at, at + 32768));
  return `data:${mediaType};base64,${btoa(raw)}`;
}
export const draftImages = {
  async save(image: StoredUserImage): Promise<StoredUserImage> {
    if (image.draftRef) return this.load(image);
    if (!image.data && image.location) return image;
    const state = await context(), bytes = dataBytes(image), mediaType = image.media_type || "";
    if (!["image/png", "image/jpeg", "image/webp", "image/gif"].includes(mediaType) || !bytes.length || bytes.length > 20 * 1024 * 1024) throw new Error(t("utils.draftImages.invalidTypeOrSize"));
    let ref: DraftImageRef;
    if (state.desktop) {
      const result = await state.desktop.put(state.scopeId, mediaType, bytes);
      if (result.status !== "stored") throw new Error(t("utils.draftImages.saveFailed"));
      ref = result.value;
    } else {
      ref = { owner: state.owner, id: crypto.randomUUID(), mediaType, bytes: bytes.length };
      await transaction("readwrite", store => store.add(new Blob([Uint8Array.from(bytes).buffer], { type: mediaType }), key(ref)));
    }
    try { assertUserScope(state.version); } catch (error) {
      if (state.desktop) await state.desktop.remove(state.scopeId, ref).catch(() => {});
      else await transaction("readwrite", store => store.delete(key(ref))).catch(() => {});
      throw error;
    }
    if (ref.owner !== state.owner || ref.mediaType !== mediaType || ref.bytes !== bytes.length) throw new Error("Draft image receipt does not match the source image");
    return { ...image, draftRef: ref };
  },
  async load(image: StoredUserImage): Promise<StoredUserImage> {
    if (!image.draftRef) return image;
    const state = await context(), ref = image.draftRef;
    if (ref.owner !== state.owner) throw new Error(t("utils.draftImages.accountChanged"));
    let bytes: Uint8Array;
    if (state.desktop) {
      const result = await state.desktop.get(state.scopeId, ref);
      if (result.status !== "stored") throw new Error(t("utils.draftImages.restoreFailed"));
      bytes = new Uint8Array(result.value);
    } else {
      const blob = await transaction("readonly", store => store.get(key(ref))) as Blob | undefined;
      if (!(blob instanceof Blob)) throw new Error(t("utils.draftImages.restoreFailed"));
      bytes = new Uint8Array(await blob.arrayBuffer());
    }
    assertUserScope(state.version);
    if (bytes.length !== ref.bytes) throw new Error(t("utils.draftImages.contentIncomplete"));
    return { ...image, media_type: ref.mediaType, data: dataUrl(bytes, ref.mediaType) };
  },
  async remove(image: StoredUserImage): Promise<void> {
    if (!image.draftRef) return;
    const state = await context(), ref = image.draftRef;
    if (ref.owner !== state.owner) return;
    if (state.desktop) { const result = await state.desktop.remove(state.scopeId, ref); if (result.status !== "stored") throw new Error(t("utils.draftImages.cleanupFailed")); }
    else await transaction("readwrite", store => store.delete(key(ref)));
    assertUserScope(state.version);
  },
};
