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
