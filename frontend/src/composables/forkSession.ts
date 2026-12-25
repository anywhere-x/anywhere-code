/** One fork click: concurrent calls are deduplicated, and a retry after partial success keeps the request identity and the sessions already created. */
export function createForkAction(deps: {
  requestId(): string;
  fork(sessionId: string, checkpointId: string, requestId: string): Promise<{ id: string }>;
  refresh(sessionId: string): Promise<unknown>;
  open(sessionId: string, sourceSessionId: string): Promise<unknown>;
}): (sessionId: string, checkpointId: string) => Promise<void> {
  const attempts = new Map<string, { requestId: string; result?: { id: string }; pending?: Promise<void> }>();
  return (sessionId, checkpointId) => {
    const key = JSON.stringify([sessionId, checkpointId]);
    let attempt = attempts.get(key);
    if (attempt?.pending) return attempt.pending;
    if (!attempt) {
      attempt = { requestId: deps.requestId() };
      attempts.set(key, attempt);
    }
    const current = attempt;
    current.pending = (async () => {
      current.result ??= await deps.fork(sessionId, checkpointId, current.requestId);
      await deps.refresh(current.result.id);
      await deps.open(current.result.id, sessionId);
      attempts.delete(key);
    })().finally(() => { current.pending = undefined; });
    return current.pending;
  };
}
