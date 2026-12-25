import { onUserScopeReset, userScopeOwner, userScopeVersion } from "../utils/userScope";

export type InputBlockReason = "overflow" | "unconfirmed" | "blocked";
interface SavedInputBlock { reason: InputBlockReason; pending?: Promise<void> }

// A document can be recreated while its PTY still holds a partial line. Session storage
// holds a fixed reason only. The memory copy also covers remounts when storage fails.
const inputBlocks = new Map<string, SavedInputBlock | null>();
const inputBlockPrefix = (owner: string) => `terminal.input-block.v1.${JSON.stringify(owner)}.`;
function inputBlockKey(sessionId?: string, terminalId?: string): string | undefined {
  const owner = userScopeOwner();
  if (!owner || !sessionId || !terminalId) return;
  return inputBlockPrefix(owner) + JSON.stringify([sessionId, terminalId]);
}
function readInputBlock(key: string): SavedInputBlock | undefined {
  if (inputBlocks.has(key)) return inputBlocks.get(key) ?? undefined;
  try {
    const reason = globalThis.sessionStorage?.getItem(key);
    if (reason === "overflow" || reason === "unconfirmed" || reason === "blocked") {
      const block: SavedInputBlock = { reason };
      inputBlocks.set(key, block);
      return block;
    }
  } catch { /* Session storage can be unavailable. */ }
}
function saveInputBlock(key: string, block: SavedInputBlock): void {
  inputBlocks.set(key, block);
  void block.pending?.then(() => { block.pending = undefined; });
  try { globalThis.sessionStorage?.setItem(key, block.reason); }
  catch { /* The memory copy still gates remounts in this document. */ }
}
function removeInputBlock(key: string): void {
  try {
    globalThis.sessionStorage?.removeItem(key);
    inputBlocks.delete(key);
  } catch {
    // A stale storage value must not undo explicit recovery within this document.
    inputBlocks.set(key, null);
  }
}

/** Capture only an authenticated product session and its own PTY. Old callbacks cannot write across account boundaries. */
export function captureTerminalInputRecovery(sessionId?: string, terminalId?: string) {
  const key = inputBlockKey(sessionId, terminalId);
  if (!key) return;
  const version = userScopeVersion();
  const current = () => userScopeVersion() === version;
  return {
    current,
    read: () => current() ? readInputBlock(key) : undefined,
    save: (block: SavedInputBlock) => { if (current()) saveInputBlock(key, block); },
    clear: () => { if (current()) removeInputBlock(key); },
  };
}

let owner = userScopeOwner();
onUserScopeReset(() => {
  const previous = owner;
  owner = userScopeOwner();
  if (!previous || previous === owner) return;
  const prefix = inputBlockPrefix(previous);
  const keys = new Set([...inputBlocks.keys()].filter(key => key.startsWith(prefix)));
  try {
    const storage = globalThis.sessionStorage;
    if (storage) for (let i = 0; i < storage.length; i++) {
      const key = storage.key(i);
      if (key?.startsWith(prefix)) keys.add(key);
    }
  } catch { /* In-memory entries are still cleaned below. */ }
  for (const key of keys) removeInputBlock(key);
});
