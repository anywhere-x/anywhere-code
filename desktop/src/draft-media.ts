import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import type { IpcMain } from "electron";
import type { DraftImageRef, DraftMediaResult } from "../../contracts/draft-media";

const types = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
type Io = Pick<typeof fs, "mkdirSync" | "writeFileSync" | "openSync" | "fsyncSync" | "closeSync" | "renameSync" | "readFileSync" | "rmSync">;
export function createDraftMedia(root: string, io: Io = fs) {
  const scopes = new Map<number, { owner: string | null; scopeId: string }>();
  const directory = (owner: string) => path.join(root, createHash("sha256").update(owner).digest("hex"));
  const validRef = (ref: DraftImageRef, owner: string) => ref?.owner === owner && /^[0-9a-f-]{36}$/.test(ref.id)
    && types.has(ref.mediaType) && Number.isSafeInteger(ref.bytes) && ref.bytes > 0 && ref.bytes <= 20 * 1024 * 1024;
  const current = (sender: number, scopeId: string) => { const scope = scopes.get(sender); return scope?.scopeId === scopeId ? scope.owner : null; };
  return {
    scope(sender: number, owner: string | null) {
      if (owner !== null && (typeof owner !== "string" || !owner)) throw new Error("invalid media owner");
      const previous = scopes.get(sender);
      if (previous?.owner === owner) return { scopeId: previous.scopeId };
      if (previous?.owner) io.rmSync(directory(previous.owner), { recursive: true, force: true });
      const scope = { owner, scopeId: randomUUID() }; scopes.set(sender, scope); return { scopeId: scope.scopeId };
    },
    put(sender: number, scopeId: string, mediaType: string, data: Uint8Array): DraftMediaResult<DraftImageRef> {
      const owner = current(sender, scopeId);
      if (!owner) return { status: "failed", code: "SCOPE_CHANGED" };
      if (!types.has(mediaType) || !(data instanceof Uint8Array) || !data.length || data.length > 20 * 1024 * 1024) return { status: "failed", code: "INVALID_ARGUMENT" };
      const ref = { owner, id: randomUUID(), mediaType, bytes: data.length }, dir = directory(owner);
      const temporary = path.join(dir, `${ref.id}.tmp`), target = path.join(dir, ref.id);
      try {
        io.mkdirSync(dir, { recursive: true, mode: 0o700 });
        io.writeFileSync(temporary, data, { flag: "wx", mode: 0o600 });
        const descriptor = io.openSync(temporary, "r+");
        try { io.fsyncSync(descriptor); } finally { io.closeSync(descriptor); }
        io.renameSync(temporary, target);
        return { status: "stored", value: ref };
      } catch { try { io.rmSync(temporary, { force: true }); } catch { /* no acknowledgement */ } return { status: "failed", code: "WRITE_FAILED" }; }
    },
    get(sender: number, scopeId: string, ref: DraftImageRef): DraftMediaResult<Uint8Array> {
      const owner = current(sender, scopeId);
      if (!owner) return { status: "failed", code: "SCOPE_CHANGED" };
      if (!validRef(ref, owner)) return { status: "failed", code: "INVALID_ARGUMENT" };
      try { const bytes = io.readFileSync(path.join(directory(owner), ref.id)); if (bytes.length !== ref.bytes) throw new Error("media size mismatch"); return { status: "stored", value: new Uint8Array(bytes) }; }
      catch { return { status: "failed", code: "NOT_FOUND" }; }
    },
    remove(sender: number, scopeId: string, ref: DraftImageRef): DraftMediaResult<null> {
      const owner = current(sender, scopeId);
      if (!owner) return { status: "failed", code: "SCOPE_CHANGED" };
      if (!validRef(ref, owner)) return { status: "failed", code: "INVALID_ARGUMENT" };
      try { io.rmSync(path.join(directory(owner), ref.id), { force: true }); return { status: "stored", value: null }; }
      catch { return { status: "failed", code: "WRITE_FAILED" }; }
    },
  };
}
export function setupDraftMediaIpc(ipc: Pick<IpcMain, "handle">, media: ReturnType<typeof createDraftMedia>): void {
  ipc.handle("anywhere:draft-media:scope", (event, owner: string | null) => media.scope(event.sender.id, owner));
  ipc.handle("anywhere:draft-media:put", (event, scopeId: string, type: string, data: Uint8Array) => media.put(event.sender.id, scopeId, type, data));
  ipc.handle("anywhere:draft-media:get", (event, scopeId: string, ref: DraftImageRef) => media.get(event.sender.id, scopeId, ref));
  ipc.handle("anywhere:draft-media:remove", (event, scopeId: string, ref: DraftImageRef) => media.remove(event.sender.id, scopeId, ref));
}
