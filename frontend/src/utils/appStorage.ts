/** Current product KV boundary: desktop authority, browser storage when no canonical read receipt is available. */
import type { StorageWriteResult } from "../../../contracts/desktop-storage";
interface KeyValueStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

function browserStorage(): KeyValueStorage | null {
  try { return localStorage; } catch { return null; }
}
class CanonicalReadError extends Error {
  readonly code = "READ_FAILED";
  constructor() { super("Desktop canonical storage read failed"); }
}
class CanonicalMutationError extends Error {
  constructor(readonly code: string) { super("Desktop canonical storage mutation failed"); }
}

function desktopStorage(): KeyValueStorage | null {
  const bridge = typeof window !== "undefined" ? window.anywhereDesktop : undefined;
  return bridge && typeof bridge.storageGet === "function" && typeof bridge.storageSet === "function" && typeof bridge.storageRemove === "function" ? {
    getItem: (key) => {
      if (typeof bridge.storageRead !== "function") return bridge.storageGet(key);
      // Decode the producer's plain receipt in this world: Error custom fields do
      // not reliably survive Electron contextBridge exception serialization.
      try {
        const receipt = bridge.storageRead(key);
        if (receipt?.status === "read" && (receipt.value === null || typeof receipt.value === "string")) return receipt.value;
      } catch { /* An available canonical read surface must not turn failure into missing data. */ }
      throw new CanonicalReadError();
    },
    setItem: (key, value) => {
      if (writeAcknowledgement(bridge.storageSet(key, value)).status !== "persisted") throw new Error("desktop canonical write failed");
    },
    removeItem: (key) => {
      let acknowledgement: unknown;
      try { acknowledgement = bridge.storageRemove(key); }
      catch (error) {
        if (typeof bridge.storageRead === "function") throw new CanonicalMutationError("WRITE_FAILED");
        throw error;
      }
      const result = writeAcknowledgement(acknowledgement);
      if (result.status !== "persisted") throw new CanonicalMutationError(result.code);
    },
  } : null;
}

function writeAcknowledgement(value: unknown): StorageWriteResult {
  if (value && typeof value === "object") {
    const result = value as Record<string, unknown>;
    if (result.status === "persisted") return { status: "persisted" };
    if (result.status === "failed" && ["INVALID_ARGUMENT", "WRITE_FAILED", "UNAVAILABLE", "INVALID_ACK"].includes(String(result.code))) {
      return { status: "failed", code: result.code as Extract<StorageWriteResult, { status: "failed" }>["code"] };
    }
  }
  return { status: "failed", code: "INVALID_ACK" };
}

export const appStorage = {
  getItem(key: string): string | null {
    const browser = browserStorage();
    const desktop = desktopStorage();
    if (desktop) {
      try { return desktop.getItem(key); }
      catch (error) {
        if (error instanceof CanonicalReadError) throw error;
        // A legacy/unavailable bridge may fall back; an explicit canonical read failure may not.
      }
    }
    try { return browser ? browser.getItem(key) : null; } catch { return null; }
  },
  setItem(key: string, value: string): void {
    const browser = browserStorage();
    const desktop = desktopStorage();
    for (const storage of [desktop, browser]) {
      if (!storage) continue;
      try {
        storage.setItem(key, value);
        return;
      } catch { /* Fall back if the bridge is unavailable. */ }
    }
  },
  /** Destructive follow-up work requires a producer acknowledgement from the canonical store. */
  setItemDurable(key: string, value: string): StorageWriteResult {
    const bridge = typeof window !== "undefined" ? window.anywhereDesktop : undefined;
    if (bridge) {
      if (typeof bridge.storageSet !== "function") return { status: "failed", code: "UNAVAILABLE" };
      try { return writeAcknowledgement(bridge.storageSet(key, value)); }
      catch { return { status: "failed", code: "WRITE_FAILED" }; }
    }
    const browser = browserStorage();
    if (!browser) return { status: "failed", code: "UNAVAILABLE" };
    try { browser.setItem(key, value); return { status: "persisted" }; }
    catch { return { status: "failed", code: "WRITE_FAILED" }; }
  },
  removeItem(key: string): void {
    // Attempt both stores, but never acknowledge a failed canonical deletion.
    let canonicalFailure: CanonicalMutationError | undefined;
    for (const storage of [desktopStorage(), browserStorage()]) {
      if (!storage) continue;
      try { storage.removeItem(key); }
      catch (error) {
        if (error instanceof CanonicalMutationError) canonicalFailure = error;
      }
    }
    if (canonicalFailure) throw canonicalFailure;
  },
};
