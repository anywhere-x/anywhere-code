import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { ensureLocalEngineIdentity, IDENTITY_FILE } from '@anywhere-code/local-engine-identity';

const state = vi.hoisted(() => ({ root: '', upgrade: vi.fn(), start: vi.fn(), stop: vi.fn(), setUrl: vi.fn(), device: vi.fn() }));
// Only engine execution and operation catalogues are replaced; both real product consumers use the real shared owner.
vi.mock('@anywhere-x/engine-runtime', () => ({ upgradeEngineDatabase: state.upgrade, startEngine: state.start, stopEngine: state.stop }));
// Which executable is started is resolved elsewhere; here only the identity it is started with matters.
vi.mock('./executable', () => ({ resolveEngineExecutable: async () => '/fixture/anywhere-engine' }));
vi.mock('@anywhere-x/device-protocol', () => ({ DEVICE_OPERATION_GRANTS: ['mcp.open', 'terminal.resize'] }));
vi.mock('../../config', () => ({ productConfig: { get dataRoot() { return state.root; } }, setRuntimeEngineUrl: state.setUrl }));
// `../local-device-runtime` is the real module here, not a stand-in: what this file proves about the
// start is that it names the Device executable the product settled beforehand, through the real
// `preparedLocalDeviceExecutable`. That it refuses to name one before that is the subject of
// `local-device-runtime`'s own tests; here the lookup has always been made before an engine is started.
// The development checkout has no desktop layout under engine/bin, so the real module asks the entry
// package `@anywhere-x/device`, which is replaced with a fixed path.
vi.mock('@anywhere-x/device', () => ({ deviceExecutable: state.device }));
import { startEmbeddedEngine, stopEmbeddedEngine } from './runtime';
import { followAddress, freshStart } from './runtime.test-support';
import { localTransportMaterials } from './local-identity';
import { preparedLocalDeviceExecutable } from '../local-device-runtime';

beforeEach(async () => {
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'anywhere-launch-order-'));
  state.start.mockReset().mockResolvedValue({ baseUrl: 'http://127.0.0.1:19123', pid: 123 });
  state.upgrade.mockReset().mockResolvedValue(undefined);
  state.stop.mockReset(); state.setUrl.mockReset();
  state.device.mockReset().mockResolvedValue('/fixture/bin/anywhere-device');
  // The product's own order: the Device executable is settled before any engine is started, so every
  // start in this file finds it settled.
  await preparedLocalDeviceExecutable();
});
afterEach(async () => {
  await stopEmbeddedEngine();
  fs.rmSync(state.root, { recursive: true, force: true });
});

it('the product\'s own start and its subsequent restarts preserve transport, master key and product kid', async () => {
  // The product has one launcher of the local engine: its own start. The desktop shell starts no engine,
  // so the fact left to prove is that the first start writes the identity once and every later start,
  // stopped and started again, reuses exactly that material.
  const baseline = { transport: '', key: '', kid: '' };
  let record: Buffer | undefined;
  for (const restart of [false, true, true, true]) {
    await startEmbeddedEngine({ profile: { initializeNewProfile: !restart, hasHistoricalData: restart }, onAddress: followAddress });
    const server = state.start.mock.lastCall![0].config.server;
    // The product names the executable explicitly for both the offline upgrade and the start,
    // and never leaves the choice to an environment setting of the SDK.
    expect(state.upgrade.mock.lastCall![0]).toMatchObject({ executablePath: '/fixture/anywhere-engine' });
    expect(state.start.mock.lastCall![0]).toMatchObject({ executablePath: '/fixture/anywhere-engine' });
    const material = { transport: server.transport_key, key: server.master_keys.keys[0].key, kid: server.master_keys.keys[0].kid };
    expect(server.master_keys.active).toBe('product');
    expect(server.allow_archive_delete).toBe(true);
    expect(Object.hasOwn(server, 'archive_retention_s')).toBe(false);
    expect(material.kid).toBe('product');
    expect(material.transport).toContain('BEGIN PRIVATE KEY');
    expect(Buffer.from(material.key, 'base64')).toHaveLength(32);
    if (!restart) {
      Object.assign(baseline, material);
      record = fs.readFileSync(path.join(state.root, 'engine', IDENTITY_FILE));
      fs.writeFileSync(path.join(state.root, 'engine', 'engine.db'), 'existing engine data');
    } else expect(material).toEqual(baseline);
    expect(fs.readFileSync(path.join(state.root, 'engine', IDENTITY_FILE))).toEqual(record);
    expect(localTransportMaterials(state.root, { initializeNewProfile: false, hasHistoricalData: true }).transport_private_key_pem).toBe(baseline.transport);
    await stopEmbeddedEngine();
  }
  // The product's start hands the configuration to the engine itself and writes no config file: the engine
  // directory holds the engine's database and the one identity record, nothing else.
  expect(fs.readdirSync(path.join(state.root, 'engine')).sort()).toEqual(['engine.db', IDENTITY_FILE].sort());
});

it('the product\'s start and its transport reader both refuse regeneration after the single record is lost beside engine data', async () => {
  // A profile with engine data but whose single identity record was lost. The record is published by the
  // shared identity owner that the product's own start uses, engine data is laid beside it, and the record
  // is removed: that is the layout a lost record leaves behind.
  ensureLocalEngineIdentity(state.root, { initializeNewProfile: true, hasHistoricalData: false });
  fs.writeFileSync(path.join(state.root, 'engine', 'engine.db'), 'existing engine data');
  fs.unlinkSync(path.join(state.root, 'engine', IDENTITY_FILE));
  await expect(startEmbeddedEngine({ profile: { initializeNewProfile: true, hasHistoricalData: false }, onAddress: followAddress })).rejects.toMatchObject({ code: 'ENGINE_LOCAL_IDENTITY_UNRESOLVED' });
  expect(() => localTransportMaterials(state.root, { initializeNewProfile: true, hasHistoricalData: false })).toThrowError(expect.objectContaining({ code: 'ENGINE_LOCAL_TRANSPORT_UNRESOLVED' }));
  expect(state.start).not.toHaveBeenCalled();
  expect(fs.existsSync(path.join(state.root, 'engine', IDENTITY_FILE))).toBe(false);
});

it('every start names the Device executable the product settled beforehand, the first and a later one alike', async () => {
  // Settled by the setup above, as the product's startup does: the executable is named before the engine is.
  const prepared = await preparedLocalDeviceExecutable();
  expect(prepared).toBe('/fixture/bin/anywhere-device');
  await startEmbeddedEngine({ profile: { initializeNewProfile: true, hasHistoricalData: false }, onAddress: followAddress });
  // The engine is told to run exactly that program for its local Device, and nothing is inferred from the
  // engine's own location: the path the product settled is the path the configuration names.
  expect(state.start.mock.lastCall![0].config.server.local_runtime.device_executable).toBe(prepared);
  // Every start names it, a replacement no less than the first start: the path is settled once for the
  // process and does not change while the engine is stopped and started again.
  await stopEmbeddedEngine();
  await startEmbeddedEngine(freshStart);
  expect(state.start.mock.lastCall![0].config.server.local_runtime.device_executable).toBe(prepared);
  await stopEmbeddedEngine();
});
