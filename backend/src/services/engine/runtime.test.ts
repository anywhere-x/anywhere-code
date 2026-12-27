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
