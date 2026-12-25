export interface DraftImageRef { owner: string; id: string; mediaType: string; bytes: number }
export type DraftMediaResult<T> = { status: "stored"; value: T } | { status: "failed"; code: "UNAVAILABLE" | "INVALID_ARGUMENT" | "SCOPE_CHANGED" | "WRITE_FAILED" | "NOT_FOUND" };
export interface DraftMediaBridge {
  scope(owner: string | null): Promise<{ scopeId: string }>;
  put(scopeId: string, mediaType: string, data: Uint8Array): Promise<DraftMediaResult<DraftImageRef>>;
  get(scopeId: string, ref: DraftImageRef): Promise<DraftMediaResult<Uint8Array>>;
  remove(scopeId: string, ref: DraftImageRef): Promise<DraftMediaResult<null>>;
}
