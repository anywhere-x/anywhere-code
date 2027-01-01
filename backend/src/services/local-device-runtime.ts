import { createHash } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import path from 'node:path';
import { connectLocalDevice, FileWriteError, newRequestId, type AuthAuthContext, type Device,
  type LocalDevice, type LocalDeviceReady, type OwnerScope } from '@anywhere-x/engine-sdk';
import { productConfig } from '../config';
import { LocalDeviceScope, localDeviceFailure as failure } from './local-device-scope';

const terminalFollowOperations = [
  'terminal.open', 'terminal.status', 'terminal.input', 'terminal.resize', 'terminal.output', 'terminal.close',
] as const;

interface Binding {
  device: LocalDevice;
  scope: LocalDeviceScope;
}
interface Controller {
  startup: AbortController;
  binding: Promise<Binding>;
}

const devices = new Map<string, Controller>();
const productRoot = path.resolve(__dirname, '../../..');
let hostScope: OwnerScope | undefined;
let stopping: Promise<void> | undefined;

/**
 * The executable of the product's own local Device: the desktop app's under engine/bin, or the one
 * the installed Device platform package ships, named by the entry package `@anywhere-x/device`.
 *
 * A development checkout has no engine/bin of its own: its engine and device are npm packages. The
 * Device comes from its own platform package, `@anywhere-x/device-<os>-<cpu>`, resolved through the
 * entry package; the engine platform package carries the engine only. The product names that
 * executable to the engine and never guesses a location.
 *
 * No environment variable designates the program. The refusal of a missing or unusable package is
 * the entry package's own structured error and is passed through unchanged.
 */
export async function localDeviceExecutable(): Promise<string> {
  const bundled = path.join(productRoot, 'engine', 'bin', process.platform === 'win32' ? 'anywhere-device.exe' : 'anywhere-device');
  if (isExecutableFile(bundled)) return bundled;
  const { deviceExecutable } = await import('@anywhere-x/device');
  return deviceExecutable();
}

/**
 * `localDeviceExecutable`, settled once for this process and then remembered, for a caller that
 * must name the executable synchronously: a factory the SDK constructs without awaiting.
 *
 * The reverse-device host awaits this before it constructs a connector, so the factory then reads
 * a settled outcome. A refusal is remembered like a path: a Device that is not installed is not
 * looked up again on every attempt, and the reason is reported each time unchanged.
 */
let outcome: { executable: string } | { refusal: unknown } | undefined;
let lookup: Promise<string> | undefined;
export function preparedLocalDeviceExecutable(): Promise<string> {
  lookup ??= localDeviceExecutable().then(
    executable => { outcome = { executable }; return executable; },
    refusal => { outcome = { refusal }; throw refusal; },
  );
  return lookup;
}
export function requirePreparedLocalDeviceExecutable(): string {
  if (!outcome) throw new Error('The local Device executable is being named before its lookup settled');
  if ('refusal' in outcome) throw outcome.refusal;
  return outcome.executable;
}

function isExecutableFile(file: string): boolean {
  try {
    if (!statSync(file).isFile()) return false;
    accessSync(file, constants.X_OK);
    return true;
  } catch { return false; }
}

/** Both direct controllers and reverse connectors borrow the same explicit host authority. */
export function configureProductLocalRuntimeScope(scope: OwnerScope): void {
  if (devices.size || stopping) failure('REQUEST_CONFLICT', 'Local Runtime authority cannot change while a controller is active', 409);
  hostScope = structuredClone(scope);
}

export function productLocalRuntimeScope(): OwnerScope {
  if (stopping) failure('DEVICE_UNAVAILABLE', 'Local Device Runtime is stopping', 503);
  if (!hostScope) failure('ENGINE_DEVICE_HOST_SCOPE_REQUIRED', 'Local Device Runtime host scope has not been explicitly configured', 409);
  return structuredClone(hostScope);
}

/** A borrowed SDK view never changes the host's operation and path authorization. */
export class ProductLocalDevice implements Device {
  constructor(private readonly device: LocalDevice, private readonly scope: LocalDeviceScope,
    private readonly runtimeInstanceId: string) {}

  get deviceId(): string { return this.device.deviceId; }
  get root(): string { return this.device.root; }

  withRoot(root: string): ProductLocalDevice {
    return new ProductLocalDevice(this.device.withRoot(root), this.scope, this.runtimeInstanceId);
  }
  withContext(authContext: AuthAuthContext): ProductLocalDevice {
    return new ProductLocalDevice(this.device.withContext(authContext), this.scope, this.runtimeInstanceId);
  }

  private require(operation: string): void {
    if (!this.scope.operations.has(operation)) failure('PERMISSION_DENIED', 'Operation is outside the Local Device host scope', 403);
  }

  private canOpenTerminal(facts: LocalDeviceReady): boolean {
    return facts.terminal_follow === true && this.scope.hasPaths('read')
      && terminalFollowOperations.every(operation => this.scope.operations.has(operation));
  }

  async localCapabilities(options?: { probeSandbox?: boolean }): Promise<LocalDeviceReady> {
    this.require('capabilities');
    const facts = await this.device.localCapabilities(options);
    const terminalFollow = this.canOpenTerminal(facts);
    return Object.freeze({ ...facts, terminal_follow: terminalFollow,
      file_stat_hash: this.scope.operations.has('file.stat') && this.scope.hasPaths('read') && facts.file_stat_hash,
      file_create_new: this.scope.operations.has('file.write') && this.scope.hasPaths('write') && facts.file_create_new });
  }

  async capabilities(): Promise<Awaited<ReturnType<Device['capabilities']>>> {
    return this.localCapabilities();
  }

  private permissionGate<Args extends unknown[], Result>(operation: string, call: (...args: Args) => Promise<Result>) {
    return async (...args: Args): Promise<Result> => {
      this.require(operation);
      return call(...args);
    };
  }

  private target(access: 'read' | 'write', pathname: string, root?: string, kind?: 'entry' | 'subtree' | 'directory') {
    return this.scope.isUnrestricted(access) ? pathname : this.scope.target(this.device, access, pathname, root ?? this.root, kind);
  }

  readonly files: Device['files'] = {
    read: this.permissionGate('file.read', async (pathname, options) => {
      const captured = options && { ...options };
      return this.device.files.read(await this.target('read', pathname, captured?.root), captured);
    }),
    stat: this.permissionGate('file.stat', (pathname, options) => this.scope.stat(this.device, pathname, options && { ...options })),
    list: this.permissionGate('file.list', async (pathname, options) => {
      const captured = options && { ...options };
      if (this.scope.isUnrestricted('read')) return this.device.files.list(pathname, captured);
      const target = await this.target('read', pathname, captured?.root);
      const listing = await this.device.files.list(target, captured);
      // The Device lists one level without following child links. Omit entries denied by the product scope.
      return { ...listing, entries: listing.entries.filter(entry => !this.scope.isDenied(this.scope.joinEntry(target, entry.name))) };
    }),
    mkdir: this.permissionGate('file.mkdir', async (pathname, options) => {
      const captured = options && { ...options };
      return this.device.files.mkdir(await this.target('write', pathname, captured?.root, 'directory'), captured);
    }),
    delete: this.permissionGate('file.delete', async (pathname, options) => {
      const captured = options && { ...options };
      return this.device.files.delete(await this.target('write', pathname, captured?.root, 'subtree'), captured);
    }),
    move: this.permissionGate('file.move', async (from, to, options) => {
      const captured = options && { ...options };
      const source = await this.target('write', from, captured?.root, 'subtree');
      const destination = await this.target('write', to, captured?.root, 'subtree');
      return this.device.files.move(source, destination, captured);
    }),
    write: async (pathname, bytes, options) => {
      const captured = { ...options, requestId: options?.requestId ?? newRequestId() };
      let target: string;
      try {
        this.require('file.write');
        target = await this.target('write', pathname, captured.root, captured.createNew === true ? 'entry' : undefined);
      } catch (error) {
        const code = (error as { code?: string } | null)?.code ?? 'INVALID_ARGUMENT';
        throw new FileWriteError(code, error instanceof Error ? error.message : 'Local write authorization failed', {
          request_id: captured.requestId, device_id: this.deviceId, runtime_instance_id: this.runtimeInstanceId,
        }, 'not_sent', 'not_executed');
      }
      return this.device.files.write(target, bytes, captured);
    },
  };

  readonly exec: Device['exec'] = this.permissionGate('exec', async (command, options) => {
    const authorized = await this.scope.command(this.device, options && structuredClone(options));
    return this.device.exec(command, authorized);
  });
  readonly terminalOpen: Device['terminalOpen'] = async (command, options) => {
    this.require('terminal.open');
    const captured = structuredClone(options);
    const facts = await this.device.localCapabilities();
    if (!this.canOpenTerminal(facts)) {
      failure('DEVICE_UNSUPPORTED', 'Interactive Local terminals require authorized continuous output and terminal controls', 400);
    }
    const device = captured.root === undefined ? this.device : this.device.withRoot(captured.root);
    const authorized = await this.scope.command(device, captured);
    // Local SDK probes on explicit sandbox requests before sending terminal.open.
    return device.terminalOpen(command, { ...captured, ...authorized });
  };

  // A Local PTY belongs exclusively to this product's private IPC child. Its
  // handles cannot survive replacement or be queried through the new child.
  hasReplacedTerminalRuntime(stableDeviceId: string, runtimeInstanceId: string): boolean {
    this.require('terminal.status');
    return stableDeviceId === this.deviceId && !!runtimeInstanceId && !!this.runtimeInstanceId
      && runtimeInstanceId !== this.runtimeInstanceId;
  }

  readonly terminalStatus: Device['terminalStatus'] = this.permissionGate('terminal.status', (...args) => this.device.terminalStatus(...args));
  readonly terminalRuntimeStatus: Device['terminalRuntimeStatus'] = this.permissionGate('terminal.status', (...args) => this.device.terminalRuntimeStatus(...args));
  readonly terminalInput: Device['terminalInput'] = this.permissionGate('terminal.input', (...args) => this.device.terminalInput(...args));
  readonly terminalResize: Device['terminalResize'] = this.permissionGate('terminal.resize', (...args) => this.device.terminalResize(...args));
  readonly terminalClose: Device['terminalClose'] = this.permissionGate('terminal.close', (...args) => this.device.terminalClose(...args));

  async *terminalOutput(...args: Parameters<Device['terminalOutput']>): ReturnType<Device['terminalOutput']> {
    this.require('terminal.output');
    yield* this.device.terminalOutput(...args);
  }
}

/** Product owns one Rust IPC controller per local host profile. Each call receives its own root and context. */
export async function localProductDevice(root: string, authContext: AuthAuthContext): Promise<ProductLocalDevice> {
  if (stopping) failure('DEVICE_UNAVAILABLE', 'Local Device Runtime is stopping', 503);
  const scope = hostScope;
  if (!scope) failure('PERMISSION_DENIED', 'Local Device Runtime host scope has not been explicitly configured', 403);
  const context = structuredClone(authContext);
  // The transport and host profile identify the local executor. Catalogue
  // references, request roots and caller context only select a borrowed view.
  const key = JSON.stringify([productConfig.localDeviceDataRoot, 'local']);
  let controller = devices.get(key);
  if (!controller) {
    LocalDeviceScope.validate(scope);
    const stableId = 'product-local-' + createHash('sha256').update(key).digest('hex');
    const startup = new AbortController();
    const binding = localDeviceExecutable().then(executablePath =>
      connectLocalDevice({ executablePath, deviceId: stableId, root, authContext: context, signal: startup.signal }))
      .then(async device => {
      try { return { device, scope: await LocalDeviceScope.bind(scope, device) }; }
      catch (error) { await device.close(); throw error; }
    });
    const owned = { startup, binding };
    devices.set(key, owned);
    void binding.catch(() => { if (!stopping && devices.get(key) === owned) devices.delete(key); });
    controller = owned;
  }
  const borrowed = await controller.binding;
  let facts: LocalDeviceReady;
  try {
    facts = await borrowed.device.localCapabilities();
  } catch (error) {
    // Retire a closed binding so a subsequent explicit request may connect again.
    if ((error as { code?: string } | null)?.code === 'DEVICE_UNAVAILABLE' && !stopping) {
      await borrowed.device.close();
      if (!stopping && devices.get(key) === controller) devices.delete(key);
    }
    throw error;
  }
  if (stopping || devices.get(key) !== controller) failure('DEVICE_UNAVAILABLE', 'Local Device Runtime is stopping', 503);
  return new ProductLocalDevice(borrowed.device.withContext(context).withRoot(root), borrowed.scope, facts.runtime_instance_id);
}

/** Product host shutdown only. Cancel pending starts and await each owned process. */
export async function closeLocalTerminalRuntime(): Promise<void> {
  if (stopping) return stopping;
  const active = [...devices.entries()];
  stopping = Promise.resolve().then(async () => {
    const outcomes = await Promise.allSettled(active.map(async ([key, controller]) => {
      controller.startup.abort();
      const binding = await controller.binding.catch(() => undefined);
      await binding?.device.close();
      devices.delete(key);
    }));
    const failed = outcomes.find(outcome => outcome.status === 'rejected');
    if (failed) throw failed.reason;
  });
  try { await stopping; } finally { stopping = undefined; }
}
