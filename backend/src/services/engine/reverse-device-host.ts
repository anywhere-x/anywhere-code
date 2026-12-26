import { deviceConnectUrl } from "@anywhere-x/device";
import type { OwnerScope, ReverseDeviceOptions, ReverseDeviceConnection } from "@anywhere-x/engine-sdk";
import type { DeviceHostSelectionInput, DeviceHostSelectionFrame } from "../../../../contracts/device-host-selection";
import { EngineContextError, engineFailure, type EngineConnectionRecord, type EngineContext, type TrustedEnginePrincipal } from "./context";
import type { EngineCredentialVault, ReverseDeviceBinding, ReverseDeviceCredential } from "./credential-vault";
import { parseEngineEndpoint } from "./identity";
import type { DeviceDetail } from "../device-resolver";
import { requireDeviceDataRoot } from "../device-data-root";

interface ReverseRuntime {
  start(): Promise<ReverseDeviceConnection>;
  disconnect(): Promise<void>;
  connection(): ReverseDeviceConnection | undefined;
  failure(): Readonly<{ code: string; retryable: false }> | undefined;
  identity(): Promise<{ device_id: string; runtime_instance_id: string }>;
  close(): Promise<void>;
}
export interface ReverseDeviceHostDependencies {
  vault: Pick<EngineCredentialVault, "reserveReverseDevice" | "saveReverseDeviceEndpoint">;
  getScope(): OwnerScope;
  resolveContext(principal: TrustedEnginePrincipal, connectionId: string): EngineContext;
  verifyTarget(principal: TrustedEnginePrincipal, connection: EngineConnectionRecord): Promise<void>;
  assertContext(context: EngineContext): void;
  resolveDevice(deviceRef: string, owner: string): DeviceDetail;
  signProductToken(context: EngineContext): string;
  /**
   * Settle whatever the connector factory needs before it runs, such as naming the Device
   * executable. Awaited once before the first connector of a channel is created; its refusal is
   * the channel's own refusal to open. Absent when the factory needs nothing settled.
   */
  prepareDevice?(): Promise<void>;
  createDevice(options: ReverseDeviceOptions): ReverseRuntime;
}
/**
 * One channel for one remote connection, kept open while that connection allows this computer as a device.
 * Authorized by the connection's own grant, not by a window or a session. `runtime` is one physical Device Runtime
 * for the life of the host: a disconnect ends the socket and keeps the Runtime and its jobs; only `close()` ends it.
 */
interface Entry {
  key: string; connectionId: string; principal: TrustedEnginePrincipal; context: EngineContext; root: string;
  binding: ReverseDeviceBinding; stored: ReverseDeviceCredential;
  runtime: ReverseRuntime; generation: number;
  starting?: Promise<ReverseDeviceConnection>; disconnecting?: Promise<void>; disconnectUnconfirmed?: true;
  dead: boolean; exited?: boolean; closing?: Promise<void>;
  /** Disconnected and not yet reopened: no grant currently keeps this channel open, so late callbacks are refused. */
  suspended: boolean;
  /** The producer's terminal failure, until an explicit retry reopens the channel. */
  failure?: Readonly<{ code: string; retryable: false }>;
  /** SDK activation persists across ordinary network reconnects. */
  activated: boolean;
}
interface LocalActivation {
  context: EngineContext;
  verified?: true;
  work?: Promise<void>;
  error?: unknown;
  retryAt?: number;
}
type LocalActivationMode = { retry: true } | { verifiedRevision: string };
export interface DeviceHostSelectionClaim { ready: Promise<void>; closed: Promise<void>; close(): Promise<void> }
export interface ReverseDeviceWindow { window_id: string; selection_revision: string }
export interface ReverseDeviceProjection { deviceId: string; endpoint: string; credential: string; assertCurrent?(): void }
interface Observer { active: boolean; frame(value: DeviceHostSelectionFrame): void; detach?(): void; lastState?: string }
function unavailable(): never { return engineFailure("DEVICE_UNAVAILABLE", "The product device host is unavailable", 503); }
function failureCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]{0,80}$/.test(code) ? code : "DEVICE_UNAVAILABLE";
}
/**
 * The identity and credentials a channel was opened for. A change to any of these fences the channel. The
 * connection's edit revision is deliberately not part of it: it counts every edit, including ones that leave
 * the Engine and its credentials untouched (a rename, or turning configuration sharing on or off), and those
 * must not make this computer's channel go stale. The two switches are independent.
 */
function channelIdentity(target: EngineContext | EngineConnectionRecord): string {
  const c = "connection" in target ? target.connection : target;
  return JSON.stringify([c.owner_user_id, c.connection_id, c.product_id, c.endpoint, c.credential_ref,
    c.product_auth_version, c.product_key_version, c.transport_key_revision, c.engine_api_version, c.engine_subject, c.principal_scope, c.endpoint_policy]);
}
function channelKey(owner: string, connectionId: string): string { return JSON.stringify([owner, connectionId]); }
/** This computer is not registered with that Engine: the device does not exist from the Engine's point of view. */
function localDeviceNotAvailable(): never { return engineFailure("DEVICE_NOT_AVAILABLE", "This computer is not connected to that Engine", 409); }
function localNotReady(): never { return engineFailure("ENGINE_DEVICE_NOT_READY", "This computer is not connected to that Engine yet", 409); }
function emit(observer: Observer, frame: DeviceHostSelectionFrame): void {
  if (!observer.active) return;
  const state = JSON.stringify(frame);
  if (state === observer.lastState) return;
  observer.lastState = state; observer.frame(frame);
}
function frameOf(entry: Entry): DeviceHostSelectionFrame {
  if (entry.failure) return { state: "error", code: entry.failure.code, retryable: entry.failure.retryable };
  // A channel that was disconnected and not reopened is not registered with that Engine any more.
  if (entry.suspended && !entry.starting) return { state: "error", code: "DEVICE_NOT_AVAILABLE", retryable: false };
  return !entry.disconnecting && entry.runtime.connection() ? { state: "ready" } : { state: "connecting" };
}
export class ReverseDeviceHost {
  private readonly entries = new Map<string, Entry>();
  private readonly retiring = new Set<Entry>();
  // Verification is per grant/target and exists even before a Runtime is constructed. A new host starts with no proof.
  private readonly localActivations = new Map<string, LocalActivation>();
  private readonly localObservers = new Map<string, Set<Observer>>();
  // A connector's URL and scope are fixed. Keep its disconnected Runtime/jobs alive if the target or scope moves.
  private readonly parked = new Map<string, Entry>();
  private timer?: ReturnType<typeof setInterval>;
  private stopped = false;
  private checking?: Promise<void>;
  private closing?: Promise<void>;
  constructor(private readonly dependencies: ReverseDeviceHostDependencies) {}

  /** The request's connection must still let this computer be its device; otherwise the device does not exist there. */
  private resolveLocalContext(principal: TrustedEnginePrincipal, connectionId: string): EngineContext {
    const latest = this.dependencies.resolveContext(principal, connectionId);
    this.dependencies.assertContext(latest);
    if (latest.connection.kind !== "manual_remote" || !latest.connection.local_device_allowed) localDeviceNotAvailable();
    return latest;
  }
  private localDetail(owner: string): DeviceDetail {
    const detail = this.dependencies.resolveDevice("local", owner);
    if (detail.device_id !== "local" || detail.type !== "local") engineFailure("ENGINE_DEVICE_BINDING_CHANGED", "The authorized local device changed");
    return detail;
  }
  /**
   * Re-read the connection a channel was opened for. A change to its identity, endpoint or credentials fences the
   * channel. A withdrawn grant reports the device as not registered with that Engine.
   */
  private authorizeEntry(entry: Entry, generation = entry.generation, signal?: AbortSignal): EngineContext {
    // A channel that is being disconnected, or was disconnected and not reopened, authorizes nothing: a late
    // handshake or token request from the old socket must not revive it.
    if (entry.dead || entry.suspended || entry.disconnecting || this.stopped || signal?.aborted || generation !== entry.generation || this.entries.get(entry.key) !== entry) unavailable();
    const latest = this.resolveLocalContext(entry.principal, entry.connectionId);
    const activation = this.localActivations.get(entry.key);
    if (!activation?.verified || channelIdentity(latest) !== channelIdentity(activation.context)
      || channelIdentity(latest) !== channelIdentity(entry.context)) engineFailure("ENGINE_CONTEXT_STALE", "The engine connection or its credentials changed");
    if (requireDeviceDataRoot(this.localDetail(entry.principal.owner_user_id)) !== entry.root) engineFailure("ENGINE_DEVICE_BINDING_CHANGED", "The authorized local device changed");
    return latest;
  }
  private binding(context: EngineContext, deviceRef: string): ReverseDeviceBinding {
    return { ownerUserId: context.principal.owner_user_id, connectionId: context.connection.connection_id, productId: context.connection.product_id, deviceRef, engineUrl: context.connection.endpoint };
  }
  private localFrame(key: string): DeviceHostSelectionFrame | undefined {
    const activation = this.localActivations.get(key);
    if (activation?.error) return { state: "error", code: failureCode(activation.error), retryable: activation.retryAt !== undefined };
    const entry = this.entries.get(key);
    if (entry?.disconnectUnconfirmed) return { state: "error", code: "DEVICE_DISCONNECT_UNCONFIRMED", retryable: false };
    if (activation?.work && (!entry || entry.suspended)) return { state: "connecting" };
    // An explicit withdrawal is already fenced. Wait for the physical result before publishing it as closed.
    if (entry?.disconnecting && !entry.failure) return undefined;
    return entry ? frameOf(entry) : { state: "error", code: "DEVICE_NOT_AVAILABLE", retryable: false };
  }
  private publishLocal(key: string): void {
    const frame = this.localFrame(key);
    if (!frame) return;
    for (const observer of this.localObservers.get(key) ?? []) emit(observer, frame);
  }
  /**
   * The persisted switch selects which target to admit; it is not itself proof of identity. Startup and first
   * use obtain fresh proof. Create/edit can reuse their proof of the exact row they just committed. An explicit
   * retry supersedes the previous attempt, including when the switch was already on.
   */
  async enable(principal: TrustedEnginePrincipal, connectionId: string, mode?: LocalActivationMode): Promise<void> {
    if (this.stopped) unavailable();
    const key = channelKey(principal.owner_user_id, connectionId);
    let context: EngineContext;
    try { context = this.resolveLocalContext(principal, connectionId); }
    catch (error) {
      // A missing/revoked credential can prevent even capturing a target. Fence the existing activation too.
      if (mode && "retry" in mode) void this.disable(principal.owner_user_id, connectionId).catch(() => {});
      throw error;
    }
    const verifiedRevision = mode && "verifiedRevision" in mode ? mode.verifiedRevision : undefined;
    if (verifiedRevision !== undefined && context.connection.connection_revision !== verifiedRevision) {
      engineFailure("ENGINE_CONTEXT_STALE", "The verified Engine connection changed before opening its channel");
    }
    const existing = this.localActivations.get(key);
    const entry = this.entries.get(key);
    if (!mode && existing && channelIdentity(existing.context) === channelIdentity(context)) {
      if (existing.work) return existing.work;
      if (existing.error && (existing.retryAt === undefined || existing.retryAt > Date.now())) throw existing.error;
      if (entry?.activated) {
        const failure = entry.runtime.failure();
        if (failure) engineFailure(failure.code, "The product device connection failed");
        this.authorizeEntry(entry);
        return;
      }
    }
    const attempt: LocalActivation = { context };
    this.localActivations.set(key, attempt);
    // Record the new attempt before any await so old callbacks and probe results lose their slot immediately.
    let drain: Promise<void> | undefined;
    const current = () => {
      if (this.stopped || this.localActivations.get(key) !== attempt) unavailable();
      const latest = this.resolveLocalContext(principal, connectionId);
      if (channelIdentity(latest) !== channelIdentity(context)) engineFailure("ENGINE_CONTEXT_STALE", "The Engine identity changed during device verification");
      return latest;
    };
    const work = Promise.resolve().then(async () => {
      try {
        current();
        if (verifiedRevision === undefined) await this.dependencies.verifyTarget(principal, context.connection);
      } catch (error) {
        if (this.localActivations.get(key) === attempt && !this.stopped) {
          attempt.error = error;
          // An explicit failed enable stays closed. A transient startup/first-use outage can repeat the probe
          // with a cooldown, but every attempt must still prove identity before constructing a connector.
          const code = failureCode(error);
          const status = (error as { status?: number } | null)?.status;
          const transient = code === "ENGINE_UNAVAILABLE" || code === "ENGINE_TIMEOUT"
            || (code === "ENGINE_IDENTITY_UNAVAILABLE" && (status === 429 || (status !== undefined && status >= 500)));
          if (!mode && transient) attempt.retryAt = Date.now() + 30_000;
        }
        throw error;
      }
      try {
        await drain;
        // Every path that opens a channel passes here, so this is the one place the factory's
        // prerequisite is awaited: a connector is never constructed before it has settled.
        await this.dependencies.prepareDevice?.();
        const latest = current();
        const root = requireDeviceDataRoot(this.localDetail(principal.owner_user_id));
        const active = this.activateEntry(latest, root, key);
        attempt.verified = true;
        active.suspended = false;
        active.failure = undefined;
        this.authorizeEntry(active);
        const generation = active.generation;
        active.activated = true;
        await (active.starting = this.start(active, generation));
        this.authorizeEntry(active, generation);
      } catch (error) {
        if (!attempt.verified && this.localActivations.get(key) === attempt && !this.stopped) attempt.error = error;
        throw error;
      }
    }).finally(() => {
      if (this.localActivations.get(key) !== attempt || this.stopped) return;
      attempt.work = undefined;
      this.publishLocal(key);
    });
    attempt.work = work;
    if (entry && (!entry.suspended || entry.disconnecting)) {
      drain = this.disconnect(entry);
      void drain.catch(() => {});
    }
    this.publishLocal(key);
    this.timer ??= setInterval(() => { void this.revalidate().catch(() => { console.error("[device-host] Product device disconnect remains unconfirmed"); }); }, 5_000);
    this.timer.unref();
    return work;
  }
  private runtimeKey(context: EngineContext, root: string, key: string): string {
    const { endpoint, endpoint_policy, product_id } = context.connection;
    return JSON.stringify([key, product_id, endpoint, endpoint_policy, root]);
  }
  private activateEntry(context: EngineContext, root: string, key: string): Entry {
    const runtimeKey = this.runtimeKey(context, root, key);
    let entry = this.entries.get(key);
    if (entry && this.runtimeKey(entry.context, entry.root, key) !== runtimeKey) {
      this.parked.set(this.runtimeKey(entry.context, entry.root, key), entry);
      this.entries.delete(key);
      entry = undefined;
    }
    entry ??= this.parked.get(runtimeKey) ?? this.create(context, root, key);
    this.parked.delete(runtimeKey);
    entry.context = context;
    entry.principal = context.principal;
    this.entries.set(key, entry);
    return entry;
  }
  private create(context: EngineContext, root: string, key: string): Entry {
    const scope = this.dependencies.getScope(), binding = this.binding(context, "local");
    const stored = this.dependencies.vault.reserveReverseDevice(binding);
    const created: Entry = { key, connectionId: context.connection.connection_id, principal: context.principal, context, root, binding, stored,
      dead: false, suspended: true, activated: false, generation: 0, runtime: undefined as unknown as ReverseRuntime };
    created.runtime = this.dependencies.createDevice({
      deviceId: stored.deviceId, credential: stored.credential, scope: structuredClone(scope),
      ...reverseDeviceTransport(context.connection),
      ...(stored.endpoint ? { endpoint: stored.endpoint } : {}), enablePty: scope.operations.includes("terminal.open"),
      getProductToken: async ({ signal }) => {
        // Every handshake signs a fresh product JWT against the connection as it is right now.
        const latest = this.authorizeEntry(created, created.generation, signal);
        // The SDK asks for a token on every attempt, including each reconnect after a dropped socket. That is
        // when observers learn the channel is connecting again rather than still ready.
        for (const observer of this.localObservers.get(key) ?? []) emit(observer, { state: "connecting" });
        return this.dependencies.signProductToken(latest);
      },
      onEndpoint: async connection => {
        const generation = created.generation; this.authorizeEntry(created, generation, connection.signal);
        const identity = await created.runtime.identity();
        this.authorizeEntry(created, generation, connection.signal);
        if (connection.deviceId !== stored.deviceId || identity.device_id !== stored.deviceId || connection.runtimeInstanceId !== identity.runtime_instance_id) engineFailure("ENGINE_DEVICE_IDENTITY_MISMATCH", "The reverse connector returned a different physical device", 502);
        this.dependencies.vault.saveReverseDeviceEndpoint(binding, stored.deviceId, connection.endpoint);
        created.stored.endpoint = connection.endpoint;
        // The SDK marks the connection usable after this callback resolves.
        setImmediate(() => {
          if (created.dead || created.generation !== generation || connection.signal.aborted || !created.runtime.connection()) return;
          this.publishLocal(key);
        }).unref();
      },
    });
    this.entries.set(key, created);
    return created;
  }
  private async start(entry: Entry, generation: number): Promise<ReverseDeviceConnection> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const connection = await Promise.race([entry.runtime.start(), new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(Object.assign(new Error("Product device connection timed out"), { code: "DEVICE_UNAVAILABLE", retryable: true, status: 503 })), 15_000); timer.unref();
      })]);
      // The socket may drop during the authorization check. Keep the SDK activation alive for its own
      // reconnect loop; publish reads the current connection separately.
      this.authorizeEntry(entry, generation);
      return connection;
    } catch (error) {
      // The producer reported a terminal failure: publish it and keep the Runtime for an explicit retry.
      const failure = generation === entry.generation ? entry.runtime.failure() : undefined;
      if (failure) { entry.failure = failure; this.publishLocal(entry.key); engineFailure(failure.code, "The product device connection failed", 409); }
      throw error;
    } finally { if (timer) clearTimeout(timer); if (generation === entry.generation) entry.starting = undefined; }
  }
  /** Withdraw the channels for one remote connection without stopping their runtimes or jobs. */
  async disable(owner: string, connectionId: string): Promise<void> {
    const key = channelKey(owner, connectionId);
    this.localActivations.delete(key);
    const entry = this.entries.get(key);
    const exits: Promise<void>[] = [];
    if (entry && (!entry.suspended || entry.disconnecting)) exits.push(this.disconnect(entry));
    this.publishLocal(key);
    const results = await Promise.allSettled(exits);
    if (results.some(result => result.status === "rejected")) engineFailure("DEVICE_DISCONNECT_UNCONFIRMED", "Product device disconnection could not be confirmed", 503);
  }
  /**
   * Make sure this computer's channel for a connection is open, and return at once without waiting for it. For
   * the request path: an account other than the host owner gets its channel on its first request, and a channel
   * dropped by a transport failure is reopened. It never opens a channel towards a target that failed
   * verification, and it never throws and never holds the request, which reads the channel's real state itself.
   * In steady state it costs one map read.
   */
  ensureChannel(principal: TrustedEnginePrincipal, connection: EngineConnectionRecord): void {
    if (this.stopped || connection.kind !== "manual_remote" || connection.state !== "active" || !connection.local_device_allowed) return;
    const key = channelKey(principal.owner_user_id, connection.connection_id);
    const attempt = this.localActivations.get(key);
    if (attempt && channelIdentity(attempt.context.connection) === channelIdentity(connection)
      && (attempt.work || (attempt.error && (attempt.retryAt === undefined || attempt.retryAt > Date.now())) || this.entries.get(key)?.activated)) return;
    void this.enable(principal, connection.connection_id).catch(() => { /* The request reads the channel's real state. */ });
  }
  /**
   * Whether a channel for this connection is present and healthy: open or connecting, not fenced, not failed.
   * One map read with no I/O, for the request path to avoid re-resolving an already open channel.
   */
  hasChannel(owner: string, connectionId: string): boolean {
    if (this.stopped) return false;
    const entry = this.entries.get(channelKey(owner, connectionId));
    return Boolean(entry && !entry.dead && !entry.suspended && !entry.disconnecting && !entry.failure && (Boolean(entry.runtime.connection()) || Boolean(entry.starting)));
  }
  /**
   * End the channel's socket and keep its Runtime and jobs. `reason` is the classified cause when the channel is
   * being withdrawn (a revoked grant, a changed binding); it is published to observers as the channel's final
   * state, and never followed by a `connecting` frame that would suggest the channel is still coming back.
   */
  private disconnect(entry: Entry, reason?: string): Promise<void> {
    entry.generation++; entry.starting = undefined; entry.suspended = true; entry.activated = false;
    entry.failure = reason ? { code: reason, retryable: false } : undefined;
    if (entry.dead) return entry.closing ?? Promise.resolve();
    if (entry.disconnecting) return entry.disconnecting;
    const pending = Promise.resolve().then(async () => {
      try { await entry.runtime.disconnect(); }
      catch (error) {
        // Keep both the rejected transport fence and its classified state until shutdown.
        entry.disconnectUnconfirmed = true;
        this.publishLocal(entry.key);
        if (failureCode(error) === "DEVICE_DISCONNECT_UNCONFIRMED") throw error;
        engineFailure("DEVICE_DISCONNECT_UNCONFIRMED", "Product device disconnection could not be confirmed", 503);
      }
      if (entry.disconnecting === pending) {
        entry.disconnecting = undefined;
        this.publishLocal(entry.key);
      }
    });
    entry.disconnecting = pending;
    this.publishLocal(entry.key);
    return pending;
  }
  /** Re-read every open channel's grant. A revoked grant disconnects its channel; other channels are untouched. */
  revalidate(): Promise<void> {
    return this.checking ??= (async () => {
      if (!this.stopped) for (const attempt of this.localActivations.values()) {
        if (attempt.retryAt === undefined || attempt.retryAt > Date.now()) continue;
        // A transient startup probe must be able to recover even with no window or session activity.
        void this.enable(attempt.context.principal, attempt.context.connection.connection_id).catch(() => {});
      }
      const results = await Promise.allSettled([
        ...[...this.entries.values()].map(async entry => {
          if (entry.suspended) return;
          try {
            this.authorizeEntry(entry);
            entry.failure = entry.runtime.failure();
            this.publishLocal(entry.key);
          } catch (error) {
            // Revoked, removed, re-credentialed or the local binding changed: end the socket, never the jobs.
            this.localActivations.delete(entry.key);
            await this.disconnect(entry, failureCode(error));
          }
        }),
      ]);
      if (results.some(result => result.status === "rejected")) engineFailure("DEVICE_DISCONNECT_UNCONFIRMED", "Product device disconnection could not be confirmed", 503);
    })().finally(() => { this.checking = undefined; });
  }
  /**
   * Read-only subscription to one connection's channel state. It never opens a channel: the channel exists because
   * the connection allows this computer, not because someone is watching. Frames report the channel as it is
   * (`connecting`, `ready`, or a classified `error`). `ready` resolves once the channel is ready and rejects with
   * the channel's classified failure, including when no channel exists for that connection. Closing the
   * subscription leaves the channel untouched.
   */
  observe(principal: TrustedEnginePrincipal, input: DeviceHostSelectionInput, assertPrincipalCurrent: () => Promise<void>, onFrame: (frame: DeviceHostSelectionFrame) => void): DeviceHostSelectionClaim {
    if (this.stopped) unavailable();
    if (!input || typeof input.connection_id !== "string" || !input.connection_id || typeof assertPrincipalCurrent !== "function") engineFailure("ENGINE_SELECTION_REQUIRED", "An authenticated subscription is required", 400);
    const context = this.dependencies.resolveContext(principal, input.connection_id);
    this.dependencies.assertContext(context);
    if (context.connection.kind !== "manual_remote") engineFailure("ENGINE_CONNECTION_INVALID", "Only a remote Engine reaches this computer through a channel", 400);
    let resolveClosed!: () => void;
    const closed = new Promise<void>(resolve => { resolveClosed = resolve; });
    const observer: Observer = { active: true, frame: onFrame };
    const key = channelKey(principal.owner_user_id, input.connection_id);
    const detach = () => {
      observer.active = false;
      const observers = this.localObservers.get(key);
      observers?.delete(observer);
      if (observers?.size === 0) this.localObservers.delete(key);
      resolveClosed();
    };
    observer.detach = detach;
    const ready = (async () => {
      await assertPrincipalCurrent();
      if (!observer.active || this.stopped) unavailable();
      const latest = this.dependencies.resolveContext(principal, input.connection_id);
      this.dependencies.assertContext(latest);
      const entry = this.entries.get(key);
      if (!latest.connection.local_device_allowed && !(entry?.suspended && entry.disconnecting)) localDeviceNotAvailable();
      const frame = this.localFrame(key);
      if (frame?.state === "error" && !frame.retryable) engineFailure(frame.code, "This computer's channel to that Engine failed", 409);
      if (entry && !entry.suspended) this.authorizeEntry(entry);
      const attempt = this.localActivations.get(key);
      if (attempt && channelIdentity(latest.connection) !== channelIdentity(attempt.context.connection)) {
        engineFailure("ENGINE_CONTEXT_STALE", "The Engine identity changed during device verification");
      }
      const observers = this.localObservers.get(key) ?? new Set<Observer>();
      observers.add(observer);
      this.localObservers.set(key, observers);
      if (frame?.state === "ready") { emit(observer, frame); return; }
      await new Promise<void>((resolve, reject) => {
        observer.frame = value => {
          onFrame(value);
          if (value.state === "ready") resolve();
          else if (value.state === "error" && !value.retryable) reject(new EngineContextError(value.code, "This computer's channel to that Engine failed", 409));
        };
        void closed.then(() => reject(new EngineContextError("DEVICE_UNAVAILABLE", "The product device host is unavailable", 503)));
        if (frame) emit(observer, frame);
      });
    })().catch(error => {
      try { emit(observer, { state: "error", code: failureCode(error), retryable: false }); }
      finally { detach(); }
      throw error;
    });
    void ready.catch(() => {});
    return { ready, closed, close: async () => detach() };
  }
  /** Copy this computer's current registration for the request's connection. Never opens a channel. */
  async readSelectedLocalShare(context: EngineContext, detail: DeviceDetail, assertPrincipalCurrent: () => Promise<void>): Promise<ReverseDeviceProjection> {
    if (detail.type !== "local" || detail.device_id !== "local") unavailable();
    this.dependencies.assertContext(context);
    if (this.stopped) unavailable();
    await assertPrincipalCurrent();
    const latest = this.resolveLocalContext(context.principal, context.connection.connection_id);
    if (channelIdentity(latest) !== channelIdentity(context)) engineFailure("ENGINE_CONTEXT_STALE", "The engine connection or its credentials changed");
    const root = requireDeviceDataRoot(detail);
    const entry = this.entries.get(channelKey(context.principal.owner_user_id, context.connection.connection_id));
    const connection = entry?.suspended ? undefined : entry?.runtime.connection();
    if (!entry || !connection || entry.disconnecting || entry.dead) localNotReady();
    const generation = entry.generation;
    const assertCurrent = () => {
      this.authorizeEntry(entry, generation);
      this.dependencies.assertContext(context);
      const live = entry!.runtime.connection();
      if (live?.connectionId !== connection.connectionId || live.runtimeInstanceId !== connection.runtimeInstanceId
          || connection.deviceId !== entry!.stored.deviceId || connection.endpoint !== entry!.stored.endpoint || entry!.root !== root) localNotReady();
    };
    assertCurrent();
    return { deviceId: connection.deviceId, endpoint: connection.endpoint, credential: entry.stored.credential, assertCurrent };
  }

  /** Read the local device registration for the request's connection. */
  async lookupSelected(context: EngineContext, detail: DeviceDetail, assertPrincipalCurrent?: () => Promise<void>): Promise<ReverseDeviceProjection> {
    this.dependencies.assertContext(context);
    // A closed host serves nothing; this is reported before any grant is read so the caller is not told the device
    // does not exist when in fact the product device host itself is down.
    if (this.stopped) unavailable();
    if (context.principal.authentication_mode === "authenticated_user" && !assertPrincipalCurrent) engineFailure("ENGINE_PRINCIPAL_REQUIRED", "A current authenticated account verifier is required", 403);
    await assertPrincipalCurrent?.();
    if (detail.type !== "local" || detail.device_id !== "local") localDeviceNotAvailable();
    const root = requireDeviceDataRoot(detail);
    const latest = this.resolveLocalContext(context.principal, context.connection.connection_id);
    if (channelIdentity(latest) !== channelIdentity(context)) engineFailure("ENGINE_CONTEXT_STALE", "The engine connection or its credentials changed");
    const local = this.localDetail(context.principal.owner_user_id);
    if (requireDeviceDataRoot(local) !== root) engineFailure("ENGINE_DEVICE_BINDING_CHANGED", "The authorized local device changed");
    const key = channelKey(context.principal.owner_user_id, context.connection.connection_id);
    const entry = this.entries.get(key);
    const attempt = this.localActivations.get(key);
    if (attempt && channelIdentity(latest) !== channelIdentity(attempt.context)) {
      engineFailure("ENGINE_CONTEXT_STALE", "The Engine identity changed during device verification");
    }
    if (attempt?.error) engineFailure(failureCode(attempt.error), "This computer's channel to that Engine could not be opened");
    if (!entry || entry.suspended) {
      if (attempt?.work) localNotReady();
      engineFailure(entry?.failure?.code ?? "DEVICE_NOT_AVAILABLE", "This computer's channel to that Engine is not open");
    }
    const generation = entry.generation; this.authorizeEntry(entry, generation);
    // Read the producer's own verdict first: a terminal failure is more specific than "not ready".
    entry.failure = entry.runtime.failure();
    if (entry.failure) { this.publishLocal(key); engineFailure(entry.failure.code, "The product device connection failed", 409); }
    const connection = entry.runtime.connection();
    if (!connection || entry.disconnecting || entry.dead || generation !== entry.generation) localNotReady();
    this.dependencies.assertContext(context);
    return { deviceId: entry.stored.deviceId, endpoint: connection.endpoint, credential: entry.stored.credential };
  }
  private drop(entry: Entry): Promise<void> {
    if (entry.exited) return Promise.resolve();
    entry.dead = true; entry.generation++;
    this.retiring.add(entry);
    if (this.entries.get(entry.key) === entry) this.entries.delete(entry.key);
    return entry.closing ??= Promise.resolve().then(() => entry.runtime.close()).then(() => { entry.exited = true; this.retiring.delete(entry); });
  }
  close(): Promise<void> {
    this.stopped = true; if (this.timer) { clearInterval(this.timer); this.timer = undefined; }
    for (const observers of this.localObservers.values()) for (const observer of observers) observer.detach?.();
    this.localActivations.clear();
    return this.closing ??= (async () => {
      const entries = new Set([...this.entries.values(), ...this.parked.values(), ...this.retiring]);
      this.parked.clear();
      const results = await Promise.allSettled([...entries].map(entry => this.drop(entry)));
      if (results.some(result => result.status === "rejected")) engineFailure("DEVICE_CLOSE_UNCONFIRMED", "Product device runtime exit could not be confirmed", 503);
    })().finally(() => { this.closing = undefined; });
  }
}

export function reverseDeviceConnectUrl(baseUrl: string): string {
  return deviceConnectUrl(parseEngineEndpoint(baseUrl).href);
}

function reverseDeviceTransport(connection: EngineContext["connection"]): Pick<ReverseDeviceOptions, "connectUrl" | "allowInsecureWebSocket"> {
  const connectUrl = reverseDeviceConnectUrl(connection.endpoint);
  if (connection.kind === "manual_remote" && connection.endpoint_policy === "explicit_http") {
    return { connectUrl, allowInsecureWebSocket: true };
  }
  return { connectUrl };
}
