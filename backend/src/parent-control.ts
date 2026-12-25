/** Private parent IPC: fixed shutdown plus the read-only quit-status query answered from the local Engines. */
export function bindParentControl(
  parent: Pick<NodeJS.Process, 'on' | 'once' | 'send'>,
  stop: () => void,
  readWorking?: () => Promise<number | null>,
): void {
  if (typeof parent.send !== 'function') return;
  // Serialize queries: each quit decision reads one committed snapshot; concurrent queries reuse the in-flight read.
  let inFlight: Promise<number | null> | undefined;
  const readOnce = (): Promise<number | null> => {
    inFlight ??= (async () => {
      try {
        const count = readWorking ? await readWorking() : null;
        // A read failure or malformed count is unknown (null); it is never reported as idle 0.
        return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? count : null;
      } catch { return null; }
      finally { inFlight = undefined; }
    })();
    return inFlight;
  };
  parent.on('message', (message: unknown) => {
    if (typeof message !== 'object' || message === null || !('type' in message)) return;
    if (message.type === 'anywhere:shutdown') { stop(); return; }
    if (message.type !== 'anywhere:quit-status') return;
    const requestId = 'requestId' in message ? message.requestId : undefined;
    if (typeof requestId !== 'string' || !requestId) return;
    void readOnce().then(working => {
      // The send callback absorbs an asynchronous disconnect: a vanished parent is not an error here.
      try { parent.send!({ type: 'anywhere:quit-status-result', requestId, working }, () => {}); } catch { /* The parent may already be gone. */ }
    });
  });
  parent.once('disconnect', stop);
}
