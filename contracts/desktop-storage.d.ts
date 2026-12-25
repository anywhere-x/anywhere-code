/** Canonical storage producer acknowledgement. A cache read is never a durable write receipt. */
export type StorageWriteResult =
  | { status: "persisted" }
  | { status: "failed"; code: "INVALID_ARGUMENT" | "WRITE_FAILED" | "UNAVAILABLE" | "INVALID_ACK" };

/** Read receipt survives contextBridge without relying on custom Error properties. */
export type StorageReadResult =
  | { status: "read"; value: string | null }
  | { status: "failed"; code: "READ_FAILED" };
