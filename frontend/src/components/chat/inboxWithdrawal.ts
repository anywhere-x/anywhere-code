import { computed, shallowReactive } from "vue";
import type { SessionWithdrawalResponseDTO } from "../../../../contracts/session-withdrawal";

/** Request state belongs to the timeline host, so remounting a bubble cannot resend a withdrawal. */
export function createInboxWithdrawal(options: {
  allowed(): boolean;
  identity(): string;
  unreadArrival(requestId: string, entryKey?: string): number | undefined;
  withdraw(requestId: string, expectedArrival: number): Promise<SessionWithdrawalResponseDTO>;
  /** Preparation captures original content; success still delivers after the view has gone away. */
  prepareRecovery?(requestId: string, entryKey?: string): (() => void | Promise<void>) | undefined;
  onMissing(): void;
  onError(error: unknown): void;
}) {
  let disposed = false;
  const pending = shallowReactive(new Map<string, {
    identity: string; requestId: string; entryKey?: string; arrival: number; awaitingInbox: boolean;
  }>());
  const keyFor = (identity: string, requestId: string) => JSON.stringify([identity, requestId]);
  return {
    of: (requestId: string, entryKey?: string) => computed(() => pending.has(keyFor(options.identity(), entryKey ?? requestId))),
    dispose() { disposed = true; pending.clear(); },
    reconcile() {
      const identity = options.identity();
      for (const [key, request] of pending) {
        if (request.awaitingInbox && (request.identity !== identity || options.unreadArrival(request.requestId, request.entryKey) !== request.arrival)) {
          pending.delete(key);
        }
      }
    },
    async withdraw(requestId: string, entryKey?: string): Promise<void> {
      if (disposed || !options.allowed()) return;
      const arrival = options.unreadArrival(requestId, entryKey);
      if (arrival === undefined) return;
      const identity = options.identity();
      const key = keyFor(identity, entryKey ?? requestId);
      if (pending.has(key)) return;
      const isCurrent = () => !disposed && identity === options.identity();
      pending.set(key, { identity, requestId, entryKey, arrival, awaitingInbox: false });
      let receipt: SessionWithdrawalResponseDTO | undefined;
      try {
        const recover = options.prepareRecovery?.(requestId, entryKey);
        receipt = await options.withdraw(requestId, arrival);
        if (receipt.status === "withdrawn") await recover?.();
        if (isCurrent() && receipt.status === "not_found") options.onMissing();
      } catch (error) {
        if (isCurrent()) options.onError(error);
      } finally {
        // Keep the stale button disabled until the existing SSE delivers the updated inbox.
        if (receipt && isCurrent() && options.unreadArrival(requestId, entryKey) === arrival) {
          pending.set(key, { identity, requestId, entryKey, arrival, awaitingInbox: true });
        } else {
          pending.delete(key);
        }
      }
    },
  };
}
