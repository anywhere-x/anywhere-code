import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { DEVICE_OPERATION_GRANTS } from '@anywhere-x/device-protocol';
import { EngineStartupError } from '@anywhere-x/engine-runtime';

const state = vi.hoisted(() => ({ root: '', upgrade: vi.fn(), start: vi.fn(), stop: vi.fn(), setUrl: vi.fn() }));
vi.mock('@anywhere-x/engine-runtime', async (importOriginal) => ({
  ...await importOriginal<typeof import('@anywhere-x/engine-runtime')>(),
  upgradeEngineDatabase: state.upgrade, startEngine: (...args: unknown[]) => state.start(...args),
  stopEngine: (...args: unknown[]) => state.stop(...args),
}));
// Which executable is started is resolved elsewhere; here it is a fixed path the assertions can name.
vi.mock('./executable', () => ({ resolveEngineExecutable: async () => '/fixture/anywhere-engine' }));
// The Device executable is settled once at startup, before the engine is started, and is resolved elsewhere;
// here it is the fixed absolute path the product hands the engine, as the start's configuration must name it.
vi.mock('../local-device-runtime', () => ({ requirePreparedLocalDeviceExecutable: () => '/fixture/bin/anywhere-device' }));
vi.mock('../../config', () => ({ productConfig: { get dataRoot() { return state.root; } }, setRuntimeEngineUrl: (...args: unknown[]) => state.setUrl(...args) }));
import { startEmbeddedEngine, stopEmbeddedEngine } from './runtime';
import { followAddress, freshStart } from './runtime.test-support';

afterEach(async () => {
  await stopEmbeddedEngine();
  if (state.root) fs.rmSync(state.root, { recursive: true, force: true });
  vi.clearAllMocks();
  vi.restoreAllMocks();
});

it('gives the embedded engine its own SDK Local Runtime profile and explicit host scope', async () => {
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-local-config-'));
  state.start.mockResolvedValue({ baseUrl: 'http://127.0.0.1:19111', pid: 123 });
  state.stop.mockResolvedValue(undefined);
  await expect(startEmbeddedEngine({ profile: { initializeNewProfile: true, hasHistoricalData: false }, onAddress: followAddress })).resolves.toBe('http://127.0.0.1:19111');
  expect(state.upgrade).toHaveBeenCalledWith({ executablePath: '/fixture/anywhere-engine', dataDir: path.join(state.root, 'engine'), sqlitePath: 'engine.db' });
  expect(state.upgrade.mock.invocationCallOrder[0]).toBeLessThan(state.start.mock.invocationCallOrder[0]);
  const options = state.start.mock.calls[0][0];
  expect(options.config.server.local_devices).toBe('allow');
  expect(options.config.server.local_runtime).toEqual({
    device_executable: '/fixture/bin/anywhere-device',
    profile_dir: path.join(state.root, 'engine', 'local-runtime'),
    scope: { operations: [...DEVICE_OPERATION_GRANTS], read_roots: [path.parse(state.root).root], write_roots: [path.parse(state.root).root], deny_roots: [], allow_unsandboxed: true },
  });
  // The shape the engine's configuration documents: the device executable first, then the profile and the scope.
  expect(Object.keys(options.config.server.local_runtime)).toEqual(['device_executable', 'profile_dir', 'scope']);
  expect(options.config.server.local_runtime.profile_dir).not.toContain('runtime-profiles');
  expect(path.isAbsolute(options.config.server.local_runtime.device_executable)).toBe(true);
  await startEmbeddedEngine(freshStart); expect(state.start).toHaveBeenCalledOnce();
  await stopEmbeddedEngine(); expect(state.stop).toHaveBeenCalledOnce();
});

it('logs the SDK startup diagnostic without changing the startup failure', async () => {
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-startup-diagnostic-'));
  const diagnostic = 'Engine failed: cannot initialize SQLite store: SQLite schema version mismatch (found 10, expected 11). Use a compatible engine or back up and upgrade the database.';
  const failure = new EngineStartupError('引擎启动即退（退出码 1）。', diagnostic);
  state.start.mockRejectedValueOnce(failure);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});

  await expect(startEmbeddedEngine({ profile: { initializeNewProfile: true, hasHistoricalData: false }, onAddress: followAddress })).rejects.toBe(failure);
  expect(log.mock.calls).toEqual([[`[engine-runtime] ${diagnostic}`]]);
  expect(state.setUrl).not.toHaveBeenCalled();
});

it('keeps a generic failure when the SDK reports no startup diagnostic', async () => {
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-startup-diagnostic-'));
  const failure = new EngineStartupError('引擎启动即退（退出码 1）。');
  state.start.mockRejectedValueOnce(failure);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});

  await expect(startEmbeddedEngine({ profile: { initializeNewProfile: true, hasHistoricalData: false }, onAddress: followAddress })).rejects.toBe(failure);
  expect(log).not.toHaveBeenCalled();
  expect(state.setUrl).not.toHaveBeenCalled();
});

it('does not pass an unclassified SDK error or its fields to startup logging', async () => {
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-startup-diagnostic-'));
  state.start.mockRejectedValueOnce(Object.assign(new Error('config fixture-secret'), {
    diagnostic: 'stderr fixture-token',
  }));
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});

  await expect(startEmbeddedEngine({ profile: { initializeNewProfile: true, hasHistoricalData: false }, onAddress: followAddress })).rejects.toThrow(/^The embedded engine could not start\.$/);
  expect(log).not.toHaveBeenCalled();
  expect(state.setUrl).not.toHaveBeenCalled();
});

it('never starts or publishes the engine after an offline upgrade failure', async () => {
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-upgrade-'));
  state.upgrade.mockRejectedValueOnce(new EngineStartupError('upgrade failed'));
  await expect(startEmbeddedEngine({ profile: { initializeNewProfile: true, hasHistoricalData: false }, onAddress: followAddress })).rejects.toThrow('upgrade failed');
  expect(state.start).not.toHaveBeenCalled();
  expect(state.setUrl).not.toHaveBeenCalled();
});

// A replacement that comes up but cannot be followed is a fault like any other: the product must try
// again on the backoff, not stay degraded until something else happens. The first start sets the
// generation the supervisor holds; the replacement is a start of its own and moves that generation
// before the product tries to follow it, so a failure to follow must not read as a stop.
it('keeps replacing the engine when a replacement starts but the product cannot follow it', async () => {
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-unfollowed-'));
  const first = { baseUrl: 'http://127.0.0.1:19121', pid: 211, child: Object.assign(new EventEmitter(), { exitCode: null, signalCode: null }) };
  const second = { baseUrl: 'http://127.0.0.1:19122', pid: 212, child: Object.assign(new EventEmitter(), { exitCode: null, signalCode: null }) };
  const third = { baseUrl: 'http://127.0.0.1:19123', pid: 213, child: Object.assign(new EventEmitter(), { exitCode: null, signalCode: null }) };
  state.stop.mockResolvedValue(undefined);
  state.start.mockResolvedValueOnce(first).mockResolvedValueOnce(second).mockResolvedValueOnce(third);
  const followed: string[] = [];
  await startEmbeddedEngine({ profile: { initializeNewProfile: true, hasHistoricalData: false },
    onAddress: async (address) => { followed.push(address); if (address === second.baseUrl) throw new Error('Engine identity transport failed'); } });
  expect(followed).toEqual([first.baseUrl]);

  // The engine dies behind the product's back; the replacement comes up, and the product cannot follow it.
  first.child.emit('exit', null, 'SIGKILL');
  await vi.waitFor(() => expect(followed).toEqual([first.baseUrl, second.baseUrl, third.baseUrl]), { timeout: 5_000 });
  // The replacement that could not be followed was stopped, and the product is healthy on the one after it.
  expect(state.stop.mock.calls.map((call) => (call[0] as { pid: number }).pid)).toEqual([second.pid]);
  const { embeddedEngineStatus } = await import('./runtime');
  expect(embeddedEngineStatus()).toMatchObject({ state: 'healthy', restarts: 2, pid: third.pid });
});

// A start that fails is one more attempt of the same fault, not a fresh first one: the backoff grows
// from attempt to attempt instead of every retry being immediate. The clock is advanced to the
// moment each next delay would have elapsed, and what is read at each moment is the count the
// product itself keeps of attempts, `/api/health` reports it. With a reset, every delay would be
// zero and the first tick would run attempt after attempt; with the backoff, one per step.
it('backs off further each time a replacement fails to start', async () => {
  vi.useFakeTimers();
  try {
    state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-backoff-'));
    const first = { baseUrl: 'http://127.0.0.1:19131', pid: 311, child: Object.assign(new EventEmitter(), { exitCode: null, signalCode: null }) };
    state.stop.mockResolvedValue(undefined);
    state.start.mockResolvedValueOnce(first);
    state.start.mockRejectedValue(new Error('exit 1'));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    await startEmbeddedEngine({ profile: { initializeNewProfile: true, hasHistoricalData: false }, onAddress: followAddress });
    const { embeddedEngineStatus } = await import('./runtime');
    const restarts = () => embeddedEngineStatus().restarts;

    // The engine dies: attempt 1 is scheduled at once and fails when the clock next ticks.
    first.child.emit('exit', null, 'SIGKILL');
    expect(restarts()).toBe(1);
    const steps = [0, 1000, 2000, 4000, 8000, 16000];
    for (const [index, ms] of steps.entries()) {
      await vi.advanceTimersByTimeAsync(ms);
      // The attempt that ran at this tick failed and scheduled the one after it.
      expect(restarts()).toBe(index + 2);
    }
    expect(state.start).toHaveBeenCalledTimes(1 + steps.length);
    expect(embeddedEngineStatus().state).toBe('degraded');
  } finally { vi.useRealTimers(); }
});

// A start from stopped is a new life. What the product reports about the engine that is running
// must not carry a count over from an engine it stopped earlier in the same process.
it('reports a fresh start as never having restarted, whatever an earlier run in this process counted', async () => {
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-fresh-'));
  const a = { baseUrl: 'http://127.0.0.1:19141', pid: 411, child: Object.assign(new EventEmitter(), { exitCode: null, signalCode: null }) };
  const b = { baseUrl: 'http://127.0.0.1:19142', pid: 412, child: Object.assign(new EventEmitter(), { exitCode: null, signalCode: null }) };
  const c = { baseUrl: 'http://127.0.0.1:19143', pid: 413, child: Object.assign(new EventEmitter(), { exitCode: null, signalCode: null }) };
  state.stop.mockResolvedValue(undefined);
  state.start.mockResolvedValueOnce(a).mockResolvedValueOnce(b).mockResolvedValueOnce(c);
  const { embeddedEngineStatus } = await import('./runtime');
  await startEmbeddedEngine({ profile: { initializeNewProfile: true, hasHistoricalData: false }, onAddress: followAddress });
  a.child.emit('exit', null, 'SIGKILL');
  await vi.waitFor(() => expect(embeddedEngineStatus()).toMatchObject({ state: 'healthy', restarts: 1, pid: b.pid }));
  await stopEmbeddedEngine();

  await startEmbeddedEngine({ profile: { initializeNewProfile: false, hasHistoricalData: true }, onAddress: followAddress });
  expect(embeddedEngineStatus()).toMatchObject({ state: 'healthy', restarts: 0, pid: c.pid });
});

// The SDK hands the engine its configuration as a file in the data directory, and that file carries
// the transport private key and the master key in clear text. The product removes it as soon as the
// engine has read it: the key material already lives in local-identity.json, and a second copy that
// outlives the process would break the rule that removing that record is the rotation.
it('removes the launch configuration once the engine has started, before anything is bound to it', async () => {
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-launch-config-'));
  const configPath = path.join(state.root, 'engine', 'engine-config.json');
  const removedAt: number[] = [];
  state.stop.mockResolvedValue(undefined);
  // The SDK writes the file beside the engine's database before it starts the engine.
  state.start.mockImplementation(async (options: { dataDir: string }) => {
    fs.mkdirSync(options.dataDir, { recursive: true });
    fs.writeFileSync(configPath, '{"server":{"transport_key":"fixture-private-material"}}', { mode: 0o600 });
    return { baseUrl: 'http://127.0.0.1:19151', pid: 511 };
  });
  const order: string[] = [];
  const { embeddedEngineStatus } = await import('./runtime');
  await startEmbeddedEngine({ profile: { initializeNewProfile: true, hasHistoricalData: false },
    onAddress: async () => {
      order.push('onAddress');
      removedAt.push(fs.existsSync(configPath) ? 1 : 0);
    } });

  expect(fs.existsSync(configPath)).toBe(false);
  // What the product binds to the engine was settled with the file already gone, not after.
  expect(removedAt).toEqual([0]);
  // The removal names one file and nothing else: the identity record, which is where the key
  // material is meant to live, is still there.
  expect(fs.readdirSync(path.join(state.root, 'engine'))).toEqual(['local-identity.json']);
  expect(embeddedEngineStatus()).toMatchObject({ state: 'healthy', pid: 511 });
  expect(state.setUrl).toHaveBeenCalledWith('http://127.0.0.1:19151');
  expect(order).toEqual(['onAddress']);
});

// A replacement is a start of its own: the SDK writes the file again for the new process, and the
// product removes it again. A file left behind by a crash would be the very copy this guards against.
it('removes the launch configuration again after a replacement', async () => {
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-launch-config-replacement-'));
  const configPath = path.join(state.root, 'engine', 'engine-config.json');
  const writeConfig = () => fs.writeFileSync(configPath, '{"server":{"transport_key":"fixture-private-material"}}', { mode: 0o600 });
  fs.mkdirSync(path.join(state.root, 'engine'), { recursive: true });
  const first = { baseUrl: 'http://127.0.0.1:19161', pid: 611, child: Object.assign(new EventEmitter(), { exitCode: null, signalCode: null }) };
  const second = { baseUrl: 'http://127.0.0.1:19162', pid: 612, child: Object.assign(new EventEmitter(), { exitCode: null, signalCode: null }) };
  state.stop.mockResolvedValue(undefined);
  state.start.mockImplementation(async () => { writeConfig(); return state.start.mock.calls.length === 1 ? first : second; });
  const { embeddedEngineStatus } = await import('./runtime');
  const whileBinding: string[] = [];
  await startEmbeddedEngine({ profile: { initializeNewProfile: true, hasHistoricalData: false },
    onAddress: async () => { whileBinding.push(embeddedEngineStatus().state); } });
  expect(fs.existsSync(configPath)).toBe(false);

  first.child.emit('exit', null, 'SIGKILL');
  await vi.waitFor(() => expect(embeddedEngineStatus()).toMatchObject({ state: 'healthy', pid: second.pid }), { timeout: 5_000 });
  expect(fs.existsSync(configPath)).toBe(false);
  // Until the new address is registered, the published endpoint can still be the old one.
  expect(whileBinding).toEqual(['starting', 'degraded']);
});

// The engine is already serving when the file is removed: a file that cannot be removed is a second
// copy to report, not a reason to throw away a running engine and start another.
it('keeps the engine it started when the launch configuration cannot be removed', async () => {
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-launch-config-kept-'));
  const engineDir = path.join(state.root, 'engine');
  const configPath = path.join(engineDir, 'engine-config.json');
  fs.mkdirSync(engineDir, { recursive: true });
  state.stop.mockResolvedValue(undefined);
  state.start.mockImplementation(async () => {
    fs.writeFileSync(configPath, '{"server":{"transport_key":"fixture-private-material"}}', { mode: 0o600 });
    // The file is there and the directory will not let it go: a real refusal, not a stubbed one.
    fs.chmodSync(engineDir, 0o500);
    return { baseUrl: 'http://127.0.0.1:19171', pid: 711 };
  });
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const { embeddedEngineStatus } = await import('./runtime');
  try {
    await expect(startEmbeddedEngine({ profile: { initializeNewProfile: true, hasHistoricalData: false }, onAddress: followAddress }))
      .resolves.toBe('http://127.0.0.1:19171');
    expect(embeddedEngineStatus()).toMatchObject({ state: 'healthy', pid: 711 });
    // The copy is still on disk, and that is said out loud rather than left silent.
    expect(fs.existsSync(configPath)).toBe(true);
    expect(log.mock.calls.map((call) => String(call[0]))).toEqual([expect.stringContaining("the engine's launch configuration could not be removed")]);
    expect(state.stop).not.toHaveBeenCalled();
  } finally { fs.chmodSync(engineDir, 0o700); }
});

// A launch that fails leaves the same file behind as one that succeeds, with the same keys in it,
// and nothing else removes it: the runtime package cleans up only a data directory it created
// itself, and the product always names its own. A supervisor that keeps retrying a start that keeps
// failing would otherwise rewrite the file on every attempt and never remove it.
it('removes the launch configuration when the engine fails to start after the file was written', async () => {
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-launch-config-failed-'));
  const configPath = path.join(state.root, 'engine', 'engine-config.json');
  state.stop.mockResolvedValue(undefined);
  // The runtime package writes the file, spawns the engine, and the engine exits before readiness.
  state.start.mockImplementation(async (options: { dataDir: string }) => {
    fs.mkdirSync(options.dataDir, { recursive: true });
    fs.writeFileSync(configPath, '{"server":{"transport_key":"fixture-private-material"}}', { mode: 0o600 });
    throw new EngineStartupError('引擎启动即退（退出码 1）。');
  });
  await expect(startEmbeddedEngine({ profile: { initializeNewProfile: true, hasHistoricalData: false }, onAddress: followAddress }))
    .rejects.toBeInstanceOf(EngineStartupError);
  expect(fs.existsSync(configPath)).toBe(false);
  expect(state.setUrl).not.toHaveBeenCalled();
});

// Every start of a failing supervisor is a start of its own: each attempt writes the file again,
// and each attempt must take it away again. What is checked is the count, by observing the file at
// the moment each attempt has settled, not a duration.
it('leaves no launch configuration behind across repeated failed starts', async () => {
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-launch-config-repeated-'));
  const configPath = path.join(state.root, 'engine', 'engine-config.json');
  state.stop.mockResolvedValue(undefined);
  const seenAfterAttempt: boolean[] = [];
  state.start.mockImplementation(async (options: { dataDir: string }) => {
    fs.mkdirSync(options.dataDir, { recursive: true });
    fs.writeFileSync(configPath, '{"server":{"transport_key":"fixture-private-material"}}', { mode: 0o600 });
    throw new EngineStartupError('引擎启动即退（退出码 1）。');
  });
  for (let attempt = 0; attempt < 3; attempt++) {
    await expect(startEmbeddedEngine({ profile: { initializeNewProfile: true, hasHistoricalData: false }, onAddress: followAddress }))
      .rejects.toBeInstanceOf(EngineStartupError);
    seenAfterAttempt.push(fs.existsSync(configPath));
  }
  expect(seenAfterAttempt).toEqual([false, false, false]);
  expect(state.start).toHaveBeenCalledTimes(3);
});

// The runtime package can fail before it gets as far as writing the file - an executable that
// cannot be resolved, say. There is then nothing to remove, and that is not an error of its own:
// the start's failure is reported as it was, and nothing is logged about a file that never existed.
it('is silent about the launch configuration when the start fails before the file is written', async () => {
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-launch-config-unwritten-'));
  fs.mkdirSync(path.join(state.root, 'engine'), { recursive: true });
  state.stop.mockResolvedValue(undefined);
  const log = vi.spyOn(console, 'error').mockImplementation(() => {});
  const failure = new Error('ENOENT: no such file');
  state.start.mockRejectedValue(failure);
  await expect(startEmbeddedEngine({ profile: { initializeNewProfile: true, hasHistoricalData: false }, onAddress: followAddress }))
    .rejects.toMatchObject({ message: 'The embedded engine could not start.' });
  expect(fs.existsSync(path.join(state.root, 'engine', 'engine-config.json'))).toBe(false);
  expect(log).not.toHaveBeenCalled();
});

// A start that fails because the product cannot follow a running engine stops that engine and
// throws; the file was already removed when the engine came up, and the failure does not bring it back.
it('keeps the launch configuration gone when the product cannot follow a started engine', async () => {
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-launch-config-unfollowed-'));
  const configPath = path.join(state.root, 'engine', 'engine-config.json');
  state.stop.mockResolvedValue(undefined);
  state.start.mockImplementation(async (options: { dataDir: string }) => {
    fs.mkdirSync(options.dataDir, { recursive: true });
    fs.writeFileSync(configPath, '{"server":{"transport_key":"fixture-private-material"}}', { mode: 0o600 });
    return { baseUrl: 'http://127.0.0.1:19181', pid: 811, child: Object.assign(new EventEmitter(), { exitCode: null, signalCode: null }) };
  });
  await expect(startEmbeddedEngine({ profile: { initializeNewProfile: true, hasHistoricalData: false },
    onAddress: async () => { throw new Error('Engine identity transport failed'); } }))
    .rejects.toThrow('Engine identity transport failed');
  expect(state.stop).toHaveBeenCalledTimes(1);
  expect(fs.existsSync(configPath)).toBe(false);
});

// The two ways a real launch fails, through the real runtime package and the real filesystem, not a
// stand-in: the package writes the file before it spawns the engine, so an engine that cannot be
// spawned at all and an engine that exits before readiness both leave the file - keys included - on
// disk, and the package itself removes only a data directory it created. The product does.
const realLaunch = async (executablePath: string, options: { readyTimeoutMs?: number } = {}) =>
  (await vi.importActual<typeof import('@anywhere-x/engine-runtime')>('@anywhere-x/engine-runtime'))
    .startEngine({ executablePath, dataDir: path.join(state.root, 'engine'), readyTimeoutMs: options.readyTimeoutMs ?? 5_000,
      config: { server: { deployment_mode: 'single' }, auth: { allow_product_registration: true },
        components: { store: { type: 'sqlite', config: { path: 'engine.db' } }, message_bus: { type: 'in_process', config: {} } } } });

it('removes the launch configuration the real runtime package wrote when the engine cannot be spawned', async () => {
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-launch-config-real-nospawn-'));
  state.stop.mockResolvedValue(undefined);
  // Where the executable is, is the one thing changed: an engine that is not there to be spawned.
  // The package has already written the file by the time it tries, so the file is left for the product.
  state.start.mockImplementation(async () => realLaunch(path.join(state.root, 'no-such-engine')));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await expect(startEmbeddedEngine({ profile: { initializeNewProfile: true, hasHistoricalData: false }, onAddress: followAddress }))
    .rejects.toMatchObject({ message: 'The embedded engine could not start.' });
  expect(fs.existsSync(path.join(state.root, 'engine', 'engine-config.json'))).toBe(false);
  expect(state.setUrl).not.toHaveBeenCalled();
});

it('removes the launch configuration the real runtime package wrote when the engine exits before readiness', async () => {
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-launch-config-real-exited-'));
  state.stop.mockResolvedValue(undefined);
  // A stand-in engine that exits at once with a status of its own, the way a crashed binary does.
  const exitNow = path.join(state.root, 'exit-now.sh');
  fs.writeFileSync(exitNow, '#!/bin/sh\nexit 7\n', { mode: 0o755 });
  state.start.mockImplementation(async () => realLaunch(exitNow));
  vi.spyOn(console, 'error').mockImplementation(() => {});
  await expect(startEmbeddedEngine({ profile: { initializeNewProfile: true, hasHistoricalData: false }, onAddress: followAddress }))
    .rejects.toMatchObject({ message: '引擎启动即退（退出码 7）。' });
  expect(fs.existsSync(path.join(state.root, 'engine', 'engine-config.json'))).toBe(false);
  expect(state.setUrl).not.toHaveBeenCalled();
});
