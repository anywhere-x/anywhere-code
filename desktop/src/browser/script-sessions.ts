import type { BrowserGuestManager } from "./guest-manager";
import type { BrowserBindingScope } from "../../../contracts/browser-service";
import type { BrowserScriptOwner } from "./script-commands";
import type { BrowserScriptOutput, BrowserScriptTransport } from "./script-contract";
import { runBrowserScript } from "./script-runtime";

type RpcId = string | number;
interface ActiveScript { controller: AbortController; productSessionId: string; key: string }
const owners = new WeakMap<BrowserGuestManager, BrowserScriptSessions>();
export function browserScriptSessions(host: BrowserGuestManager): BrowserScriptSessions {
  let owner = owners.get(host);
  if (!owner) { owner = new BrowserScriptSessions(host); owners.set(host, owner); }
  return owner;
}
function cancelled(): Error { return new Error("浏览器脚本已取消；已发送动作的结果可能不确定"); }
export function browserScriptScopeKey(owner: BrowserScriptOwner, binding: BrowserBindingScope): string {
  return JSON.stringify([owner.userId, owner.scopeId, binding.owner_user_id, binding.connection_id, binding.product_id, binding.product_session_id, binding.engine_session_id]);
}

/** Cross-HTTP cancellation and admission belong to this host, not an ephemeral MCP server instance. */
export class BrowserScriptSessions {
  private readonly active = new Map<string, ActiveScript>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly retiredSessions = new Set<string>();
  private readonly suspendedSessions = new Set<string>();
  private readonly sessionRevisions = new Map<string, number>();
  private revision = 0;
  private scopeRevision = 0;
  constructor(private readonly host: BrowserGuestManager) {
    host.onLifetime(event => {
      // Product session IDs are profile-wide stable identities. Only an explicit restore
      // reopens archive admission; permanent deletion survives every account round trip.
      const revision = ++this.revision;
      if (event.type === "scope-changed") this.scopeRevision = revision;
      if (event.sessionId) {
        this.sessionRevisions.set(event.sessionId, revision);
        if (event.type === "session-destroyed") this.retiredSessions.add(event.sessionId);
        if (event.type === "session-suspended") this.suspendedSessions.add(event.sessionId);
        if (event.type === "session-restored") this.suspendedSessions.delete(event.sessionId);
      }
      if (event.type === "session-restored") return;
      for (const script of this.active.values()) {
        if (event.type === "scope-changed" || script.productSessionId === event.sessionId) script.controller.abort(cancelled());
      }
    });
  }
  /** Capture before HTTP authentication/body awaits, so late pre-archive requests cannot enter after restore. */
  admission(): number { return this.revision; }
  assertAdmission(productSessionId: string, admission: number): void {
    if (this.retiredSessions.has(productSessionId)) throw new Error("产品会话已删除，不能重新创建浏览器页面");
    if (this.suspendedSessions.has(productSessionId)) throw new Error("产品会话已归档，需明确恢复后才能运行浏览器");
    if (admission < this.scopeRevision || admission < (this.sessionRevisions.get(productSessionId) ?? 0)) throw cancelled();
  }
  cancel(scopeKey: string, requestId: RpcId): void {
    this.active.get(JSON.stringify([scopeKey, requestId]))?.controller.abort(cancelled());
  }
  async run(input: {
    owner: BrowserScriptOwner; binding: BrowserBindingScope; requestId: RpcId; admission: number;
    code: string; title: string; timeoutMs: number; signal: AbortSignal;
    transport: (signal: AbortSignal, assertActive: () => void) => BrowserScriptTransport;
    onCommand?: Parameters<typeof runBrowserScript>[0]["onCommand"];
  }): Promise<BrowserScriptOutput> {
    this.assertAdmission(input.owner.productSessionId, input.admission);
    const scopeKey = browserScriptScopeKey(input.owner, input.binding);
    const key = JSON.stringify([scopeKey, input.requestId]);
    if (this.active.has(key)) throw new Error("浏览器脚本 requestId 正在执行，不能重复使用");
    const controller = new AbortController();
    const signal = AbortSignal.any([input.signal, controller.signal, AbortSignal.timeout(input.timeoutMs)]);
    const record: ActiveScript = { controller, productSessionId: input.owner.productSessionId, key };
    this.active.set(key, record);
    const assertActive = () => {
      if (signal.aborted || this.active.get(key) !== record) throw cancelled();
      this.host.assertUserScope(input.owner.userId, input.owner.scopeId);
    };
    const previous = this.queues.get(scopeKey) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>(resolve => { release = resolve; });
    this.queues.set(scopeKey, current);
    let abortWait: (() => void) | undefined;
    try {
      const waiting = new Promise<never>((_resolve, reject) => {
        abortWait = () => reject(cancelled());
        if (signal.aborted) abortWait(); else signal.addEventListener("abort", abortWait, { once: true });
      });
      await Promise.race([previous, waiting]);
      if (abortWait) signal.removeEventListener("abort", abortWait);
      assertActive();
      return await runBrowserScript({
        code: input.code, title: input.title, timeoutMs: input.timeoutMs, signal,
        transport: input.transport(signal, assertActive), onCommand: input.onCommand, assertActive,
      });
    } catch (error) {
      const message = signal.aborted
        ? (signal.reason instanceof Error && signal.reason.name === "TimeoutError" ? "浏览器脚本执行超时；已发送动作的结果可能不确定" : cancelled().message)
        : error instanceof Error ? error.message : "浏览器脚本执行失败";
      return { content: [{ type: "text", text: message }], isError: true };
    } finally {
      if (abortWait) signal.removeEventListener("abort", abortWait);
      controller.abort(cancelled());
      if (this.active.get(key) === record) this.active.delete(key);
      // A cancelled queued request cannot release its successors before its predecessor settles.
      void previous.finally(release);
      if (this.queues.get(scopeKey) === current) void current.then(() => { if (this.queues.get(scopeKey) === current) this.queues.delete(scopeKey); });
    }
  }
}
