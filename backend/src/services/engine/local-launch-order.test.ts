import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { IDENTITY_FILE } from '@anywhere-code/local-engine-identity';

const state = vi.hoisted(() => ({ root: '', upgrade: vi.fn(), start: vi.fn(), stop: vi.fn(), setUrl: vi.fn() }));
// Only engine execution and operation catalogues are replaced; both real product consumers use the real shared owner.
vi.mock('@anywhere-x/engine-runtime', () => ({ upgradeEngineDatabase: state.upgrade, startEngine: state.start, stopEngine: state.stop }));
// Which executable is started is resolved elsewhere; here only the identity it is started with matters.
vi.mock('./executable', () => ({ resolveEngineExecutable: async () => '/fixture/anywhere-engine' }));
vi.mock('@anywhere-x/device-protocol/v11', () => ({ DEVICE_OPERATION_GRANTS: ['mcp.open', 'terminal.resize'] }));
vi.mock('../../config', () => ({ productConfig: { get dataRoot() { return state.root; } }, setRuntimeEngineUrl: state.setUrl }));
import { startEmbeddedEngine, stopEmbeddedEngine } from './runtime';
import { followAddress } from './runtime.test-support';
import { localTransportMaterials } from './local-identity';
import { writeEngineConfig } from '../../../../desktop/src/desktop-config';

beforeEach(() => {
  state.root = fs.mkdtempSync(path.join(os.tmpdir(), 'anywhere-launch-order-'));
  state.start.mockReset().mockResolvedValue({ baseUrl: 'http://127.0.0.1:19123', pid: 123 });
  state.upgrade.mockReset().mockResolvedValue(undefined);
  state.stop.mockReset(); state.setUrl.mockReset();
});
afterEach(async () => {
  await stopEmbeddedEngine();
  fs.rmSync(state.root, { recursive: true, force: true });
});

for (const order of [['backend', 'desktop'], ['desktop', 'backend']] as const) {
  it(`${order.join(' then ')} and subsequent restarts preserve transport, master key and product kid`, async () => {
    let baseline: { transport: string; key: string; kid: string } | undefined;
    let record: Buffer | undefined;
    for (const launcher of [...order, ...order]) {
      let material: { transport: string; key: string; kid: string };
      if (launcher === 'backend') {
        await startEmbeddedEngine({ profile: { initializeNewProfile: !baseline, hasHistoricalData: Boolean(baseline) }, onAddress: followAddress });
        const server = state.start.mock.lastCall![0].config.server;
        // The product names the executable explicitly for both the offline upgrade and the start,
        // and never leaves the choice to an environment setting of the SDK.
        expect(state.upgrade.mock.lastCall![0]).toMatchObject({ executablePath: '/fixture/anywhere-engine' });
        expect(state.start.mock.lastCall![0]).toMatchObject({ executablePath: '/fixture/anywhere-engine' });
        material = { transport: server.transport_key, key: server.master_keys.keys[0].key, kid: server.master_keys.keys[0].kid };
        expect(server.master_keys.active).toBe('product');
        expect(server.allow_archive_delete).toBe(true);
        expect(Object.hasOwn(server, 'archive_retention_s')).toBe(false);
        await stopEmbeddedEngine();
      } else {
        const config = writeEngineConfig(state.root, 19234);
        expect(config.configPath).toBe(path.join(state.root, 'engine', 'engine-config.json'));
        if (process.platform !== 'win32') expect(fs.statSync(config.configPath).mode & 0o777).toBe(0o600);
        const doc = JSON.parse(fs.readFileSync(config.configPath, 'utf8')) as {
          server: {
            transport_key: string;
            allow_archive_delete: boolean;
            master_keys: { active: string; keys: { kid: string; key: string }[] };
          };
        };
        const key = doc.server.master_keys.keys[0]!;
        material = { transport: doc.server.transport_key, key: key.key, kid: key.kid };
        expect(doc.server.master_keys.active).toBe('product');
        expect(doc.server.allow_archive_delete).toBe(true);
        expect(Object.hasOwn(doc.server, 'archive_retention_s')).toBe(false);
      }
      expect(material.kid).toBe('product');
      expect(material.transport).toContain('BEGIN PRIVATE KEY');
      expect(Buffer.from(material.key, 'base64')).toHaveLength(32);
      if (!baseline) {
        baseline = material;
        record = fs.readFileSync(path.join(state.root, 'engine', IDENTITY_FILE));
        fs.writeFileSync(path.join(state.root, 'engine', 'engine.db'), 'existing engine data');
      } else expect(material).toEqual(baseline);
      expect(fs.readFileSync(path.join(state.root, 'engine', IDENTITY_FILE))).toEqual(record);
      expect(localTransportMaterials(state.root, { initializeNewProfile: false, hasHistoricalData: true }).transport_private_key_pem).toBe(baseline.transport);
    }
    expect(fs.readdirSync(path.join(state.root, 'engine')).sort()).toEqual(['engine.db', 'engine-config.json', IDENTITY_FILE].sort());
  });
}

it('both consumers refuse regeneration after the single record is lost beside engine data', async () => {
  writeEngineConfig(state.root, 19234);
  fs.writeFileSync(path.join(state.root, 'engine', 'engine.db'), 'existing engine data');
  fs.unlinkSync(path.join(state.root, 'engine', IDENTITY_FILE));
  expect(() => writeEngineConfig(state.root, 19235)).toThrowError(expect.objectContaining({ code: 'ENGINE_LOCAL_IDENTITY_UNRESOLVED' }));
  await expect(startEmbeddedEngine({ profile: { initializeNewProfile: true, hasHistoricalData: false }, onAddress: followAddress })).rejects.toMatchObject({ code: 'ENGINE_LOCAL_IDENTITY_UNRESOLVED' });
  expect(() => localTransportMaterials(state.root, { initializeNewProfile: true, hasHistoricalData: false })).toThrowError(expect.objectContaining({ code: 'ENGINE_LOCAL_TRANSPORT_UNRESOLVED' }));
  expect(state.start).not.toHaveBeenCalled();
  expect(fs.existsSync(path.join(state.root, 'engine', IDENTITY_FILE))).toBe(false);
});
